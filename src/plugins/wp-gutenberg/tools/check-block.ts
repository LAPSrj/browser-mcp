import path from "node:path";
import type { ConsoleMessage } from "playwright";
import { assertCanWrite, type WpSites } from "../../wp/sites.js";
import { resolveToolSite } from "../utils/site.js";
import { navigateToEditor, waitForBlockType, checkEditorError, settleEditorForCapture } from "../utils/editor.js";
import {
  insertBlock, getBlockInfoById, getPostContentClientId, isBlockRegistered,
  savePost, editPostStatus, getBlockFrontendHints,
} from "../utils/wp-data.js";
import { findBlockOnFrontend } from "../utils/frontend-locator.js";
import { walkAccessibilityTree } from "../../../utils/a11y-walker.js";
import { withGutenbergTarget, type GutenbergTargetParams } from "../utils/session.js";
import { navigateTo } from "../../../utils/navigate.js";
import { captureArea } from "../../../utils/capture.js";
import { resolveLocator } from "../../../utils/locator.js";
import { saveFile, generateFilename } from "../../../utils/file.js";
import { screenshotPng } from "../../../utils/device-page.js";
import { createPreviewBuffer } from "../../../utils/resize.js";
import { err, json, withNotes, type ToolResult } from "../../../utils/result.js";

/**
 * Comprehensive block validation tool. Inserts a block, checks registration,
 * validity, console errors, takes editor + frontend screenshots, and extracts
 * the frontend DOM for the block.
 */
export function createCheckBlockHandler(sites: WpSites, defaultOutputDir: string) {
  return async (params: GutenbergTargetParams & {
    post_id: number;
    block_name: string;
    attributes?: Record<string, unknown>;
    inner_blocks?: unknown[];
    frontend_selector?: string;
    output_dir?: string;
    site?: string;
    allow_write?: boolean;
  }): Promise<ToolResult> => {
    const { post_id, block_name, attributes, inner_blocks, frontend_selector, output_dir = defaultOutputDir, allow_write } = params;
    const site = resolveToolSite(sites, params);
    assertCanWrite(site, allow_write, "publish the test post");

    return withGutenbergTarget(params, { tool: "wp-gutenberg_check_block", site, post_id }, async ({ target: { page }, editor }) => {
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
      const notes: string[] = [];
      try {
        const results: Record<string, unknown> = { block_name };

        await navigateToEditor(page, post_id, site, sites);
        const editorError = await checkEditorError(page);
        if (editorError) return err(`Editor error: ${editorError}`);

        const registered = (await isBlockRegistered(page, block_name)) || (await waitForBlockType(page, block_name, 5000));
        results.is_registered = registered;
        if (!registered) {
          results.is_valid = false;
          results.console_errors = [...consoleErrors];
          return { ...json(results), _summary: `${block_name}: not registered, ${consoleErrors.length} console error(s).` };
        }

        // In template-locked FSE editing the outer store's top level is the
        // locked template canvas, and an insert there is silently rejected,
        // which would read as an invalid block. Insert into the editable post
        // body (core/post-content) when there is one.
        const postContentClientId = await getPostContentClientId(page);
        const clientId = await insertBlock(page, block_name, attributes, undefined, postContentClientId ?? undefined, inner_blocks);
        await page.waitForTimeout(500);

        // Looked up by clientId, so a block at any depth (incl. inside core/post-content) is found.
        const inserted = await getBlockInfoById(page, clientId);
        results.client_id = clientId;
        results.is_valid = inserted?.is_valid ?? false;
        results.block_attributes = inserted?.attributes;

        notes.push(...(await settleEditorForCapture(page)));
        const editorPng = await screenshotPng(page);
        const editorFilename = generateFilename({ prefix: "gutenberg-check-editor", browser: "chromium", extension: "png" });
        results.editor_screenshot = await saveFile(path.join(output_dir, editorFilename), editorPng);
        results.editor_screenshot_preview = await saveFile(
          path.join(output_dir, editorFilename.replace(".png", "-preview.png")),
          createPreviewBuffer(editorPng),
        );

        await editPostStatus(page, "publish");
        const post = await savePost(page, allow_write);
        results.post_url = post.link;

        if (post.link) {
          // Read before leaving the editor: the default class, the instance's
          // className and the classes the block renders with in the editor.
          const hints = await getBlockFrontendHints(page, block_name, clientId);

          await editor.leave();
          await navigateTo(page, post.link);

          const frontend = await captureArea(page, { full_page: true });
          if (frontend.settle_warning) notes.push(`Frontend: ${frontend.settle_warning}`);
          const frontendFilename = generateFilename({ prefix: "gutenberg-check-frontend", browser: "chromium", extension: "png" });
          results.frontend_screenshot = await saveFile(path.join(output_dir, frontendFilename), frontend.png);
          results.frontend_screenshot_preview = await saveFile(
            path.join(output_dir, frontendFilename.replace(".png", "-preview.png")),
            createPreviewBuffer(frontend.png),
          );

          // Every match, so a block inserted several times is reported each time.
          const lookup = await findBlockOnFrontend(page, hints, frontend_selector);
          if (lookup.matches.length > 0) {
            results.frontend_html = lookup.matches.map((m) => m.html);
            results.frontend_matched_by = lookup.matches[0].matchedBy;
            results.frontend_match_count = lookup.matches.length;
          } else {
            results.frontend_html = null;
            results.frontend_tried_selectors = lookup.triedSelectors;
            results.frontend_hints = {
              default_class_name: hints.defaultClassName,
              custom_class_name: hints.customClassName,
              supports_class_name: hints.supportsClassName,
              editor_dom_classes: hints.editorDomClasses,
            };
          }

          // The accessibility tree of the block, or of the page body when it wasn't found.
          const matched = lookup.matches[0]?.matchedBy;
          try {
            const tree = await walkAccessibilityTree(matched ? resolveLocator(page, matched) : page);
            if (tree) results.accessibility_snapshot = tree;
          } catch {
            // evaluate() fails if the page navigates meanwhile
          }
        }

        // Read before going back to the editor, so the editor reload doesn't add its own.
        results.console_errors = [...consoleErrors];

        const frontendPart = results.frontend_html === undefined
          ? "no frontend URL"
          : results.frontend_html === null
            ? "block not found on the frontend"
            : `${results.frontend_match_count} frontend match(es) by ${results.frontend_matched_by}`;
        return withNotes(
          {
            ...json(results),
            _summary:
              `${block_name}: registered ${results.is_registered}, valid ${results.is_valid}, ${frontendPart}, ` +
              `${consoleErrors.length} console error(s). Editor: ${results.editor_screenshot}` +
              (results.frontend_screenshot ? ` | Frontend: ${results.frontend_screenshot}` : ""),
          },
          notes,
        );
      } finally {
        page.off("console", onConsole);
        page.off("pageerror", onPageError);
      }
    });
  };
}
