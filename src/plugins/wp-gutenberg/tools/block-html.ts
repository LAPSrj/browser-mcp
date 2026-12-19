import { assertCanWrite, type WpSites } from "../../wp/sites.js";
import { resolveToolSite } from "../utils/site.js";
import {
  navigateToEditor,
  checkEditorError,
  trackBlockRendererRequests,
  waitForBlockToSettle,
  type EditorBlockLocator,
} from "../utils/editor.js";
import { navigateTo } from "../../../utils/navigate.js";
import type { ToolResult as ToolResponse } from "../../../utils/result.js";
import {
  resolveEditorBlock,
  getBlockFrontendHints,
  savePost,
  editPostStatus,
  canvasHasPostContentLeaf,
  parsePostContentBlocks,
  resolvePostContentTarget,
  locatePostContentBlockElement,
  getBlockTypeRegistryHints,
} from "../utils/wp-data.js";
import type { BlockFrontendHints } from "../utils/wp-data.js";
import { findBlockOnFrontend } from "../utils/frontend-locator.js";
import {
  normalizeBlockHtmlOnPage,
  collectEditorBlockIds,
  reconcileGeneratedIds,
  markEditorBlockNames,
  ignoreOtherNamespaces,
  type IgnoredBlockCount,
} from "../utils/normalize-html.js";
import { withGutenbergTarget, type GutenbergTargetParams } from "../utils/session.js";

/**
 * Return normalized HTML for a block in both editor and frontend contexts.
 * Useful for structural diffing — stronger than pixel diffs for "does the
 * editor render the same thing as the frontend?".
 */
