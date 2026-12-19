import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ServerConfig } from "./config.js";
import { setBaseUrl } from "./utils/url.js";
import {
  setLaunchConfig,
  toolContextStorage,
  createToolContext,
  abortToolContext,
} from "./utils/browser.js";
import type { PluginRegistry } from "./plugins/registry.js";
import { resolveModes, stripUse, type UseParam } from "./utils/resolve-modes.js";
import { resultPathField } from "./utils/schemas.js";
import { applyResultPath } from "./utils/result-file.js";
import { compactErrorMessage } from "./utils/errors.js";
import { trimMemoryWhenIdle } from "./utils/memory-trim.js";
import { allPrimitives, SELECTOR_SYNTAX } from "./core/primitives.js";
import { sessionManager } from "./core/sessions.js";
import { describePrompt, RESPOND_HINT, type PromptTracker } from "./core/prompts.js";

const { version: VERSION } = createRequire(import.meta.url)("../package.json") as { version: string };

/**
 * Tools (or a tool's actions) that don't touch a tab's page, so they still
 * work while a dialog is held on it. Every other session call fails fast on a
 * tab with a held dialog: click, screenshot and evaluate hang until it's answered.
 */
const PROMPT_SAFE_TOOLS = new Set([
  "list_prompts", "respond_prompt",
  "list_sessions", "close_session", "set_window", "emulate_media",
  "cookies", "downloads",
]);
const PROMPT_SAFE_ACTIONS: Record<string, Set<string>> = {
  tabs: new Set(["open", "list", "close", "claim"]),
  watches: new Set(["unwatch", "list"]),
};

function promptSafe(toolName: string, params: Record<string, unknown>): boolean {
  if (PROMPT_SAFE_TOOLS.has(toolName)) return true;
  return typeof params.action === "string" && !!PROMPT_SAFE_ACTIONS[toolName]?.has(params.action);
}

/** After a prompt opens mid-call, how long the call gets to finish on its own. */
const PROMPT_GRACE_MS = 1000;

/** Add the session's waiting prompts to a tool result. */
function withPromptNotice(result: any, prompts: PromptTracker): any {
  const waiting = prompts.list();
  if (waiting.length === 0 || !result || !Array.isArray(result.content)) return result;
  const text =
    `⏸ Waiting for an answer (the page waits until you answer):\n` +
    waiting.map((p) => `- ${describePrompt(p)}`).join("\n") +
    `\n${RESPOND_HINT}`;
  return { ...result, content: [...result.content, { type: "text" as const, text }] };
}

const errorResult = (text: string) => ({ content: [{ type: "text" as const, text: `Error: ${text}` }], isError: true });

/**
 * Run a session tool call with the session's prompts in view: refuse page
 * tools on a tab whose dialog is waiting, stop waiting when a prompt opens on
 * the call's tab mid-call (a held dialog or HTTP login would keep the call
 * waiting until it times out), and list waiting prompts on every result.
 */
async function runWatchingPrompts(
  toolName: string,
  params: Record<string, unknown>,
  run: () => Promise<any>,
): Promise<any> {
  const sessionId = typeof params.session_id === "string" ? params.session_id : undefined;
  const tabId = typeof params.tab_id === "string" ? params.tab_id : undefined;
  const target = sessionId || tabId ? sessionManager.promptTarget(sessionId, tabId) : null;
  if (!target) return run();
  const { prompts } = target;
  const notice = (r: any) => (toolName === "list_prompts" ? r : withPromptNotice(r, prompts));

  if (!promptSafe(toolName, params)) {
    const blocking = prompts.blockingDialog(target.tabId);
    if (blocking) {
      return notice(errorResult(
        `${toolName} was not run: tab ${target.tabId} has a ${blocking.dialog_type}() dialog waiting for an answer ` +
          `(${blocking.prompt_id}), and every page call on that tab waits until it's answered.`,
      ));
    }
  }

  let stop = () => {};
  const opened = new Promise<null>((resolve) => {
    // Prompts on the session's other tabs only show up in the notice.
    stop = prompts.onOpen((p) => {
      if (p.tab_id === target.tabId || p.tab_id === null) resolve(null);
    });
  });
  const call = run().then((r) => ({ r }));
  try {
    const first = await Promise.race([call, opened]);
    if (first) return notice(first.r);
    const late = await Promise.race([call, new Promise<null>((r) => setTimeout(() => r(null), PROMPT_GRACE_MS))]);
    if (late) return notice(late.r);
    return notice(errorResult(
      `${toolName} stopped waiting because the page opened a prompt while it ran. ` +
        `What the call started continues once the prompt is answered, so check the page afterwards.`,
    ));
  } finally {
    stop();
  }
}

