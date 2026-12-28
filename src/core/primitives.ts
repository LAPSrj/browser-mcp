import { z } from "zod";
import type { Page } from "playwright";
import path from "node:path";
import fs from "node:fs/promises";
import { sessionManager, type SessionSnapshot } from "./sessions.js";
import {
  useSchemaField,
  browserStackFields,
  positionSchema,
  pageTargetFields,
  captureAreaFields,
  viewportSchema,
  DEFAULT_VIEWPORT,
} from "../utils/schemas.js";
import { pointerActionFailingFastWhenCovered } from "../utils/locator.js";
import { locate, locateFirst, locateWhenPresent } from "../utils/frames.js";
import { LONG_TEXT, drag, pressKeys, scrollIntoView, scrollPage, selectOption, setChecked, typeText } from "../utils/input.js";
import { diagnosePageErrors } from "../utils/page-diagnostics.js";
import { runActions, formatActionStop, formatAssertions } from "../utils/actions.js";
import { fileRoot } from "../utils/file-root.js";
import { urlDescription, resolveCallUrl as resolveTargetUrl } from "../utils/url.js";
import { withTarget } from "../utils/target.js";
import { json, err, withNotes, type ToolResult } from "../utils/result.js";
import {
  checkName,
  createWatch,
  diffSnapshot,
  emptyState,
  ensureWatcher,
  listWatchNames,
  removeWatch,
  snapshotExpression,
  summarizeWatch,
  watchCommand,
  watchPaths,
  type Snapshot,
  type WatchConfig,
  type WatchSpec,
} from "./watches.js";
import { domQueryTool } from "./dom-query.js";
import { pageMetadataTool } from "./page-metadata.js";
import { screenshotTool } from "./screenshot.js";

// The core tools: the things a person can do in a browser without DevTools,
// plus reading the page and saving it. Every page tool takes the same target
// fields (utils/schemas.ts pageTargetFields): url for a one-shot browser,
// session_id and/or tab_id for an open session.

export interface PrimitiveDef {
  description: string;
  schema: Record<string, unknown>;
  handler: (params: any) => Promise<any>;
}

/** Sent once as the server's MCP instructions instead of in every selector parameter. */
export const SELECTOR_SYNTAX =
  "CSS (`#id`, `nav > a`), Playwright role (`role=button[name=\"Submit\"]`, preferred: survives class and layout changes), " +
  "text (`text=\"Save\"` exact, `text=Save` substring, which break when the page language changes), or `button:has-text(\"Save\")`. " +
  "Avoid build-hashed classes like `.css-1g2hf83`. " +
  "Pierce iframes, cross-origin too, with ` >>> `: `iframe[src*=\"chat\"] >>> #send` (nestable), or by frame URL when CSS " +
  "can't reach the iframe (closed shadow root): `frame-url=challenges.cloudflare.com >>> input`. " +
  "A plain selector that matches nothing on the page is also looked up inside iframes. " +
  "A selector that matches several elements acts on the first, and the result's match_count says how many matched. " +
  "list_interactive_elements returns iframe contents with these prefixes.";

const boolArg = z.preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean());
const selectorField = {
  selector: z.string().describe("Any selector syntax (see the server instructions)"),
};
const timeoutField = {
  timeout: z.number().optional().describe("ms (default 30000)"),
};
const sessionOnlyFields = {
  session_id: z.string().optional().describe("open_session id. Give this or tab_id"),
  tab_id: z.string().optional().describe("A tab of the session; tab ids are unique across sessions, so it works alone"),
};
const mediaEnums = {
  reduced_motion: z.enum(["reduce", "no-preference"]),
  color_scheme: z.enum(["light", "dark"]),
  forced_colors: z.enum(["active", "none"]),
  contrast: z.enum(["more", "no-preference"]),
};
const mediaFeatureNames: Record<keyof typeof mediaEnums, string> = {
  reduced_motion: "prefers-reduced-motion",
  color_scheme: "prefers-color-scheme",
  forced_colors: "forced-colors (Windows high contrast)",
  contrast: "prefers-contrast",
};
/** emulate_media's features; on open_session they're its starting settings. */
function mediaFields(nullable: boolean) {
  return Object.fromEntries(
    Object.entries(mediaEnums).map(([k, e]) => [
      k,
      (nullable ? e.nullable() : e).optional().describe(
        mediaFeatureNames[k as keyof typeof mediaEnums] + (nullable ? "" : ". emulate_media can set it later"),
      ),
    ]),
  );
}
const DOWNLOAD_DIR_FORMS =
  "Linux path (absolute, relative, or ~/...); on WSL also C:\\... or \\\\wsl.localhost\\<distro>\\.... Created if missing.";

/** The session a session-level call targets: session_id, or the session that owns tab_id. */
function sessionOf(p: { session_id?: string; tab_id?: string }, tool: string): string {
  if (!p.session_id && !p.tab_id) throw new Error(`${tool} needs session_id or tab_id.`);
  return sessionManager.resolve(p.session_id, p.tab_id).session_id;
}

/**
 * Fail when a call passes a field the chosen action doesn't take. `allowed`
 * lists each action's own fields; `common` are fields every action takes.
 */
function checkActionFields(
  tool: string,
  action: string,
  p: Record<string, unknown>,
  allowed: Record<string, string[]>,
  common: string[] = [],
): void {
  const own = allowed[action];
  if (!own) throw new Error(`${tool}: unknown action "${action}". Actions: ${Object.keys(allowed).join(", ")}.`);
  const extra = Object.keys(p).filter(
    (k) => k !== "action" && p[k] !== undefined && !own.includes(k) && !common.includes(k),
  );
  if (extra.length > 0) {
    throw new Error(
      `${tool}: ${extra.join(", ")} ${extra.length === 1 ? "doesn't" : "don't"} apply to action "${action}". ` +
        `It takes: ${[...own, ...common].join(", ") || "no other fields"}. Nothing was run.`,
    );
  }
}

/** The element fields of a result: the selector asked for, the one used, and how many matched. */
function elementFields(asked: string, located: { selector: string; match_count: number }) {
  return {
    selector: asked,
    ...(located.selector !== asked ? { resolved_selector: located.selector } : {}),
    match_count: located.match_count,
  };
}

function outputFile(p: { output_path?: string; output_dir?: string }, defaultName: string): string {
  const dir = p.output_dir ?? ".browser";
  if (!p.output_path) return path.join(dir, defaultName);
  return path.isAbsolute(p.output_path) ? p.output_path : path.join(dir, p.output_path);
}

// ---------------------------------------------------------------------------
// One-line description of document.activeElement for press_key, e.g.
// `a#home "Home"` or `button[role=tab] "Pricing"`. Focus inside an iframe
// shows as the iframe element.
// ---------------------------------------------------------------------------
async function describeFocus(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body || el === document.documentElement) return "(page body)";
    const role = el.getAttribute("role");
    // Never report the text in a password field (Enter there submits logins).
    const isPassword = el instanceof HTMLInputElement && el.type === "password";
    const label = (
      el.getAttribute("aria-label") ||
      el.innerText ||
      (isPassword ? "" : (el as HTMLInputElement).value) ||
      el.getAttribute("placeholder") ||
      ""
    ).trim().replace(/\s+/g, " ");
    return (
      el.tagName.toLowerCase() +
      (el.id ? `#${el.id}` : "") +
      (role ? `[role=${role}]` : "") +
      (label ? ` "${label.length > 60 ? `${label.slice(0, 60)}…` : label}"` : "")
    );
  }).catch(() => "(unknown: the page navigated)");
}

// Minimal extension→MIME map for drop uploads. Dropzones usually only read
// file.name/.size, but a correct type avoids accept-filter rejections.
function guessMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
    ".webp": "image/webp", ".svg": "image/svg+xml", ".pdf": "application/pdf",
    ".txt": "text/plain", ".csv": "text/csv", ".json": "application/json",
    ".zip": "application/zip", ".mp4": "video/mp4", ".webm": "video/webm",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  };
  return map[ext] ?? "application/octet-stream";
}

