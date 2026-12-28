import { randomUUID } from "node:crypto";
import path from "node:path";
import fs from "node:fs/promises";
import type { Browser, BrowserContext, BrowserServer, Dialog, Disposable, Page } from "playwright";
import { playwright } from "../utils/playwright.js";
import { trimMemoryWhenIdle } from "../utils/memory-trim.js";
import {
  acquireBrowserSlot,
  checkInitScript,
  closeBrowserGracefully,
  closeServerBounded,
  launchBrowser,
  matchVisibleChromium,
  realisticUserAgent,
  releaseBrowserSlot,
  toolContextStorage,
  untrackServer,
  visibleChromiumReady,
  warmUpFirstFrame,
  type BrowserName,
} from "../utils/browser.js";
import { clearPageSize, markDevicePage, overridePageSize } from "../utils/device-page.js";
import { DEFAULT_VIEWPORT } from "../utils/schemas.js";
import type { SessionHook } from "../plugins/types.js";
import { forceKillProfile, otherProcessSessionCount, setBrowserWindows, spawnAttachCdpRelay, type AttachCdpHandle, type WindowResult } from "../utils/cdp-relay.js";
import { readSidecar, setSessionTabs, takeDeadTabs } from "../utils/browser-sidecar.js";
import { execFileSync } from "node:child_process";
import {
  BROWSER_PRODUCT_SPECS,
  defaultExePath,
  resolveBrowserProduct,
} from "../utils/browser-products.js";
import { isWsl, winToWslPath } from "../utils/wsl.js";
import { blockFileUrlsOutsideRoot } from "../utils/file-root.js";
import { setHumanBehavior } from "../utils/human.js";
import { parseIntEnv } from "../config.js";
import { DownloadTracker } from "./downloads.js";
import { gotoUntilPrompt, PromptTracker, type PromptInfo } from "./prompts.js";

// Persistent browser sessions an agent can keep alive across MCP tool
// calls. Guards against runaway lifetimes with idle + wall-clock TTLs,
// a configurable session cap, and a SIGTERM/SIGINT cleanup hook.

/**
 * Browser root PID of an attach_cdp browser on Windows (WSL or native), whose
 * windows browser-mcp hides. A browser we launched (or another session launched
 * on the same profile) has it in its launch record; for a browser the user
 * started (attach_cdp: "http://…") CDP reports it. null on other platforms,
 * for a Linux browser on WSL, or when CDP can't report it.
 */
async function windowBrowserPid(browser: Browser, attachCdp: AttachCdpHandle | undefined): Promise<number | null> {
  if (!isWsl() && process.platform !== "win32") return null;
  if (attachCdp) return attachCdp.browserPid;
  try {
    const cdp = await browser.newBrowserCDPSession();
    try {
      // A Linux process id would pick out an unrelated Windows process's windows.
      if (isWsl() && !(await cdp.send("Browser.getVersion")).userAgent.includes("Windows")) return null;
      const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
      return processInfo.find((p) => p.type === "browser")?.id ?? null;
    } finally {
      await cdp.detach().catch(() => {});
    }
  } catch (e) {
    console.error(`[browser-mcp] attach_cdp: could not read the browser's process id, so its window stays as it is (${(e as Error).message})`);
    return null;
  }
}

/**
 * Size the browser window to the work area (the screen minus the taskbar) of
 * the monitor it's on. A normal window that size covers the same space as a
 * maximized one; maximizing instead took focus, and hiding the window undid
 * it (verified live).
 */
async function fitWindowToWorkArea(page: Page): Promise<void> {
  const area = await page.evaluate(() => ({
    left: (screen as any).availLeft as number,
    top: (screen as any).availTop as number,
    width: screen.availWidth,
    height: screen.availHeight,
  }));
  const cdp = await page.context().newCDPSession(page);
  try {
    const { windowId } = await cdp.send("Browser.getWindowForTarget");
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: area });
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/**
 * Open a page without the browser taking focus: a background tab in the
 * browser's existing window, then hide any new window while the browser is hidden.
 * Playwright's newPage() opens a foreground tab and Chromium activates the
 * window to show it (verified live: focus taken every time). A background tab
 * isn't drawn, so its screenshots hang (verified live on Edge: 0/6); the
 * screencast from keepPageRendering makes it draw. Falls back to a new window
 * when the browser has no window to put the tab in.
 */
async function openBackgroundPage(context: BrowserContext, browserPid: number): Promise<Page> {
  const browser = context.browser();
  if (!browser) throw new Error("openBackgroundPage: context has no browser");
  const checked = new Set<Page>(context.pages());
  const cdp = await browser.newBrowserCDPSession();
  let targetId: string;
  try {
    try {
      ({ targetId } = await cdp.send("Target.createTarget", { url: "about:blank", newWindow: false, background: true }));
    } catch {
      ({ targetId } = await cdp.send("Target.createTarget", { url: "about:blank", newWindow: true, background: true }));
    }
  } finally {
    await cdp.detach().catch(() => {});
  }
  // Match the new Page by target id: another session sharing this profile
  // may be opening pages in the same context at the same time.
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    for (const p of context.pages()) {
      if (checked.has(p)) continue;
      checked.add(p);
      try {
        const s = await context.newCDPSession(p);
        const { targetInfo } = await s.send("Target.getTargetInfo");
        await s.detach().catch(() => {});
        if (targetInfo.targetId !== targetId) continue;
      } catch {
        continue; // page closed mid-check
      }
      try {
        setBrowserWindows(browserPid, "sweep");
      } catch (e) {
        console.error(`[browser-mcp] tabs open: could not hide the new window (${(e as Error).message})`);
      }
      return p;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`openBackgroundPage: page for target ${targetId} did not appear within 15s`);
}

/**
 * Keep a page drawing while it isn't the selected tab of its window, so
 * screenshots of it work. Chromium draws a tab while a screencast captures
 * it; frames are acknowledged and dropped. A full-size screencast is needed:
 * at 16px, element screenshots still hung (verified live on Edge: 18/18
 * Playwright viewport, fullPage and element screenshots of background tabs
 * with a full-size screencast, 0/6 without, focus never left the user's
 * window). The screencast sends frames only when the page changes and stops
 * when the page closes or browser-mcp disconnects.
 */
async function keepPageRendering(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  cdp.on("Page.screencastFrame", (f) => {
    cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 10 });
}

const focusEmulated = new WeakMap<Page, Promise<void>>();

/**
 * Make an attach_cdp tab act focused while its window isn't (document.hasFocus,
 * focus events, :focus styles), as Playwright does for every tab without
 * connectOverCDP's noDefaults.
 */
function emulateFocus(page: Page, tabId: string): Promise<void> {
  let done = focusEmulated.get(page);
  if (!done) {
    done = (async () => {
      // Never detached: the override lasts only while this CDP session is attached.
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    })().catch((e) => {
      if (!page.isClosed()) {
        console.error(`[browser-mcp] could not make tab "${tabId}" act focused (${(e as Error).message})`);
      }
    });
    focusEmulated.set(page, done);
  }
  return done;
}

const targetIds = new WeakMap<Page, string>();

/** A page's CDP target id, which other browser-mcp processes can close it by. null if the page closed. */
async function pageTargetId(page: Page): Promise<string | null> {
  const known = targetIds.get(page);
  if (known) return known;
  try {
    const cdp = await page.context().newCDPSession(page);
    try {
      const { targetInfo } = await cdp.send("Target.getTargetInfo");
      targetIds.set(page, targetInfo.targetId);
      return targetInfo.targetId;
    } finally {
      await cdp.detach().catch(() => {});
    }
  } catch {
    return null;
  }
}

/** Start tracking a tab's prompts. A failure only loses permission and HTTP-login tracking on that tab. */
function watchPrompts(prompts: PromptTracker, page: Page, tabId: string): Promise<void> {
  return prompts.watchPage(page).catch((e) => {
    if (!page.isClosed()) {
      console.error(`[browser-mcp] could not track permission requests and HTTP logins on tab "${tabId}" (${(e as Error).message})`);
    }
  });
}

/**
 * Load the tabs Edge restored but left unloaded. After an unclean exit Edge
 * restores every tab of the last session and loads only the selected one; the
 * others are tab targets with no URL and no page target, so context.pages()
 * doesn't list them, however long you wait (verified live on Edge 154).
 * Target.autoAttachRelated on such a tab makes Edge load it without selecting
 * it, so the window doesn't take focus, and Playwright's own auto-attach then
 * adds the page to the context.
 */
