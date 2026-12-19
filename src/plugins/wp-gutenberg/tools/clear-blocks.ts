import { assertCanWrite, type WpSites } from "../../wp/sites.js";
import { resolveToolSite } from "../utils/site.js";
import { navigateToEditor, checkEditorError } from "../utils/editor.js";
import { clearBlocks, savePost } from "../utils/wp-data.js";
import { withGutenbergTarget, type GutenbergTargetParams } from "../utils/session.js";
import { err, json, type ToolResult } from "../../../utils/result.js";

export function createClearBlocksHandler(sites: WpSites) {
  return async (params: GutenbergTargetParams & {
    post_id: number;
    skip_save?: boolean;
    site?: string;
    allow_write?: boolean;
  }): Promise<ToolResult> => {
    const { post_id, skip_save = false, allow_write } = params;
    const site = resolveToolSite(sites, params);
    if (!skip_save) assertCanWrite(site, allow_write, "save the cleared post (or pass skip_save: true)");

    // Without a save, the cleared editor is the only result, and a one-shot browser loses it.
    return withGutenbergTarget(
      params,
      { tool: "wp-gutenberg_clear_blocks", site, post_id, changes_page: skip_save },
      async ({ target: { page } }) => {
        await navigateToEditor(page, post_id, site, sites);
        const editorError = await checkEditorError(page);
        if (editorError) return err(`Editor error: ${editorError}`);

        const cleared = await clearBlocks(page);
        const post = skip_save ? null : await savePost(page, allow_write);
        return json({ post_id, cleared_blocks: cleared, saved: !skip_save, ...(post ? { status: post.status } : {}) });
      },
    );
  };
}
