import { z } from "zod";
import { BACKGROUND_PATTERN, BACKGROUND_DESC } from "./flatten-alpha.js";

// Shared schema fragments used by core tools (src/server.ts) and by plugin
// tools (src/plugins/*/index.ts). Keeping them in one place keeps the
// `actions[]` surface + `use` param identical across every entry point.

export const positionSchema = z
  .object({ x: z.number(), y: z.number() })
  .optional()
  .describe(
    "px from the element's top-left corner inside its border. Default: the middle of the part no ancestor clips. " +
      "Use it to aim at a part another element doesn't cover",
  );

// Every action and its fields are listed here in prose; the JSON schema
// clients see is one loose object per step (see actionSchema).
export const actionsDesc =
  "Steps run on the page after load, in order. Each step is {action, ...fields}: " +
  "click/hover {selector, force? (skip actionability checks), position? {x, y} (px from the element's top-left inside its border; " +
  "default the middle of the part no ancestor clips)}, type {selector, text}, select {selector, value}, " +
  "scroll_to {selector}, wait_for_selector {selector}, wait {ms}, " +
  "evaluate {script} (runs in an async function and discards the return value, so use evaluate_script to get it), " +
  "assert_visible/assert_hidden {selector, timeout? (ms, default 3000)}, " +
  "assert_text {selector, contains | equals} (trimmed textContent), " +
  "assert_attribute {selector, attribute, equals? | absent?} (neither: the attribute is present), " +
  "assert_count {selector, equals: number}, or a plugin action (e.g. gutenberg_insert). " +
  "optional: true skips the step if it fails (e.g. element missing). " +
  "With timeout (ms) set, a failing step stops the remaining steps and the tool returns its result plus the error. " +
  "Without it, a failure aborts the tool. Default timeout 5000 when optional, else 30000. " +
  "assert_* steps report pass/fail and never abort.";

export const coreActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("click"),
    selector: z.string(),
    optional: z.boolean().optional(),
    timeout: z.number().optional(),
    force: z.boolean().optional().describe("Skip actionability checks"),
    position: positionSchema,
  }),
  z.object({
    action: z.literal("type"),
    selector: z.string(),
    text: z.string(),
    optional: z.boolean().optional(),
    timeout: z.number().optional(),
  }),
  z.object({
    action: z.literal("wait_for_selector"),
    selector: z.string(),
    optional: z.boolean().optional(),
    timeout: z.number().optional(),
  }),
  z.object({ action: z.literal("wait"), ms: z.number() }),
  z.object({
    action: z.literal("scroll_to"),
    selector: z.string(),
    optional: z.boolean().optional(),
    timeout: z.number().optional(),
  }),
  z.object({
    action: z.literal("evaluate"),
    script: z.string().describe(
      "Runs in an async function (await works); the return value is discarded (use evaluate_script to get it)",
    ),
  }),
  z.object({
    action: z.literal("assert_visible"),
    selector: z.string(),
    timeout: z.number().optional().describe("ms (default 3000)"),
  }),
  z.object({
    action: z.literal("assert_hidden"),
    selector: z.string(),
    timeout: z.number().optional().describe("ms (default 3000)"),
  }),
  z.object({
    action: z.literal("assert_attribute"),
    selector: z.string(),
    attribute: z.string(),
    equals: z.string().optional().describe("Omit to assert presence only"),
    absent: z.boolean().optional().describe("Exclusive with equals"),
  }),
  z.object({
    action: z.literal("assert_text"),
    selector: z.string(),
    contains: z.string().optional().describe("Substring of trimmed textContent"),
    equals: z.string().optional().describe("Exact trimmed textContent"),
  }),
  z.object({
    action: z.literal("assert_count"),
    selector: z.string(),
    equals: z.number(),
  }),
  z.object({
    action: z.literal("hover"),
    selector: z.string(),
    optional: z.boolean().optional(),
    timeout: z.number().optional(),
    force: z.boolean().optional().describe("Skip actionability checks"),
    position: positionSchema,
  }),
  z.object({
    action: z.literal("select"),
    selector: z.string(),
    value: z.string(),
    optional: z.boolean().optional(),
    timeout: z.number().optional(),
  }),
]);

const CORE_ACTIONS = new Set<string>(coreActionSchema.options.map((o) => o.shape.action.value));

// Clients see one loose object per step (actionsDesc lists the fields), but a
// core action is still checked against its own schema before the tool runs.
// Plugin actions are checked by their handler at run time.
export const actionSchema = z
  .object({ action: z.string() })
  .loose()
  .superRefine((step, ctx) => {
    if (!CORE_ACTIONS.has(step.action)) return;
    const parsed = coreActionSchema.safeParse(step);
    if (parsed.success) return;
    for (const issue of parsed.error.issues) {
      ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
    }
  });

