import type { BrowserContext, Page } from "playwright";
import type { ServerConfig } from "../config.js";
import type { AnyAction, ActionStopResult } from "../utils/actions.js";
import type { SessionInfo } from "../core/sessions.js";

// ---------------------------------------------------------------------------
// Tool response — matches the MCP content format used by all core tools
// ---------------------------------------------------------------------------

export interface ToolContent {
  type: string;
  [key: string]: unknown;
}

export interface ToolResponse {
  content: ToolContent[];
  isError?: boolean;
  /**
   * One-line summary of the result, returned after the file path when the
   * caller passes `result_path`. Never sent otherwise.
   */
  _summary?: string;
}

// ---------------------------------------------------------------------------
// Plugin tool definition — what a plugin registers as a new MCP tool
// ---------------------------------------------------------------------------

export interface PluginToolDefinition {
  /**
   * Tool name. By default the plugin name is prepended automatically
   * (e.g. plugin "wp-gutenberg" + name "insert_block" → "wp-gutenberg_insert_block").
   * A plugin can set ScreenshotPlugin.prefixTools = false to register
   * unprefixed tool names (used by the built-in `dev` plugin so agents
   * call e.g. `evaluate_script` rather than `dev_evaluate_script`).
   */
  name: string;
  description: string;
  /** Zod shape object: Record<string, ZodType> — same format as core tool schemas. */
  schema: Record<string, unknown>;
  handler: (params: any) => Promise<ToolResponse>;
  /**
   * When true, the server adds a `result_path` param that writes the result
   * to a file and returns a one-line summary instead (see
   * utils/result-file.ts). For tools whose results are large.
   */
  resultFile?: boolean;
}

// ---------------------------------------------------------------------------
// Custom action handler — extends the actions system
// ---------------------------------------------------------------------------

export type CustomActionHandler = (
  page: Page,
  params: Record<string, unknown>,
) => Promise<void>;

// ---------------------------------------------------------------------------
// Session hook — runs after browser context + page are created
// ---------------------------------------------------------------------------

export type SessionHook = (
  context: BrowserContext,
  page: Page,
  toolName: string,
  /** The tool call's raw `url` param (before relative-URL resolution), if any. */
  targetUrl?: string,
) => Promise<void>;

// ---------------------------------------------------------------------------
// Core utilities exposed to plugins via PluginContext
// ---------------------------------------------------------------------------

/**
 * Helpers a plugin gets in its context. Page tools get their page from
 * utils/target.ts (withTarget / acquireTarget) instead, so every tool shares
 * the same one-shot and session handling.
 */
export interface CoreUtils {
  /** List currently-open persistent sessions (sessionManager-owned). */
  listSessions(): SessionInfo[];
  navigateTo(page: Page, url: string, waitForNetworkIdle?: boolean): Promise<void | { url: string; status: number | null; diagnostic: unknown }>;
  runActions(
    page: Page,
    actions: AnyAction[],
    customActionHandlers?: Map<string, CustomActionHandler>,
  ): Promise<{ stoppedAt?: ActionStopResult }>;
  saveFile(path: string, data: Buffer | string): Promise<string>;
  generateFilename(parts: {
    prefix?: string;
    browser?: string;
    viewport?: string;
    extension: string;
  }): string;
  resolveUrl(url: string, baseUrl?: string): string;
  createPreviewBuffer(pngBuffer: Buffer): Buffer;
}

// ---------------------------------------------------------------------------
// PluginContext — what a plugin receives in register() to declare its features
// ---------------------------------------------------------------------------

export interface PluginContext {
  /** Register a new MCP tool. Name will be prefixed with the plugin name. */
  registerTool(def: PluginToolDefinition): void;

  /** Register a custom action type usable in any tool's actions[] array. */
  registerAction(type: string, handler: CustomActionHandler): void;

  /** Register a session hook that runs after context creation, before navigation. */
  registerSessionHook(hook: SessionHook): void;

  /**
   * Register a named mode: a bundle of session hooks that any core tool can
   * opt into via the `use` param (e.g. `use: "wordpress"` applies the
   * Gutenberg plugin's WP auth cookie to a core tool call).
   *
   * `description` is surfaced by the `list_modes` tool so agents can
   * discover what each mode does without consulting the README.
   */
  registerMode(name: string, hooks: SessionHook[], description?: string): void;

  /** Core utilities the plugin can use to launch browsers, save files, etc. */
  core: CoreUtils;

  /** The server configuration (baseUrl, outputDir, etc.). */
  config: ServerConfig;
}

// ---------------------------------------------------------------------------
// ScreenshotPlugin — the interface every plugin must implement
// ---------------------------------------------------------------------------

export interface ScreenshotPlugin {
  /** Unique plugin name, used as the tool prefix (e.g. "wp-gutenberg"). */
  name: string;
  version: string;

  /**
   * Other plugins that must be loaded first. Loader enforces this — if a
   * user enables wp-gutenberg without wp, load fails with a clear error.
   */
  dependencies?: string[];

  /**
   * When false, tools registered through ctx.registerTool() keep their
   * declared names instead of being namespaced by plugin name. Used by
   * the built-in `dev` plugin to preserve short, well-known tool names
   * (evaluate_script, page_log, …) without the `dev_` prefix.
   * Default: true.
   */
  prefixTools?: boolean;

  /**
   * Return the env var requirements for this plugin.
   * Keys are friendly config names, values describe the env var binding.
   */
  getConfigSchema(): PluginConfigSchema;

  /**
   * Optional extra validation for config the schema can't express (e.g.
   * "WP_URL or WP_SITES", or env var names built from another var). Return
   * a reason to skip the plugin, or null when the config is usable. Runs
   * after the schema's required vars are checked.
   */
  checkConfig?(resolvedConfig: ResolvedPluginConfig): string | null;

  /**
   * Called once after config is validated and resolved.
   * The plugin uses ctx to register tools, actions, and session hooks.
   */
  register(ctx: PluginContext, resolvedConfig: ResolvedPluginConfig): void | Promise<void>;

  /** Called on server shutdown. Clean up any cached state. */
  destroy?(): void | Promise<void>;
}

// ---------------------------------------------------------------------------
// Plugin configuration
// ---------------------------------------------------------------------------

export interface PluginConfigEntry {
  envVar: string;
  required: boolean;
  description: string;
  default?: string;
}

export type PluginConfigSchema = Record<string, PluginConfigEntry>;

/** The resolved config: same keys as the schema, but with actual string values. */
export type ResolvedPluginConfig = Record<string, string>;