/**
 * Append a non-fatal warning to a tool result when a `use:` mode was resolved
 * but never applied. Mutating the result's content array (rather than throwing)
 * keeps the tool's output intact while making the dropped-mode visible to the
 * agent. Returns the result unchanged if it isn't the standard MCP content shape.
 */
function appendModeWarning(result: any, use: UseParam): any {
  const names = Array.isArray(use) ? use : use ? [use] : [];
  const list = names.map((n) => `"${n}"`).join(", ");
  const warning =
    `use: ${list} had no effect on this call, because the call didn't open a browser. Modes apply when a call opens one: ` +
    `a page tool without session_id or tab_id, or open_session. Any login cookie the mode would add was not set.`;
  if (result && Array.isArray(result.content)) {
    return { ...result, content: [...result.content, { type: "text" as const, text: warning }] };
  }
  return result;
}

const toCamel = (k: string) => k.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
const toSnake = (k: string) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/**
 * Check a call's arguments against the tool's schema keys. Tools are
 * registered with loose schemas, so arguments the schema doesn't define
 * reach here instead of being dropped by zod. An argument that differs from
 * a defined one only in snake_case vs camelCase (outputDir for output_dir)
 * is renamed; any other unknown argument is an error, so a misspelled
 * destination never falls back to the default folder.
 *
 * Also fills an omitted output_dir / outputDir with the server's default
 * (BROWSER_MCP_OUTPUT_DIR), so every tool that writes files uses the same
 * folder.
 */
export function normalizeArgs(
  toolName: string,
  known: Set<string>,
  params: Record<string, unknown>,
  outputDir: string,
): { params: Record<string, unknown> } | { error: string } {
  const out: Record<string, unknown> = {};
  const unknown: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (known.has(key)) {
      out[key] = value;
      continue;
    }
    const target = [toCamel(key), toSnake(key)].find((k) => k !== key && known.has(k));
    if (!target) {
      unknown.push(key);
      continue;
    }
    if (target in params && JSON.stringify(params[target]) !== JSON.stringify(value)) {
      return { error: `${toolName}: ${key} and ${target} are the same argument but have different values.` };
    }
    out[target] = value;
  }
  if (unknown.length > 0) {
    return {
      error:
        `${toolName} doesn't accept ${unknown.join(", ")}. Nothing was run. ` +
        `Accepted arguments: ${[...known].join(", ")}.`,
    };
  }
  for (const key of ["output_dir", "outputDir"]) {
    if (known.has(key) && out[key] === undefined) out[key] = outputDir;
  }
  return { params: out };
}

