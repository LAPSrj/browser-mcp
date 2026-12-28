import path from "node:path";
import type { Page } from "playwright";
import { PNG } from "pngjs";
import { assertCanWrite, type WpSites } from "../../wp/sites.js";
import { resolveToolSite } from "../utils/site.js";
import { navigateToEditor, getEditorFrame, checkEditorError, settleEditorForCapture } from "../utils/editor.js";
import {
  getBlocks,
  selectBlock,
  resolveEditorBlock,
  getBlockFrontendHints,
  savePost,
  editPostStatus,
  type BlockInfo,
} from "../utils/wp-data.js";
import { findBlockOnFrontend } from "../utils/frontend-locator.js";
import { withGutenbergTarget, type GutenbergTargetParams } from "../utils/session.js";
import { sessionManager } from "../../../core/sessions.js";
import { navigateTo } from "../../../utils/navigate.js";
import { captureArea, type Capture, type Padding } from "../../../utils/capture.js";
import { checkSide, isLiveSide, loadSide, annotateSides, type CompareSide } from "../../../utils/compare-side.js";
import { applyMask, computeMaskCoverage, type MaskRegion } from "../../../utils/mask.js";
import { annotateClusters } from "../../../utils/cluster-dom-hints.js";
import { diffImages, diffResultFields, diffAreas, saveDiffImage, type DiffSettings } from "../../../utils/diff.js";
import { saveFile, generateFilename } from "../../../utils/file.js";
import { screenshotPng } from "../../../utils/device-page.js";
import { createPreviewBuffer } from "../../../utils/resize.js";
import { err, json, withNotes, type ToolResult } from "../../../utils/result.js";

const TOOL = "wp-gutenberg_screenshot_block";

interface IgnoreRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  mode?: "invisible" | "position-only";
  reason?: string;
}

export interface ScreenshotBlockParams extends GutenbergTargetParams, DiffSettings {
  post_id: number;
  block_index?: number;
  client_id?: string;
  block_path?: number[];
  block_anchor?: string;
  context?: "editor" | "frontend" | "both";
  save_before_frontend?: boolean;
  hide_editor_chrome?: boolean;
  output_dir?: string;
  frontend_selector?: string;
  frontend_padding?: Padding;
  frontend_crop?: boolean;
  expected?: CompareSide;
  ignore_regions?: IgnoreRegion[];
  summary_only?: boolean;
  site?: string;
  allow_write?: boolean;
}

/**
 * Capture one block in the editor and/or on the frontend. With `expected`
 * (a PNG or a live page), the frontend capture is the actual side of a pixel
 * diff, with the same result fields as compare.
 */