/** BROWSER_MCP_* settings a watcher started from another shell needs to open the same browser. */
function browserMcpEnv(): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (e): e is [string, string] => e[0].startsWith("BROWSER_MCP_") && e[0] !== "BROWSER_MCP_WATCH_DIR" && e[1] !== undefined,
    ),
  );
  // A relative root would resolve against the other shell's folder.
  const root = fileRoot();
  if (root) env.BROWSER_MCP_FILE_ROOT = root;
  return env;
}

const snapshotSchema = z.object({
  storage_state: z.any(),
  url: z.string(),
  viewport: viewportSchema,
  user_agent: z.string().optional(),
  locale: z.string().optional(),
  timezone: z.string().optional(),
  has_touch: z.boolean().optional(),
  media: z.object(mediaFields(true)).optional(),
  init_script: z.string().optional(),
  browser: z.enum(["chromium", "firefox", "webkit"]),
  paused_at: z.string(),
});

const COOKIE_KEYS: Array<[string, string]> = [
  ["http_only", "httpOnly"],
  ["same_site", "sameSite"],
  ["partition_key", "partitionKey"],
  ["has_cross_site_ancestor", "_crHasCrossSiteAncestor"],
];
const cookieToPlaywright = (c: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(c).map(([k, v]) => [COOKIE_KEYS.find(([s]) => s === k)?.[1] ?? k, v]));
const cookieFromPlaywright = (c: object) =>
  Object.fromEntries(Object.entries(c).map(([k, v]) => [COOKIE_KEYS.find(([, pw]) => pw === k)?.[0] ?? k, v]));

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

