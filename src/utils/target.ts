import type { BrowserContext, Page } from "playwright";
import { sessionManager } from "../core/sessions.js";
import { pickBrowserStack, toolContextStorage, type BrowserName, type BrowserStackTarget } from "./browser.js";
import { runActions, formatActionStop, formatAssertions, type AnyAction } from "./actions.js";
import { navigateTo, type NavigateResult } from "./navigate.js";
import { resolveCallUrl } from "./url.js";
import { DEFAULT_VIEWPORT } from "./schemas.js";
import { withNotes, type ToolResult } from "./result.js";
import type { SessionHook } from "../plugins/types.js";

export type Viewport = { width: number; height: number };

/** The page-target fields of a tool call (schemas.ts pageTargetFields). */
export interface TargetParams extends BrowserStackTarget {
  url?: string;
  session_id?: string;
  tab_id?: string;
  viewport?: Viewport;
  actions?: AnyAction[];
  wait_for_network_idle?: boolean;
  delay?: number;
  browser?: BrowserName;
  init_script?: string;
  keep_session?: boolean;
  use_browser_stack?: boolean;
}

export interface TargetOptions {
  /** Tool name, for messages and session hooks. */
  tool: string;
  /**
   * The call itself changes the page (click, type, upload…), so a one-shot
   * call says the change is gone when its browser closes.
   */
  changes_page?: boolean;
  /** One-shot page size when the call passes no viewport (default 1440x900). */
  default_viewport?: Viewport;
  /** The tool navigates to url itself (e.g. navigate, with its own wait_until). */
  skip_navigation?: boolean;
  /** The tool runs the actions itself, e.g. while it records console messages. */
  skip_actions?: boolean;
  /** Plugin session hooks for a one-shot browser (e.g. a site login), run after the call's `use` modes. */
  session_hooks?: SessionHook[];
  /** Runs on the page before it navigates to url, e.g. to start watching its requests. */
  before_navigation?: (page: Page) => void | Promise<void>;
  /** Runs after the navigation (or right away without url), before the actions. */
  after_navigation?: (page: Page) => void | Promise<void>;
}

export interface Target {
  page: Page;
  context: BrowserContext;
  session_id: string;
  tab_id: string;
  /** The browser closes when the call ends (no session_id/tab_id, no keep_session). */
  one_shot: boolean;
  /** The navigation to url, when the call passed one. */
  navigation: NavigateResult | null;
  /** Notes for the caller, appended after the tool's own result. Tools may add their own. */
  notes: string[];
  /** Keep or close a one-shot browser; returns the notes that adds. */
  finish(succeeded: boolean): Promise<string[]>;
}

const BROWSER_SETUP_FIELDS = [
  "browser",
  "init_script",
  "keep_session",
  "use_browser_stack",
  "browser_stack_os",
  "browser_stack_os_version",
  "browser_stack_device",
  "browser_stack_local",
  "browser_stack_local_log",
  "has_touch",
] as const;

const STATE_CHANGING_ACTIONS = new Set(["click", "type", "select", "evaluate", "hover", "scroll_to"]);

/**
 * Open or find the page a call targets, then navigate to its url, run its
 * actions and wait its delay. Call finish() when the tool is done; withTarget
 * does both.
 *
 * - No session_id or tab_id: a one-shot browser at url, closed by finish()
 *   unless keep_session turns it into a session.
 * - session_id and/or tab_id: that tab (a session's active tab without
 *   tab_id). Fields that set up a new browser fail here, naming open_session.
 */
export async function acquireTarget(params: TargetParams, opts: TargetOptions): Promise<Target> {
  const url = params.url !== undefined ? resolveCallUrl(params.url) : undefined;
  if (params.session_id || params.tab_id) return acquireSessionTarget(params, url, opts);
  if (!url) {
    throw new Error(
      `${opts.tool} needs a page: pass url to open a one-shot browser there, or session_id / tab_id for a page in an open session.`,
    );
  }
  return acquireOneShotTarget(params, url, opts);
}

async function acquireSessionTarget(params: TargetParams, url: string | undefined, opts: TargetOptions): Promise<Target> {
  const { session_id, tab_id, page } = sessionManager.resolve(params.session_id, params.tab_id);
  const setup: string[] = BROWSER_SETUP_FIELDS.filter((k) => params[k] !== undefined);
  if ((toolContextStorage.getStore()?.sessionHooks.length ?? 0) > 0) setup.push("use");
  if (setup.length > 0) {
    throw new Error(
      `${opts.tool}: ${setup.join(", ")} ${setup.length === 1 ? "sets" : "set"} up a new browser, so ${setup.length === 1 ? "it doesn't" : "they don't"} apply to ` +
        `tab ${tab_id} of session ${session_id}. Pass ${setup.length === 1 ? "it" : "them"} to open_session when you open a session, ` +
        `or leave out session_id and tab_id to run in a one-shot browser. Nothing was run.`,
    );
  }
  sessionManager.touch(session_id);
  const notes: string[] = [];

  if (params.viewport) {
    const changed = await sessionManager.setViewport(session_id, params.tab_id, params.viewport);
    const size = `${params.viewport.width}x${params.viewport.height}`;
    if (params.tab_id) {
      if (changed.length > 0) notes.push(`Tab ${tab_id} is now ${size}, and stays that size for later calls.`);
    } else if (changed.length > 0) {
      notes.push(`Every tab of session ${session_id} is now ${size}, and so are the tabs it opens later.`);
    }
  }

  let navigation: NavigateResult | null = null;
  await opts.before_navigation?.(page);
  if (url && !opts.skip_navigation) {
    const before = page.url();
    navigation = await navigateTo(page, url, params.wait_for_network_idle ?? true);
    checkNavigation(navigation, url);
    notes.push(`Navigated tab ${tab_id} of session ${session_id} from ${before} to ${navigation.url}.`);
    if (navigation.diagnostic) notes.push(navigation.diagnostic.message);
  }
  await opts.after_navigation?.(page);

  if (!opts.skip_actions) notes.push(...(await runCallActions(page, params)));
  if (params.delay && params.delay > 0) await page.waitForTimeout(params.delay);

  return {
    page,
    context: page.context(),
    session_id,
    tab_id,
    one_shot: false,
    navigation,
    notes,
    finish: async () => [],
  };
}

