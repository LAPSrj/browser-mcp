import type { ConsoleMessage } from "playwright";
import type { WpSites } from "../../wp/sites.js";
import { resolveToolSite } from "../utils/site.js";
import { navigateToEditor, checkEditorError } from "../utils/editor.js";
import { withGutenbergTarget, type GutenbergTargetParams } from "../utils/session.js";
import { evaluateScript } from "../../../utils/actions.js";
import { isInternalConsoleMessage } from "../../../utils/internal-console.js";
import { err, type ToolResult } from "../../../utils/result.js";

/**
 * Run arbitrary JS inside an authenticated Gutenberg editor page and return
 * its result. The one-shot browser is logged in to the site, unlike core
 * evaluate_script, which hits the /wp-admin login wall without a session.
 *
 * Captures console.* calls and runtime errors alongside the return value so
 * multi-step debugging scripts (selection inspection, wp.data probing) can
 * log intermediate state without a separate console capture.
 */
export function createEvaluateHandler(sites: WpSites) {
  return async (params: GutenbergTargetParams & {
    post_id: number;
    script: string;
    wait_for_editor?: boolean;
    site?: string;
  }): Promise<ToolResult> => {
    const { post_id, script, wait_for_editor = true } = params;
    const site = resolveToolSite(sites, params);

    // Scripts can change the editor's state, which a one-shot browser loses.
    return withGutenbergTarget(params, { tool: "wp-gutenberg_evaluate", site, post_id, changes_page: true }, async ({ target: { page } }) => {
      const consoleEntries: Array<{ type: string; text: string }> = [];
      const pageErrors: string[] = [];
      // Removed in finally, or each call on a session would leave its
      // listeners on the page.
      const onConsole = (msg: ConsoleMessage) => {
        if (isInternalConsoleMessage(msg)) return;
        consoleEntries.push({ type: msg.type(), text: msg.text() });
      };
      const onPageError = (e: Error) => {
        pageErrors.push(e.message);
      };
      page.on("console", onConsole);
      page.on("pageerror", onPageError);
      try {
        await navigateToEditor(page, post_id, site, sites);
        const editorError = await checkEditorError(page);
        if (editorError) return err(`Editor error: ${editorError}`);

        if (wait_for_editor) {
          // navigateToEditor already waits for wp.data and the canvas
          // iframe's document, so this is a cheap second check.
          await page.waitForFunction(
            () => typeof (window as any).wp !== "undefined" && (window as any).wp.data,
            { timeout: 15000 },
          );
        }

        let value: unknown = undefined;
        let scriptError: string | undefined;
        try {
          value = await evaluateScript(page, script);
        } catch (e) {
          scriptError = (e as Error).message;
        }

        // Small settle window so deferred console events raised by the
        // script itself are captured before returning.
        await page.waitForTimeout(200);

        const errors = scriptError ? [...pageErrors, scriptError] : pageErrors;
        let text: string;
        const notes: string[] = [];
        try {
          text = JSON.stringify({ value, console: consoleEntries, errors }, null, 2);
        } catch {
          // Circular / non-serializable return value.
          text = JSON.stringify({ value: String(value), console: consoleEntries, errors }, null, 2);
          notes.push("The script's return value wasn't JSON-serializable, so value is its String() form.");
        }
        return {
          content: [{ type: "text", text }, ...notes.map((n) => ({ type: "text", text: n }))],
          isError: scriptError !== undefined,
        };
      } finally {
        page.off("console", onConsole);
        page.off("pageerror", onPageError);
      }
    });
  };
}