export function createScreenshotBlockHandler(sites: WpSites, defaultOutputDir: string) {
  return async (params: ScreenshotBlockParams): Promise<ToolResult> => {
    const {
      post_id,
      block_index,
      client_id,
      block_path,
      block_anchor,
      expected,
      save_before_frontend = true,
      hide_editor_chrome = false,
      output_dir = defaultOutputDir,
      frontend_selector,
      frontend_padding,
      frontend_crop = true,
      summary_only = false,
      allow_write,
    } = params;
    const context = params.context ?? (expected ? "frontend" : "editor");

    if (expected) {
      if (context === "editor") {
        return err('expected compares the frontend capture, so it needs context "frontend" or "both".');
      }
      checkSide(expected, "expected");
    }
    if (frontend_padding !== undefined && !frontend_crop) {
      return err("frontend_padding applies only when the frontend capture is cropped to the block (frontend_crop: true).");
    }

    const site = resolveToolSite(sites, params);
    if (context !== "editor" && save_before_frontend) {
      assertCanWrite(site, allow_write, "publish the post before reading the frontend (or pass save_before_frontend: false)");
    }

    return withGutenbergTarget(params, { tool: TOOL, site, post_id }, async ({ target, editor }) => {
      const { page } = target;
      if (expected && isLiveSide(expected) && (expected.session_id || expected.tab_id)) {
        const other = sessionManager.resolve(expected.session_id, expected.tab_id);
        if (other.tab_id === target.tab_id) {
          return err("expected points at the tab this tool works in. Open the expected page in another tab (tabs open) or session.");
        }
      }
      const notes: string[] = [];
      const result: Record<string, unknown> = { post_id };

      await navigateToEditor(page, post_id, site, sites);
      const editorError = await checkEditorError(page);
      if (editorError) return err(`Editor error: ${editorError}`);

      let anchorClientId: string | undefined;
      if (!client_id && block_anchor) {
        anchorClientId = findByAnchor(await getBlocks(page, true), block_anchor) ?? undefined;
        if (!anchorClientId) return err(`Block not found in the editor tree: no block with anchor "${block_anchor}".`);
      }
      const block = await resolveEditorBlock(page, { client_id: client_id ?? anchorClientId, block_path, block_index });
      if ("error" in block) return err(block.error);
      result.block_name = block.name;
      result.client_id = block.clientId;

      // --- Editor capture ---
      if (context === "editor" || context === "both") {
        if (hide_editor_chrome) await hideEditorChrome(page);
        else await selectBlock(page, block.clientId);
        await page.waitForTimeout(300);

        const blockSelector = `[data-block="${block.clientId}"]`;
        const canvas = await getEditorFrame(page);
        const selector = canvas === page ? blockSelector : `iframe[name="editor-canvas"] >>> ${blockSelector}`;
        let png: Buffer;
        let area: "block" | "window";
        try {
          const cap = await captureArea(page, { selector });
          if (cap.settle_warning) notes.push(`Editor: ${cap.settle_warning}`);
          png = cap.png;
          area = "block";
        } catch (e) {
          notes.push(...(await settleEditorForCapture(page)));
          png = await screenshotPng(page);
          area = "window";
          notes.push(`Couldn't capture the block in the editor (${(e as Error).message.split("\n")[0]}), so the editor window was captured instead.`);
        }
        const filename = generateFilename({ prefix: "gutenberg-block-editor", browser: "chromium", extension: "png" });
        result.editor = {
          screenshot: await saveFile(path.join(output_dir, filename), png),
          ...(summary_only ? {} : { screenshot_preview: await saveFile(path.join(output_dir, filename.replace(".png", "-preview.png")), createPreviewBuffer(png)) }),
          area,
        };
      }
      if (context === "editor") return withNotes(json(result), notes);

      // --- Frontend capture ---
      if (save_before_frontend) {
        await editPostStatus(page, "publish");
        await savePost(page, allow_write);
      }
      const frontendUrl = await page.evaluate(
        () => (window as any).wp.data.select("core/editor").getCurrentPost()?.link as string | undefined,
      );
      if (!frontendUrl) {
        return withNotes(
          expected ? err("Couldn't find the post's frontend URL; the post may not be published.") : json(result),
          expected ? [] : [...notes, "Couldn't find the post's frontend URL; the post may not be published."],
        );
      }
      // Read while wp.data is available in the editor.
      const hints = await getBlockFrontendHints(page, block.name, block.clientId);

      await editor.leave();
      await navigateTo(page, frontendUrl);

      let cap: Capture | undefined;
      let matchedBy: string | undefined;
      let matchCount: number | undefined;
      if (frontend_crop) {
        const lookup = await findBlockOnFrontend(page, hints, frontend_selector);
        if (lookup.matches.length > 0) {
          matchedBy = lookup.matches[0].matchedBy;
          matchCount = lookup.matches.length;
          cap = await captureArea(page, { selector: matchedBy, padding: frontend_padding });
        } else if (expected) {
          return err(
            `The block wasn't found on the frontend (tried ${lookup.triedSelectors.join(", ")}), so there's no block capture to compare. ` +
              "Pass frontend_selector.",
          );
        } else {
          notes.push(
            `The block wasn't found on the frontend (tried ${lookup.triedSelectors.join(", ")}), so the whole page was captured. Pass frontend_selector to point at it.`,
          );
        }
      }
      cap ??= await captureArea(page, { full_page: true });
      if (cap.settle_warning) notes.push(`Frontend: ${cap.settle_warning}`);

      const filename = generateFilename({ prefix: "gutenberg-block-frontend", browser: "chromium", extension: "png" });
      result.frontend = {
        url: page.url(),
        screenshot: await saveFile(path.join(output_dir, filename), cap.png),
        ...(summary_only ? {} : { screenshot_preview: await saveFile(path.join(output_dir, filename.replace(".png", "-preview.png")), createPreviewBuffer(cap.png)) }),
        area: cap.kind === "element" ? "block" : "full_page",
        ...(matchedBy ? { matched_by: matchedBy, match_count: matchCount } : {}),
        width: cap.width,
        height: cap.height,
        page_x: cap.origin.x,
        page_y: cap.origin.y,
      };
      if (!expected) return withNotes(json(result), notes);

      // --- Comparison: the frontend capture is the actual side ---
      const exp = await loadSide(expected, "expected", { tool: TOOL, output_dir });
      let ok = false;
      try {
        const actualPng = PNG.sync.read(cap.png);
        const regions: MaskRegion[] = [
          ...exp.masks,
          ...(params.ignore_regions ?? []).map((r) => ({ ...r, mode: r.mode ?? ("invisible" as const) })),
        ];
        if (regions.length > 0) {
          applyMask(actualPng, regions);
          applyMask(exp.png, regions);
        }
        const d = diffImages(actualPng, exp.png, params);
        const annotations = {
          actual: d.clusters.length > 0
            ? await annotateClusters(page as Page, d.clusters, { originX: cap.origin.x, originY: cap.origin.y }).catch(() => [])
            : [],
          ...(await annotateSides([exp], d.clusters)),
        };
        const images = await saveDiffImage(d, output_dir, { prefix: "gutenberg-block-diff", summaryOnly: summary_only });
        notes.push(...exp.notes);
        Object.assign(result, {
          ...diffResultFields(d),
          expected: exp.info,
          ...(regions.length > 0
            ? {
                mask: {
                  regions: regions.length,
                  coverage_percent: computeMaskCoverage(regions, {
                    x: 0,
                    y: 0,
                    width: Math.max(d.actual_size.width, d.expected_size.width),
                    height: Math.max(d.actual_size.height, d.expected_size.height),
                  }),
                },
              }
            : {}),
          ...images,
          diff_areas: diffAreas(d.clusters, annotations, summary_only),
        });
        ok = true;
      } finally {
        notes.push(...(await exp.finish(ok)));
      }
      return withNotes(json(result), notes);
    });
  };
}