function buildPrimitives(): Record<string, PrimitiveDef> {
  const target = pageTargetFields({ urlDescription: urlDescription() });
  // A tool whose own work starts after loading the page skips none of the target fields.
  const { wait_for_network_idle: _w, ...navigateTarget } = target;

  const defs: Record<string, PrimitiveDef> = {
    // ---------------- Sessions ----------------
    open_session: {
      description:
        "Open a browser session and return its session_id and its first tab's tab_id, which other tools accept. " +
        "It closes after idle_ttl_ms without a tool call, at wall_ttl_ms, or when the server exits. " +
        "By default it launches Playwright. attach_cdp drives a Chromium-channel browser (edge/chrome) instead, " +
        "with user_data_dir for a real profile, and use_browser_stack runs it on BrowserStack. " +
        "snapshot reopens a session saved by close_session({ save: true }).",
      schema: {
        browser: z.enum(["chromium", "firefox", "webkit"]).optional().describe('Default "chromium"'),
        viewport: viewportSchema.optional().describe(
          `Page size of the session's tabs (default ${DEFAULT_VIEWPORT.width}x${DEFAULT_VIEWPORT.height}). With attach_cdp the default is the browser window's own size (viewport is null in results), and passing one changes only the page size: the window, screen and pixel ratio stay the device's`,
        ),
        url: z.string().optional().describe("Initial URL"),
        user_agent: z.string().optional(),
        locale: z.string().optional().describe("e.g. \"en-US\""),
        timezone: z.string().optional().describe("IANA id, e.g. \"America/New_York\""),
        record_video: boolArg.optional().describe(
          "Record webm to <output_dir>/videos/<session_id>/. Limits wall_ttl_ms to 10 min (default 2 min)",
        ),
        idle_ttl_ms: z.number().optional().describe("Close after this many ms without a tool call (default 300000)"),
        wall_ttl_ms: z.number().optional().describe(
          "Max lifetime in ms (default 1800000). No cap unless recording, so pass e.g. 86400000 for 24h. " +
            "Recording: default 120000, max 600000.",
        ),
        output_dir: z.string().optional(),
        headless: boolArg.optional().describe(
          "false opens a visible window (for human captcha/login; on WSL it shows on the Windows desktop). Default true.",
        ),
        // attach_cdp accepts boolean OR endpoint URL string. Some MCP clients
        // string-coerce booleans (true → "true") on the wire.
        attach_cdp: z.preprocess(
          (v) => (v === "true" ? true : v === "false" ? false : v),
          z.union([
            z.boolean(),
            z.string().regex(/^https?:\/\//i, "attach_cdp string must be an http(s) endpoint URL like http://localhost:9222"),
          ]),
        ).optional().describe(
          "true: auto-launch an isolated Chromium-channel browser (BROWSER_MCP_PRODUCT: edge/chrome/brave/vivaldi/opera; " +
            "default edge on Windows/WSL, chrome elsewhere). Or an http endpoint (\"http://localhost:9222\") to attach " +
            "to a browser you run. Chromium only, no video.",
        ),
        auto_launch: boolArg.optional().describe(
          "Override the configured auto_launch for attach_cdp:true (true spawns a fresh browser). Ignored with an endpoint URL.",
        ),
        executable_path: z.string().optional().describe(
          "Override the configured browser path for attach_cdp auto-launch (Windows path on WSL)",
        ),
        user_data_dir: z.string().optional().describe(
          "Profile dir for attach_cdp auto-launch (Windows path on WSL). Default: a temp profile per session.",
        ),
        restore_previous_tabs: boolArg.optional().describe(
          "attach_cdp only. Default false closes tabs the profile restores from its last run, leaving one page. true keeps them. " +
            "A browser other active sessions use keeps every tab; the session gets a new one.",
        ),
        human_behavior: boolArg.optional().describe(
          "Act like a person, for sites that check for bots (e.g. Cloudflare): the mouse moves along varied curves to a random point in the element, " +
            "clicks are held 50-150 ms, scrolling uses the mouse wheel, type_text clicks into the field and types key by key " +
            `(text over ${LONG_TEXT} chars is pasted with Ctrl+V), and select_option opens the dropdown and picks with the arrow keys. ` +
            "It's slower, at about 0.3-0.5 s per click and 5 s per 50 typed chars. Default true with attach_cdp, false otherwise.",
        ),
        ignore_https_errors: boolArg.optional().describe(
          "Accept invalid TLS certs, e.g. self-signed local dev (default false; otherwise the page shows a browser error)",
        ),
        init_script: z.string().optional().describe(
          "JavaScript run in every page and frame of the session before the page's own scripts, e.g. to wrap addEventListener " +
            "and log what the page registers. Read what it records with evaluate_script. With attach_cdp it runs only in this " +
            "session's tabs, and a popup or claimed tab gets it from its next navigation.",
        ),
        ...mediaFields(false),
        download_dir: z.string().optional().describe(
          "Downloads folder. " + DOWNLOAD_DIR_FORMS +
            " Default: the browser's own Downloads setting for attach_cdp, <output_dir>/downloads otherwise.",
        ),
        use_browser_stack: boolArg.optional().describe(
          "Run on BrowserStack. Not with attach_cdp, no video. BrowserStack closes the session after 5 min " +
            "without a tool call. Needs BROWSERSTACK_USERNAME and BROWSERSTACK_ACCESS_KEY.",
        ),
        ...browserStackFields,
        snapshot: snapshotSchema.optional().describe(
          "close_session({ save: true })'s snapshot, unchanged. Opens a NEW session with its cookies and storage at its URL; " +
            "fields you also pass override the snapshot's, except browser, which must match. Not with attach_cdp",
        ),
        ...useSchemaField,
      },
      handler: async (p) => {
        const { snapshot, ...opts } = p as { snapshot?: SessionSnapshot } & Record<string, any>;
        if (!snapshot) return json(await sessionManager.open(opts));
        if (opts.attach_cdp) return err("snapshot can't be combined with attach_cdp: an attached browser keeps its state in its own profile.");
        if (opts.browser && opts.browser !== snapshot.browser) {
          return err(`The snapshot is from ${snapshot.browser}, so it can't open in ${opts.browser}. Leave out browser.`);
        }
        const defined = Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined));
        return json(
          await sessionManager.open({
            browser: snapshot.browser,
            url: snapshot.url,
            viewport: snapshot.viewport,
            user_agent: snapshot.user_agent,
            locale: snapshot.locale,
            timezone: snapshot.timezone,
            has_touch: snapshot.has_touch,
            ...snapshot.media,
            init_script: snapshot.init_script,
            storageState: snapshot.storage_state,
            ...defined,
          }),
        );
      },
    },

    close_session: {
      description:
        "Close a session and return any video paths. save: true first saves its cookies, localStorage, sessionStorage and active-tab URL " +
        "as a snapshot that open_session({ snapshot }) reopens later (e.g. after a person solves a captcha); not for attach_cdp. " +
        "kill_browser: true also kills an attach_cdp browser's process tree, to recover from a stuck browser. " +
        "On a shared attach_cdp browser, a plain close leaves the browser up until the last attached server closes.",
      schema: {
        session_id: z.string(),
        save: boolArg.optional().describe(
          "Return a snapshot before closing (default false). It doesn't keep in-page JS state, the scroll position, unsaved form input or other tabs",
        ),
        kill_browser: boolArg.optional().describe(
          "attach_cdp only: kill the browser too (default false). Refuses while other browser-mcp servers are attached unless force",
        ),
        force: boolArg.optional().describe("With kill_browser: kill even with other servers attached; their sessions disconnect on their next call"),
      },
      handler: async (p) => {
        if (p.save && p.kill_browser) return err("save and kill_browser can't be combined: a snapshot needs a launched browser, and kill_browser is for attach_cdp.");
        if (p.force && !p.kill_browser) return err("force applies only with kill_browser.");
        if (p.save) return json(await sessionManager.pauseSession(p.session_id));
        if (p.kill_browser) return json(await sessionManager.closeBrowser(p.session_id, p.force));
        return json(await sessionManager.close(p.session_id));
      },
    },

    list_sessions: {
      description:
        "List open sessions with their tabs (url, page size), TTLs and next expiry. With session_id, return that session alone plus, for attach_cdp, " +
        "the shared browser's state without changing it (ports, root pid, attached sessions, how this server attached, own and orphan tab counts, peer count).",
      schema: {
        session_id: z.string().optional(),
      },
      handler: async (p) => {
        if (!p.session_id) return json(sessionManager.list());
        const info = sessionManager.describe(p.session_id);
        const status = await sessionManager.browserStatus(p.session_id);
        const { session_id: _s, ...shared } = status;
        return json({ ...info, shared_browser: status.is_attach_cdp ? shared : null });
      },
    },

    set_window: {
      description:
        "Show or hide an attach_cdp browser's window (Windows). It starts hidden (no taskbar button, not in Alt+Tab) and " +
        "every tool works while hidden. show brings it to the front with focus, on the session's active tab, e.g. for the user to log in, solve " +
        "MFA or a captcha, or answer a prompt. Hide it again when they're done. Affects every session on that browser.",
      schema: {
        session_id: z.string(),
        state: z.enum(["show", "hide"]),
      },
      handler: async (p) => {
        const r = await sessionManager.setWindow(p.session_id, p.state);
        return json({ state: p.state, windows: r.windows, browser_has_focus: r.focused });
      },
    },

    emulate_media: {
      description:
        "Set the user preferences a session's tabs report to CSS media queries and matchMedia: reduced motion, color scheme, " +
        "forced colors and contrast. Applies to every tab of the session, including tabs opened later, until the session closes. " +
        "open_session takes the same options. An omitted feature keeps its setting. null goes back to the default: light, " +
        "no-preference and none, or with attach_cdp the browser's own setting. CSS updates at once, but scripts that read " +
        "matchMedia only while loading need a reload. A popup gets the settings right after it opens. A tab with a dialog waiting gets " +
        "them once it's answered (listed in applies_after_dialog). Returns the session's settings.",
      schema: {
        session_id: z.string(),
        ...mediaFields(true),
      },
      handler: async (p) => {
        const { session_id, ...changes } = p;
        const { media, applies_after_dialog } = await sessionManager.emulateMedia(session_id, changes);
        return json({ session_id, media, ...(applies_after_dialog.length > 0 ? { applies_after_dialog } : {}) });
      },
    },

    // ---------------- Navigation ----------------
    navigate: {
      description:
        "Go to url, or back, forward or reload with history, and return the url, status and title. If the page can't load " +
        "(TLS, DNS, refused, HTTP 5xx), the result says why. Without session_id or tab_id it loads url in a one-shot browser.",
      schema: {
        ...navigateTarget,
        url: z.string().optional().describe(`${urlDescription()} to go to. Exclusive with history`),
        history: z.enum(["back", "forward", "reload"]).optional().describe("Go back, forward or reload in the tab's history; needs session_id or tab_id"),
        wait_until: z.enum(["load", "domcontentloaded", "networkidle", "commit"]).optional().describe('Default "load"'),
        timeout: z.number().optional().describe("ms (default 30000)"),
      },
      handler: async (p) => {
        if (p.history && p.url) return err("Pass url or history, not both.");
        if (!p.history && !p.url) return err("navigate needs url, or history with session_id or tab_id.");
        if (p.history && !p.session_id && !p.tab_id) return err("history needs session_id or tab_id: a one-shot browser has no history.");
        return withTarget(p, { tool: "navigate", skip_navigation: true, skip_actions: true }, async (t) => {
          const page = t.page;
          const before = page.url();
          let status: number | null = null;
          let gotoError: string | undefined;
          const waitUntil = p.wait_until ?? "load";
          try {
            const resp =
              p.history === "back"
                ? await page.goBack({ waitUntil, timeout: p.timeout })
                : p.history === "forward"
                  ? await page.goForward({ waitUntil, timeout: p.timeout })
                  : p.history === "reload"
                    ? await page.reload({ waitUntil, timeout: p.timeout })
                    : await page.goto(t.navigation?.url ?? resolveTargetUrl(p.url), { waitUntil, timeout: p.timeout ?? 30000 });
            status = resp?.status() ?? null;
          } catch (error) {
            gotoError = (error as Error).message;
          }
          const diagnostic = await diagnosePageErrors(page, status, gotoError);
          const result: Record<string, unknown> = {
            url: page.url(),
            ...(t.one_shot ? {} : { from: before, session_id: t.session_id, tab_id: t.tab_id }),
            status,
            title: await page.title().catch(() => ""),
          };
          if (diagnostic) {
            result.error = diagnostic.message;
            if (diagnostic.errorCode) result.error_code = diagnostic.errorCode;
          } else if (gotoError) {
            result.error = gotoError;
          }
          if (diagnostic?.type === "browser-error") return err(JSON.stringify(result, null, 2));
          const notes: string[] = [];
          if (p.actions?.length) {
            const { stoppedAt, assertions } = await runActions(page, p.actions);
            if (stoppedAt) notes.push(formatActionStop(stoppedAt));
            const a = formatAssertions(assertions);
            if (a) notes.push(a);
          }
          if (p.delay > 0) await page.waitForTimeout(p.delay);
          return withNotes(json(result), notes);
        });
      },
    },

    // ---------------- Interaction ----------------
    click: {
      description:
        "Click an element. Returns its tag, role, href, and form action, plus any navigation (new URL, title, page error) " +
        "or a note for a disabled element. Fails after 5 s, naming the covering element, if another element stays on top of it.",
      schema: {
        ...selectorField,
        button: z.enum(["left", "right", "middle"]).optional().describe('Default "left"'),
        click_count: z.number().optional().describe("Default 1; 2 = double-click"),
        force: boolArg.optional().describe(
          "Skip actionability checks (visible, enabled, stable). Doesn't prove a real user can reach it; use hit_test for that.",
        ),
        position: positionSchema,
        hold_ms: z.number().min(0).max(30000).optional().describe(
          "Hold the button down this long, e.g. for a press-and-hold check. With human_behavior the hold varies by up to 500 ms " +
            "either way (at least 50 ms). Default: no hold, or 50-150 ms with human_behavior.",
        ),
        ...timeoutField,
        ...target,
      },
      handler: async (p) =>
        withTarget(p, { tool: "click", changes_page: true }, async ({ page }) => {
          const found = await locateFirst(page, p.selector, p.timeout ?? 30000);
          const elementInfo = await found.locator.evaluate((el) => {
            const he = el as HTMLElement;
            const tag = el.tagName.toLowerCase();
            const result: Record<string, unknown> = { tag };
            if (he.hasAttribute("disabled") || he.getAttribute("aria-disabled") === "true") result.disabled = true;
            const type = el.getAttribute("type");
            if (type) result.type = type;
            const role = el.getAttribute("role");
            if (role) result.role = role;
            const anchor = el.tagName === "A" ? (el as HTMLAnchorElement) : (el.closest("a") as HTMLAnchorElement | null);
            if (anchor?.href) result.href = anchor.href;
            const form = el.closest("form") as HTMLFormElement | null;
            const isSubmit = (tag === "button" && (type ?? "submit") === "submit") || (tag === "input" && type === "submit");
            if (isSubmit && form) {
              result.form_action = form.action;
              result.form_method = (form.method || "GET").toUpperCase();
            }
            return result;
          }).catch(() => null);

          const urlBefore = page.url();
          await pointerActionFailingFastWhenCovered(found.locator, "click", found.selector, {
            button: p.button,
            clickCount: p.click_count,
            delay: p.hold_ms,
            force: p.force,
            position: p.position,
            timeout: p.timeout,
          });
          const urlAfter = page.url();

          const result: Record<string, unknown> = { ...elementFields(p.selector, found) };
          if (elementInfo) result.element = elementInfo;
          const notes: string[] = [];
          if (found.selector !== p.selector) notes.push(`${p.selector} was found inside an iframe. Use resolved_selector for this element from now on.`);
          if (p.force) {
            result.force_used = true;
            if (elementInfo?.disabled) {
              notes.push("force:true clicked a disabled element, which a real user can't interact with. Use hit_test to check reachability.");
            }
          }
          if (urlAfter !== urlBefore) {
            result.navigated_to = { url: urlAfter, title: await page.title().catch(() => "") };
            const diagnostic = await diagnosePageErrors(page, null);
            if (diagnostic) result.page_error = diagnostic.message;
          } else {
            result.page_url = urlAfter;
          }
          return withNotes(json(result), notes);
        }),
    },

    type_text: {
      description: "Fill a text input or textarea.",
      schema: {
        ...selectorField,
        text: z.string(),
        clear: boolArg.optional().describe("Replace the value (default true); false types key by key without clearing"),
        press_enter: boolArg.optional().describe("Default false"),
        ...timeoutField,
        ...target,
      },
      handler: async (p) =>
        withTarget(p, { tool: "type_text", changes_page: true }, async ({ page }) => {
          const found = await locateFirst(page, p.selector, p.timeout ?? 30000);
          await typeText(found.locator, found.selector, p.text, { clear: p.clear, pressEnter: p.press_enter, timeout: p.timeout });
          return json({ ...elementFields(p.selector, found), typed_chars: p.text.length });
        }),
    },

    press_key: {
      description:
        "Press a key or combo, or a sequence of them, on the focused element (or on selector first if given). " +
        "Returns the focused element after each key, so checking keyboard navigation takes one call.",
      schema: {
        key: z.string().optional().describe("e.g. \"Enter\", \"Escape\", \"Control+A\", \"Shift+Tab\", \"ArrowDown\". This or keys"),
        keys: z.array(z.string()).optional().describe("Keys pressed in order, e.g. [\"Tab\",\"Tab\",\"Enter\"]. This or key"),
        selector: z.string().optional().describe("Focus this element and press the first key on it; the rest go to whatever has focus then"),
        ...timeoutField,
        ...target,
      },
      handler: async (p) => {
        if ((p.key === undefined) === (p.keys === undefined)) return err("press_key needs exactly one of key or keys.");
        const keys: string[] = p.keys ?? [p.key];
        if (keys.length === 0) return err("keys is empty.");
        return withTarget(p, { tool: "press_key", changes_page: true }, async ({ page }) => {
          const pressed: Array<{ key: string; focus: string }> = [];
          const found = p.selector ? await locateFirst(page, p.selector, p.timeout ?? 30000) : undefined;
          await pressKeys(
            page,
            keys,
            async (key) => { pressed.push({ key, focus: await describeFocus(page) }); },
            found ? { locator: found.locator, selector: found.selector, timeout: p.timeout } : undefined,
          );
          return json({ ...(found ? elementFields(p.selector, found) : {}), pressed });
        });
      },
    },

    hover: {
      description: "Hover over an element.",
      schema: {
        ...selectorField,
        force: boolArg.optional().describe("Skip actionability checks"),
        position: positionSchema,
        ...timeoutField,
        ...target,
      },
      handler: async (p) =>
        withTarget(p, { tool: "hover", changes_page: true }, async ({ page }) => {
          const found = await locateFirst(page, p.selector, p.timeout ?? 30000);
          await pointerActionFailingFastWhenCovered(found.locator, "hover", found.selector, {
            force: p.force,
            position: p.position,
            timeout: p.timeout,
          });
          return json({ ...elementFields(p.selector, found), hovered: true });
        }),
    },

    scroll: {
      description: "Scroll the page: an element into view, to the top or bottom, or by x/y px. Returns the scroll position after.",
      schema: {
        selector: z.string().optional().describe("Scroll this element into view"),
        to: z.enum(["top", "bottom"]).optional(),
        x: z.number().optional().describe("Horizontal delta, px"),
        y: z.number().optional().describe("Vertical delta, px"),
        ...timeoutField,
        ...target,
      },
      handler: async (p) => {
        const modes = [p.selector !== undefined, p.to !== undefined, p.x !== undefined || p.y !== undefined].filter(Boolean).length;
        if (modes !== 1) return err("scroll needs exactly one of selector, to, or x/y.");
        return withTarget(p, { tool: "scroll", changes_page: true }, async ({ page }) => {
          let fields: Record<string, unknown> = {};
          if (p.selector) {
            const found = await locateFirst(page, p.selector, p.timeout ?? 30000);
            await scrollIntoView(found.locator, p.timeout);
            fields = elementFields(p.selector, found);
          } else {
            const moved = await scrollPage(page, { top: p.to === "top", bottom: p.to === "bottom", dx: p.x, dy: p.y });
            if (!p.to) fields = { moved_x: moved.x, moved_y: moved.y };
          }
          const pos = await page.evaluate(() => ({ scroll_x: scrollX, scroll_y: scrollY }));
          return json({ ...fields, ...pos });
        });
      },
    },

    drag: {
      description:
        "Drag an element onto another element, onto a point inside one (to_position), or by a px offset (by), e.g. a slider " +
        "handle or a slider puzzle piece. Give to_selector or by. With human_behavior the pointer shifts a little while gripping, " +
        "wobbles and sometimes hesitates along the way, and settles before releasing; a drag along one axis stays close to the line.",
      schema: {
        from_selector: z.string(),
        to_selector: z.string().optional().describe("Element to drop on"),
        to_position: z.object({ x: z.number(), y: z.number() }).optional().describe(
          "Drop at this px offset from to_selector's top-left instead of near its middle",
        ),
        by: z.object({ x: z.number(), y: z.number() }).optional().describe(
          "Drop this many px from where the drag grabs from_selector, e.g. {x: 137, y: 0} to slide a handle right",
        ),
        ...timeoutField,
        ...target,
      },
      handler: async (p) => {
        if (!p.to_selector === !p.by) return err("Give to_selector or by, not both.");
        if (p.to_position && !p.to_selector) return err("to_position needs to_selector.");
        return withTarget(p, { tool: "drag", changes_page: true }, async ({ page }) => {
          const from = await locateFirst(page, p.from_selector, p.timeout ?? 30000);
          const fromFields = elementFields(p.from_selector, from);
          if (p.by) {
            await drag(from.locator, { by: p.by }, p.timeout);
            return json({ from: fromFields, by: p.by });
          }
          const to = await locateFirst(page, p.to_selector, p.timeout ?? 30000);
          await drag(from.locator, { to: to.locator, position: p.to_position }, p.timeout);
          return json({ from: fromFields, to: elementFields(p.to_selector, to), ...(p.to_position ? { to_position: p.to_position } : {}) });
        });
      },
    },

    select_option: {
      description: "Select an option in a <select> dropdown by value, label, or index.",
      schema: {
        ...selectorField,
        value: z.string().optional().describe("Option value attribute"),
        label: z.string().optional().describe("Visible label"),
        index: z.number().optional().describe("0-based"),
        ...timeoutField,
        ...target,
      },
      handler: async (p) =>
        withTarget(p, { tool: "select_option", changes_page: true }, async ({ page }) => {
          const opts: Record<string, unknown> = {};
          if (p.value !== undefined) opts.value = p.value;
          if (p.label !== undefined) opts.label = p.label;
          if (p.index !== undefined) opts.index = p.index;
          const found = await locateFirst(page, p.selector, p.timeout ?? 30000);
          const picked = await selectOption(found.locator, found.selector, opts as any, p.timeout);
          return json({ ...elementFields(p.selector, found), selected: picked });
        }),
    },

    check: {
      description: "Check or uncheck a checkbox, or check a radio button. Does nothing when it's already in that state.",
      schema: {
        ...selectorField,
        checked: boolArg.optional().describe("false unchecks (default true)"),
        ...timeoutField,
        ...target,
      },
      handler: async (p) =>
        withTarget(p, { tool: "check", changes_page: true }, async ({ page }) => {
          const found = await locateFirst(page, p.selector, p.timeout ?? 30000);
          const checked = p.checked !== false;
          await setChecked(found.locator, found.selector, checked, p.timeout);
          return json({ ...elementFields(p.selector, found), checked });
        }),
    },

    upload_file: {
      description:
        "Upload files. via \"input\" (default) sets them on an <input type=file> without a click or file chooser, and works on real iOS devices. " +
        "via \"click\" clicks the element (an Upload button or label) and sets the files on the native file chooser it opens, for hidden or " +
        "synthetic inputs (e.g. plupload) and sites that need a user click; desktop browsers only. " +
        "via \"drop\" dispatches dragenter/dragover/drop with the files on a dropzone (dropzone.js, react-dropzone); desktop browsers only.",
      schema: {
        selector: z.string().describe('The file input (via "input"), the element that opens the chooser ("click"), or the dropzone ("drop")'),
        paths: z.array(z.string()).describe("Absolute file paths"),
        via: z.enum(["input", "click", "drop"]).optional().describe('Default "input"'),
        ...timeoutField,
        ...target,
      },
      handler: async (p) => {
        const via = p.via ?? "input";
        return withTarget(p, { tool: "upload_file", changes_page: true }, async (t) => {
          const page = t.page;
          const timeout = p.timeout ?? 30000;
          const found = await locateFirst(page, p.selector, timeout);
          const base = { ...elementFields(p.selector, found), via, files: p.paths.length };
          if (via === "input") {
            await found.locator.setInputFiles(p.paths, { timeout });
            return json(base);
          }
          if (via === "click") {
            // Real iOS Safari never surfaces a file-chooser event to automation
            // (the picker is native OS UI), so this would time out.
            if (sessionManager.isBrowserStackRealDevice(t.session_id)) {
              return err(
                'via "click" can\'t open a file chooser on a real BrowserStack device: real iOS Safari gives automation no file-chooser event. ' +
                  'Use via "input" to set the files, hit_test to check the control is tappable, or tap it by hand in BrowserStack Live.',
              );
            }
            // Arm the chooser listener and click together, so the chooser can't open first.
            const [chooser] = await Promise.all([
              page.waitForEvent("filechooser", { timeout }),
              pointerActionFailingFastWhenCovered(found.locator, "click", found.selector, { timeout }),
            ]);
            await chooser.setFiles(p.paths, { timeout });
            return json({ ...base, chooser_accepts_multiple: chooser.isMultiple() });
          }
          // Read files host-side and rebuild them as File objects in the page.
          const files = await Promise.all(
            (p.paths as string[]).map(async (pth) => ({
              name: path.basename(pth),
              mime: guessMimeType(pth),
              b64: (await fs.readFile(pth)).toString("base64"),
            })),
          );
          await found.locator.evaluate(
            (el: Element, payload: Array<{ name: string; mime: string; b64: string }>) => {
              const dt = new DataTransfer();
              for (const f of payload) {
                const bin = atob(f.b64);
                const arr = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
                dt.items.add(new File([arr], f.name, { type: f.mime }));
              }
              const opts = { bubbles: true, cancelable: true, composed: true, dataTransfer: dt } as DragEventInit;
              el.dispatchEvent(new DragEvent("dragenter", opts));
              el.dispatchEvent(new DragEvent("dragover", opts));
              el.dispatchEvent(new DragEvent("drop", opts));
            },
            files,
            { timeout },
          );
          return json(base);
        });
      },
    },

    // ---------------- Waits ----------------
    wait: {
      description:
        "Wait for one thing: ms to pass, selector to reach a state, the tab's URL to match url_pattern, or a load_state. " +
        "With only ms it needs no page.",
      schema: {
        ms: z.number().optional().describe("Sleep this long"),
        selector: z.string().optional().describe("Wait for this element to reach state"),
        state: z.enum(["attached", "detached", "visible", "hidden"]).optional().describe('With selector (default "visible")'),
        url_pattern: z.string().optional().describe("Wait until the tab's URL matches: substring or /regex/flags"),
        load_state: z.enum(["load", "domcontentloaded", "networkidle"]).optional().describe("Wait for this page lifecycle event"),
        ...timeoutField,
        ...target,
      },
      handler: async (p) => {
        const kinds = ["ms", "selector", "url_pattern", "load_state"].filter((k) => p[k] !== undefined);
        if (kinds.length !== 1) return err(`wait needs exactly one of ms, selector, url_pattern or load_state${kinds.length ? ` (got ${kinds.join(", ")})` : ""}.`);
        if (p.state !== undefined && p.selector === undefined) return err("state applies only with selector.");
        const hasTarget = p.url !== undefined || p.session_id !== undefined || p.tab_id !== undefined;
        if (p.ms !== undefined && !hasTarget) {
          await new Promise((r) => setTimeout(r, p.ms));
          return json({ waited_ms: p.ms });
        }
        return withTarget(p, { tool: "wait" }, async ({ page }) => {
          if (p.ms !== undefined) {
            await page.waitForTimeout(p.ms);
            return json({ waited_ms: p.ms });
          }
          const total = p.timeout ?? 30000;
          if (p.selector !== undefined) {
            // For appearing states, keep checking the iframes too while waiting.
            const appearing = p.state === undefined || p.state === "visible" || p.state === "attached";
            const start = Date.now();
            const found = appearing ? await locateWhenPresent(page, p.selector, total) : await locate(page, p.selector);
            await found.locator.first().waitFor({ state: p.state, timeout: Math.max(1, total - (Date.now() - start)) });
            const match_count = await found.locator.count().catch(() => 0);
            return json({
              selector: p.selector,
              ...(found.selector !== p.selector ? { resolved_selector: found.selector } : {}),
              state: p.state ?? "visible",
              match_count,
            });
          }
          if (p.url_pattern !== undefined) {
            const m = (p.url_pattern as string).match(/^\/(.*)\/([gimsuy]*)$/);
            await page.waitForURL(m ? new RegExp(m[1], m[2]) : (u: URL) => u.href.includes(p.url_pattern), { timeout: total });
            return json({ url_pattern: p.url_pattern, url: page.url() });
          }
          await page.waitForLoadState(p.load_state, { timeout: total });
          return json({ load_state: p.load_state, url: page.url() });
        });
      },
    },

    // ---------------- Reads ----------------
    dom_query: {
      description:
        "Read many elements in one call (rect, text, html, attributes, computed styles, ...), one query per selector, with any selector syntax. " +
        "A selector with no match returns found:false, and a bad selector adds error without failing the other queries. " +
        'Use { selector: "body", fields: ["text"] } for the page text and { selector: "html", fields: ["html"] } for the whole document.',
      schema: {
        queries: z.array(
          z.object({
            id: z.string().optional().describe("Echoed in the result (default: array index)"),
            selector: z.string().describe("Any selector syntax"),
            pseudo_element: z.enum(["before", "after"]).optional().describe(
              "Read the ::before/::after pseudo-element: rect, html, visible, attributes are skipped; text reads its `content`",
            ),
            match: z.enum(["first", "all"]).optional().describe('"first" (default) fills `element`; "all" fills `elements` (max 50, then truncated:true)'),
            fields: z.array(z.enum(["rect", "tag", "id", "classes", "text", "html", "role", "visible", "attributes", "computed"])).optional().describe(
              'Default ["rect","tag"]. rect is in page px (from the top-left of the page, iframes included); text = trimmed innerText, html = outerHTML, role = computed ARIA role',
            ),
            computed: z.array(z.string()).optional().describe(
              'CSS properties, or presets "box" (size, padding, margin, border widths), "text" (font-*, line-height, letter-spacing, color, ...), "flex" (display, flex-*, alignment, gaps)',
            ),
            attributes: z.array(z.string()).optional().describe("Missing ones report null"),
            require_visible: boolArg.optional().describe("Default true: hidden elements (display:none, visibility:hidden, opacity:0) don't count as found"),
          }),
        ).describe("Must not be empty"),
        max_chars: z.number().int().min(0).optional().describe("Cut each text and html value to this many characters (default: no limit)"),
        profile: z.enum(["walker"]).optional().describe('"walker" sets the default fields to ["rect","tag","id","classes","text"]. Fields set in a query override it.'),
        ...target,
      },
      handler: async (p) => domQueryTool(p),
    },

    page_metadata: {
      description:
        "Return the page's url, title, description, Open Graph and other meta tags, favicon, language and charset. " +
        'json_ld: true also parses every JSON-LD (<script type="application/ld+json">) block: parsed JSON, schema.org @types, and issue flags ' +
        "(json-parse-failed, whitespace-run, escape-chars-in-string, faq-question-in-answer, faq-empty-answer).",
      schema: {
        json_ld: boolArg.optional().describe("Also return the JSON-LD blocks (default false)"),
        summary_only: boolArg.optional().describe("With json_ld, leave out the parsed bodies and raw previews (default false)"),
        ...target,
      },
      handler: async (p) => {
        if (p.summary_only && !p.json_ld) return err("summary_only applies only with json_ld.");
        return pageMetadataTool(p);
      },
    },

    // ---------------- Tabs ----------------
    tabs: {
      description:
        "Work with a session's tabs. open: a new tab (optionally at url, with your own tab_id), made active. " +
        "switch: make tab_id the session's active tab for calls that pass only session_id. list: the session's tabs (url, page size, active); " +
        "include_other_agents also lists pages in a shared attach_cdp browser this server doesn't own, as orphans. " +
        "close: close tab_id (not the last one; close the session instead). claim: take over an unowned tab in the shared browser " +
        "(a rel=\"noopener\" popup, or a tab open before attach) whose URL matches url_pattern.",
      schema: {
        action: z.enum(["open", "switch", "list", "close", "claim"]),
        session_id: z.string().optional().describe("Needed for open and claim; the others also take tab_id alone"),
        tab_id: z.string().optional().describe("open: your own id for the new tab, unique across sessions (default tab<n>). switch, close: the tab. list: any tab of the session"),
        url: z.string().optional().describe("open: load this URL in the new tab"),
        url_pattern: z.string().optional().describe("claim: substring, or `/regex/flags` (e.g. `/checkout-[0-9]+/i`)"),
        target_index: z.number().optional().describe("claim: pick the Nth match, 0-based (default 0)"),
        include_other_agents: boolArg.optional().describe("list: also list unowned pages of a shared browser as orphans (default false)"),
      },
      handler: async (p) => {
        checkActionFields("tabs", p.action, p, {
          open: ["session_id", "tab_id", "url"],
          switch: ["session_id", "tab_id"],
          list: ["session_id", "tab_id", "include_other_agents"],
          close: ["session_id", "tab_id"],
          claim: ["session_id", "url_pattern", "target_index"],
        });
        switch (p.action) {
          case "open": {
            if (!p.session_id) return err("tabs open needs session_id.");
            const url = p.url === undefined ? undefined : resolveTargetUrl(p.url);
            return json(await sessionManager.addTab(p.session_id, p.tab_id, url));
          }
          case "switch": {
            if (!p.tab_id) return err("tabs switch needs tab_id.");
            await sessionManager.switchTab(p.session_id, p.tab_id);
            return json({ session_id: sessionOf(p, "tabs"), active_tab_id: p.tab_id });
          }
          case "close": {
            if (!p.tab_id) return err("tabs close needs tab_id.");
            const sid = sessionOf(p, "tabs");
            await sessionManager.closeTab(sid, p.tab_id);
            return json({ session_id: sid, closed_tab_id: p.tab_id, active_tab_id: sessionManager.describe(sid).active_tab_id });
          }
          case "claim": {
            if (!p.session_id || !p.url_pattern) return err("tabs claim needs session_id and url_pattern.");
            return json(await sessionManager.claimTab({ session_id: p.session_id, url_pattern: p.url_pattern, target_index: p.target_index }));
          }
          default: {
            const sid = sessionOf(p, "tabs");
            const info = sessionManager.describe(sid);
            const own = info.tabs.map((t) => ({ ...t, owner: "self" as const }));
            if (!p.include_other_agents) return json({ session_id: sid, active_tab_id: info.active_tab_id, tabs: own });
            const session = sessionManager.get(sid);
            const ours = new Set<unknown>();
            for (const sx of sessionManager.list()) {
              const live = sessionManager.get(sx.session_id);
              if (live.context === session.context) for (const pg of live.pages.values()) ours.add(pg);
            }
            const orphans = session.context
              .pages()
              .filter((pg) => !ours.has(pg))
              .map((pg) => ({ tab_id: null as string | null, url: pg.url(), active: false, owner: "orphan" as const }));
            return json({ session_id: sid, active_tab_id: info.active_tab_id, tabs: [...own, ...orphans] });
          }
        }
      },
    },

    // ---------------- Cookies and storage ----------------
    cookies: {
      description: "Get, set or clear a session's cookies. Cookies use Playwright's shape with snake_case keys (http_only, same_site).",
      schema: {
        action: z.enum(["get", "set", "clear"]),
        ...sessionOnlyFields,
        url: z.string().optional().describe("get: only cookies sent to this URL"),
        cookies: z.array(z.object({
          name: z.string(),
          value: z.string(),
          url: z.string().optional(),
          domain: z.string().optional(),
          path: z.string().optional(),
          expires: z.number().optional(),
          http_only: z.boolean().optional(),
          secure: z.boolean().optional(),
          same_site: z.enum(["Strict", "Lax", "None"]).optional(),
          partition_key: z.string().optional().describe("Partitioned (CHIPS) cookie: the top-level site it's stored under. Pass it as get returned it to change that cookie"),
          has_cross_site_ancestor: z.boolean().optional().describe("Part of a partitioned cookie's key in Chromium. Default true"),
        })).optional().describe("set: cookies to add"),
      },
      handler: async (p) => {
        checkActionFields("cookies", p.action, p, { get: ["url"], set: ["cookies"], clear: [] }, ["session_id", "tab_id"]);
        const sid = sessionOf(p, "cookies");
        sessionManager.touch(sid);
        const ctx = sessionManager.get(sid).context;
        if (p.action === "get") {
          const list = p.url ? await ctx.cookies(resolveTargetUrl(p.url)) : await ctx.cookies();
          return json(list.map(cookieFromPlaywright));
        }
        if (p.action === "set") {
          if (!p.cookies?.length) return err("cookies set needs cookies.");
          await ctx.addCookies(p.cookies.map(cookieToPlaywright) as any);
          return json({ session_id: sid, added: p.cookies.length });
        }
        await ctx.clearCookies();
        return json({ session_id: sid, cleared: true });
      },
    },

    storage: {
      description: "Get, set or clear localStorage or sessionStorage of a session tab, for the tab's current origin.",
      schema: {
        action: z.enum(["get", "set", "clear"]),
        ...sessionOnlyFields,
        area: z.enum(["local", "session"]).optional().describe('Default "local"'),
        key: z.string().optional().describe("set: the key"),
        value: z.string().optional().describe("set: the value"),
      },
      handler: async (p) => {
        checkActionFields("storage", p.action, p, { get: [], set: ["key", "value"], clear: [] }, ["session_id", "tab_id", "area"]);
        if (p.action === "set" && (p.key === undefined || p.value === undefined)) return err("storage set needs key and value.");
        const { session_id, tab_id, page } = sessionManager.resolve(p.session_id, p.tab_id);
        sessionManager.touch(session_id);
        const area = p.area ?? "local";
        const entries = await page.evaluate(
          ({ a, action, key, value }) => {
            const store = a === "local" ? window.localStorage : window.sessionStorage;
            if (action === "set") store.setItem(key!, value!);
            if (action === "clear") store.clear();
            const out: Record<string, string> = {};
            for (let i = 0; i < store.length; i++) {
              const k = store.key(i);
              if (k !== null) out[k] = store.getItem(k) ?? "";
            }
            return out;
          },
          { a: area, action: p.action as string, key: p.key as string | undefined, value: p.value as string | undefined },
        );
        return json({ session_id, tab_id, origin: new URL(page.url()).origin, area, entries });
      },
    },

    // ---------------- Capture and save ----------------
    screenshot: {
      description:
        "Save a PNG of the window, the full page, a clip or one element (selector, with padding) and return its path, size and position on the page. " +
        "Without session_id or tab_id it loads url in a one-shot browser; browsers and viewports capture every combination, each in its own one-shot browser. " +
        "A full-page or clipped capture first scrolls the page to the bottom and back, so scroll-revealed content shows; " +
        "an element capture scrolls only if its padded area isn't fully in the window. Clips are measured from the page's top-left. " +
        "Fails if the page can't load (TLS, DNS, refused).",
      schema: {
        ...target,
        ...captureAreaFields,
        browsers: z.array(z.enum(["chromium", "firefox", "webkit"])).optional().describe("One-shot browsers to capture in, each with every viewport. Exclusive with browser"),
        viewports: z.array(z.object({ width: z.number(), height: z.number(), label: z.string().optional() })).optional().describe(
          "Page sizes to capture at, each in every browser. Exclusive with viewport",
        ),
        output_dir: z.string().optional().describe('Default $BROWSER_MCP_OUTPUT_DIR, else ".browser"'),
        output_path: z.string().optional().describe("File for a single capture (relative to output_dir). Default <output_dir>/screenshot-<timestamp>.png"),
        inline_image: boolArg.optional().describe("Return the PNG in the result too (default true for one capture, false for several)"),
        capture_console: boolArg.optional().describe("Also return the console messages logged while the call ran, per capture (default false)"),
        console_to_file: boolArg.optional().describe("Write those console messages to a file in output_dir and return its path (default false)"),
      },
      handler: async (p) => screenshotTool(p),
    },

    save_page: {
      description:
        "Save the page as a PDF (Chromium only) or as its full HTML, and return the file's path and size in bytes. " +
        "Use dom_query to read HTML inline.",
      schema: {
        format: z.enum(["pdf", "html"]),
        output_path: z.string().optional().describe("Default <output_dir>/page-<timestamp>.pdf or .html"),
        output_dir: z.string().optional().describe('Base for a relative output_path (default $BROWSER_MCP_OUTPUT_DIR, else ".browser")'),
        paper_format: z.string().optional().describe('pdf: paper format, e.g. "A4" (default "Letter")'),
        landscape: boolArg.optional().describe("pdf: default false"),
        print_background: boolArg.optional().describe("pdf: default true"),
        ...target,
      },
      handler: async (p) => {
        if (p.format === "html") {
          const pdfOnly = ["paper_format", "landscape", "print_background"].filter((k) => p[k] !== undefined);
          if (pdfOnly.length) return err(`${pdfOnly.join(", ")} apply only to format "pdf".`);
        }
        return withTarget(p, { tool: "save_page" }, async ({ page }) => {
          const filePath = outputFile(p, `page-${Date.now()}.${p.format}`);
          await fs.mkdir(path.dirname(filePath), { recursive: true });
          if (p.format === "pdf") {
            try {
              await page.pdf({
                path: filePath,
                format: p.paper_format ?? "Letter",
                landscape: p.landscape,
                printBackground: p.print_background !== false,
              });
            } catch (error) {
              return err(`save_page couldn't make a PDF (Chromium only): ${(error as Error).message}`);
            }
          } else {
            await fs.writeFile(filePath, await page.content(), "utf8");
          }
          const { size } = await fs.stat(filePath);
          return json({ path: path.resolve(filePath), bytes: size, url: page.url() });
        });
      },
    },

    // ---------------- Prompts ----------------
    list_prompts: {
      description:
        "List the session's prompts waiting for an answer: alert/confirm/prompt/beforeunload dialogs, permission requests " +
        "(camera, microphone, geolocation, notifications, clipboard read and others, Chromium only) and HTTP logins (Chromium only). " +
        "Each waits until respond_prompt answers it. Tool results on the session also list them.",
      schema: { ...sessionOnlyFields },
      handler: async (p) => {
        const sid = sessionOf(p, "list_prompts");
        sessionManager.touch(sid);
        return json(sessionManager.getPrompts(sid).list());
      },
    },

    respond_prompt: {
      description:
        "Answer a waiting prompt from list_prompts. For a dialog, accept (with text for prompt()) or dismiss. " +
        "For a permission request, accept grants it to that origin and the page's call goes ahead, and dismiss rejects only that call. " +
        "Neither is saved in the profile, so a later session asks again. " +
        "For an HTTP login, accept with username and password, or dismiss to cancel (the page gets the 401). " +
        "next: true instead answers the next alert/confirm/prompt on the tab once, without holding it; call it before the action that opens the dialog.",
      schema: {
        ...sessionOnlyFields,
        prompt_id: z.string().optional().describe('From list_prompts, e.g. "p1". Exclusive with next'),
        next: boolArg.optional().describe("Answer the next dialog on the tab (tab_id, default the active tab) as it opens"),
        action: z.enum(["accept", "dismiss"]),
        text: z.string().optional().describe("prompt() dialog text when accepting"),
        username: z.string().optional().describe("HTTP login"),
        password: z.string().optional().describe("HTTP login"),
      },
      handler: async (p) => {
        if (!!p.next === (p.prompt_id !== undefined)) return err("respond_prompt needs exactly one of prompt_id or next: true.");
        if (p.next && (p.username !== undefined || p.password !== undefined)) return err("username and password answer an HTTP login, which next doesn't cover.");
        if (p.next) {
          const { session_id, tab_id } = sessionManager.resolve(p.session_id, p.tab_id);
          sessionManager.touch(session_id);
          sessionManager.getPrompts(session_id).presetNextDialog(tab_id, { action: p.action, text: p.text });
          return json({ session_id, tab_id, next_dialog: p.action });
        }
        const sid = sessionOf(p, "respond_prompt");
        sessionManager.touch(sid);
        const answered = await sessionManager.getPrompts(sid).respond(p.prompt_id, {
          action: p.action,
          text: p.text,
          username: p.username,
          password: p.password,
        });
        return json({ answered: { ...answered, action: p.action } });
      },
    },

    // ---------------- Downloads ----------------
    downloads: {
      description:
        "A session's downloads. wait: wait for one to finish and return where it was saved; it returns the oldest download not yet returned " +
        "(an already finished one comes back at once), so call it after the click that starts it. `path` is a path this server " +
        "can open (on WSL, C:\\... becomes /mnt/c/..., and the original is in `browser_path`). If the download is still running at " +
        "the timeout, the result has state \"in_progress\" and the next call waits again. If an attach_cdp profile asks where to save, the download waits on its Save dialog. " +
        "list: every download (newest last) with state, path and size, plus download_dir (null = the browser's own folder). " +
        "set_dir: the folder for downloads started after this call (attach_cdp: saved by the browser, then moved there).",
      schema: {
        action: z.enum(["wait", "list", "set_dir"]),
        ...sessionOnlyFields,
        timeout: z.number().optional().describe("wait: max ms (default 30000). Keep under BROWSER_MCP_TOOL_TIMEOUT (default 90000)"),
        download_dir: z.string().optional().describe(`set_dir: ${DOWNLOAD_DIR_FORMS} Omit to restore the default.`),
      },
      handler: async (p) => {
        checkActionFields("downloads", p.action, p, { wait: ["timeout"], list: [], set_dir: ["download_dir"] }, ["session_id", "tab_id"]);
        const sid = sessionOf(p, "downloads");
        sessionManager.touch(sid);
        const tracker = sessionManager.getDownloads(sid);
        if (p.action === "list") return json({ download_dir: tracker.downloadDir(), downloads: tracker.list() });
        if (p.action === "set_dir") return json({ download_dir: await tracker.setDir(p.download_dir) });
        const timeout = p.timeout ?? 30000;
        const d = await tracker.waitNext(timeout);
        sessionManager.touch(sid);
        if (!d) return err(`No download started within ${timeout}ms.`);
        return d.state === "failed" ? err(JSON.stringify(d, null, 2)) : json(d);
      },
    },

    // ---------------- Watches ----------------
    watches: {
      description:
        "Page watches. watch: watch a session tab for changes (new chat messages, a status or price change) and get a shell command that reports them. " +
        "A background watcher opens its own session on the same profile and keeps running after this server or the agent exits. " +
        "Running the command starts the watcher again if it isn't running (after a crash or reboot), prints the events since the last run " +
        "as JSON lines (including what changed while it was down), and ends with VERDICT: EVENTS | NONE | TIMEOUT | ENDED | ERROR. " +
        "Add --wait to wait for the next event (run it as a background command), or --follow to keep printing. " +
        "attach_cdp sessions need user_data_dir. Playwright sessions have their cookies saved with the watch. " +
        "unwatch: stop a watch's watcher and delete it (its saved state, events and cookies). list: every watch with its URL, selector, " +
        "whether the watcher is running, unread events, the last event and the command.",
      schema: {
        action: z.enum(["watch", "unwatch", "list"]),
        ...sessionOnlyFields,
        name: z.string().optional().describe("watch, unwatch: letters, digits, - or _. watch replaces an existing watch with this name"),
        selector: z.string().optional().describe(
          "watch: CSS selector (not role= or text=, because the watcher reads the page with its own script), also matched inside open shadow roots. " +
            "items mode: one match per message, e.g. \".message .text\"; pick the element with only the message text, since a timestamp that " +
            "changes makes it a new message. value mode: the element whose text to watch.",
        ),
        mode: z.enum(["items", "value"]).optional().describe(
          'watch: items (default) reports each new text under selector; value reports when the first match\'s text changes, with from/to',
        ),
        title: boolArg.optional().describe(
          "watch: report document.title changes, e.g. \"(3) Inbox\" (default true without selector, false with one; titles that blink report often)",
        ),
        notifications: boolArg.optional().describe(
          "watch: report the site's desktop notifications (new Notification / showNotification), with title and body (default true). " +
            "Many sites only send them with notification permission and while the tab is hidden.",
        ),
        logged_in_selector: z.string().optional().describe(
          "watch: CSS selector that's on the page only while logged in (e.g. the avatar). Missing 15s after a load ends the watch as logged_out.",
        ),
        logged_out_url: z.string().optional().describe("watch: substring or /regex/flags of the login page URL; going there ends the watch as logged_out"),
        reload_ms: z.number().min(10000).optional().describe("watch: reload the page this often, for sites that only update on reload (min 10000)"),
      },
      handler: async (p) => {
        checkActionFields("watches", p.action, p, {
          watch: ["session_id", "tab_id", "name", "selector", "mode", "title", "notifications", "logged_in_selector", "logged_out_url", "reload_ms"],
          unwatch: ["name"],
          list: [],
        });
        if (p.action === "list") return json(listWatchNames().map(summarizeWatch).filter(Boolean));
        if (!p.name) return err(`watches ${p.action} needs name.`);
        const name = checkName(p.name);
        if (p.action === "unwatch") {
          const r = await removeWatch(name);
          return r.removed ? json({ name, ...r }) : err(`No watch named "${name}". Watches: ${listWatchNames().join(", ") || "(none)"}.`);
        }
        return watchPage(p, name);
      },
    },
  };

  return defs;
}