async function acquireOneShotTarget(params: TargetParams, url: string, opts: TargetOptions): Promise<Target> {
  const notes: string[] = [];
  const keep = params.keep_session === true;
  if (keep) sessionManager.checkSessionLimit();

  const sameSite = sessionManager.sessionsOnOrigin(url);
  if (sameSite.length > 0) {
    const where = sameSite.map((s) => `session ${s.session_id} (tab ${s.tab_id})`).join(", ");
    notes.push(
      `${where} has a tab on ${new URL(url).origin}. This call ran in a separate one-shot browser without that session's cookies or login; ` +
        `pass session_id or tab_id to use the session.`,
    );
  }

  const info = await sessionManager.open({
    one_shot: true,
    tool_name: opts.tool,
    session_hooks: opts.session_hooks,
    browser: params.browser,
    viewport: params.viewport ?? opts.default_viewport ?? DEFAULT_VIEWPORT,
    init_script: params.init_script,
    use_browser_stack: params.use_browser_stack,
    ...pickBrowserStack(params),
  });
  const session_id = info.session_id;
  const tab_id = info.active_tab_id;
  const page = sessionManager.getPage(session_id, tab_id);
  let changed = !!opts.changes_page;

  let navigation: NavigateResult | null = null;
  try {
    await opts.before_navigation?.(page);
    if (!opts.skip_navigation) {
      navigation = await navigateTo(page, url, params.wait_for_network_idle ?? true);
      checkNavigation(navigation, url);
      if (navigation.diagnostic) notes.push(navigation.diagnostic.message);
    }
    await opts.after_navigation?.(page);
    if (!opts.skip_actions) {
      notes.push(...(await runCallActions(page, params)));
      if (params.actions?.some((a) => STATE_CHANGING_ACTIONS.has(a.action))) changed = true;
    }
    if (params.delay && params.delay > 0) await page.waitForTimeout(params.delay);
  } catch (e) {
    await sessionManager.close(session_id, "one_shot").catch(() => {});
    throw e;
  }

  let finished = false;
  return {
    page,
    context: page.context(),
    session_id,
    tab_id,
    one_shot: !keep,
    navigation,
    notes,
    finish: async (succeeded: boolean) => {
      if (finished) return [];
      finished = true;
      if (keep && succeeded) {
        sessionManager.keep(session_id);
        return [
          `The browser stays open as session ${session_id} (tab ${tab_id}). Pass session_id or tab_id to later calls, ` +
            `and close it with close_session when you're done.`,
        ];
      }
      await sessionManager.close(session_id, "one_shot").catch(() => {});
      if (!changed || !succeeded) return [];
      return [
        `The one-shot browser closed when this call ended, so what the call changed on the page is gone. ` +
          `Pass keep_session: true to keep it open, or run the call in a session.`,
      ];
    },
  };
}

/** A browser error page (DNS, TLS, refused) is nothing to inspect or capture. */
function checkNavigation(nav: NavigateResult, url: string): void {
  if (nav.diagnostic?.type === "browser-error") {
    throw new Error(`Couldn't load ${url}: ${nav.diagnostic.message}`);
  }
}

async function runCallActions(page: Page, params: TargetParams): Promise<string[]> {
  if (!params.actions || params.actions.length === 0) return [];
  const { stoppedAt, assertions } = await runActions(page, params.actions);
  const out: string[] = [];
  if (stoppedAt) out.push(formatActionStop(stoppedAt));
  const a = formatAssertions(assertions);
  if (a) out.push(a);
  return out;
}

/** acquireTarget, run the tool, finish, and append the target's notes to the result. */
export async function withTarget(
  params: TargetParams,
  opts: TargetOptions,
  fn: (t: Target) => Promise<ToolResult>,
): Promise<ToolResult> {
  const t = await acquireTarget(params, opts);
  let result: ToolResult;
  try {
    result = await fn(t);
  } catch (e) {
    await t.finish(false);
    throw e;
  }
  const finishNotes = await t.finish(!result.isError);
  return withNotes(result, [...t.notes, ...finishNotes]);
}
