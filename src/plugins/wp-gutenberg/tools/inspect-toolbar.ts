import type { WpSites } from "../../wp/sites.js";
import { resolveToolSite } from "../utils/site.js";
import { navigateToEditor, checkEditorError } from "../utils/editor.js";
import { selectBlock, resolveEditorBlock } from "../utils/wp-data.js";
import { withGutenbergTarget, type GutenbergTargetParams } from "../utils/session.js";
import { err, json, type ToolResult } from "../../../utils/result.js";

/**
 * Select a block in the editor and return a structured list of the buttons
 * that appear in its block toolbar. Useful for asserting "N toolbar buttons
 * registered" / "button X has the expected label" without pixel screenshots.
 */
export function createInspectToolbarHandler(sites: WpSites) {
  return async (params: GutenbergTargetParams & {
    post_id: number;
    block_index?: number;
    client_id?: string;
    block_path?: number[];
    site?: string;
  }): Promise<ToolResult> => {
    const { post_id, block_index, client_id, block_path } = params;
    const site = resolveToolSite(sites, params);

    return withGutenbergTarget(params, { tool: "wp-gutenberg_inspect_toolbar", site, post_id }, async ({ target: { page } }) => {
      await navigateToEditor(page, post_id, site, sites);
      const editorError = await checkEditorError(page);
      if (editorError) return err(`Editor error: ${editorError}`);

      const block = await resolveEditorBlock(page, { client_id, block_path, block_index });
      if ("error" in block) return err(block.error);

      await selectBlock(page, block.clientId);
      await page.waitForTimeout(400);

      const toolbar = await page.evaluate(() => {
        // Block toolbar renders in the parent document (outside the editor
        // canvas iframe). It appears as a .block-editor-block-toolbar node
        // containing .components-toolbar-group children of buttons.
        const toolbarEl = document.querySelector(".block-editor-block-toolbar");
        if (!toolbarEl) return { found: false, groups: [], buttons: [] };

        const groups: Array<{ label: string | null; button_count: number }> = [];
        const buttons: Array<{
          group: string | null;
          label: string;
          aria_label: string | null;
          aria_pressed: string | null;
          aria_expanded: string | null;
          disabled: boolean;
          has_icon: boolean;
          class_name: string;
        }> = [];
        const describe = (b: HTMLButtonElement, group: string | null) => {
          const ariaLabel = b.getAttribute("aria-label");
          const text = (b.textContent ?? "").trim();
          buttons.push({
            group,
            label: ariaLabel?.trim() || text || "(unlabeled)",
            aria_label: ariaLabel,
            aria_pressed: b.getAttribute("aria-pressed"),
            aria_expanded: b.getAttribute("aria-expanded"),
            disabled: b.disabled,
            has_icon: !!b.querySelector("svg"),
            class_name: b.className,
          });
        };

        for (const g of toolbarEl.querySelectorAll(".components-toolbar-group, .components-toolbar")) {
          const groupLabel = g.getAttribute("aria-label") || null;
          const btns = g.querySelectorAll<HTMLButtonElement>("button");
          groups.push({ label: groupLabel, button_count: btns.length });
          for (const b of btns) describe(b, groupLabel);
        }
        // Some toolbars put buttons directly under the toolbar element
        // without a .components-toolbar-group wrapper. Capture those too.
        for (const b of toolbarEl.querySelectorAll<HTMLButtonElement>(":scope > button")) describe(b, null);

        return { found: true, groups, buttons };
      });

      const result = {
        client_id: block.clientId,
        block_name: block.name,
        toolbar_found: toolbar.found,
        group_count: toolbar.groups.length,
        groups: toolbar.groups,
        button_count: toolbar.buttons.length,
        buttons: toolbar.buttons,
      };
      const res = json(result);
      if (!toolbar.found) {
        res.content.push({
          type: "text",
          text: `No toolbar found for block ${block.clientId}: the block isn't selected or the editor UI hasn't rendered yet.`,
        });
      }
      return res;
    });
  };
}
