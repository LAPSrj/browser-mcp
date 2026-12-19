import { AsyncLocalStorage } from "node:async_hooks";
import os from "node:os";
import { Script } from "node:vm";
import type { Browser, BrowserType, BrowserServer, BrowserContext, Page } from "playwright";
import { playwright } from "./playwright.js";
import { connectBrowserStack, type BrowserStackCaps } from "./browserstack.js";
import { Semaphore } from "./semaphore.js";
import { isWsl } from "./wsl.js";
import { blockFileUrlsOutsideRoot } from "./file-root.js";
import { parseIntEnv } from "../config.js";
import type { SessionHook } from "../plugins/types.js";

export type BrowserName = "chromium" | "firefox" | "webkit";

/** A script that doesn't parse would fail only in the page's console, after every page script ran unwatched. */
export function checkInitScript(script: string): void {
  try {
    new Script(script);
  } catch (e) {
    throw new Error(`init_script doesn't parse: ${(e as Error).message}`);
  }
}

/**
 * The user-agent string a visible window of this Chromium sends: the
 * headless one with "HeadlessChrome" replaced by "Chrome", using Chromium's
 * reduced format (major version, then .0.0.0). Firefox and WebKit headless
 * UAs are already the same as headed; this returns undefined for them
 * (= use Playwright's default).
 *
 * Controlled by the BROWSER_MCP_REALISTIC_UA env var (default: "1").
 * Set to "0" to keep the original headless UA — useful for test
 * environments that rely on the HeadlessChrome marker.
 */
function realisticUaEnabled(): boolean {
  const flag = (process.env.BROWSER_MCP_REALISTIC_UA ?? "1").toLowerCase();
  return !(flag === "0" || flag === "false" || flag === "off" || flag === "no");
}

