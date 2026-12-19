import { allPrimitives, type PrimitiveDef } from "./core/primitives.js";
import type { PluginRegistry } from "./plugins/registry.js";
import { resolveModes, stripUse, type UseParam } from "./utils/resolve-modes.js";
import { toolContextStorage, createToolContext } from "./utils/browser.js";
import { applyResultPath } from "./utils/result-file.js";
import { setBaseUrl } from "./utils/url.js";
import { normalizeArgs } from "./server.js";

function printUsage(pluginTools: string[] = []): void {
  const pluginSection =
    pluginTools.length > 0
      ? `\nPlugin tools (enabled via BROWSER_MCP_PLUGINS):\n${pluginTools.map((t) => `  ${t}`).join("\n")}\n`
      : "";

  console.log(`browser-mcp — A real browser for AI agents

Usage:
  browser-mcp <tool> [options]     Run a tool directly
  browser-mcp                      Start as MCP server (stdio)

Each CLI command is its own process, so sessions close when it exits: page
tools run with --url in a one-shot browser.

Core tools:
  screenshot              Capture the window, full page, a clip or one element (--browsers/--viewports for several)
  navigate                Go to a URL and return its status and title
  dom_query               Read elements: rect, text, html, attributes, computed styles
  page_metadata           Title, meta tags, Open Graph, favicon (--json_ld=true for JSON-LD blocks)
  save_page               Save the page as PDF or HTML (--format=pdf|html)
  click, type_text, press_key, hover, scroll, drag, select_option, check, upload_file
  wait                    Wait for --ms, --selector, --url_pattern or --load_state
  list_modes              List plugin-provided modes available via --use

Session tools (MCP server only; a CLI process can't keep a session):
  open_session, close_session, list_sessions, set_window, emulate_media,
  tabs, cookies, storage, downloads, list_prompts, respond_prompt, watches

Page watches (create one with the watches MCP tool, action "watch"):
  watch --name=<name>     Start the watcher if it isn't running, print new events as JSON lines,
                          end with VERDICT: EVENTS | NONE | TIMEOUT | ENDED | ERROR (exit 0/0/2/3/1)
        --wait            Wait for the next event when there are none
        --timeout=<ms>    Give up waiting after this long (default: no limit)
        --follow          Keep printing events until the watch ends
  watch                   List watches
  unwatch --name=<name>   Stop the watcher and delete the watch
${pluginSection}
Options are passed as --key=value or --key value. JSON values are supported.

Plugins:
  dev                   Developer tools (evaluate_script, page_log, compare,
                        computed_styles, accessibility_snapshot, ...).
  design-compare        design_audit.
  wp                    WordPress login session; registers the "wordpress" mode
                        for use= in any tool.
  wp-gutenberg          Gutenberg editor workflows (depends on wp).
                        Tools: wp-gutenberg_insert_block, wp-gutenberg_get_blocks, ...

Use plugin-provided modes with --use=<mode>. Example:
  BROWSER_MCP_PLUGINS=wp browser-mcp screenshot --url=https://site.com/wp-admin/ --use=wordpress

Examples:
  browser-mcp screenshot --url=https://example.com
  browser-mcp screenshot --url=https://example.com --full_page=true
  browser-mcp screenshot --url=https://example.com --selector=h1
  BROWSER_MCP_PLUGINS=dev browser-mcp evaluate_script --url=https://example.com --script="return document.title"
`);
}

export function parseArgs(args: string[]): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  let i = 0;

  while (i < args.length) {
    const arg = args[i];
    if (!arg.startsWith("--")) {
      i++;
      continue;
    }

    let key: string;
    let value: string;

    if (arg.includes("=")) {
      const eqIdx = arg.indexOf("=");
      key = arg.substring(2, eqIdx);
      value = arg.substring(eqIdx + 1);
    } else {
      key = arg.substring(2);
      if (i + 1 < args.length && !args[i + 1].startsWith("--")) {
        i++;
        value = args[i];
      } else {
        result[key] = true;
        i++;
        continue;
      }
    }

    try {
      result[key] = JSON.parse(value);
    } catch {
      result[key] = value;
    }

    i++;
  }

  return result;
}

