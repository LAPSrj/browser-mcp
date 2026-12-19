import type { WpSites } from "../../wp/sites.js";
import { resolveToolSite } from "../utils/site.js";
import { navigateToEditor, checkEditorError } from "../utils/editor.js";
import { getBlocks } from "../utils/wp-data.js";
import { withGutenbergTarget, type GutenbergTargetParams } from "../utils/session.js";
import { err, json, type ToolResult } from "../../../utils/result.js";

export function createGetBlocksHandler(sites: WpSites) {
  return async (params: GutenbergTargetParams & {
    post_id: number;
    include_inner?: boolean;
    site?: string;
  }): Promise<ToolResult> => {
    const { post_id, include_inner = false } = params;
    const site = resolveToolSite(sites, params);
    return withGutenbergTarget(params, { tool: "wp-gutenberg_get_blocks", site, post_id }, async ({ target }) => {
      await navigateToEditor(target.page, post_id, site, sites);
      const editorError = await checkEditorError(target.page);
      if (editorError) return err(`Editor error: ${editorError}`);
      return json(await getBlocks(target.page, include_inner));
    });
  };
}