export function realisticUserAgent(browserName: BrowserName, browserInstance: Browser): string | undefined {
  if (!realisticUaEnabled()) return undefined;

  if (browserName === "chromium") {
    const major = browserInstance.version().split(".")[0];
    const platform = process.platform === "darwin"
      ? "(Macintosh; Intel Mac OS X 10_15_7)"
      : process.platform === "win32"
        ? "(Windows NT 10.0; Win64; x64)"
        : "(X11; Linux x86_64)";
    return `Mozilla/5.0 ${platform} AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  }

  // Firefox and WebKit headless UAs have no "Headless" marker — Playwright
  // already uses realistic UA strings for them. Return undefined to keep
  // Playwright's default.
  return undefined;
}

interface BrandVersion { brand: string; version: string }

/**
 * Chromium's brand list for a build with no product brand (what a visible
 * Chromium reports), per GenerateBrandVersionList / ShuffleBrandList /
 * GetGreasedUserAgentBrandVersion in components/embedder_support/user_agent_utils.cc.
 * The headless shell adds a "HeadlessChrome" brand, which also changes the order.
 */
function visibleBrands(fullVersion: string): { brands: BrandVersion[]; fullVersionList: BrandVersion[] } {
  const major = fullVersion.split(".")[0];
  const seed = Number(major);
  const chars = [" ", "(", ":", "-", ".", "/", ")", ";", "=", "?", "_"];
  const greaseBrand = `Not${chars[seed % chars.length]}A${chars[(seed + 1) % chars.length]}Brand`;
  const greaseVersion = ["8", "99", "24"][seed % 3];
  const order = (grease: BrandVersion, chromium: BrandVersion) => {
    const list: BrandVersion[] = [];
    list[seed % 2] = grease;
    list[(seed + 1) % 2] = chromium;
    return list;
  };
  return {
    brands: order({ brand: greaseBrand, version: greaseVersion }, { brand: "Chromium", version: major }),
    fullVersionList: order({ brand: greaseBrand, version: `${greaseVersion}.0.0.0` }, { brand: "Chromium", version: fullVersion }),
  };
}

/** Each region language followed by its base language, as Chromium expands a language list. */
function expandLanguages(languages: readonly string[]): string[] {
  const expanded: string[] = [];
  for (const lang of languages) {
    if (!expanded.includes(lang)) expanded.push(lang);
    const base = lang.split("-")[0];
    if (base !== lang && !languages.includes(base) && !expanded.includes(base)) expanded.push(base);
  }
  return expanded;
}

/** The Accept-Language header Chromium builds from a language list: the expanded list with q-values from 0.9 down. */
function acceptLanguageHeader(languages: readonly string[]): string {
  return expandLanguages(languages).map((l, i) => (i === 0 ? l : `${l};q=${Math.max(1, 10 - i) / 10}`)).join(",");
}

/**
 * Launch args for a local headless Chromium so navigator.languages, in pages
 * and workers, matches a visible window. A visible Chromium 156 reports the
 * expanded list (["en-US", "en"]) where the headless shell reports only the
 * system locale. Visible Chromium uses its own list per locale (German adds
 * en-US and en), so this matches it only where that list is the expansion,
 * as for en-US.
 */
export function visibleLanguageArgs(browserName: BrowserName, headless: boolean): string[] {
  if (browserName !== "chromium" || !headless || !realisticUaEnabled() || process.platform !== "linux") return [];
  const locale = new Intl.DateTimeFormat().resolvedOptions().locale;
  return [`--accept-lang=${expandLanguages([locale]).join(",")}`];
}

const visiblePages = new WeakMap<Page, Promise<void>>();
const visibleContexts = new WeakMap<BrowserContext, (page: Page) => Promise<void>>();

/**
 * Make a headless Chromium context send what a visible Chromium sends:
 * sec-ch-ua brands and userAgentData without "HeadlessChrome" (Playwright's
 * userAgent option can't set brands), and an Accept-Language header when no
 * locale is set (the headless shell sends none). Linux hosts only: the
 * high-entropy platformVersion can't be computed elsewhere. Covers every
 * page, cross-site iframes and dedicated workers, except a popup's first
 * request (Playwright exposes a popup only after that request) and service
 * workers.
 */
export async function matchVisibleChromium(
  context: BrowserContext,
  firstPage: Page,
  opts: { browserName: BrowserName; headless: boolean; userAgent?: string; locale?: string },
): Promise<void> {
  if (opts.browserName !== "chromium" || !opts.headless || !opts.userAgent || !realisticUaEnabled() || process.platform !== "linux") return;
  const browser = context.browser();
  if (!browser) return;
  const metadata = {
    ...visibleBrands(browser.version()),
    platform: "Linux",
    platformVersion: "",
    architecture: os.arch().startsWith("arm") ? "arm" : "x86",
    bitness: os.arch().endsWith("64") ? "64" : "32",
    model: "",
    mobile: false,
    wow64: false,
    formFactors: ["Desktop"],
  };
  const userAgent = opts.userAgent;
  const apply = (page: Page): Promise<void> => {
    let done = visiblePages.get(page);
    if (!done) {
      done = (async () => {
        // Never detached: the override lasts only while this CDP session is attached.
        const cdp = await context.newCDPSession(page);
        await cdp.send("Emulation.setUserAgentOverride", {
          userAgent,
          userAgentMetadata: metadata,
          ...(opts.locale ? { acceptLanguage: opts.locale } : {}),
        });
      })().catch(() => {});
      visiblePages.set(page, done);
    }
    return done;
  };
  visibleContexts.set(context, apply);
  context.on("page", (page) => void apply(page));
  await apply(firstPage);
  if (!opts.locale) {
    const languages = await firstPage.evaluate(() => navigator.languages).catch(() => [] as string[]);
    if (languages.length) await context.setExtraHTTPHeaders({ "accept-language": acceptLanguageHeader(languages) });
  }
}

/** Resolves once matchVisibleChromium's override is on the page; immediately for other contexts. */
export function visibleChromiumReady(page: Page): Promise<void> {
  return visibleContexts.get(page.context())?.(page) ?? Promise.resolve();
}

/**
 * Per-tool-invocation context. Tracks the BrowserServers spawned by this
 * invocation so that a tool timeout can forcibly kill them, which unblocks
 * any playwright await still suspended inside the tool handler and lets its
 * finally blocks close the one-shot session (releasing the semaphore slot).
 */
export interface ToolContext {
  activeServers: Set<BrowserServer>;
  aborted: boolean;
  /**
   * Session hooks resolved from the tool call's `use` param (via
   * `resolveModes`). sessionManager.open() runs them before any hooks the
   * tool passes itself (session_hooks). Lets core tools opt into plugin
   * capabilities (e.g. WP auth) without changing their own signatures.
   */
  sessionHooks: SessionHook[];
  /**
   * Set true once a code path has actually RUN the resolved sessionHooks
   * (sessionManager.open). The server wrapper uses this to fail loud: if
   * `use:` resolved hooks but the call opened no browser, it appends a
   * warning instead of silently ignoring a recognized param.
   */
  hooksConsumed: boolean;
  /**
   * The tool call's raw `url` param, before relative-URL resolution. Passed
   * to session hooks so a mode can tell a full URL from a relative one (the
   * wp plugin's "wordpress" mode picks the site from it).
   */
  targetUrl?: string;
}

export const toolContextStorage = new AsyncLocalStorage<ToolContext>();

export function createToolContext(sessionHooks: SessionHook[] = [], targetUrl?: string): ToolContext {
  return { activeServers: new Set<BrowserServer>(), aborted: false, sessionHooks, hooksConsumed: false, targetUrl };
}

/**
 * Abort a tool context: mark it aborted and synchronously fire off kills for
 * every tracked BrowserServer. Returns a promise that resolves once all kills
 * settle, but callers usually don't need to await it — the kills cause any
 * in-flight playwright call to reject, unblocking the tool handler.
 */
export async function abortToolContext(ctx: ToolContext): Promise<void> {
  ctx.aborted = true;
  const servers = Array.from(ctx.activeServers);
  ctx.activeServers.clear();
  await Promise.all(servers.map(killServerSafely));
}

async function killServerSafely(server: BrowserServer): Promise<void> {
  try {
    await server.kill();
  } catch {
    // ignore — process may already be gone
  }
}

// 0 = unlimited (no concurrency limit)
const MAX_BROWSERS = Math.max(0, parseIntEnv("BROWSER_MCP_MAX_BROWSERS", 3));
const semaphore = new Semaphore(MAX_BROWSERS);

// Configurable via env, overridable at runtime via setLaunchConfig()
let LAUNCH_TIMEOUT = parseInt(process.env.BROWSER_MCP_LAUNCH_TIMEOUT || "30000", 10) || 30000;
let LAUNCH_RETRIES = parseInt(process.env.BROWSER_MCP_LAUNCH_RETRIES || "2", 10) || 2;

export function setLaunchConfig(opts: { launchTimeout?: number; launchRetries?: number }): void {
  if (opts.launchTimeout !== undefined) LAUNCH_TIMEOUT = opts.launchTimeout;
  if (opts.launchRetries !== undefined) LAUNCH_RETRIES = opts.launchRetries;
}

/**
 * Hardware-accelerated (GPU) rendering for local browsers.
 *
 * Behaviour differs per engine (all measured live on this WSL box with a
 * fragment-heavy WebGL benchmark; fast+low-CPU = GPU, slow+high-CPU = software):
 *
 * - Chromium: defaults to SwiftShader, a pure-CPU rasterizer. On shader-heavy
 *   pages that pegs a CPU core (8.3s / 80% CPU for the 60-frame bench) and
 *   spins the fan. Pointing ANGLE at the D3D12 GL driver moves it onto the GPU
 *   (~1.0s / 3% CPU — ~8x faster). Output is byte-identical across separate
 *   launches on a machine, so it is safe for screenshot/visual-diff baselines
 *   *once the baseline is regenerated* (GPU pixels differ from SwiftShader).
 *   On WSL, page rasterization stays on the CPU (see gpuLaunchOverrides):
 *   Mesa's d3d12 driver mis-paints rounded borders and SVG arcs when
 *   Chromium rasterizes on the GPU.
 * - Firefox: Playwright ships it with WebGL disabled entirely — no software
 *   burn, but WebGL simply does not render. Enabling it via firefoxUserPrefs
 *   makes WebGL work AND it is GPU-accelerated automatically (~0.84s / 5% CPU),
 *   no ANGLE flags or Mesa env needed.
 * - WebKit: already renders WebGL on the GPU by default (~0.9s / 4% CPU) — no
 *   override required.
 *
 * Disabled by default: browsers launch with Playwright's stock rendering
 * (SwiftShader for Chromium, WebGL off for Firefox). Enable with
 * BROWSER_MCP_GPU=1 (or true/on/yes). Only affects locally-launched browsers;
 * BrowserStack is untouched.
 */
export function gpuEnabled(): boolean {
  const v = (process.env.BROWSER_MCP_GPU ?? "").toLowerCase();
  return v === "1" || v === "true" || v === "on" || v === "yes";
}

/**
 * Firefox prefs that (a) turn WebGL on — it is off by default in Playwright's
 * headless Firefox — and (b) allow hardware acceleration. With these, Firefox
 * renders WebGL on the GPU with no extra flags or env. Verified live.
 */
const FIREFOX_GPU_PREFS: Record<string, boolean | number | string> = {
  "webgl.force-enabled": true,
  "webgl.disabled": false,
  "webgl.forbid-hardware": false,
  "gfx.webrender.all": true,
  "gfx.webrender.force-enabled": true,
  "gfx.canvas.accelerated": true,
  "layers.acceleration.force-enabled": true,
  "gfx.x11-egl.force-enabled": true,
};

export interface GpuLaunchOverrides {
  args: string[];
  env?: Record<string, string>;
  firefoxUserPrefs?: Record<string, boolean | number | string>;
}

/**
 * GPU launch overrides for a local browser, keyed by engine (see gpuEnabled's
 * doc for the per-engine rationale). Empty when GPU is disabled. Chromium gets
 * ANGLE flags + a WSL-only MESA d3d12 env; Firefox gets WebGL-enabling prefs;
 * WebKit needs nothing (already GPU).
 */
export function gpuLaunchOverrides(browserName: BrowserName): GpuLaunchOverrides {
  // Mesa's d3d12 driver (the WSLg GPU path) mis-paints Skia's GPU path fills:
  // a box with border-radius + a semi-transparent border + a background comes
  // out as an X / "bowtie", and concave SVG paths made of arcs lose their
  // curves. Verified live (Chromium 145.0.7632.6, Mesa 23.2.1, Intel Iris Xe):
  // with GPU rasterization forced on, d3d12 is broken while llvmpipe and
  // SwiftShader render correctly; adding --disable-gpu-rasterization alone
  // makes d3d12 captures pixel-identical to SwiftShader. Compositing and WebGL
  // stay on the GPU; only page content is rasterized on the CPU. Headed
  // Chromium picks d3d12 + GPU raster on its own, so this applies even with
  // GPU mode off (the default). Regression test: tests/test-gpu-raster-bowtie.mjs.
  const wslRasterFix = browserName === "chromium" && isWsl() ? ["--disable-gpu-rasterization"] : [];

  if (!gpuEnabled()) return { args: wslRasterFix };

  if (browserName === "chromium") {
    const args = [
      "--use-gl=angle",
      "--use-angle=gl",
      "--ignore-gpu-blocklist",
      ...(wslRasterFix.length ? wslRasterFix : ["--enable-gpu-rasterization"]),
    ];
    const env = isWsl() ? { ...process.env, MESA_LOADER_DRIVER_OVERRIDE: "d3d12" } as Record<string, string> : undefined;
    return { args, env };
  }

  if (browserName === "firefox") {
    return { args: [], firefoxUserPrefs: { ...FIREFOX_GPU_PREFS } };
  }

  // webkit: already GPU-accelerated by default.
  return { args: [] };
}

/**
 * On the headless GPU path (local Chromium with GPU mode on), the browser's
 * first Page.captureScreenshot fails with "Unable to capture screenshot"
 * until a frame has been drawn. Measured live on WSL/Mesa d3d12: the first
 * capture failed in 3 of 4 fresh browsers and every later capture in the same
 * browser succeeded, even on a new page. Waiting two animation frames on the
 * initial about:blank page, before any navigation, avoided it in 6 of 6.
 * Call once on the first page of a freshly launched browser.
 */
export async function warmUpFirstFrame(page: Page, browserName: BrowserName): Promise<void> {
  if (browserName !== "chromium" || !gpuEnabled()) return;
  try {
    await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  } catch {
    // best-effort: a failed warm-up only means the old first-capture behavior
  }
}

/**
 * The BrowserStack targeting fields a call receives (from
 * `browserStackFields` in its schema), plus has_touch, which shares that
 * fragment.
 */
export interface BrowserStackTarget {
  browser_stack_os?: string;
  browser_stack_os_version?: string;
  browser_stack_device?: string;
  browser_stack_local?: boolean;
  browser_stack_local_log?: string;
  has_touch?: boolean;
}

/** The fields of BrowserStackTarget that are set, for passing on to open(). */
export function pickBrowserStack(p: BrowserStackTarget): BrowserStackTarget {
  const out: BrowserStackTarget = {};
  for (const k of [
    "browser_stack_os",
    "browser_stack_os_version",
    "browser_stack_device",
    "browser_stack_local",
    "browser_stack_local_log",
    "has_touch",
  ] as const) {
    if (p[k] !== undefined) (out as Record<string, unknown>)[k] = p[k];
  }
  return out;
}

/**
 * Wait for one of the BROWSER_MCP_MAX_BROWSERS slots for browsers that one
 * call opens and closes. Throws when the call timed out while it waited.
 */
export async function acquireBrowserSlot(): Promise<void> {
  await semaphore.acquire();
  if (toolContextStorage.getStore()?.aborted) {
    semaphore.release();
    throw new Error("Tool aborted before launch");
  }
}

export function releaseBrowserSlot(): void {
  semaphore.release();
}

/**
 * Launch a local browser (or connect to BrowserStack), retrying a failed
 * launch. A launched server is registered with the call's tool context, so a
 * tool timeout kills it.
 */
export async function launchBrowser(
  browserName: BrowserName,
  opts: {
    headless?: boolean;
    useBrowserStack?: boolean;
    browserStack?: { os?: string; osVersion?: string; device?: string; local?: boolean; localLog?: string };
  } = {},
): Promise<{ server?: BrowserServer; browser: Browser }> {
  const r = await launchBrowserWithRetry(browserName, !!opts.useBrowserStack, opts.browserStack, opts.headless ?? true);
  const ctx = toolContextStorage.getStore();
  if (r.server && ctx) {
    ctx.activeServers.add(r.server);
    if (ctx.aborted) {
      ctx.activeServers.delete(r.server);
      await closeBrowserGracefully(r.browser);
      await closeServerBounded(r.server);
      throw new Error("Tool aborted during launch");
    }
  }
  return r;
}

/** Stop tracking a server in the call's tool context, before closing it normally. */
export function untrackServer(server: BrowserServer | undefined): void {
  if (server) toolContextStorage.getStore()?.activeServers.delete(server);
}

export function getBrowserType(name: BrowserName): BrowserType {
  if (name !== "chromium" && name !== "firefox" && name !== "webkit") {
    throw new Error(`Unknown browser: ${name}. Use chromium, firefox, or webkit.`);
  }
  return playwright()[name];
}

interface LaunchResult {
  server?: BrowserServer;
  browser: Browser;
}

async function launchBrowserWithRetry(
  browserName: BrowserName,
  useBrowserStack: boolean,
  browserStack?: { os?: string; osVersion?: string; device?: string; local?: boolean; localLog?: string },
  headless = true,
): Promise<LaunchResult> {
  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= LAUNCH_RETRIES; attempt++) {
    let server: BrowserServer | undefined;
    try {
      if (useBrowserStack) {
        // os/osVersion/device left undefined → connectBrowserStack defaults to
        // desktop Windows 11; a device routes to a real mobile device.
        const caps: BrowserStackCaps = {
          browser: browserName,
          os: browserStack?.os,
          osVersion: browserStack?.osVersion,
          device: browserStack?.device,
          local: browserStack?.local,
          localLog: browserStack?.localLog,
        };
        const browser = await connectBrowserStack(caps);
        return { browser };
      }

      const bt = getBrowserType(browserName);
      const gpu = gpuLaunchOverrides(browserName);
      server = await bt.launchServer({
        headless,
        timeout: LAUNCH_TIMEOUT,
        args: [...gpu.args, ...visibleLanguageArgs(browserName, headless)],
        env: gpu.env,
        firefoxUserPrefs: gpu.firefoxUserPrefs,
      });
      const browser = await bt.connect(server.wsEndpoint());
      return { server, browser };
    } catch (error) {
      lastError = error as Error;
      // A failed launchServer already killed its own process (Playwright does
      // that). Only a server that launched but couldn't be connected to is
      // left, so kill that one. Never pkill by name: other browser-mcp servers
      // on this machine run the same browser binaries.
      if (server) await killServerSafely(server);

      if (attempt < LAUNCH_RETRIES) {
        const delay = 1000 * attempt;
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  throw lastError!;
}

const CLOSE_TIMEOUT = 5000;
const SERVER_CLOSE_TIMEOUT = 5000;

export function closeBrowserGracefully(browser: Browser): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
    }, CLOSE_TIMEOUT);

    browser.close()
      .then(() => {
        clearTimeout(timer);
        resolve(true);
      })
      .catch(() => {
        clearTimeout(timer);
        resolve(false);
      });
  });
}

/**
 * Close a BrowserServer with a hard time bound. If server.close() doesn't
 * settle within SERVER_CLOSE_TIMEOUT, fall through to server.kill() so the
 * subprocess can't outlive the session.
 */
export async function closeServerBounded(server: BrowserServer): Promise<void> {
  const closed = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), SERVER_CLOSE_TIMEOUT);
    server.close()
      .then(() => { clearTimeout(timer); resolve(true); })
      .catch(() => { clearTimeout(timer); resolve(false); });
  });

  if (!closed) {
    await killServerSafely(server);
  }
}
