import { z } from "zod";
import { acquireTarget, type Target, type Viewport } from "../../../utils/target.js";
import { pageTargetFields } from "../../../utils/schemas.js";
import { withNotes, type ToolResult } from "../../../utils/result.js";
import { siteAuthHook, type WpSite } from "../../wp/sites.js";
import { editorReturn, type EditorReturn } from "./editor.js";

/** The page fields every wp-gutenberg tool takes. */
export interface GutenbergTargetParams {
  session_id?: string;
  tab_id?: string;
  viewport?: Viewport;
  keep_session?: boolean;
}

/** Schema for GutenbergTargetParams, with the same meanings as every page tool's. */
export function gutenbergTargetFields() {
  const t = pageTargetFields();
  return {
    session_id: z.string().optional().describe(
      "open_session id. Without tab_id, the tool runs on the session's active tab. Omit session_id and tab_id to run in a one-shot browser logged in to the site. " +
        "A tool that visits the frontend brings the tab back to the editor, in the rendering mode it had, before returning.",
    ),
    tab_id: t.tab_id,
    viewport: t.viewport,
    keep_session: t.keep_session,
  };
}

export interface GutenbergRun {
  target: Target;
  /** Brings a session tab back to the editor after a frontend visit; disabled in a one-shot browser. */
  editor: EditorReturn;
}

/**
 * Run a wp-gutenberg tool on its page: a session tab (session_id and/or
 * tab_id) or a one-shot browser logged in to the site. The page isn't
 * navigated here; the tool goes to the post's editor itself. Notes from the
 * target, the return to the editor and the one-shot browser's close are
 * added after the tool's result.
 */
export async function withGutenbergTarget(
  params: GutenbergTargetParams,
  opts: { tool: string; site: WpSite; post_id: number; changes_page?: boolean },
  fn: (run: GutenbergRun) => Promise<ToolResult>,
): Promise<ToolResult> {
  const target = await acquireTarget(
    {
      session_id: params.session_id,
      tab_id: params.tab_id,
      viewport: params.viewport,
      keep_session: params.keep_session,
      // Only for the one-shot browser's same-site note; the tool navigates itself.
      url: `${opts.site.url}/wp-admin/post.php?post=${opts.post_id}&action=edit`,
    },
    {
      tool: opts.tool,
      skip_navigation: true,
      skip_actions: true,
      changes_page: opts.changes_page,
      session_hooks: [siteAuthHook(opts.site)],
    },
  );
  const editor = editorReturn(target.page, !target.one_shot);
  let result: ToolResult;
  try {
    result = await fn({ target, editor });
  } catch (e) {
    await editor.back();
    await target.finish(false);
    throw e;
  }
  const back = await editor.back();
  const finish = await target.finish(!result.isError);
  return withNotes(result, [...target.notes, back ?? undefined, ...finish]);
}
