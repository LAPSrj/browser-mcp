import { assertCanWrite, type WpSites } from "../../wp/sites.js";
import { resolveToolSite } from "../utils/site.js";
import { navigateToEditor, checkEditorError } from "../utils/editor.js";
import { savePost, editPostStatus } from "../utils/wp-data.js";
import { withGutenbergTarget, type GutenbergTargetParams } from "../utils/session.js";
import { err, json, type ToolResult } from "../../../utils/result.js";

export function createPublishHandler(sites: WpSites) {
  return async (params: GutenbergTargetParams & {
    post_id: number;
    status?: string;
    site?: string;
    allow_write?: boolean;
  }): Promise<ToolResult> => {
    const { post_id, status = "publish", allow_write } = params;
    const site = resolveToolSite(sites, params);
    assertCanWrite(site, allow_write, "save or publish a post");

    return withGutenbergTarget(params, { tool: "wp-gutenberg_publish", site, post_id }, async ({ target: { page } }) => {
      await navigateToEditor(page, post_id, site, sites);
      const editorError = await checkEditorError(page);
      if (editorError) return err(`Editor error: ${editorError}`);

      // Skip the dispatches when the post already has the status and no
      // unsaved edits, so a re-run sends no REST calls.
      const currentStatus = await page.evaluate(() => {
        const wp = (window as any).wp;
        return wp.data.select("core/editor").getCurrentPost()?.status as string | undefined;
      });
      const statusNeedsChange = currentStatus !== status;
      if (statusNeedsChange) await editPostStatus(page, status);

      const isDirty = await page.evaluate(() => {
        const sel = (window as any).wp.data.select("core/editor");
        return typeof sel.isEditedPostDirty === "function" ? sel.isEditedPostDirty() : true;
      });

      const saved = statusNeedsChange || isDirty;
      const post = saved
        ? await savePost(page, allow_write)
        : await page.evaluate(() => {
          const p = (window as any).wp.data.select("core/editor").getCurrentPost();
          return { id: p.id as number, link: p.link as string, status: p.status as string };
        });
      return json({ post_id, saved, status: post.status, url: post.link });
    });
  };
}
