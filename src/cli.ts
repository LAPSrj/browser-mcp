import { screenshotTool } from "./core/screenshot.js";
import { elementScreenshotTool } from "./core/element-screenshot.js";
import { allPrimitives } from "./core/primitives.js";
import type { PluginRegistry } from "./plugins/registry.js";
import { resolveModes, stripUse, type UseParam } from "./utils/resolve-modes.js";
import { toolContextStorage, createToolContext } from "./utils/browser.js";
import { applyResultPath } from "./utils/result-file.js";

const primitiveDefs = allPrimitives();
const PRIMITIVE_NAMES = Object.keys(primitiveDefs);
const STATIC_CORE = ["multi_screenshot", "element_screenshot", "list_modes"] as const;
const CORE_TOOLS = [...STATIC_CORE, ...PRIMITIVE_NAMES];

function printUsage(pluginTools: string[] = []): void {
  const pluginSection =
    pluginTools.length > 0
      ? `\nPlugin tools (enabled via BROWSER_MCP_PLUGINS):\n${pluginTools.map((t) => `  ${t}`).join("\n")}\n`
      : "";

  console.log(`browser-mcp — A real browser for AI agents

Usage:
  browser-mcp <tool> [options]     Run a tool directly
  browser-mcp                      Start as MCP server (stdio)

Core tools:
  multi_screenshot        Take screenshots of a URL (one-shot, multi-browser/viewport)
  element_screenshot      Screenshot a specific element
  list_modes              List plugin-provided modes available via --use

Session lifecycle:
  open_session            Open a persistent session (reusable across calls). Returns session_id.
  close_session           Close a persistent session. Returns video paths if recorded.
  list_sessions           List open sessions with TTLs and tabs.

Navigation:
  navigate                Go to a URL (session_id optional; one-shot browser when omitted)
  wait                    Sleep

Page primitives (session-only):
  go_back, go_forward, reload
  click, type_text, press_key, hover, scroll, drag
  select_option, check, uncheck, upload_file, click_to_upload, drop_to_upload
  wait_for_selector, wait_for_url, wait_for_load_state

Reads (session-only):  get_text, get_attribute, get_html, get_url

Tabs (session-only):
  open_tab, switch_tab, list_tabs, close_tab

Cookies + storage (session-only):
  get_cookies, set_cookies, clear_cookies
  get_storage, set_storage, clear_storage

Capture + save (session-only):
  save_pdf, save_html

Dialogs:
  handle_next_dialog

Downloads (session-only):
  wait_for_download, list_downloads, set_download_dir

Page watches (create one with the watch_page MCP tool):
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
  dev                   Enables dev tools (evaluate_script, console_capture,
                        network_log, dom_snapshot, accessibility_snapshot,
                        computed_styles, performance_metrics, visual_diff,
                        compare_screenshot, compare_element, schema_extract,
                        page_metadata).
  wp                    WordPress login session; registers the "wordpress" mode
                        for use= in any tool.
  wp-gutenberg          Gutenberg editor workflows (depends on wp).
                        Tools: wp-gutenberg_insert_block, wp-gutenberg_get_blocks, ...

Use plugin-provided modes with --use=<mode>. Example:
  BROWSER_MCP_PLUGINS=wp browser-mcp multi_screenshot --url=https://site.com/wp-admin/ --use=wordpress

Examples:
  browser-mcp multi_screenshot --url=https://example.com
  browser-mcp multi_screenshot --url=https://example.com --fullPage=true
  browser-mcp element_screenshot --url=https://example.com --selector=h1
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

export async function runCli(args: string[], registry?: PluginRegistry, outputDir = ".browser"): Promise<void> {  const toolName = args[0];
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
  const { result_path: resultPath, ...toolParams }: Record<string, unknown> = stripUse(
    params as { use?: UseParam },
  );
  if (toolName === "list_modes") toolParams._registry = registry;
  // Same default folder as the server (BROWSER_MCP_OUTPUT_DIR). Tools without
  // a schema here (multi_screenshot, element_screenshot) take outputDir.
  const schema = PRIMITIVE_NAMES.includes(toolName)
    ? primitiveDefs[toolName].schema
    : registry?.getTools().find((t) => t.name === toolName)?.schema;
  for (const key of schema ? ["output_dir", "outputDir"].filter((k) => k in schema) : ["outputDir"]) {
    toolParams[key] ??= outputDir;
  }
  const ctx = createToolContext(
    sessionHooks,
    typeof toolParams.url === "string" ? toolParams.url : undefined,
  );

  try {
    const result = await applyResultPath(
      await toolContextStorage.run(ctx, () =>
        isCore ? runCoreTool(toolName, toolParams) : runPluginTool(toolName, toolParams, registry!),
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
  name: string,
  params: Record<string, unknown>,
): Promise<{ content: Array<{ type: string; [key: string]: unknown }> }> {
  if (PRIMITIVE_NAMES.includes(name)) {
    return await primitiveDefs[name].handler(params);
  }
  switch (name) {
    case "multi_screenshot":
      return await screenshotTool(params as any);
    case "element_screenshot":
      return await elementScreenshotTool(params as any);
    case "list_modes": {
      const registry = (params as { _registry?: PluginRegistry })._registry;
      const modes = registry?.listModes() ?? [];
      if (modes.length === 0) {
        return { content: [{ type: "text", text: "No modes registered. Load plugins via BROWSER_MCP_PLUGINS." }] };
      }
      const payload = modes.map((m) => ({
        name: m.name,
        plugin: m.pluginName,
        description: m.description,
      }));
      return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
    }
    default:
      throw new Error(`Unknown core tool: ${name}`);
  }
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
