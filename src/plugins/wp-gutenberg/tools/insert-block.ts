import path from "node:path";
import type { ConsoleMessage } from "playwright";
import { assertCanWrite, type WpSites } from "../../wp/sites.js";
import { resolveToolSite } from "../utils/site.js";
import { navigateToEditor, waitForBlockType, checkEditorError, settleEditorForCapture } from "../utils/editor.js";
import { insertBlock, getBlocks, getBlockInfoById, getPostContentClientId, isBlockRegistered, savePost } from "../utils/wp-data.js";
import { withGutenbergTarget, type GutenbergTargetParams } from "../utils/session.js";
import { saveFile, generateFilename } from "../../../utils/file.js";
import { screenshotPng } from "../../../utils/device-page.js";
import { createPreviewBuffer } from "../../../utils/resize.js";
import { err, json, withNotes, type ToolResult } from "../../../utils/result.js";

export function createInsertBlockHandler(sites: WpSites, defaultOutputDir: string) {
  return async (params: GutenbergTargetParams & {
    post_id: number;
    block_name: string;
    attributes?: Record<string, unknown>;
    inner_blocks?: unknown[];
    index?: number;
    root_client_id?: string;
    save?: boolean;
    screenshot?: boolean;
    output_dir?: string;
    site?: string;
    allow_write?: boolean;
  }): Promise<ToolResult> => {
    const {
      post_id,
      block_name,
      attributes,
      inner_blocks,
      index,
      root_client_id,
      save = false,
      screenshot = true,
      output_dir = defaultOutputDir,
      allow_write,
    } = params;

    const site = resolveToolSite(sites, params);
    if (save) assertCanWrite(site, allow_write, "save the post (or omit save: true)");

    // An unsaved insert lives only in the editor, which a one-shot browser loses.
    return withGutenbergTarget(
      params,
      { tool: "wp-gutenberg_insert_block", site, post_id, changes_page: !save },
      async ({ target: { page } }) => {
        const consoleErrors: string[] = [];
        // Removed in finally, or each call on a session would leave its listeners on the page.
        const onConsole = (msg: ConsoleMessage) => {
          if (msg.type() === "error") consoleErrors.push(msg.text());
        };
        const onPageError = (e: Error) => {
          consoleErrors.push(e.message);
        };
        page.on("console", onConsole);
        page.on("pageerror", onPageError);
        try {
          await navigateToEditor(page, post_id, site, sites);
          const editorError = await checkEditorError(page);
          if (editorError) return err(`Editor error: ${editorError}`);

          if (!(await isBlockRegistered(page, block_name)) && !(await waitForBlockType(page, block_name, 5000))) {
            return err(`Block type "${block_name}" is not registered. Make sure the plugin providing this block is activated.`);
          }

          // In template-locked FSE editing the outer store's top level is the
          // locked template canvas, and an insert there is silently rejected.
          // Insert into the editable post body (core/post-content) unless the
          // caller named a parent.
          const root = root_client_id ?? (await getPostContentClientId(page)) ?? undefined;
          const clientId = await insertBlock(page, block_name, attributes, index, root, inner_blocks);
          await page.waitForTimeout(500);

          const post = save ? await savePost(page, allow_write) : null;
          // Looked up by clientId, so a block in the post body under core/post-content is found too.
          const inserted = await getBlockInfoById(page, clientId);
          const blocks = await getBlocks(page);

          const notes: string[] = [];
          let screenshotPaths: { screenshot: string; screenshot_preview: string } | undefined;
          if (screenshot) {
            notes.push(...(await settleEditorForCapture(page)));
            const png = await screenshotPng(page);
            const filename = generateFilename({ prefix: "gutenberg-insert", browser: "chromium", extension: "png" });
            screenshotPaths = {
              screenshot: await saveFile(path.join(output_dir, filename), png),
              screenshot_preview: await saveFile(path.join(output_dir, filename.replace(".png", "-preview.png")), createPreviewBuffer(png)),
            };
          }

          return withNotes(
            json({
              block: inserted ?? { client_id: clientId, name: block_name },
              top_level_block_count: blocks.length,
              saved: !!post,
              ...(post ? { post_url: post.link, status: post.status } : {}),
              ...(screenshotPaths ?? {}),
              console_errors: consoleErrors,
            }),
            notes,
          );
        } finally {
          page.off("console", onConsole);
          page.off("pageerror", onPageError);
        }
      },
    );
  };
}