function withTimeout<T extends { use?: UseParam }>(
  timeoutMs: number,
  fn: (params: Omit<T, "use">) => Promise<any>,
  registry?: PluginRegistry,
): (params: T) => Promise<any> {
  return async (params: T) => {
    let sessionHooks;
    try {
      sessionHooks = resolveModes(params.use, registry);
    } catch (error) {
      return {
        content: [{ type: "text" as const, text: `Error: ${(error as Error).message}` }],
        isError: true,
      };
    }
    const rawUrl = (params as { url?: unknown }).url;
    const ctx = createToolContext(sessionHooks, typeof rawUrl === "string" ? rawUrl : undefined);
    // result_path only reaches here for tools registered with resultFile
    // (normalizeArgs rejects it for every other tool); the tool itself never sees it.
    // stripUse returns a copy, so deleting from it leaves `params` intact.
    const toolParams = stripUse(params) as Omit<T, "use"> & { result_path?: string };
    const resultPath = toolParams.result_path;
    delete toolParams.result_path;

    return toolContextStorage.run(ctx, async () => {
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            abortToolContext(ctx).catch(() => {
              // ignore — best-effort cleanup
            });
            reject(new Error(`Tool timed out after ${Math.round(timeoutMs / 1000)}s`));
          }, timeoutMs);
        });

        const result = await applyResultPath(
          await Promise.race([fn(toolParams), timeoutPromise]),
          resultPath,
        );
        // Fail-loud on a dropped mode: `use:` resolved hooks but no code path
        // consumed them (e.g. a mode passed to open_session / a session_id
        // tool / an attach_cdp session — those don't apply session hooks).
        // Surface a warning rather than silently no-op'ing a recognized param.
        if (sessionHooks.length > 0 && !ctx.hooksConsumed) {
          return appendModeWarning(result, params.use);
        }
        return result;
      } catch (error) {
        return {
          content: [{ type: "text" as const, text: `Error: ${compactErrorMessage((error as Error).message)}` }],
          isError: true,
        };
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }
    });
  };
}

export function createServer(config: ServerConfig = {}, registry?: PluginRegistry): McpServer {
  setLaunchConfig({
    launchTimeout: config.launchTimeout,
    launchRetries: config.launchRetries,
  });
  setBaseUrl(config.baseUrl);

  const toolTimeout = config.toolTimeout ?? 90000;

  const server = new McpServer(
    { name: "browser-mcp", version: VERSION },
    {
      instructions:
        "Selector syntax, for each `selector` parameter that points here and for selectors in `actions` steps: " +
        SELECTOR_SYNTAX,
    },
  );

  const defaultOutputDir = config.outputDir ?? ".browser";

  const wrap = <T extends { use?: UseParam }>(fn: (params: Omit<T, "use">) => Promise<any>) =>
    withTimeout<T>(toolTimeout, fn, registry);

  // Every tool goes through here: a loose schema keeps unknown arguments so
  // normalizeArgs can rename or reject them instead of zod dropping them.
  const register = (
    name: string,
    description: string,
    shape: Record<string, unknown>,
    handler: (params: any) => Promise<any>,
  ) => {
    const known = new Set(Object.keys(shape));
    const run = wrap(handler);
    server.registerTool(
      name,
      { description, inputSchema: z.object(shape as z.ZodRawShape).loose() } as any,
      (async (params: Record<string, unknown>) => {
        const n = normalizeArgs(name, known, params ?? {}, defaultOutputDir);
        if ("error" in n) {
          return { content: [{ type: "text" as const, text: `Error: ${n.error}` }], isError: true };
        }
        return runWatchingPrompts(name, n.params, () => run(n.params as any)).finally(trimMemoryWhenIdle);
      }) as any,
    );
  };

  // ---------- list_modes ----------
  server.tool(
    "list_modes",
    "List the modes loaded plugins register, for a tool's `use` param.",
    {},
    async () => {
      const modes = registry?.listModes() ?? [];
      if (modes.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: "No modes registered. Load plugins via BROWSER_MCP_PLUGINS to enable modes (e.g. BROWSER_MCP_PLUGINS=wp registers the \"wordpress\" mode).",
            },
          ],
        };
      }
      const payload = modes.map((m) => ({
        name: m.name,
        plugin: m.pluginName,
        description: m.description,
      }));
      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
      };
    },
  );

  // ---------- Core primitives (sessions, navigation, interaction, waits, reads, tabs, cookies/storage, capture, save, dialogs) ----------
  const primitives = allPrimitives();
  for (const [name, def] of Object.entries(primitives)) {
    register(name, def.description, def.schema, def.handler);
  }

  // Sessions outlive a single tool call; make sure process exit closes them.
  sessionManager.bindShutdownSignals();

  // ---------- Plugin-registered tools ----------
  if (registry) {
    for (const tool of registry.getTools()) {
      const schema = tool.resultFile ? { ...tool.schema, ...resultPathField() } : tool.schema;
      register(tool.name, tool.description, schema, tool.handler);
    }
  }

  return server;
}
