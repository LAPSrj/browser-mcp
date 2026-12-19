import { z } from "zod";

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
      'Plugin mode(s); see list_modes. "wordpress" injects the WP login cookie for the site of the full url (first site for a relative url); "wordpress:<site>" picks one. Array stacks modes. Not applied with session_id.',
    ),
};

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

// BrowserStack targeting fields, shared across every tool that exposes
// `useBrowserStack` and by open_session. They select which BrowserStack
// platform the remote browser runs on. Only meaningful when
// `useBrowserStack: true` on an ephemeral call (no session_id); ignored for
// local browsers and for existing sessions. Desktop default (no device) is
// Windows 11.
// has_touch is here too because every ephemeral tool spreads these fields; it
// applies to local and BrowserStack browsers alike, and to a new context only.
export const browserStackFields = {
  has_touch: z
    .preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean())
    .optional()
    .describe(
      "Emulate a touchscreen: (pointer: coarse), (any-pointer: coarse) and (hover: none) match. Ignored with session_id. Default false.",
    ),
  browserStackOs: z
    .string()
    .optional()
    .describe(
      'Desktop OS with useBrowserStack and no device: "Windows" (default) or "OS X". "OS X" runs Playwright WebKit, not real Safari (use browserStackDevice).',
    ),
  browserStackOsVersion: z
    .string()
    .optional()
    .describe(
      'Desktop: "11" (default, Windows) or "Sequoia"/"Sonoma"/"Ventura" (OS X). Real device: iOS version (default "17").',
    ),
  browserStackDevice: z
    .string()
    .optional()
    .describe(
      'Real iOS device with real Safari (e.g. "iPhone 15 Pro Max"); needs useBrowserStack. iOS only, no Android. Boots in ~60-90s.',
    ),
  browserStackLocal: z
    .preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean())
    .optional()
    .describe(
      "Tunnel so BrowserStack can reach localhost/private URLs of the host running this server (on WSL, the WSL side). Needs useBrowserStack.",
    ),
  browserStackLocalLog: z
    .string()
    .optional()
    .describe(
      'Tunnel log file (default $BROWSER_MCP_BROWSERSTACK_LOCAL_LOG, else <$BROWSER_MCP_OUTPUT_DIR or ".browser">/browserstack-local.log). Only applies when this call starts the tunnel.',
    ),
};