function findByAnchor(blocks: BlockInfo[], anchor: string): string | null {
  for (const b of blocks) {
    if (b.attributes?.anchor === anchor) return b.client_id;
    if (b.inner_blocks && b.inner_blocks.length > 0) {
      const found = findByAnchor(b.inner_blocks, anchor);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Prepare the editor for a chrome-free block screenshot:
 *   - Clear the current block selection (removes is-selected outline/toolbar)
 *   - Close the settings sidebar, inserter, and list view panels
 *   - Inject a style sheet into the editor iframe that hides the caret,
 *     rich-text placeholders, and residual selection/hover styling
 *
 * Best-effort: swallows errors from dispatches that don't exist on this
 * WP version.
 */
async function hideEditorChrome(page: Page): Promise<void> {
  await page.evaluate(() => {
    const wp = (window as any).wp;
    if (!wp?.data) return;

    const tryDispatch = (store: string, action: string, ...args: unknown[]) => {
      try {
        const d = wp.data.dispatch(store);
        if (d && typeof d[action] === "function") d[action](...args);
      } catch {
        /* ignore — varies across WP versions */
      }
    };

    tryDispatch("core/block-editor", "clearSelectedBlock");
    tryDispatch("core/edit-post", "closeGeneralSidebar");
    tryDispatch("core/edit-post", "setIsInserterOpened", false);
    tryDispatch("core/edit-post", "setIsListViewOpened", false);
    tryDispatch("core/editor", "setIsInserterOpened", false);
    tryDispatch("core/editor", "setIsListViewOpened", false);

    const iframe = document.querySelector(
      'iframe[name="editor-canvas"]',
    ) as HTMLIFrameElement | null;
    const doc = iframe?.contentDocument;
    if (!doc) return;

    const id = "browser-mcp-hide-chrome";
    if (doc.getElementById(id)) return;
    const style = doc.createElement("style");
    style.id = id;
    style.textContent = `
      [contenteditable] { caret-color: transparent !important; }
      [data-rich-text-placeholder]::before,
      [data-rich-text-placeholder]::after { display: none !important; }
      [data-rich-text-placeholder] { color: transparent !important; }

      .is-selected,
      .is-hovered,
      .is-highlighted,
      .has-child-selected {
        outline: none !important;
        box-shadow: none !important;
      }
      .block-editor-block-list__block::before,
      .block-editor-block-list__block::after { display: none !important; }
    `;
    doc.head.appendChild(style);
  });
}