export async function runCli(
  args: string[],
  registry?: PluginRegistry,
  config: { outputDir?: string; baseUrl?: string } = {},
): Promise<void> {
  const toolName = args[0];
  const outputDir = config.outputDir ?? ".browser";
  setBaseUrl(config.baseUrl);
  // Built after setBaseUrl, so url descriptions and relative URLs use the base URL.
  const primitiveDefs = allPrimitives();
  const CORE_TOOLS = ["list_modes", ...Object.keys(primitiveDefs)];
  const pluginToolNames = registry?.getTools().map((t) => t.name) ?? [];

  if (toolName === "--help" || toolName === "-h" || toolName === "help") {
    printUsage(pluginToolNames);
    return;
  }

  const isCore = CORE_TOOLS.includes(toolName);
  const isPlugin = pluginToolNames.includes(toolName);

  if (!isCore && !isPlugin) {
    console.error(`Unknown tool: ${toolName}`);
    const allTools = [...CORE_TOOLS, ...pluginToolNames].join(", ");
    console.error(`Available tools: ${allTools}`);
    console.error(`Run with --help for usage.`);
    process.exit(1);
  }

  const params = parseArgs(args.slice(1));

  let sessionHooks;
  try {
    sessionHooks = resolveModes(params.use as UseParam, registry);
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    process.exit(1);
  }
  const { result_path: resultPath, ...rest }: Record<string, unknown> = stripUse(
    params as { use?: UseParam },
  );
  let toolParams: Record<string, unknown> = rest;
  // Same argument check as the server: camelCase names map to snake_case,
  // unknown names fail, and output_dir defaults to BROWSER_MCP_OUTPUT_DIR.
  const schema = primitiveDefs[toolName]?.schema ?? registry?.getTools().find((t) => t.name === toolName)?.schema;
  if (schema) {
    const n = normalizeArgs(toolName, new Set(Object.keys(schema)), toolParams, outputDir);
    if ("error" in n) {
      console.error(`Error: ${n.error}`);
      process.exit(1);
    }
    toolParams = n.params;
  }
  if (toolName === "list_modes") toolParams._registry = registry;
  const ctx = createToolContext(
    sessionHooks,
    typeof toolParams.url === "string" ? toolParams.url : undefined,
  );

  try {
    const result = await applyResultPath(
      await toolContextStorage.run(ctx, () =>
        isCore ? runCoreTool(primitiveDefs, toolName, toolParams) : runPluginTool(toolName, toolParams, registry!),
      ),
      typeof resultPath === "string" ? resultPath : undefined,
    );

    for (const item of result.content) {
      if (item.type === "text") {
        console.log(item.text);
      } else if (item.type === "image") {
        console.log(`[Image saved — base64 length: ${(item as unknown as { data: string }).data.length}]`);
      }
    }
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    process.exit(1);
  }
}

async function runCoreTool(
  defs: Record<string, PrimitiveDef>,
  name: string,
  params: Record<string, unknown>,
): Promise<{ content: Array<{ type: string; [key: string]: unknown }> }> {
  if (name !== "list_modes") return await defs[name].handler(params);
  const registry = (params as { _registry?: PluginRegistry })._registry;
  const modes = registry?.listModes() ?? [];
  if (modes.length === 0) {
    return { content: [{ type: "text", text: "No modes registered. Load plugins via BROWSER_MCP_PLUGINS." }] };
  }
  const payload = modes.map((m) => ({ name: m.name, plugin: m.pluginName, description: m.description }));
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

async function runPluginTool(
  name: string,
  params: Record<string, unknown>,
  registry: PluginRegistry,
): Promise<{ content: Array<{ type: string; [key: string]: unknown }> }> {
  const tool = registry.getTools().find((t) => t.name === name);
  if (!tool) throw new Error(`Unknown plugin tool: ${name}`);
  return await tool.handler(params);
}