export function createBlockHtmlHandler(sites: WpSites) {
  return async (params: GutenbergTargetParams & {
    post_id: number;
    block_index?: number;
    client_id?: string;
    block_path?: number[];
    block_name?: string;
    frontend_selector?: string;
    save_before_frontend?: boolean;
    source?: "auto" | "template" | "post_content";
    strip_attributes?: string[];
    strip_classes?: string[];
    strip_css_vars?: string[];
    strip_subtrees?: string[];
    compare_namespaces?: string[];
    site?: string;
    allow_write?: boolean;
  }): Promise<ToolResponse> => {
    const {
      post_id,
      block_index,
      client_id,
      block_path,
      block_name,
      frontend_selector,
      save_before_frontend = true,
      source = "auto",
      strip_attributes,
      strip_classes,
      strip_css_vars,
      strip_subtrees,
      compare_namespaces,
      allow_write,
    } = params;

    const site = resolveToolSite(sites, params);
    if (save_before_frontend) {
      assertCanWrite(site, allow_write, "publish the post before reading the frontend (or pass save_before_frontend: false)");
    }

    return withGutenbergTarget(params, { tool: "wp-gutenberg_block_html", site, post_id }, async ({ target, editor }) => {
      const { page } = target;
      // Count ServerSideRender requests from the first editor paint on, so the
      // settle wait below knows when the block's server markup has arrived.
      const rendererTracker = trackBlockRendererRequests(page);

      // A block_name next to a position must name the block at that position;
      // otherwise the frontend search would look for a different block.
      const nameMismatch = (found: string): ToolResponse | null =>
        block_name && block_name !== found
          ? {
            content: [{
              type: "text",
              text: `block_name "${block_name}" doesn't match the block at the given position, which is "${found}". ` +
                `Pass only block_name to find the first block with that name, or drop it to use the block at that position.`,
            }],
            isError: true,
          }
          : null;

      // The editor first paints server-rendered blocks without their markup
      // and template-locked post content in a disabled state, then re-renders
      // both; reading before that makes two calls return different HTML.
      const settle = async (locator: EditorBlockLocator): Promise<ToolResponse | null> => {
        try {
          await waitForBlockToSettle(page, locator, rendererTracker);
          return null;
        } catch (e) {
          return {
            content: [{ type: "text", text: (e as Error).message }],
            isError: true,
          };
        }
      };

      try {
        await navigateToEditor(page, post_id, site, sites);

        const editorError = await checkEditorError(page);
        if (editorError) {
          return {
            content: [{ type: "text", text: `Editor error: ${editorError}` }],
            isError: true,
          };
        }

        // A selected block (insert_block leaves the new block selected) renders
        // placeholders for its empty fields. The frontend has no selection, so
        // read the deselected render. The settle wait below sees the re-render.
        await page.evaluate(() => {
          (window as any).wp.data.dispatch("core/block-editor").clearSelectedBlock();
        });

        // Pick the resolution mode. "auto" detects a core/post-content leaf in
        // the canvas tree — the WP invariant signaling that post body lives in
        // a nested BlockEditorProvider invisible to core/block-editor.getBlocks().
        let effectiveSource: "template" | "post_content";
        if (source === "post_content") {
          effectiveSource = "post_content";
        } else if (source === "template") {
          effectiveSource = "template";
        } else {
          effectiveSource = (await canvasHasPostContentLeaf(page))
            ? "post_content"
            : "template";
        }

        let reportedClientId: string | null = null;
        let editorRawHtml: string | null = null;
        let resolvedBlockName: string | null = null;
        let postContentHints: {
          customClassName: string | null;
          domClasses: string[];
        } | null = null;

        if (effectiveSource === "post_content") {
          if (client_id) {
            return {
              content: [{
                type: "text",
                text:
                  `client_id is not usable with source: "post_content" — blocks parsed ` +
                  `from getEditedPostContent() have synthetic clientIds that don't ` +
                  `match the inner BlockEditor store. Use block_name, block_path, or ` +
                  `block_index.`,
              }],
              isError: true,
            };
          }

          const tree = await parsePostContentBlocks(page);
          const target = resolvePostContentTarget(tree, {
            block_path,
            // Same documented default as the template path: block 0 when the
            // caller names no target at all.
            block_index: block_index ?? (block_path || block_name ? undefined : 0),
            block_name,
          });
          if (!target) {
            return {
              content: [{
                type: "text",
                text:
                  `Block not found in post body. ` +
                  (block_name
                    ? `No block named "${block_name}" in the post content parsed from getEditedPostContent().`
                    : `No block at the given block_path / block_index in the parsed post content.`),
              }],
              isError: true,
            };
          }
          const mismatch = nameMismatch(target.name);
          if (mismatch) return mismatch;

          const anchor = (target.attributes.anchor as string | undefined) ?? null;
          const settleError = await settle({ name: target.name, sameNameIndex: target.sameNameIndex, anchor });
          if (settleError) return settleError;

          const located = await locatePostContentBlockElement(
            page,
            target.name,
            target.sameNameIndex,
            anchor,
          );
          if (!located) {
            return {
              content: [{
                type: "text",
                text:
                  `Resolved "${target.name}" in the parsed post content but couldn't ` +
                  `find its rendered element inside the editor iframe's ` +
                  `[data-type="core/post-content"] wrapper.`,
              }],
              isError: true,
            };
          }

          editorRawHtml = located.rawHtml;
          reportedClientId = located.domClientId;
          resolvedBlockName = target.name;
          postContentHints = {
            customClassName: (target.attributes.className as string | undefined) ?? null,
            domClasses: located.domClasses,
          };
        } else {
          // template path — canonical behavior. Resolve via core/block-editor's
          // outer store, identical to the pre-`source` plugin.
          const target = await resolveEditorBlock(page, { client_id, block_path, block_index, block_name });
          if ("error" in target) {
            return { content: [{ type: "text", text: target.error }], isError: true };
          }
          const mismatch = nameMismatch(target.name);
          if (mismatch) return mismatch;
          const targetClientId = target.clientId;

          const settleError = await settle({ clientId: targetClientId });
          if (settleError) return settleError;

          const editorInfo = await page.evaluate((cid) => {
            const wp = (window as any).wp;
            const block = wp.data.select("core/block-editor").getBlock(cid);
            const iframe = document.querySelector(
              'iframe[name="editor-canvas"]',
            ) as HTMLIFrameElement | null;
            const doc = iframe?.contentDocument || document;
            const el = doc.querySelector(`[data-block="${cid}"]`);
            return {
              name: (block?.name as string) || null,
              rawHtml: el ? el.outerHTML : null,
            };
          }, targetClientId);

          if (!editorInfo.rawHtml) {
            return {
              content: [{
                type: "text",
                text: `Could not find the block's rendered element in the editor iframe.`,
              }],
              isError: true,
            };
          }

          editorRawHtml = editorInfo.rawHtml;
          reportedClientId = targetClientId;
          resolvedBlockName = editorInfo.name;
        }

        // Gather default classes for block types that declared
        // supports.className: false. The editor's useBlockProps adds
        // wp-block-{slug} regardless; useBlockProps.save respects the
        // opt-out. Without this strip, every core/paragraph (and friends)
        // inside an InnerBlocks zone produces a guaranteed editor/frontend
        // class diff. Done here while we're still on the editor page —
        // wp.blocks isn't available on the frontend.
        const stripDefaultClasses = await page.evaluate(() => {
          const wp = (window as any).wp;
          if (!wp?.blocks?.getBlockTypes) return [] as string[];
          const out: string[] = [];
          for (const t of wp.blocks.getBlockTypes()) {
            if (t?.supports?.className === false) {
              const cls = wp.blocks.getBlockDefaultClassName?.(t.name);
              if (cls) out.push(cls);
            }
          }
          return out;
        });

        // Normalize editor HTML on the editor page (DOM-based — handles
        // entities, attribute order, quoting consistently).
        const normalizeOptions = {
          stripDefaultClasses,
          stripAttributes: strip_attributes,
          stripClasses: strip_classes,
          stripCssVars: strip_css_vars,
          stripSubtrees: strip_subtrees,
        };
        const normalizedEditorHtml = await normalizeBlockHtmlOnPage(
          page,
          compare_namespaces ? await markEditorBlockNames(page, editorRawHtml) : editorRawHtml,
          normalizeOptions,
        );
        // Read wrapper ids + anchors now: the normalized HTML no longer has
        // data-block, and wp.data isn't available on the frontend.
        const editorBlockIds = await collectEditorBlockIds(page, editorRawHtml);
        const blockName = resolvedBlockName;

        // Gather frontend hints before navigating away. In post_content mode we
        // already have customClassName + editorDomClasses from the parsed block
        // and located DOM element; only the registry-derived parts need a query.
        let frontendHints: BlockFrontendHints | null = null;
        if (blockName) {
          if (effectiveSource === "post_content" && postContentHints) {
            const reg = await getBlockTypeRegistryHints(page, blockName);
            frontendHints = {
              defaultClassName: reg.defaultClassName,
              customClassName: postContentHints.customClassName,
              supportsClassName: reg.supportsClassName,
              editorDomClasses: postContentHints.domClasses,
            };
          } else if (reportedClientId) {
            frontendHints = await getBlockFrontendHints(
              page,
              blockName,
              reportedClientId,
            );
          }
        }

        // Save so frontend reflects the current editor state
        if (save_before_frontend) {
          await editPostStatus(page, "publish");
          await savePost(page, allow_write);
        }

        const frontendUrl = await page.evaluate(() => {
          const wp = (window as any).wp;
          const post = wp.data.select("core/editor").getCurrentPost();
          return post?.link as string | undefined;
        });

        let normalizedFrontendHtml: string | null = null;
        let frontendMatchedBy: string | null = null;
        const diagnostics: Record<string, unknown> = {};

        if (!frontendUrl) {
          diagnostics.frontend_error = "Could not determine frontend URL.";
        } else if (!frontendHints) {
          diagnostics.frontend_error = "Could not gather frontend hints (block name unknown).";
        } else {
          await editor.leave();
          await navigateTo(page, frontendUrl);
          const lookup = await findBlockOnFrontend(page, frontendHints, frontend_selector);
          if (lookup.matches.length > 0) {
            // Normalize on the frontend page so both sides go through the
            // same parse → walk → outerHTML pipeline (canonical entities).
            // Same options — symmetric strips, no-ops on the frontend side
            // for entries that don't appear there.
            normalizedFrontendHtml = await normalizeBlockHtmlOnPage(
              page,
              lookup.matches[0].html,
              normalizeOptions,
            );
            frontendMatchedBy = lookup.matches[0].matchedBy;
            if (lookup.matches.length > 1) {
              diagnostics.frontend_match_count = lookup.matches.length;
            }
          } else {
            diagnostics.frontend_tried_selectors = lookup.triedSelectors;
          }
        }

        let comparedEditorHtml = normalizedEditorHtml;
        let comparedFrontendHtml = normalizedFrontendHtml;
        let ignoredBlocks: IgnoredBlockCount[] | null = null;
        if (compare_namespaces) {
          const kept = await ignoreOtherNamespaces(
            page,
            normalizedEditorHtml,
            normalizedFrontendHtml,
            compare_namespaces,
          );
          comparedEditorHtml = kept.editor;
          comparedFrontendHtml = kept.frontend;
          ignoredBlocks = kept.ignored;
        }

        const { editor: editorHtml, frontend: frontendHtml } = await reconcileGeneratedIds(
          page,
          comparedEditorHtml,
          comparedFrontendHtml,
          editorBlockIds,
        );

        const result = {
          client_id: reportedClientId,
          block_name: blockName,
          source: effectiveSource,
          editor: editorHtml,
          frontend: frontendHtml,
          frontend_matched_by: frontendMatchedBy,
          ...(ignoredBlocks ? { ignored_blocks: ignoredBlocks } : {}),
          ...diagnostics,
        };

        const ignoredCount = ignoredBlocks?.reduce((n, s) => n + s.count, 0) ?? 0;
        const frontendPart = frontendHtml === null
          ? `frontend not found${diagnostics.frontend_error ? ` (${diagnostics.frontend_error})` : ""}`
          : `frontend ${frontendHtml.length} chars (matched by ${frontendMatchedBy}), ` +
            `identical: ${editorHtml === frontendHtml}`;
        const response: ToolResponse = {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          _summary:
            `${blockName ?? "unknown block"} (source ${effectiveSource}): ` +
            `editor ${editorHtml.length} chars` +
            (ignoredCount > 0 ? ` (${ignoredCount} blocks from other namespaces ignored)` : "") +
            `, ${frontendPart}.`,
        };
        return response;
      } finally {
        rendererTracker.dispose();
      }
    });
  };
}