async function loadRestoredTabs(context: BrowserContext): Promise<void> {
  const browser = context.browser();
  if (!browser) return;
  const before = context.pages().length;
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { targetInfos } = await cdp.send("Target.getTargets", { filter: [{ type: "tab" }] });
    const unloaded = targetInfos.filter((t) => t.type === "tab" && !t.url);
    for (const t of unloaded) {
      await cdp.send("Target.autoAttachRelated", { targetId: t.targetId, waitForDebuggerOnStart: false });
    }
    const deadline = Date.now() + 10000;
    while (context.pages().length < before + unloaded.length && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/**
 * Media features a session emulates (emulate_media). An omitted feature isn't
 * changed. null goes back to the session's default: Playwright's defaults, or
 * the browser's own setting with attach_cdp.
 */
export interface MediaSettings {
  reduced_motion?: "reduce" | "no-preference" | null;
  color_scheme?: "light" | "dark" | null;
  forced_colors?: "active" | "none" | null;
  contrast?: "more" | "no-preference" | null;
}

// Playwright-launched contexts emulate these defaults from the start. null
// sends them instead of "no-override", which Firefox ignores for every
// feature and WebKit for reduced motion (verified live).
const PLAYWRIGHT_MEDIA = {
  reduced_motion: { option: "reducedMotion", default: "no-preference" },
  color_scheme: { option: "colorScheme", default: "light" },
  forced_colors: { option: "forcedColors", default: "none" },
  contrast: { option: "contrast", default: "no-preference" },
} as const;

/** The features media sets, leaving out omitted ones. */
function setMedia(media: MediaSettings): MediaSettings {
  return Object.fromEntries(
    Object.keys(PLAYWRIGHT_MEDIA)
      .map((k) => [k, media[k as keyof MediaSettings]])
      .filter(([, v]) => v !== undefined),
  );
}

/**
 * Emulate a session's media settings on one of its pages. Set per page, never
 * as context options: Firefox can't turn off a context's forced colors from a
 * page (verified live). On an attached browser every feature is sent, unset
 * ones as null: Playwright fills an omitted one with its own default, which
 * would replace the browser's setting (verified live).
 */
async function applyMedia(page: Page, media: MediaSettings, attached: boolean): Promise<void> {
  if (Object.keys(media).length === 0) return;
  const options: Record<string, string | null> = {};
  for (const [k, f] of Object.entries(PLAYWRIGHT_MEDIA)) {
    const v = media[k as keyof MediaSettings];
    if (attached) options[f.option] = v ?? null;
    else if (v !== undefined) options[f.option] = v ?? f.default;
  }
  await page.emulateMedia(options);
}

/** For a sizeNewTab the caller doesn't wait for: report a failure unless the tab closed. */
function logViewportFailure(apply: Promise<void>, page: Page, tabId: string): void {
  apply.catch((e) => {
    if (!page.isClosed()) {
      console.error(`[browser-mcp] could not give tab "${tabId}" the session's page size (${(e as Error).message})`);
    }
  });
}

/** For an applyMedia the caller doesn't wait for: report a failure unless the tab closed. */
function logMediaFailure(apply: Promise<void>, page: Page, tabId: string): void {
  apply.catch((e) => {
    if (!page.isClosed()) {
      console.error(`[browser-mcp] could not apply the session's media settings to tab "${tabId}" (${(e as Error).message})`);
    }
  });
}

const STOP_EMULATING_MEDIA = { reducedMotion: null, colorScheme: null, forcedColors: null, contrast: null };

export interface OpenSessionOptions extends MediaSettings {
  browser?: BrowserName;
  viewport?: { width: number; height: number };
  url?: string;
  user_agent?: string;
  locale?: string;
  timezone?: string;
  storageState?: object;
  record_video?: boolean;
  idle_ttl_ms?: number;
  wall_ttl_ms?: number;
  output_dir?: string;
  /**
   * Open the browser with a visible window (default: headless). Useful for
   * human-in-the-loop flows where the user takes over to solve a captcha or
   * complete login. WSLg renders Linux Chromium's window directly into the
   * Windows desktop. Ignored when attach_cdp is set (the attached browser's
   * own visibility is determined by the user-launched process).
   */
  headless?: boolean;
  /**
   * Attach to an existing or auto-launched Chromium-channel browser via CDP
   * instead of launching a Playwright-managed Chromium. Pass `true` to use
   * config defaults (auto-launch a fresh isolated browser of the configured
   * product — see BROWSER_MCP_PRODUCT), or a string endpoint URL like
   * `http://localhost:9222` to attach to a user-managed browser. Strict
   * footgun: do NOT call browser.close() on attach_cdp sessions — it kills
   * the attached browser process.
   */
  attach_cdp?: boolean | string;
  /**
   * Override config-default auto_launch for this session. When attach_cdp
   * is `true`, controls whether to spawn the configured browser if no CDP
   * endpoint is already reachable. Per-call override takes precedence over
   * config.
   */
  auto_launch?: boolean;
  /** Override config executable_path (Windows path on WSL). attach_cdp only. */
  executable_path?: string;
  /** Override config user_data_dir (Windows path on WSL). attach_cdp only. */
  user_data_dir?: string;
  /**
   * When reusing a profile dir (user_data_dir) that has session-restore state
   * from a prior run, Chromium reopens the previous tabs by default. The
   * agent then sees a window full of unrelated pages on attach. Pass
   * `restore_previous_tabs: true` to opt into that behavior; default `false`
   * closes every restored tab on attach and keeps one clean page (about:blank
   * when no `url` is given). attach_cdp only.
   */
  restore_previous_tabs?: boolean;
  /**
   * Mouse, scroll and keyboard input like a person's (utils/human.ts), so
   * bot checks like Cloudflare's see input closer to a person's. Slower.
   * Default true with attach_cdp (the user's kind of browser, on sites that
   * check for bots), false otherwise.
   */
  human_behavior?: boolean;
  /**
   * Run this session on BrowserStack's cloud grid instead of a locally-launched
   * Playwright browser. The session is persistent and its session_id is reusable
   * across calls exactly like a local one. Mutually exclusive with attach_cdp.
   *
   * CEILING: BrowserStack tears the remote session down after 300s (5 min) of
   * inactivity — its server-side idle timeout, the maximum the platform allows
   * (set in connectBrowserStack). A session left untouched past that is killed
   * BrowserStack-side regardless of this session's idle_ttl_ms; the next tool
   * call then surfaces a disconnect. Keep the session active (any tool call
   * within ~5 min) to hold it open. record_video is not supported (Playwright's
   * video API needs a locally-launched context, not a remote connect()).
   */
  use_browser_stack?: boolean;
  /** BrowserStack desktop OS (e.g. "Windows", "OS X"). use_browser_stack only, no device. Default Windows 11. */
  browser_stack_os?: string;
  /** BrowserStack OS/device version (desktop "11"/"Sequoia"…, or the iOS version e.g. "17" for a real device). use_browser_stack only. */
  browser_stack_os_version?: string;
  /** Real BrowserStack device name (e.g. "iPhone 15 Pro Max"). When set, the session runs on a real device — real iOS Safari. use_browser_stack only. */
  browser_stack_device?: string;
  /**
   * Route this BrowserStack session through a BrowserStack Local tunnel so the
   * remote browser/device can reach localhost + private URLs served from this
   * machine (e.g. http://site.localhost/). use_browser_stack only. The tunnel is a
   * shared, ref-counted daemon started on demand and stopped when the last
   * tunneled session closes. Requires BROWSERSTACK_ACCESS_KEY.
   */
  browser_stack_local?: boolean;
  /** Log file for the Local tunnel. Default <output dir>/browserstack-local.log. */
  browser_stack_local_log?: string;
  /**
   * A browser one tool call opens and closes: it waits for a
   * BROWSER_MCP_MAX_BROWSERS slot, doesn't count toward
   * BROWSER_MCP_MAX_SESSIONS, isn't listed, and a tool timeout kills it.
   * keep() turns it into an ordinary session.
   */
  one_shot?: boolean;
  /** Plugin session hooks (e.g. a login cookie) run before the first navigation, after the call's `use` modes. */
  session_hooks?: SessionHook[];
  /** Name of the tool opening the session, passed to session hooks. */
  tool_name?: string;
  /**
   * Accept self-signed, expired, or otherwise invalid TLS certificates without
   * error. Set true for local dev servers with self-signed certs. Without this,
   * HTTPS pages with invalid certificates show a browser error screen.
   */
  ignore_https_errors?: boolean;
  /**
   * Emulate a touchscreen (Playwright hasTouch), so (pointer: coarse),
   * (any-pointer: coarse) and (hover: none) match. Not with attach_cdp, which
   * reuses the profile's existing context. Ignored on a real BrowserStack
   * device, which is already touch.
   */
  has_touch?: boolean;
  /**
   * Folder this session's downloads are saved into. Linux/WSL path, ~/...,
   * or (on WSL) a Windows path. Default: the browser's own download folder
   * for attach_cdp, <output_dir>/downloads otherwise.
   */
  download_dir?: string;
  /**
   * JavaScript run in every page and frame of the session before the page's
   * own scripts. With attach_cdp it goes on each session tab, because the
   * context is shared with the user's and other sessions' tabs.
   */
  init_script?: string;
}

type Viewport = { width: number; height: number };

export interface TabInfo {
  tab_id: string;
  url: string;
  active: boolean;
  /** null = the tab has the browser window's own size (attach_cdp without viewport). */
  viewport: Viewport | null;
}

export interface SessionInfo {
  session_id: string;
  browser: BrowserName;
  /** Size of tabs the session opens next (null = the browser window's); each tab reports its own in tabs[]. */
  viewport: Viewport | null;
  record_video: boolean;
  video_dir?: string;
  active_tab_id: string;
  tabs: TabInfo[];
  created_at: string;
  last_active_at: string;
  idle_ttl_ms: number;
  wall_ttl_ms: number;
  expires_at: string;
  /** Folder downloads are saved into. null = the browser's own download folder. */
  download_dir: string | null;
  /** Dialogs, permission requests and HTTP logins waiting for respond_prompt. */
  prompts: PromptInfo[];
}

export interface CloseResult {
  session_id: string;
  closed_reason: string;
  videos?: string[];
  uptime_ms: number;
}

/**
 * Opaque-ish state-handover blob produced by `close_session` with `save` and
 * consumed by `open_session` with `snapshot`. Carries the storage layer (cookies + origin storage) and
 * the launch options needed to reopen an equivalent session.
 *
 * NOT preserved across pause/resume: in-page JS state, scroll position,
 * in-progress form data, dynamic SPA state, secondary tabs. Use this for
 * post-login or post-captcha handover where reaching a state via cookies
 * is enough; not for mid-flow handover.
 */
export interface SessionSnapshot {
  /** Playwright storageState() output — cookies + per-origin localStorage / sessionStorage / IndexedDB. */
  storage_state: object;
  /** Active tab URL at pause time. open_session with snapshot navigates here on open. */
  url: string;
  /** Viewport carried from the paused session. */
  viewport: { width: number; height: number };
  /** Optional fields propagated from the original open_session call. */
  user_agent?: string;
  locale?: string;
  timezone?: string;
  has_touch?: boolean;
  /** The session's emulate_media settings at pause time. */
  media?: MediaSettings;
  init_script?: string;
  /** Browser engine. open_session with snapshot refuses if the consumer requests a different engine. */
  browser: BrowserName;
  /** ISO timestamp the snapshot was taken — for debugging stale snapshots. */
  paused_at: string;
}

export interface PauseSessionResult {
  session_id: string;
  paused_at: string;
  snapshot: SessionSnapshot;
}

interface Session {
  id: string;
  browserName: BrowserName;
  /** Opened by one tool call, closed when it ends (OpenSessionOptions.one_shot). */
  oneShot: boolean;
  /** Holds a BROWSER_MCP_MAX_BROWSERS slot, released on close. */
  holdsSlot: boolean;
  /** Size new tabs get. null = the browser window's own size, with nothing emulated. */
  viewport: Viewport | null;
  /** Each tab's size, set when it opens and by setViewport. */
  tabViewports: Map<string, Viewport | null>;
  server?: BrowserServer;
  browser: Browser;
  context: BrowserContext;
  pages: Map<string, Page>;
  pageOrder: string[];
  activeTabId: string;
  createdAt: number;
  lastActiveAt: number;
  idleTTLMs: number;
  wallTTLMs: number;
  recordVideo: boolean;
  videoDir?: string;
  outputDir: string;
  tracing: boolean;
  closing: boolean;
  /** True for any attach_cdp session (auto_launch or explicit endpoint). Skips browser.close() in close path — that would kill the attached browser process. */
  isAttachCdp: boolean;
  /** True when this session runs on a real BrowserStack device (use_browser_stack + browser_stack_device). Real iOS Safari does not surface a file-chooser event to automation, so a click upload fails fast on these. */
  isBrowserStackRealDevice: boolean;
  /** Set ONLY on auto_launch attach_cdp sessions. Holds the relay/browser handle for teardown. Undefined for explicit-string-endpoint attaches (user owns lifecycle). */
  attachCdp?: AttachCdpHandle;
  /** WSL path of the attachCdp profile, where its sidecar is. null without attachCdp. */
  sidecarDir: string | null;
  /**
   * Tabs this session opened (not ones it reused or took over with
   * tabs action "claim"). They close with the session, and the sidecar lists them so
   * another process closes them if this one dies first.
   */
  ownedPages: Set<Page>;
  /** Pending sidecar update of ownedPages; updates run one at a time, in order. */
  tabSync: Promise<void>;
  /** Root PID of an attach_cdp browser whose windows browser-mcp hides (see windowBrowserPid). null otherwise. */
  windowPid: number | null;
  /** Input on this session's tabs acts like a person (open_session human_behavior). */
  humanBehavior: boolean;
  /** Media features every tab of the session emulates (open_session, emulate_media). */
  media: MediaSettings;
  initScript?: string;
  /** attach_cdp tab init scripts, removed on close from the tabs that stay open. */
  pageInitScripts: Disposable[];
  downloads: DownloadTracker;
  prompts: PromptTracker;
  /** The context "dialog" listener, removed on close: an attach_cdp context outlives the session. */
  onDialog: (dialog: Dialog) => void;
  /** The open() options that pick the browser and profile, for watches action "watch" to reopen an equivalent session. */
  openFields: OpenSessionOptions;
  /** Launch-time options captured for close_session with save, replayed verbatim into open() for open_session with snapshot. */
  pauseFields: {
    user_agent?: string;
    locale?: string;
    timezone?: string;
    has_touch?: boolean;
  };
}

const DEFAULT_IDLE_TTL = 5 * 60 * 1000;
const DEFAULT_WALL_TTL = 30 * 60 * 1000;
const VIDEO_DEFAULT_WALL_TTL = 2 * 60 * 1000;
const VIDEO_MAX_WALL_TTL = 10 * 60 * 1000;
const JANITOR_INTERVAL = 30 * 1000;
/** How many closed sessions and tabs are remembered for error messages. */
const CLOSED_HISTORY = 200;

const CLOSE_REASONS: Record<string, string> = {
  manual: "close_session closed it",
  idle_ttl: "it had no tool call for its idle_ttl_ms",
  wall_ttl: "it reached its wall_ttl_ms",
  paused: "close_session saved it as a snapshot and closed it",
  kill_browser: "close_session killed its browser",
  browser_disconnected: "its browser closed or crashed",
  one_shot: "it was a one-shot browser, which closes when its call ends",
};

interface ClosedRecord {
  reason: string;
  at: number;
  session_id: string;
}

class SessionManager {
  private sessions = new Map<string, Session>();
  private closedSessions = new Map<string, ClosedRecord>();
  private closedTabs = new Map<string, ClosedRecord>();
  private tabSeq = 0;
  private janitor?: NodeJS.Timeout;
  private signalsBound = false;
  // 0 = unlimited
  private maxSessions = Math.max(0, parseIntEnv("BROWSER_MCP_MAX_SESSIONS", 5));

  private ensureJanitor() {
    if (this.janitor) return;
    this.janitor = setInterval(() => {
      this.reap().catch(() => {
        // ignore — reaper failures must never crash the server
      });
    }, JANITOR_INTERVAL);
    this.janitor.unref?.();
  }

  bindShutdownSignals(): void {
    if (this.signalsBound) return;
    this.signalsBound = true;
    // Only arm `beforeExit` here — SIGINT/SIGTERM are handled by index.ts
    // so the server can also flush plugin destroys + any other cleanup in
    // the right order. Adding exit() handlers from two places races.
    process.on("beforeExit", () => {
      this.closeAll("beforeExit").catch(() => {});
    });
  }

  /** Sessions that count toward BROWSER_MCP_MAX_SESSIONS: every open one except one-shot browsers. */
  private persistentCount(): number {
    return [...this.sessions.values()].filter((s) => !s.oneShot && !s.closing).length;
  }

  checkSessionLimit(): void {
    if (this.maxSessions > 0 && this.persistentCount() >= this.maxSessions) {
      throw new Error(
        `Session limit reached (${this.maxSessions} open). Close a session with close_session ` +
          `(list_sessions shows them) or raise BROWSER_MCP_MAX_SESSIONS.`,
      );
    }
  }

  async open(opts: OpenSessionOptions): Promise<SessionInfo> {
    if (!opts.one_shot) this.checkSessionLimit();
    const ctx = toolContextStorage.getStore();
    const ctxHooks = ctx?.sessionHooks ?? [];
    const hooks = [...ctxHooks, ...(opts.session_hooks ?? [])];
    if (hooks.length > 0 && opts.attach_cdp) {
      throw new Error(
        "use (plugin modes) doesn't apply to attach_cdp sessions: the session shares the profile's cookies, so log in to the profile itself instead.",
      );
    }
    if (opts.one_shot) await acquireBrowserSlot();
    try {
      const info = await this.openInner(opts, hooks);
      if (ctx && ctxHooks.length > 0) ctx.hooksConsumed = true;
      return info;
    } catch (e) {
      if (opts.one_shot) releaseBrowserSlot();
      throw e;
    }
  }

  private async openInner(opts: OpenSessionOptions, hooks: SessionHook[]): Promise<SessionInfo> {
    if (opts.use_browser_stack && opts.attach_cdp) {
      throw new Error(
        "use_browser_stack and attach_cdp are mutually exclusive — BrowserStack runs a remote cloud browser, attach_cdp attaches to a local Chromium-channel browser. Pick one.",
      );
    }
    if (opts.has_touch && opts.attach_cdp) {
      throw new Error(
        "has_touch is not supported with attach_cdp: the session reuses the profile's existing browser context, and touch can only be set on a new one. Open a session without attach_cdp.",
      );
    }
    if (opts.init_script !== undefined) checkInitScript(opts.init_script);

    const browserName = opts.browser ?? "chromium";
    const outputDir = opts.output_dir ?? ".browser";
    const recordVideo = opts.record_video === true;

    if (opts.use_browser_stack && recordVideo) {
      throw new Error(
        "record_video is not supported on BrowserStack sessions — Playwright's video API requires a locally-launched context, not a remote connect(). Use BrowserStack's own session video in its dashboard.",
      );
    }
    const id = randomUUID();
    const viewport = opts.viewport ?? (opts.attach_cdp ? null : DEFAULT_VIEWPORT);
    const media = setMedia(opts);

    // Video-enabled sessions are deliberately short-lived — video files get
    // huge fast, and "I forgot to stop recording" should cost you minutes,
    // not hours. Clamp both the default and the max.
    let wallTTL = opts.wall_ttl_ms;
    if (recordVideo) {
      if (wallTTL === undefined) wallTTL = VIDEO_DEFAULT_WALL_TTL;
      if (wallTTL > VIDEO_MAX_WALL_TTL) wallTTL = VIDEO_MAX_WALL_TTL;
    } else if (wallTTL === undefined) {
      wallTTL = DEFAULT_WALL_TTL;
    }
    const idleTTL = opts.idle_ttl_ms ?? DEFAULT_IDLE_TTL;

    const downloads = new DownloadTracker({
      attachCdp: !!opts.attach_cdp,
      fallbackDir: path.resolve(outputDir, "downloads"),
      tabIdOf: (pg) => {
        for (const [tid, p] of this.sessions.get(id)?.pages ?? []) if (p === pg) return tid;
        return null;
      },
    });
    // Before launching anything, so a bad path fails fast.
    if (opts.download_dir) await downloads.setDir(opts.download_dir);

    let server: BrowserServer | undefined;
    let browser: Browser;
    let attachCdp: AttachCdpHandle | undefined;
    let windowPid: number | null = null;

    if (opts.attach_cdp) {
      // attach_cdp path — connectOverCDP to an existing or auto-launched browser.
      // record_video does not work over CDP attach (Playwright's video API requires
      // a context launched by Playwright, not a connected one).
      if (recordVideo) {
        throw new Error(
          "attach_cdp sessions cannot record video — Playwright's video API requires a launched context, not an attached one.",
        );
      }
      if (browserName !== "chromium") {
        throw new Error(
          `attach_cdp sessions are chromium-only (got "${browserName}"). Use a Chromium-channel browser (edge/chrome/brave/vivaldi/opera) via attach_cdp; firefox/webkit do not speak CDP.`,
        );
      }

      const explicitEndpoint =
        typeof opts.attach_cdp === "string" ? opts.attach_cdp : undefined;
      // Without noDefaults, Playwright sets light / no-preference media and
      // focus emulation on every tab of the browser, the user's own included,
      // and resets the emulate_media settings of sessions already attached
      // (verified live). Session tabs get focus emulation from emulateFocus.
      const connectOptions = { noDefaults: true };

      if (explicitEndpoint) {
        // user-managed browser: connect to the URL they gave us, no auto-launch
        browser = await playwright().chromium.connectOverCDP(explicitEndpoint, connectOptions);
      } else {
        // config-driven auto-launch
        const isWslOrWin = isWsl() || process.platform === "win32";
        const product = resolveBrowserProduct({ isWslOrWin });
        const exe = opts.executable_path ?? defaultExePath(product, { isWslOrWin });
        if (!exe) {
          throw new Error(
            `attach_cdp: no executable_path configured for product "${product}" on this platform, and no canonical default is available. ` +
              `Pass executable_path on open_session or set BROWSER_MCP_EXECUTABLE_PATH.`,
          );
        }
        attachCdp = await spawnAttachCdpRelay({
          sessionId: id,
          executablePath: exe,
          processName: BROWSER_PRODUCT_SPECS[product].processName,
          userDataDirOverride: opts.user_data_dir,
          restorePreviousTabs: opts.restore_previous_tabs === true,
        });
        browser = await playwright().chromium.connectOverCDP(attachCdp.endpoint, connectOptions);
      }
      try {
        await downloads.useBrowserDownloadSettings(browser);
      } catch (e) {
        console.error(`[browser-mcp] attach_cdp: could not restore the browser's download settings; downloads may fail (${(e as Error).message})`);
      }
      windowPid = await windowBrowserPid(browser, attachCdp);
    } else {
      // A BrowserStack browser is connect()'d (no BrowserServer). A device
      // name routes to a real mobile device (real iOS Safari); otherwise a
      // desktop OS host. The remote session ends when we browser.close() in
      // the non-attach close path.
      ({ server, browser } = await launchBrowser(browserName, {
        headless: opts.headless ?? true,
        useBrowserStack: opts.use_browser_stack,
        browserStack: {
          os: opts.browser_stack_os,
          osVersion: opts.browser_stack_os_version,
          device: opts.browser_stack_device,
          local: opts.browser_stack_local,
          localLog: opts.browser_stack_local_log,
        },
      }));
    }

    let videoDir: string | undefined;
    if (recordVideo) {
      videoDir = path.join(outputDir, "videos", id);
      await fs.mkdir(videoDir, { recursive: true });
    }

    let context: BrowserContext;
    let page: Page;
    // False when the main tab was already open in a browser browser-mcp
    // doesn't manage (the user's own tab), which then stays open on close.
    let mainOpened = true;
    if (opts.attach_cdp) {
      // attached browsers come with at least one default context + page already.
      // Reuse the first context to honor the user's existing profile state.
      const existingContexts = browser.contexts();
      context = existingContexts[0] ?? (await browser.newContext());
      context.setDefaultTimeout(30000);

      // A browser other active sessions use: one launched by another session
      // on the same profile, or an endpoint URL that sessions in this or
      // another browser-mcp process are attached to (another process is seen
      // only through a Windows browser's process id). Their tabs stay open.
      const attachedToExisting = attachCdp
        ? attachCdp.attachedVia === "existing"
        : windowPid !== null
          ? this.browserInUse(windowPid)
          : [...this.sessions.values()].some((o) => o.openFields.attach_cdp === opts.attach_cdp);

      if (attachedToExisting) {
        // Multi-server mode: another browser-mcp session is already attached
        // to this profile and may own existing tabs in the shared context.
        // DON'T inherit any existing page — create a fresh one. The owner-
        // ship filter on context.on('page') (added below) will keep our
        // session.pages clean of other servers' tabs going forward.
        page = windowPid ? await openBackgroundPage(context, windowPid) : await context.newPage();
        // restore_previous_tabs cleanup is also skipped — those "previous"
        // tabs may be another active session's current work.
      } else {
        // Single-server / spawn path: behavior unchanged from before.
        const existingPages = context.pages();
        page = existingPages[0] ?? (await context.newPage());
        mainOpened = !!attachCdp || existingPages.length === 0;

        // Default: don't let Chromium's session-restore tabs leak into the
        // agent's view. When attaching to a profile that has saved session
        // state (the common case for persistent per-agent profiles), Edge
        // reopens every previous tab on top of the startup URL we asked for.
        // The agent then has to disambiguate "did I open this or did the
        // last run?" Opt in with restore_previous_tabs:true if you want
        // those tabs back. Skipped on attached-to-existing — those tabs may
        // belong to OTHER active sessions.
        if (opts.restore_previous_tabs !== true) {
          const allPages = context.pages();
          // Prefer keeping a page already on about:blank — less wasteful
          // than navigating an arbitrary restored page away from its URL.
          const blankPage = allPages.find((p) => p.url() === "about:blank");
          if (blankPage && blankPage !== page) {
            page = blankPage;
          }
          for (const p of allPages) {
            if (p !== page) {
              await p.close().catch(() => { /* page may already be navigating; ignore */ });
            }
          }
          if (!opts.url && page.url() !== "about:blank") {
            try { await page.goto("about:blank", { timeout: 5000 }); } catch { /* best-effort */ }
          }
        } else if (attachCdp?.attachedVia === "spawn") {
          // Only a browser we just launched has restored tabs. On an adopted
          // or user-managed browser, unloaded tabs are the user's sleeping
          // tabs; leave them alone.
          try {
            await loadRestoredTabs(context);
          } catch (e) {
            console.error(`[browser-mcp] attach_cdp: could not load the restored tabs; only the selected one is listed (${(e as Error).message})`);
          }
          // The url gets its own page instead of replacing a restored tab.
          if (opts.url) {
            page = windowPid ? await openBackgroundPage(context, windowPid) : await context.newPage();
            mainOpened = true;
          }
        }
      }
      // A browser another session already uses keeps its window as it is
      // (it may be shown for the user right now). Any other browser starts
      // hidden at the size of the work area; one we launched was hidden at
      // launch, before it could appear.
      if (windowPid && !attachedToExisting) {
        try {
          if (attachCdp?.attachedVia !== "spawn") setBrowserWindows(windowPid, "hide");
          await fitWindowToWorkArea(page);
        } catch (e) {
          console.error(`[browser-mcp] attach_cdp: could not hide the browser window or size it to the screen (${(e as Error).message})`);
        }
      }
    } else if (opts.use_browser_stack) {
      // BrowserStack: mirror the proven ephemeral path (utils/browser.ts).
      // Pass ONLY viewport + storageState — deliberately NOT user_agent /
      // locale / timezone, so a real device keeps its genuine platform UA
      // (the whole point of a real-iOS session is the real iOS Safari UA).
      const contextOpts: Record<string, unknown> = {};
      if (viewport) contextOpts.viewport = viewport;
      if (opts.storageState) contextOpts.storageState = opts.storageState;
      if (opts.ignore_https_errors) contextOpts.ignoreHTTPSErrors = true;
      if (opts.has_touch && !opts.browser_stack_device) contextOpts.hasTouch = true;
      context = await browser.newContext(contextOpts as any);
      // Real devices boot slowly — first navigation can far exceed a local
      // browser, so give the context a generous default (matches ephemeral).
      context.setDefaultTimeout(opts.browser_stack_device ? 120000 : 30000);
      page = await context.newPage();
    } else {
      const contextOpts: Record<string, unknown> = {
        viewport,
        userAgent: opts.user_agent ?? realisticUserAgent(browserName, browser),
        locale: opts.locale,
        timezoneId: opts.timezone,
        storageState: opts.storageState,
        ...(opts.ignore_https_errors ? { ignoreHTTPSErrors: true } : {}),
        ...(opts.has_touch ? { hasTouch: true } : {}),
      };
      if (recordVideo && videoDir) {
        contextOpts.recordVideo = { dir: videoDir, size: viewport };
      }
      context = await browser.newContext(contextOpts as any);
      context.setDefaultTimeout(30000);
      page = await context.newPage();
      await matchVisibleChromium(context, page, {
        browserName,
        headless: opts.headless ?? true,
        userAgent: opts.user_agent ? undefined : (contextOpts.userAgent as string | undefined),
        locale: opts.locale,
      });
      await warmUpFirstFrame(page, browserName);
    }
    const closeLaunched = async () => {
      if (server) {
        untrackServer(server);
        await browser.close().catch(() => {});
        await server.close().catch(() => {});
      } else if (!opts.attach_cdp) {
        await browser.close().catch(() => {});
      }
    };
    if (!opts.use_browser_stack) {
      try {
        await blockFileUrlsOutsideRoot(context, browserName);
      } catch (e) {
        // attach_cdp is Chromium-only and gets a route; only a browser we launched can end up here.
        await closeLaunched();
        throw e;
      }
    }
    const tabId = this.newTabId();
    if (opts.attach_cdp) {
      await emulateFocus(page, tabId);
      // The window keeps its size; only a tab with a viewport emulates another.
      if (viewport) await overridePageSize(page, viewport);
    }
    const pageInitScripts: Disposable[] = [];
    try {
      await applyMedia(page, media, !!opts.attach_cdp);
      if (opts.init_script !== undefined) {
        if (opts.attach_cdp) pageInitScripts.push(await page.addInitScript(opts.init_script));
        else await context.addInitScript(opts.init_script);
      }
      const targetUrl = toolContextStorage.getStore()?.targetUrl;
      for (const hook of hooks) await hook(context, page, opts.tool_name ?? "", targetUrl);
    } catch (e) {
      await closeLaunched();
      throw e;
    }

    downloads.watchPage(page);
    const prompts = new PromptTracker({
      chromium: browserName === "chromium",
      exclusiveContext: !opts.attach_cdp,
      tabIdOf: (pg) => {
        for (const [tid, p] of this.sessions.get(id)?.pages ?? []) if (p === pg) return tid;
        return null;
      },
    });
    // A context listener also stops Playwright from dismissing dialogs on its
    // own, including on another session's tabs in a shared attach_cdp profile;
    // onDialog leaves those to their owner.
    const onDialog = (dialog: Dialog) => {
      prompts.onDialog(dialog).catch(() => {});
    };
    context.on("dialog", onDialog);
    await watchPrompts(prompts, page, tabId);
    if (opts.url) {
      // Navigation errors surface through the first interactive call rather
      // than failing session open; the page is still usable.
      await gotoUntilPrompt(prompts, page, opts.url);
    }

    const session: Session = {
      id,
      browserName,
      oneShot: !!opts.one_shot,
      holdsSlot: !!opts.one_shot,
      viewport,
      tabViewports: new Map([[tabId, viewport]]),
      server,
      browser,
      context,
      pages: new Map([[tabId, page]]),
      pageOrder: [tabId],
      activeTabId: tabId,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      idleTTLMs: idleTTL,
      wallTTLMs: wallTTL,
      recordVideo,
      videoDir,
      outputDir,
      tracing: false,
      closing: false,
      isAttachCdp: !!opts.attach_cdp,
      isBrowserStackRealDevice: !!(opts.use_browser_stack && opts.browser_stack_device),
      attachCdp,
      sidecarDir: attachCdp ? (isWsl() ? winToWslPath(attachCdp.userDataDir) : attachCdp.userDataDir) : null,
      ownedPages: new Set(),
      tabSync: Promise.resolve(),
      windowPid,
      humanBehavior: opts.human_behavior ?? !!opts.attach_cdp,
      media,
      initScript: opts.init_script,
      pageInitScripts,
      downloads,
      prompts,
      onDialog,
      openFields: {
        browser: opts.browser,
        viewport: opts.viewport,
        user_agent: opts.user_agent,
        locale: opts.locale,
        timezone: opts.timezone,
        ignore_https_errors: opts.ignore_https_errors,
        has_touch: opts.has_touch,
        attach_cdp: opts.attach_cdp,
        auto_launch: opts.auto_launch,
        executable_path: opts.executable_path,
        user_data_dir: opts.user_data_dir,
        human_behavior: opts.human_behavior,
        use_browser_stack: opts.use_browser_stack,
      },
      pauseFields: {
        user_agent: opts.user_agent,
        locale: opts.locale,
        timezone: opts.timezone,
        has_touch: opts.has_touch,
      },
    };
    this.sessions.set(id, session);
    this.ensureJanitor();
    this.bindShutdownSignals();
    // A session outlives the call that opened it, so that call's timeout mustn't kill it.
    if (!session.oneShot) untrackServer(server);
    // attach_cdp sessions disconnect without closing the browser; Playwright reports that the same way.
    browser.on("disconnected", () => {
      if (!session.closing) this.closeInternal(session, "browser_disconnected").catch(() => {});
    });

    // Auto-track popup tabs. Without this, target="_blank" links and
    // window.open() calls create new Pages in the BrowserContext that our
    // session.pages map never learns about, so tabs list / switch go
    // blind to them and the agent has to fall back to evaluate_script
    // window.open hacks. context.on('page') catches every popup;
    // page.on('close') catches external closes (user X-button, page.close).
    //
    // Multi-server safety: in shared-profile mode another browser-mcp
    // server may be attached to the same context. Its tabs (and the
    // popups it opens) fire 'page' events on OUR listener too. Use
    // Page.opener() — the browser's own parent-child tracking — to claim
    // only popups whose opener is a page in OUR session.pages map.
    // Pages with no opener (rel=noopener, or sibling-server's main tabs
    // surfaced at attach time) are not claimed.
    this.attachPageLifecycle(session, page, tabId);
    if (mainOpened) this.ownPage(session, page);
    // Close the tabs of sessions whose process died since the last check.
    await this.closeDeadTabs(session);
    context.on("page", (popupPage) => {
      // De-dup against addTab's pre-registration. addTab calls
      // context.newPage() then synchronously inserts the new Page under
      // a caller-chosen tab_id; the 'page' event for that creation fires
      // microtasks later. If our session.pages already references this
      // Page object, addTab already claimed it.
      for (const p of session.pages.values()) {
        if (p === popupPage) return;
      }
      // Opener-based ownership: only claim popups whose opener is a tab
      // WE own. context.on('page') fires on every server attached to the
      // shared context, but Page.opener() resolves locally to each
      // server's Playwright connection — only the server that owns the
      // opening page sees opener as one of its own session.pages.
      const opener = popupPage.opener?.() ?? null;
      Promise.resolve(opener).then((resolvedOpener) => {
        if (!resolvedOpener) return; // rel=noopener, or sibling server's tab — leave as orphan
        let isOurs = false;
        for (const p of session.pages.values()) {
          if (p === resolvedOpener) { isOurs = true; break; }
        }
        if (!isOurs) return;
        // Belated re-check the dedup in case addTab claimed during the await
        for (const p of session.pages.values()) {
          if (p === popupPage) return;
        }
        const tid = this.newTabId();
        session.pages.set(tid, popupPage);
        session.pageOrder.push(tid);
        // Do NOT auto-switch activeTabId; leave that to the caller via
        // tabs action "switch". The agent gets visibility (tabs list surfaces it)
        // but explicit-attention semantics stay intact.
        this.attachPageLifecycle(session, popupPage, tid);
        this.ownPage(session, popupPage);
        logMediaFailure(applyMedia(popupPage, session.media, session.isAttachCdp), popupPage, tid);
        logViewportFailure(this.sizeNewTab(session, tid, popupPage), popupPage, tid);
        // The popup's first page has already started, so the script runs from its next navigation.
        this.addTabInitScript(session, popupPage).catch((e) => {
          console.error(`[browser-mcp] could not add init_script to tab "${tid}" (${(e as Error).message})`);
        });
        // A window.open() popup gets its own window; hide it with the rest.
        if (session.windowPid) {
          try {
            setBrowserWindows(session.windowPid, "sweep");
          } catch (e) {
            console.error(`[browser-mcp] could not hide the popup window of tab "${tid}" (${(e as Error).message})`);
          }
        }
      }).catch(() => { /* opener() can reject if the page closed mid-resolve; ignore */ });
    });

    return this.info(session);
  }

  /** A launched session's context-level init script already covers its new tabs. */
  private async addTabInitScript(s: Session, page: Page): Promise<void> {
    if (!s.isAttachCdp || s.initScript === undefined) return;
    s.pageInitScripts.push(await page.addInitScript(s.initScript));
  }

  /**
   * Wire a Page's close lifecycle into the session so external closes
   * (popup user-X, page.close() from script) automatically prune the
   * session's pages map + pageOrder + reselect activeTabId if needed.
   */
  private attachPageLifecycle(session: Session, page: Page, tabId: string): void {
    setHumanBehavior(page, session.humanBehavior);
    if (session.isAttachCdp) {
      markDevicePage(page);
      void emulateFocus(page, tabId);
    }
    session.downloads.watchPage(page);
    watchPrompts(session.prompts, page, tabId);
    // Windows attach_cdp tabs share one hidden window, so all but one are
    // background tabs that Chromium doesn't draw.
    if (session.windowPid) {
      keepPageRendering(page).catch((e) => {
        if (!page.isClosed()) {
          console.error(`[browser-mcp] could not keep tab "${tabId}" drawing in the background; its screenshots may hang (${(e as Error).message})`);
        }
      });
    }
    page.on("close", () => {
      if (session.closing) return; // closeInternal handles its own teardown
      if (session.pages.get(tabId) !== page) return; // re-keyed by addTab, or already removed
      if (session.ownedPages.delete(page)) this.syncOwnedTabs(session);
      session.pages.delete(tabId);
      session.tabViewports.delete(tabId);
      this.rememberClosedTab(tabId, session.id, "tab_closed");
      session.pageOrder = session.pageOrder.filter((t) => t !== tabId);
      if (session.activeTabId === tabId) {
        // Fall back to the most-recently-added remaining tab. With none
        // left, the next call fails with the closed tab's reason.
        session.activeTabId = session.pageOrder[session.pageOrder.length - 1] ?? tabId;
      }
    });
  }

  /** Mark a tab as opened by this session (see Session.ownedPages). */
  private ownPage(session: Session, page: Page): void {
    session.ownedPages.add(page);
    this.syncOwnedTabs(session);
  }

  /** Write the session's open owned tabs to the sidecar, after any earlier write. */
  private syncOwnedTabs(session: Session): void {
    const dir = session.sidecarDir;
    if (!dir) return;
    session.tabSync = session.tabSync
      .then(async () => {
        if (session.closing) return;
        const ids: string[] = [];
        for (const p of session.ownedPages) {
          if (p.isClosed()) continue;
          const tid = await pageTargetId(p);
          if (tid) ids.push(tid);
        }
        if (session.closing) return;
        await setSessionTabs({ userDataDirWsl: dir, session_id: session.id, tab_target_ids: ids });
      })
      .catch((e) => {
        console.error(`[browser-mcp] could not record session ${session.id}'s tabs in the profile's sidecar, so they stay open if this process dies (${(e as Error).message})`);
      });
  }

  /**
   * Close the tabs of sessions on this profile whose browser-mcp process
   * died without closing them (killed, crashed, or its terminal closed).
   */
  private async closeDeadTabs(session: Session): Promise<void> {
    if (!session.sidecarDir) return;
    try {
      const ids = await takeDeadTabs(session.sidecarDir);
      if (ids.length === 0) return;
      const cdp = await session.browser.newBrowserCDPSession();
      try {
        for (const targetId of ids) {
          // A tab the user or the browser already closed is gone; nothing to do.
          await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
        }
      } finally {
        await cdp.detach().catch(() => {});
      }
    } catch (e) {
      console.error(`[browser-mcp] could not close the tabs of dead browser-mcp sessions (${(e as Error).message})`);
    }
  }

  get(id: string): Session {
    const s = this.sessions.get(id);
    if (!s || s.closing) throw new Error(this.missingSessionMessage(id));
    return s;
  }

  private missingSessionMessage(id: string): string {
    const closed = this.closedSessions.get(id);
    if (closed) {
      return (
        `Session "${id}" closed at ${new Date(closed.at).toISOString()} because ${CLOSE_REASONS[closed.reason] ?? closed.reason}. ` +
        `Open a new one with open_session.`
      );
    }
    return `Session "${id}" doesn't exist in this server. list_sessions shows the open ones; open_session opens a new one.`;
  }

  /** A new tab id, unique across every session of this server. */
  private newTabId(): string {
    for (;;) {
      const id = `tab${++this.tabSeq}`;
      if (!this.findTab(id)) return id;
    }
  }

  private findTab(tab_id: string): { session: Session; page: Page } | null {
    for (const s of this.sessions.values()) {
      if (s.closing) continue;
      const page = s.pages.get(tab_id);
      if (page) return { session: s, page };
    }
    return null;
  }

  private rememberClosedTab(tab_id: string, session_id: string, reason: string): void {
    this.closedTabs.set(tab_id, { reason, at: Date.now(), session_id });
    while (this.closedTabs.size > CLOSED_HISTORY) this.closedTabs.delete(this.closedTabs.keys().next().value!);
  }

  private missingTabMessage(tab_id: string): string {
    const closed = this.closedTabs.get(tab_id);
    if (closed) {
      const why = closed.reason === "tab_closed"
        ? "the tab closed (tabs close, the page, or the user closed it)"
        : `its session closed: ${CLOSE_REASONS[closed.reason] ?? closed.reason}`;
      return `Tab "${tab_id}" of session "${closed.session_id}" closed at ${new Date(closed.at).toISOString()} because ${why}.`;
    }
    return `Tab "${tab_id}" doesn't exist in this server. list_sessions shows every session's tabs.`;
  }

  /**
   * The session and tab a call targets: a tab alone (tab ids are unique
   * across sessions), a session's active tab, or a session's tab. Throws
   * with the reason when either is closed or they don't belong together.
   */
  resolve(session_id?: string, tab_id?: string): { session_id: string; tab_id: string; page: Page } {
    if (!session_id && !tab_id) throw new Error("Pass session_id or tab_id.");
    if (tab_id) {
      const found = this.findTab(tab_id);
      if (!found) {
        if (session_id) this.get(session_id);
        throw new Error(this.missingTabMessage(tab_id));
      }
      if (session_id && found.session.id !== session_id) {
        this.get(session_id);
        throw new Error(`Tab "${tab_id}" belongs to session "${found.session.id}", not "${session_id}". Pass only tab_id, or the right session_id.`);
      }
      return { session_id: found.session.id, tab_id, page: found.page };
    }
    const s = this.get(session_id!);
    const page = s.pages.get(s.activeTabId);
    if (!page) throw new Error(this.missingTabMessage(s.activeTabId));
    return { session_id: s.id, tab_id: s.activeTabId, page };
  }

  /** True for a session one tool call opened and will close (OpenSessionOptions.one_shot). */
  isOneShot(session_id: string): boolean {
    return this.get(session_id).oneShot;
  }

  /** Turn a one-shot browser into an ordinary session that outlives its call. */
  keep(session_id: string): void {
    const s = this.get(session_id);
    if (!s.oneShot) return;
    this.checkSessionLimit();
    s.oneShot = false;
    s.lastActiveAt = Date.now();
    untrackServer(s.server);
    if (s.holdsSlot) {
      s.holdsSlot = false;
      releaseBrowserSlot();
    }
  }

  /**
   * Set the page size of one tab, or with no tab_id of every tab of the
   * session and the tabs it opens later. Returns the tabs whose size changed.
   */
  async setViewport(session_id: string, tab_id: string | undefined, viewport: Viewport): Promise<string[]> {
    const s = this.get(session_id);
    if (!tab_id) s.viewport = viewport;
    const targets = tab_id ? [tab_id] : [...s.pages.keys()];
    const changed: string[] = [];
    for (const tid of targets) {
      const page = s.pages.get(tid);
      if (!page) throw new Error(this.missingTabMessage(tid));
      const current = s.tabViewports.get(tid);
      if (current && current.width === viewport.width && current.height === viewport.height) continue;
      await (s.isAttachCdp ? overridePageSize(page, viewport) : page.setViewportSize(viewport));
      s.tabViewports.set(tid, viewport);
      changed.push(tid);
    }
    this.touch(session_id);
    return changed;
  }

  /** Give a tab the session's page size when it opens. */
  private async sizeNewTab(s: Session, tid: string, page: Page): Promise<void> {
    s.tabViewports.set(tid, s.viewport);
    if (!s.viewport) return;
    if (s.isAttachCdp) return overridePageSize(page, s.viewport);
    const own = page.viewportSize();
    if (own && own.width === s.viewport.width && own.height === s.viewport.height) return;
    await page.setViewportSize(s.viewport);
  }

  /**
   * Open sessions, other than one-shot browsers, with a tab on this URL's
   * origin: a one-shot call to it runs without their cookies or login.
   */
  sessionsOnOrigin(url: string): Array<{ session_id: string; tab_id: string }> {
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      return [];
    }
    if (origin === "null") return [];
    const out: Array<{ session_id: string; tab_id: string }> = [];
    for (const s of this.sessions.values()) {
      if (s.closing || s.oneShot) continue;
      for (const [tid, p] of s.pages) {
        try {
          if (new URL(p.url()).origin === origin) {
            out.push({ session_id: s.id, tab_id: tid });
            break;
          }
        } catch {
          // about:blank and other URLs without an origin
        }
      }
    }
    return out;
  }

  touch(id: string): void {
    const s = this.sessions.get(id);
    if (s) s.lastActiveAt = Date.now();
  }

  info(s: Session): SessionInfo {
    const tabs: TabInfo[] = s.pageOrder.map((tid) => {
      const p = s.pages.get(tid);
      return {
        tab_id: tid,
        url: p?.url() ?? "about:blank",
        active: tid === s.activeTabId,
        viewport: s.tabViewports.get(tid) ?? null,
      };
    });
    const expires = Math.min(
      s.lastActiveAt + s.idleTTLMs,
      s.createdAt + s.wallTTLMs,
    );
    return {
      session_id: s.id,
      browser: s.browserName,
      viewport: s.viewport,
      record_video: s.recordVideo,
      video_dir: s.videoDir,
      active_tab_id: s.activeTabId,
      tabs,
      created_at: new Date(s.createdAt).toISOString(),
      last_active_at: new Date(s.lastActiveAt).toISOString(),
      idle_ttl_ms: s.idleTTLMs,
      wall_ttl_ms: s.wallTTLMs,
      expires_at: new Date(expires).toISOString(),
      download_dir: s.downloads.downloadDir(),
      prompts: s.prompts.list(),
    };
  }

  list(): SessionInfo[] {
    return Array.from(this.sessions.values())
      .filter((s) => !s.closing && !s.oneShot)
      .map((s) => this.info(s));
  }

  /** One session's info. */
  describe(id: string): SessionInfo {
    return this.info(this.get(id));
  }

  async close(id: string, reason = "manual"): Promise<CloseResult> {
    const s = this.sessions.get(id);
    if (!s) throw new Error(this.missingSessionMessage(id));
    return this.closeInternal(s, reason);
  }

  /**
   * Force-nuke the entire browser tree for an attach_cdp session — even
   * if other browser-mcp servers are attached. Polite default (`force:
   * false`) refuses if siblings are attached and tells the caller to
   * close their own session normally (auto last-out will handle the
   * common case). Force mode taskkills the shared browser and removes
   * the sidecar; other servers' sessions become abandoned-but-running
   * until they discover the CDP disconnect on their next tool call.
   *
   * Use force when you really need the profile gone (recovery from a
   * weird browser state, clearing for a fresh start). Plain close_session
   * is the right move 99% of the time.
   */
  async closeBrowser(id: string, force = false): Promise<{
    session_id: string;
    killed: boolean;
    force_used: boolean;
    other_sessions_abandoned: number;
    own_sessions_closed: string[];
    reason?: string;
  }> {
    const s = this.get(id);
    if (!s.isAttachCdp || !s.attachCdp) {
      throw new Error(
        `kill_browser: session "${id}" is not an attach_cdp session, so close_session without kill_browser already closes its browser.`,
      );
    }

    const userDataDirWin = s.attachCdp.userDataDir;
    const userDataDirWsl = isWsl()
      ? execFileSync("/usr/bin/wslpath", ["-u", userDataDirWin], { encoding: "utf8" }).trim()
      : userDataDirWin;
    const sidecar = readSidecar(userDataDirWsl);

    // No sidecar — fall back to plain close. There's nothing to "force".
    if (!sidecar) {
      const closed = await this.closeInternal(s, "kill_browser");
      return {
        session_id: id,
        killed: true,
        force_used: false,
        other_sessions_abandoned: 0,
        own_sessions_closed: [closed.session_id],
      };
    }

    const ourPid = process.pid;
    const otherServers = sidecar.attached_sessions.filter((a) => a.browser_mcp_pid !== ourPid);
    if (otherServers.length > 0 && !force) {
      return {
        session_id: id,
        killed: false,
        force_used: false,
        other_sessions_abandoned: 0,
        own_sessions_closed: [],
        reason:
          `refused: ${otherServers.length} other browser-mcp server(s) are still attached to this browser. ` +
          `Use close_session (last-out auto-kills when they all leave), or pass force:true to nuke anyway ` +
          `(their sessions will be abandoned — their next tool call will surface a CDP disconnect).`,
      };
    }

    // Close all OUR sessions attached to this same user_data_dir first, so
    // Playwright drops its references cleanly before the browser dies.
    const ourSessionsHere: Session[] = [];
    for (const sx of this.sessions.values()) {
      if (sx.isAttachCdp && sx.attachCdp && !sx.closing && sx.attachCdp.userDataDir === userDataDirWin) {
        ourSessionsHere.push(sx);
      }
    }
    const ownClosedIds: string[] = [];
    for (const sx of ourSessionsHere) {
      try {
        const r = await this.closeInternal(sx, "kill_browser");
        ownClosedIds.push(r.session_id);
      } catch { /* best-effort */ }
    }

    // If force was needed (others were attached when we started), our
    // closeInternal -> handle.cleanup -> removeSession dance may have left
    // the browser alive because was_last:false. Drop the hammer.
    let abandoned = 0;
    if (force && otherServers.length > 0) {
      const result = await forceKillProfile(userDataDirWin);
      abandoned = result.abandoned_sessions;
    }

    return {
      session_id: id,
      killed: true,
      force_used: force && otherServers.length > 0,
      other_sessions_abandoned: abandoned,
      own_sessions_closed: ownClosedIds,
    };
  }

  /**
   * Read-only snapshot of a shared-profile's coordination state, from
   * this session's perspective. Returns the sidecar's view (root_pid,
   * cdp_port, attached_sessions[]) plus counts of own-tabs vs orphans
   * visible to this agent. Useful when debugging "which session owns
   * this tab" in multi-agent scenarios.
   */
  async browserStatus(session_id: string): Promise<{
    session_id: string;
    is_attach_cdp: boolean;
    attached_via: "spawn" | "existing" | "adopted" | null;
    user_data_dir: string | null;
    sidecar: {
      cdp_port: number;
      relay_port: number | null;
      root_pid: number;
      process_name: string;
      spawned_at: string;
      attached_sessions: Array<{ session_id: string; browser_mcp_pid: number; attached_at: string }>;
    } | null;
    own_tabs_count: number;
    orphan_tabs_count: number;
    peer_count: number;
    this_browser_mcp_pid: number;
  }> {
    const s = this.get(session_id);
    if (!s.isAttachCdp || !s.attachCdp) {
      return {
        session_id,
        is_attach_cdp: false,
        attached_via: null,
        user_data_dir: null,
        sidecar: null,
        own_tabs_count: s.pages.size,
        orphan_tabs_count: 0,
        peer_count: 0,
        this_browser_mcp_pid: process.pid,
      };
    }
    const userDataDirWin = s.attachCdp.userDataDir;
    const userDataDirWsl = isWsl()
      ? execFileSync("/usr/bin/wslpath", ["-u", userDataDirWin], { encoding: "utf8" }).trim()
      : userDataDirWin;
    const sidecar = readSidecar(userDataDirWsl);
    const ownPages = new Set<Page>();
    for (const sx of this.sessions.values()) {
      if (!sx.closing && sx.context === s.context) {
        for (const p of sx.pages.values()) ownPages.add(p);
      }
    }
    const allPages = s.context.pages();
    const orphanCount = allPages.filter((p) => !ownPages.has(p)).length;
    const peerCount = sidecar
      ? sidecar.attached_sessions.filter((a) => a.browser_mcp_pid !== process.pid).length
      : 0;
    return {
      session_id,
      is_attach_cdp: true,
      attached_via: s.attachCdp.attachedVia,
      user_data_dir: userDataDirWin,
      sidecar: sidecar
        ? {
            cdp_port: sidecar.cdp_port,
            relay_port: sidecar.relay_port,
            root_pid: sidecar.root_pid,
            process_name: sidecar.process_name,
            spawned_at: sidecar.spawned_at,
            attached_sessions: sidecar.attached_sessions,
          }
        : null,
      own_tabs_count: s.pages.size,
      orphan_tabs_count: orphanCount,
      peer_count: peerCount,
      this_browser_mcp_pid: process.pid,
    };
  }

  /**
   * Take ownership of an unowned tab in the shared browser context.
   * Useful for rel="noopener" popups (opener is null, so the
   * context.on('page') filter doesn't auto-claim them) and for tabs
   * that pre-existed before our session attached.
   *
   * Matches by URL pattern (substring or `/regex/flags` form). Returns
   * the new tab_id under which the page is now tracked, or throws if
   * no unowned page matches.
   */
  async claimTab(opts: {
    session_id: string;
    url_pattern: string;
    target_index?: number;
  }): Promise<{ tab_id: string; url: string }> {
    const s = this.get(opts.session_id);
    const allPages = s.context.pages();

    // Determine which pages this Node's SessionManager already owns
    // (across all our sessions on this BrowserContext, not just this one).
    const ownedPages = new Set<Page>();
    for (const sx of this.sessions.values()) {
      if (!sx.closing && sx.context === s.context) {
        for (const p of sx.pages.values()) ownedPages.add(p);
      }
    }
    const unowned = allPages.filter((p) => !ownedPages.has(p));

    // Match by URL pattern. /…/flags = regex; else substring.
    const m = /^\/(.+)\/([gimsuy]*)$/.exec(opts.url_pattern);
    const re = m ? new RegExp(m[1], m[2]) : null;
    const candidates = unowned.filter((p) => {
      const url = p.url();
      return re ? re.test(url) : url.includes(opts.url_pattern);
    });

    if (candidates.length === 0) {
      throw new Error(
        `tabs claim: no unowned page matches "${opts.url_pattern}". ` +
          `Unowned page URLs in this context: ${unowned.map((p) => p.url()).join(", ") || "(none)"}.`,
      );
    }

    const idx = opts.target_index ?? 0;
    if (idx >= candidates.length) {
      throw new Error(`tabs claim: target_index ${idx} out of range (${candidates.length} matches)`);
    }
    const page = candidates[idx];

    const tid = this.newTabId();
    s.pages.set(tid, page);
    s.pageOrder.push(tid);
    this.attachPageLifecycle(s, page, tid);
    // Not awaited: a dialog no session answered may be open on the tab, and it holds the call.
    logMediaFailure(applyMedia(page, s.media, s.isAttachCdp), page, tid);
    logViewportFailure(this.sizeNewTab(s, tid, page), page, tid);
    this.addTabInitScript(s, page).catch((e) => {
      console.error(`[browser-mcp] could not add init_script to tab "${tid}" (${(e as Error).message})`);
    });
    this.touch(opts.session_id);
    return { tab_id: tid, url: page.url() };
  }

  /**
   * Snapshot the session's storage state + launch options, then close it.
   *
   * Use case: an agent's automated flow hit a step that needs human input
   * (post-login captcha, MFA prompt, age gate). close_session with save captures the
   * cookies/storage and closes the headless session; the human solves the
   * step in a separate headed instance launched with the snapshot via
   * open_session with snapshot, then the automation continues with the updated state.
   *
   * NOT supported on attach_cdp sessions — their state lives in the
   * underlying browser's User Data profile, not in a Playwright-managed
   * context, so the snapshot model doesn't apply.
   *
   * NOT preserved across pause/resume: in-page JS state, scroll position,
   * in-progress form data, dynamic SPA state, secondary tabs. Cookies +
   * origin storage carry; the rest is reset on resume.
   */
  async pauseSession(id: string): Promise<PauseSessionResult> {
    const s = this.get(id);
    if (s.isAttachCdp) {
      throw new Error(
        `close_session save: not supported on attach_cdp sessions, because their state is in the browser's profile. ` +
          `Close the session without save, and open a new one on the same profile (open_session with attach_cdp and user_data_dir) later.`,
      );
    }
    if (s.recordVideo) {
      throw new Error(
        `close_session save: not supported with record_video, because it would cut the video short. ` +
          `Close without save to finish the recording, or open the session without record_video.`,
      );
    }
    if (s.tracing) {
      throw new Error(
        `close_session save: not supported while a trace is running. Call trace with action "stop" first.`,
      );
    }

    // storageState() reads cookies + per-origin localStorage / sessionStorage.
    const storageState = await s.context.storageState();
    const activePage = s.pages.get(s.activeTabId);
    const url = activePage?.url() ?? "about:blank";

    const snapshot: SessionSnapshot = {
      storage_state: storageState,
      url,
      // The snapshot reopens the active tab, so it keeps that tab's size.
      viewport: s.tabViewports.get(s.activeTabId) ?? s.viewport ?? DEFAULT_VIEWPORT,
      user_agent: s.pauseFields.user_agent,
      locale: s.pauseFields.locale,
      timezone: s.pauseFields.timezone,
      has_touch: s.pauseFields.has_touch,
      ...(Object.keys(s.media).length > 0 ? { media: s.media } : {}),
      ...(s.initScript !== undefined ? { init_script: s.initScript } : {}),
      browser: s.browserName,
      paused_at: new Date().toISOString(),
    };

    await this.closeInternal(s, "paused");

    return {
      session_id: id,
      paused_at: snapshot.paused_at,
      snapshot,
    };
  }

  /**
   * Reopen a session from a snapshot produced by close_session with save.
   *
   * Calls open() with the snapshot's storageState + viewport + user_agent /
   * locale / timezone + url. Returns a NEW session_id (the resumed session
   * is a fresh session that happens to inherit storage state — it isn't the
   * "same" session as the one that was paused).
   *
   * Accepts per-call overrides for ttl, headless, output_dir.
   * The browser engine is locked to the snapshot's value (resuming on a
   * different engine wouldn't honor the storageState anyway).
   */
  async resumeSession(opts: {
    snapshot: SessionSnapshot;
    /** Optional overrides — passed through to open(). browser is locked to the snapshot. */
    headless?: boolean;
    idle_ttl_ms?: number;
    wall_ttl_ms?: number;
    output_dir?: string;
  }): Promise<SessionInfo> {
    const snap = opts.snapshot;
    if (!snap || typeof snap !== "object" || !snap.storage_state || !snap.browser) {
      throw new Error(
        `open_session snapshot: missing required fields (storage_state and browser at least). ` +
          `Pass the snapshot object close_session with save returned, unchanged.`,
      );
    }
    return this.open({
      browser: snap.browser,
      url: snap.url,
      viewport: snap.viewport,
      user_agent: snap.user_agent,
      locale: snap.locale,
      timezone: snap.timezone,
      has_touch: snap.has_touch,
      ...snap.media,
      init_script: snap.init_script,
      storageState: snap.storage_state,
      headless: opts.headless,
      idle_ttl_ms: opts.idle_ttl_ms,
      wall_ttl_ms: opts.wall_ttl_ms,
      output_dir: opts.output_dir,
    });
  }

  async closeAll(reason: string): Promise<void> {
    const all = Array.from(this.sessions.values());
    await Promise.all(
      all.map((s) => this.closeInternal(s, reason).catch(() => null)),
    );
  }

  async addTab(id: string, tab_id?: string, url?: string): Promise<{ tab_id: string; url: string }> {
    const s = this.get(id);
    if (tab_id !== undefined) {
      const owner = this.findTab(tab_id);
      if (owner) {
        throw new Error(
          `Tab id "${tab_id}" is already used by session "${owner.session.id}". Tab ids are unique across sessions; pick another or omit tab_id.`,
        );
      }
    }
    const tid = tab_id ?? this.newTabId();
    // newPage() fires context.on('page') — but that handler would auto-assign
    // a tab id from nextAutoTabId() (potentially a different one than the
    // caller-supplied tab_id). Pre-seed the map with our chosen tid so the
    // context handler sees it already exists and skips re-tracking.
    const page = s.windowPid ? await openBackgroundPage(s.context, s.windowPid) : await s.context.newPage();
    await visibleChromiumReady(page);
    // The context.on('page') handler already registered this page under a
    // freshly-allocated auto tab id. Re-key it under the caller's chosen id.
    let autoTid: string | undefined;
    for (const [k, v] of s.pages.entries()) {
      if (v === page) { autoTid = k; break; }
    }
    if (autoTid && autoTid !== tid) {
      s.pages.delete(autoTid);
      s.pageOrder = s.pageOrder.filter((t) => t !== autoTid);
    }
    s.pages.set(tid, page);
    if (!s.pageOrder.includes(tid)) s.pageOrder.push(tid);
    s.activeTabId = tid;
    this.attachPageLifecycle(s, page, tid);
    this.ownPage(s, page);
    if (s.isAttachCdp) await emulateFocus(page, tid);
    await applyMedia(page, s.media, s.isAttachCdp);
    await this.sizeNewTab(s, tid, page);
    await this.addTabInitScript(s, page);
    if (url) {
      await watchPrompts(s.prompts, page, tid);
      await gotoUntilPrompt(s.prompts, page, url);
    }
    this.touch(id);
    return { tab_id: tid, url: page.url() };
  }

  async switchTab(id: string, tab_id: string): Promise<void> {
    const s = this.get(this.resolve(id, tab_id).session_id);
    s.activeTabId = tab_id;
    const page = s.pages.get(tab_id)!;
    // Windows attach_cdp: tracked tabs keep drawing through keepPageRendering,
    // and bringToFront would take focus from the user (verified live). Only a
    // tab reporting itself hidden still gets selected.
    if (s.windowPid) {
      const visibility = await page.evaluate(() => document.visibilityState).catch(() => "hidden");
      if (visibility === "visible") {
        this.touch(id);
        return;
      }
    }
    try {
      await page.bringToFront();
    } catch {
      // bringToFront is best-effort in headless mode
    }
    // While hidden, give the focus bringToFront took back to the user.
    if (s.windowPid) {
      try {
        setBrowserWindows(s.windowPid, "sweep");
      } catch (e) {
        console.error(`[browser-mcp] tabs switch: could not give focus back after selecting the tab (${(e as Error).message})`);
      }
    }
    this.touch(id);
  }

  /** True when an active session in this or another browser-mcp process uses the browser with this root PID. */
  private browserInUse(windowPid: number): boolean {
    if ([...this.sessions.values()].some((o) => o.windowPid === windowPid)) return true;
    try {
      return otherProcessSessionCount(windowPid) > 0;
    } catch (e) {
      console.error(`[browser-mcp] attach_cdp: could not check whether other sessions use the browser, so its tabs stay open (${(e as Error).message})`);
      return true;
    }
  }

  /**
   * Show the attach_cdp browser window (in front, with focus, e.g. for the user
   * to log in) or hide it again (focus goes back to the user's window). Covers
   * every window of the browser, so sessions sharing it see the same state.
   */
  async setWindow(id: string, state: "show" | "hide"): Promise<WindowResult> {
    const s = this.get(id);
    if (!s.windowPid) {
      throw new Error(
        s.isAttachCdp
          ? "set_window works only on Windows (WSL or native), and only when the browser's process id is known."
          : "set_window works only on attach_cdp sessions; other sessions have no window (headless) or one browser-mcp doesn't control.",
      );
    }
    this.touch(id);
    if (state === "show") {
      // tabs switch leaves Edge's selected tab alone, so select the session's
      // active tab before the user sees the window.
      try {
        await this.getPage(id).bringToFront();
      } catch (e) {
        console.error(`[browser-mcp] set_window: could not select tab "${s.activeTabId}" (${(e as Error).message})`);
      }
    }
    const result = setBrowserWindows(s.windowPid, state);
    if (result.windows === 0) {
      throw new Error(`set_window: no window found for browser process ${s.windowPid}.`);
    }
    return result;
  }

  /**
   * Change the session's media settings and apply them to all its tabs.
   * A tab with a held dialog takes them once the dialog is answered (Chromium
   * and WebKit wait until then, verified live); those tabs are listed.
   */
  async emulateMedia(id: string, changes: MediaSettings): Promise<{ media: MediaSettings; applies_after_dialog: string[] }> {
    const s = this.get(id);
    s.media = { ...s.media, ...setMedia(changes) };
    const afterDialog: string[] = [];
    await Promise.all(
      [...s.pages.entries()].map(async ([tid, p]) => {
        const apply = applyMedia(p, s.media, s.isAttachCdp).catch((e) => {
          if (!p.isClosed()) throw e;
        });
        let stop = () => {};
        const dialog = new Promise<void>((resolve) => {
          if (s.prompts.blockingDialog(tid)) return resolve();
          stop = s.prompts.onOpen((info) => {
            if (info.kind === "dialog" && info.tab_id === tid) resolve();
          });
        });
        try {
          if (await Promise.race([apply.then(() => false), dialog.then(() => true)])) {
            afterDialog.push(tid);
            logMediaFailure(apply, p, tid);
          }
        } finally {
          stop();
        }
      }),
    );
    this.touch(id);
    return { media: s.media, applies_after_dialog: afterDialog };
  }

  async closeTab(id: string | undefined, tab_id: string): Promise<void> {
    const { session_id, page } = this.resolve(id, tab_id);
    const s = this.get(session_id);
    if (s.pages.size <= 1) {
      throw new Error("Can't close the last tab — close the session instead.");
    }
    s.pages.delete(tab_id);
    s.tabViewports.delete(tab_id);
    this.rememberClosedTab(tab_id, s.id, "tab_closed");
    try { await page.close(); } catch { /* ignore */ }
    s.pageOrder = s.pageOrder.filter((t) => t !== tab_id);
    if (s.activeTabId === tab_id) {
      s.activeTabId = s.pageOrder[s.pageOrder.length - 1];
    }
    this.touch(s.id);
  }

  getPage(session_id: string | undefined, tab_id?: string): Page {
    return this.resolve(session_id, tab_id).page;
  }

  getContext(session_id: string): BrowserContext {
    return this.get(session_id).context;
  }

  getDownloads(session_id: string): DownloadTracker {
    return this.get(session_id).downloads;
  }

  getPrompts(session_id: string): PromptTracker {
    return this.get(session_id).prompts;
  }

  /** The prompt tracker and the tab a call targets, or null when the session doesn't exist. */
  promptTarget(session_id: string | undefined, tab_id?: string): { prompts: PromptTracker; tabId: string } | null {
    const s = session_id ? this.sessions.get(session_id) : tab_id ? this.findTab(tab_id)?.session : undefined;
    if (!s || s.closing) return null;
    return { prompts: s.prompts, tabId: tab_id ?? s.activeTabId };
  }

  /**
   * What a watcher process needs to open its own session like this one: the
   * open options without a url or TTLs, and for a Playwright-launched session
   * its cookies and storage, which exist only in this process. Throws for
   * sessions a watcher can't reopen logged in.
   */
  async watchSource(session_id: string): Promise<{ open: OpenSessionOptions; storageState?: object }> {
    const s = this.get(session_id);
    const open = Object.fromEntries(
      Object.entries({ ...s.openFields, ...s.media }).filter(([, v]) => v !== undefined),
    ) as OpenSessionOptions;
    if (open.use_browser_stack) {
      throw new Error("watches watch doesn't work on BrowserStack sessions: the watcher would keep a BrowserStack session open all the time.");
    }
    if (open.attach_cdp === true && !open.user_data_dir) {
      throw new Error(
        "This attach_cdp session uses a temporary profile that's deleted when the session closes, so a watcher couldn't open it logged in. " +
          "Open the session with user_data_dir (a profile folder that stays), log in, and call watches with action \"watch\" on that session.",
      );
    }
    if (s.isAttachCdp) return { open };
    return { open, storageState: await s.context.storageState() };
  }

  /** True when the session runs on a real BrowserStack device (real iOS Safari). */
  isBrowserStackRealDevice(session_id: string): boolean {
    return this.get(session_id).isBrowserStackRealDevice;
  }

  isTracing(session_id: string): boolean {
    return this.get(session_id).tracing;
  }

  setTracing(session_id: string, on: boolean): void {
    this.get(session_id).tracing = on;
  }

  private async reap() {
    const now = Date.now();
    for (const s of this.sessions.values()) {
      // A one-shot browser closes when its call ends.
      if (s.closing || s.oneShot) continue;
      const idleAge = now - s.lastActiveAt;
      const wallAge = now - s.createdAt;
      if (idleAge > s.idleTTLMs) {
        await this.closeInternal(s, "idle_ttl").catch(() => null);
      } else if (wallAge > s.wallTTLMs) {
        await this.closeInternal(s, "wall_ttl").catch(() => null);
      }
    }
    // One live session per profile closes the tabs of dead processes.
    const checked = new Set<string>();
    for (const s of this.sessions.values()) {
      if (s.closing || !s.sidecarDir || checked.has(s.sidecarDir)) continue;
      checked.add(s.sidecarDir);
      await this.closeDeadTabs(s);
    }
  }

  private async closeInternal(s: Session, reason: string): Promise<CloseResult> {
    if (s.closing) {
      return { session_id: s.id, closed_reason: reason, uptime_ms: Date.now() - s.createdAt };
    }
    s.closing = true;
    this.sessions.delete(s.id);
    this.closedSessions.set(s.id, { reason, at: Date.now(), session_id: s.id });
    while (this.closedSessions.size > CLOSED_HISTORY) this.closedSessions.delete(this.closedSessions.keys().next().value!);
    for (const tid of s.pages.keys()) this.rememberClosedTab(tid, s.id, reason);
    if (s.holdsSlot) {
      s.holdsSlot = false;
      releaseBrowserSlot();
    }
    untrackServer(s.server);
    s.context.off("dialog", s.onDialog);
    await s.prompts.dispose();
    await s.downloads.dispose();

    // Capture video paths by closing each page first (that flushes video
    // frames), then the context, then the underlying server.
    const videos: string[] = [];
    if (s.recordVideo) {
      for (const page of s.pages.values()) {
        const vid = page.video();
        try { await page.close(); } catch { /* ignore */ }
        if (vid) {
          try {
            const p = await vid.path();
            if (p) videos.push(p);
          } catch { /* ignore */ }
        }
      }
    }

    if (s.isAttachCdp) {
      // FOOTGUN GUARD: never call browser.close() on attach_cdp sessions —
      // it sends Browser.close to the CDP target, which terminates the
      // attached Edge process. The user's real Edge (in explicit-endpoint
      // mode) or our isolated spawn (in auto_launch mode) must survive the
      // disconnect.
      //
      // Playwright does not expose a public disconnect on Browsers obtained
      // via connectOverCDP; the WebSocket simply tears down when the Browser
      // is GC'd or the process exits. Best we can do here is drop our
      // references and rely on cleanup() (auto_launch only) to kill the
      // procs we own. For explicit-endpoint mode, the user keeps Edge alive
      // and we just leak the WS for the remainder of this process.
      //
      // The browser outlives this session when other sessions use it or the
      // user started it, so close the tabs this session opened. When they're
      // the only tabs left, the browser is about to be killed (last session
      // out), and closing every tab could close the user's browser window.
      // The connection stays open, so drop the file-root route, which also
      // turns the HTTP cache back on in the profile's tabs.
      await s.context.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
      // Tabs that stay open (claimed, or the user's own) would keep the media settings and the page size.
      const openPages = [...s.pages.values()].filter((p) => !p.isClosed());
      if (Object.keys(s.media).length > 0) {
        await Promise.all(openPages.map((p) => p.emulateMedia(STOP_EMULATING_MEDIA).catch(() => {})));
      }
      await Promise.all(openPages.map((p) => clearPageSize(p).catch(() => {})));
      await Promise.all(s.pageInitScripts.map((d) => d.dispose().catch(() => {})));
      const owned = [...s.ownedPages].filter((p) => !p.isClosed());
      if (owned.length > 0 && s.context.pages().some((p) => !s.ownedPages.has(p))) {
        for (const p of owned) {
          try { await p.close(); } catch { /* already closed */ }
        }
      }
      if (s.attachCdp) {
        try { await s.attachCdp.cleanup(); } catch { /* ignore */ }
      } else if (s.windowPid && !this.browserInUse(s.windowPid)) {
        // The user's own browser keeps running, so give its window back.
        try {
          setBrowserWindows(s.windowPid, "unhide");
        } catch (e) {
          console.error(`[browser-mcp] close_session: could not show the browser window again (${(e as Error).message})`);
        }
      }
    } else {
      // Bounded: a browser that stopped answering mustn't hold the call (or a one-shot slot) forever.
      await closeBrowserGracefully(s.browser);
      if (s.server) await closeServerBounded(s.server);
    }
    trimMemoryWhenIdle();

    return {
      session_id: s.id,
      closed_reason: reason,
      videos: s.recordVideo ? videos : undefined,
      uptime_ms: Date.now() - s.createdAt,
    };
  }
}

export const sessionManager = new SessionManager();