/** watches({ action: "watch" }). */
async function watchPage(p: any, name: string): Promise<ToolResult> {
  const config: WatchConfig = {
    selector: p.selector ?? null,
    mode: p.mode ?? "items",
    title: p.title ?? !p.selector,
    notifications: p.notifications ?? true,
    logged_in_selector: p.logged_in_selector ?? null,
  };
  if (!config.selector && !config.title && !config.notifications) {
    return err("Nothing to watch: pass a selector, or leave title or notifications on.");
  }
  const { session_id, page } = sessionManager.resolve(p.session_id, p.tab_id);
  sessionManager.touch(session_id);
  let source: Awaited<ReturnType<typeof sessionManager.watchSource>>;
  try {
    source = await sessionManager.watchSource(session_id);
  } catch (e) {
    return err((e as Error).message);
  }
  let snap: Snapshot;
  try {
    snap = await page.evaluate(snapshotExpression(config));
  } catch (e) {
    return err(`Could not read the page with selector ${JSON.stringify(config.selector)} (it must be CSS): ${(e as Error).message}`);
  }
  if (config.logged_in_selector && !snap.logged_in) {
    return err(`logged_in_selector ${JSON.stringify(config.logged_in_selector)} isn't on ${snap.url}. Log in first, or fix the selector.`);
  }
  if (/^(about|chrome|edge|data):/.test(snap.url)) {
    return err(`The tab is on ${snap.url}; navigate it to the page to watch first.`);
  }
  const state = emptyState();
  diffSnapshot(config, state, snap, true);
  const spec: WatchSpec = {
    version: 1,
    name,
    created_at: new Date().toISOString(),
    url: snap.url,
    config,
    logged_out_url: p.logged_out_url ?? null,
    reload_ms: p.reload_ms ?? null,
    open: source.open,
    env: browserMcpEnv(),
    has_storage: !!source.storageState,
  };
  await createWatch(spec, state, source.storageState);
  const watcher = await ensureWatcher(name, 60_000);
  const notes: string[] = [];
  if (config.selector && snap.items.length === 0) {
    notes.push(`selector ${JSON.stringify(config.selector)} matches nothing with text on the page right now, so check it before relying on the watch.`);
  }
  if (source.storageState) {
    notes.push(`The session's cookies were saved to ${watchPaths(name).storage} (readable by you only) so the watcher opens the page logged in.`);
  }
  return withNotes(
    json({
      name,
      url: snap.url,
      matched: snap.items.length,
      ...(config.mode === "items" ? { last_items: snap.items.slice(-5) } : { value: snap.items[0] ?? null }),
      title: snap.title,
      watcher,
      command: watchCommand(name),
      wait_command: `${watchCommand(name)} --wait`,
      events_file: watchPaths(name).events,
    }),
    notes,
  );
}

/** Every core tool, with descriptions that name the server's base URL. Call after setBaseUrl. */
export function allPrimitives(): Record<string, PrimitiveDef> {
  return buildPrimitives();
}