// `use` param shared across every tool. A plugin can register a named mode
// (e.g. the `wp` plugin registers "wordpress") whose session hooks get
// applied to the browser context before the tool runs.
export const useSchemaField = {
  use: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe(
      'Plugin mode(s); see list_modes. "wordpress" injects the WP login cookie for the site of the full url (first site for a relative url); "wordpress:<site>" picks one. Array stacks modes. ' +
        "Applies when the call opens a browser (one-shot or open_session); with session_id or tab_id, set it on open_session instead.",
    ),
};

const boolArg = z.preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean());

export const viewportSchema = z.object({ width: z.number().int().positive(), height: z.number().int().positive() });
export const DEFAULT_VIEWPORT = { width: 1440, height: 900 };

/**
 * Fields every page tool takes to pick its page: a one-shot browser (url),
 * a session (session_id, optionally tab_id), or a tab alone (tab_id). Fields
 * that choose or set up a browser apply only when the call opens one, and
 * the target resolver (utils/target.ts) rejects them with a session.
 */
export function pageTargetFields(opts: { urlDescription?: string; actionsNote?: string } = {}) {
  return {
    url: z.string().optional().describe(
      (opts.urlDescription ?? "Absolute URL") +
        ". Without session_id or tab_id, the call opens a one-shot browser here. With one, the tab navigates here first.",
    ),
    session_id: z.string().optional().describe("open_session id. Without tab_id, the call uses the session's active tab"),
    tab_id: z.string().optional().describe("Tab id from open_session, tabs or list_sessions. Tab ids are unique across sessions, so it works alone"),
    viewport: viewportSchema.optional().describe(
      `Page size in CSS px. One-shot default ${DEFAULT_VIEWPORT.width}x${DEFAULT_VIEWPORT.height}. ` +
        "With tab_id it resizes that tab, and with only session_id every tab of the session and the tabs it opens later; the size stays for later calls",
    ),
    actions: z.array(actionSchema).optional().describe(actionsDesc + (opts.actionsNote ? " " + opts.actionsNote : "")),
    wait_for_network_idle: boolArg.optional().describe("After navigating to url, wait until the network is idle (up to 15 s) (default true)"),
    delay: z.number().optional().describe("Extra ms to wait after the actions (default 0)"),
    ...oneShotBrowserFields,
  };
}

/** Element padding: one number for every side, or each side; negative values shrink the box. */
export const paddingSchema = z
  .union([
    z.number(),
    z.object({
      top: z.number().optional(),
      right: z.number().optional(),
      bottom: z.number().optional(),
      left: z.number().optional(),
    }),
  ])
  .optional()
  .describe(
    "px added around the element's box: one number for every side, or {top, right, bottom, left} (omitted sides 0). Negative values shrink the box (default 0)",
  );

/** Page-coordinate clip shared by every capture: px from the top-left of the page, not the window. */
export const clipFields = {
  start_x: z.number().optional().describe("Clip left, px from the page's left edge (default 0)"),
  start_y: z.number().optional().describe("Clip top, px from the page's top (default 0)"),
  end_x: z.number().optional().describe("Clip right, px from the page's left edge (default the page width)"),
  end_y: z.number().optional().describe("Clip bottom, px from the page's top (default the page bottom)"),
};

export const ignoreElementSchema = z.object({
  selector: z.string().describe("Any selector syntax; every match is masked"),
  mode: z.enum(["invisible", "position-only"]).describe(
    '"invisible" excludes the area; "position-only" paints it one solid color, so only its position and size are compared',
  ),
});

export const ignoreRegionSchema = z.object({
  x: z.number().describe("px from the image's left edge"),
  y: z.number().describe("px from the image's top"),
  width: z.number(),
  height: z.number(),
  mode: z.enum(["invisible", "position-only"]).optional().describe('Default "invisible"'),
  reason: z.string().optional().describe("Note echoed back in the result"),
});

/** Masks read from a live page; on a compare side they apply to both images at the same image position. */
export const pageMaskFields = {
  ignore_images: boolArg.optional().describe("Paint every <img> one solid color, so only its position and size are compared (default false)"),
  ignore_backgrounds: boolArg.optional().describe("Same for elements with a CSS background-image (default false)"),
  ignore_all_images: boolArg.optional().describe("Both ignore_images and ignore_backgrounds"),
  ignore_text: boolArg.optional().describe("Paint each line of text one solid color (default false)"),
  ignore_elements: z.array(ignoreElementSchema).optional(),
};

/** What a live capture covers: an element, a page clip, the whole page, or the window (default). */
export const captureAreaFields = {
  selector: z.string().optional().describe("Capture this element (first match; the result counts the matches)"),
  padding: paddingSchema,
  ...clipFields,
  full_page: boolArg.optional().describe("Capture the whole scrollable page (default false: the window)"),
};

/** Options of the pixel diff itself, the same in every tool that diffs two images. */
export const diffOptionFields = {
  mode: z.enum(["precise", "design"]).optional().describe(
    '"design" (default, per-pixel threshold 0.3) tolerates anti-aliasing and font rendering differences; "precise" (0.1) for two captures of the same build',
  ),
  threshold: z.number().min(0).max(1).optional().describe("Per-pixel color threshold 0-1; overrides mode"),
  max_diff_percent: z.number().min(0).max(100).optional().describe("Highest diff_percent that still counts as a match (default 5)"),
  background: z.string().regex(BACKGROUND_PATTERN).optional().describe(BACKGROUND_DESC),
  ignore_regions: z.array(ignoreRegionSchema).optional().describe("Image areas masked on both images"),
  summary_only: boolArg.optional().describe("Leave out the element lists of each diff area and the preview images (default false)"),
  clusters_top_n: z.number().int().min(0).optional().describe("How many diff areas to return, largest first (default 5)"),
};

/**
 * One side of a comparison: a PNG file, or a live page (one-shot url, a
 * session or a tab) with what to capture on it.
 */
export function compareSideSchema(urlDescription = "Absolute URL") {
  const t = pageTargetFields({ urlDescription });
  return z
    .object({
      image: z.string().optional().describe("PNG path. Exclusive with the live-page fields"),
      url: t.url,
      session_id: t.session_id,
      tab_id: t.tab_id,
      viewport: t.viewport.describe(
        `Page size in CSS px. A one-shot side with no selector or clip defaults to the other side's image size when that side is an image, else ${DEFAULT_VIEWPORT.width}x${DEFAULT_VIEWPORT.height}`,
      ),
      actions: t.actions,
      wait_for_network_idle: t.wait_for_network_idle,
      delay: t.delay,
      browser: t.browser,
      init_script: t.init_script,
      keep_session: t.keep_session,
      use_browser_stack: t.use_browser_stack,
      ...browserStackFields,
      ...captureAreaFields,
      ...pageMaskFields,
    })
    .strict();
}

// `result_path` param for tools whose results are large enough that an agent
// should be able to keep them out of its context. Added by the server to
// every plugin tool registered with `resultFile: true`; applied by
// applyResultPath (utils/result-file.ts).
export function resultPathField() {
  return {
    result_path: z
      .string()
      .optional()
      .describe(
        "Write the text result to this file (relative to the working directory, overwrites) instead of inline. " +
          "The response becomes \"Result written to <path> (<bytes> bytes, sha256 <hex>).\" plus a short summary. " +
          "Images and errors stay inline.",
      ),
  };
}

// BrowserStack targeting fields, shared by every call that opens a browser
// (one-shot calls and open_session). They select which BrowserStack
// platform the remote browser runs on, with use_browser_stack: true.
// Desktop default (no device) is Windows 11. has_touch is here too because it
// also sets up a new browser context, for local and BrowserStack browsers alike.
export const browserStackFields = {
  has_touch: z
    .preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean())
    .optional()
    .describe(
      "Emulate a touchscreen: (pointer: coarse), (any-pointer: coarse) and (hover: none) match (default false). Only when the call opens a browser.",
    ),
  browser_stack_os: z
    .string()
    .optional()
    .describe(
      'Desktop OS with use_browser_stack and no device: "Windows" (default) or "OS X". "OS X" runs Playwright WebKit, not real Safari (use browser_stack_device).',
    ),
  browser_stack_os_version: z
    .string()
    .optional()
    .describe(
      'Desktop: "11" (default, Windows) or "Sequoia"/"Sonoma"/"Ventura" (OS X). Real device: iOS version (default "17").',
    ),
  browser_stack_device: z
    .string()
    .optional()
    .describe(
      'Real iOS device with real Safari (e.g. "iPhone 15 Pro Max"); needs use_browser_stack. iOS only, no Android. Boots in ~60-90s.',
    ),
  browser_stack_local: z
    .preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean())
    .optional()
    .describe(
      "Tunnel so BrowserStack can reach localhost/private URLs of the host running this server (on WSL, the WSL side). Needs use_browser_stack.",
    ),
  browser_stack_local_log: z
    .string()
    .optional()
    .describe(
      'Tunnel log file (default $BROWSER_MCP_BROWSERSTACK_LOCAL_LOG, else <$BROWSER_MCP_OUTPUT_DIR or ".browser">/browserstack-local.log). Only applies when this call starts the tunnel.',
    ),
};

/** Browser setup fields: only for a call that opens a browser (a one-shot call, or open_session). */
export const oneShotBrowserFields = {
  browser: z.enum(["chromium", "firefox", "webkit"]).optional().describe('One-shot browser engine (default "chromium")'),
  init_script: z.string().optional().describe(
    "JavaScript run in every page and frame of the one-shot browser before the page's own scripts",
  ),
  keep_session: boolArg.optional().describe(
    "Keep the one-shot browser open as a session and return its session_id and tab_id (default false). Counts toward the session limit; close it with close_session",
  ),
  use_browser_stack: boolArg.optional().describe(
    "Run the one-shot browser on BrowserStack (default false). Needs BROWSERSTACK_USERNAME and BROWSERSTACK_ACCESS_KEY",
  ),
  ...browserStackFields,
  ...useSchemaField,
};
