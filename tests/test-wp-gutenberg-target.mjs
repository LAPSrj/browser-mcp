#!/usr/bin/env node
/**
 * wp-gutenberg tools on the shared page targets, against a fake WordPress
 * (an editor page with a stub window.wp, and a frontend), so no real site
 * is needed.
 *
 * Coverage:
 *  1. screenshot_block with expected: a PNG that matches, a PNG of another
 *     size (the pixels only one image has count as mismatched), per-side
 *     frontend_padding, a role= frontend_selector, a live expected page
 *     with element names per diff area, and the context/same-tab refusals.
 *  2. Editor capture of the block.
 *  3. Targets: a session (the tab goes back to the editor), tab_id alone,
 *     snake_case block results, setup fields refused with a session, the
 *     same-site note and close of a one-shot browser, keep_session.
 *
 * Run after `npm run build` (or `npx tsc`).
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dist = (p) => import(path.join(__dirname, "..", "dist", p));
const { sessionManager } = await dist("core/sessions.js");
const { WpSites } = await dist("plugins/wp/sites.js");
const { createScreenshotBlockHandler } = await dist("plugins/wp-gutenberg/tools/screenshot-block.js");
const { createGetBlocksHandler } = await dist("plugins/wp-gutenberg/tools/get-blocks.js");

let pass = 0, fail = 0;
function check(cond, name, detail) {
  console.log(`  ${cond ? "PASS" : "FAIL"}: ${name}${cond ? "" : ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
  cond ? pass++ : fail++;
}
const text = (r) => r.content.map((c) => c.text).join("\n");
const body = (r) => JSON.parse(r.content[0].text);

const EDITOR = `<!doctype html><html><head><style>body{margin:0}</style></head><body>
<div class="block-editor-block-list__layout">
  <div data-block="b1" data-type="acme/card" class="wp-block-acme-card" style="margin:20px;width:300px;height:100px;background:#c00"></div>
</div>
<script>
  const block = { clientId: "b1", name: "acme/card", attributes: { anchor: "card-1" }, isValid: true, innerBlocks: [] };
  const post = { id: 1, link: location.origin + "/card/", status: "publish" };
  window.wp = {
    blocks: { getBlockType: () => ({ supports: {} }), getBlockDefaultClassName: () => "wp-block-acme-card" },
    data: {
      select(store) {
        if (store === "core/block-editor") return {
          getBlocks: () => [block],
          getBlock: (cid) => (cid === "b1" ? block : null),
          getBlockName: (cid) => (cid === "b1" ? "acme/card" : null),
        };
        return { __unstableIsEditorReady: () => true, getCurrentPost: () => post, isEditedPostDirty: () => false };
      },
      dispatch() {
        return { selectBlock() {}, clearSelectedBlock() {}, editPost(e) { Object.assign(post, e); }, async savePost() {} };
      },
    },
  };
</script></body></html>`;
const CARD = "width:300px;height:100px;background:#c00";
const FRONTEND = `<!doctype html><html><head><style>body{margin:0;background:#fff}</style></head><body>
<section aria-label="Card" class="wp-block-acme-card" style="margin:40px;${CARD}"></section>
<div class="wp-block-acme-card" style="${CARD}"></div></body></html>`;
const STATIC = `<!doctype html><html><head><style>body{margin:0}</style></head><body>
<div class="card" style="margin:10px;width:300px;height:100px;background:#00c"></div></body></html>`;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  res.writeHead(200, { "Content-Type": "text/html" });
  if (url.pathname === "/wp-admin/post.php") return res.end(EDITOR);
  if (url.pathname === "/card/") return res.end(FRONTEND);
  if (url.pathname === "/static/") return res.end(STATIC);
  res.end("<!doctype html><html><body>other</body></html>");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const auth = { isOnLoginPage: () => false, injectAuth: async () => true, canAutoLogin: () => false };
const sites = new WpSites([{ name: "default", url: base, auth, requireAllowWrite: false, envSuffix: "" }]);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wp-target-"));
const screenshotBlock = createScreenshotBlockHandler(sites, tmp);
const getBlocks = createGetBlocksHandler(sites);
const run = (handler, args) => handler({ post_id: 1, ...args }).catch((e) => ({ content: [{ text: e.message }], isError: true }));

const png = (w, h, rgb) => {
  const p = new PNG({ width: w, height: h });
  for (let i = 0; i < p.data.length; i += 4) [p.data[i], p.data[i + 1], p.data[i + 2], p.data[i + 3]] = [...rgb, 255];
  const file = path.join(tmp, `ref-${w}x${h}-${rgb.join("-")}.png`);
  fs.writeFileSync(file, PNG.sync.write(p));
  return file;
};
const red = png(300, 100, [204, 0, 0]);
const redShort = png(300, 60, [204, 0, 0]);

try {
  console.log("\n=== 1. screenshot_block with expected ===");
  let r = await run(screenshotBlock, { expected: { image: red } });
  let b = r.isError ? {} : body(r);
  check(!r.isError && b.match === true && b.diff_percent === 0 && b.score === 1, "matching PNG: match, 0%, score 1", text(r));
  check(b.frontend?.area === "block" && b.frontend?.match_count === 2, "frontend block captured, both matches counted", b.frontend);
  check(b.frontend?.page_x === 40 && b.frontend?.page_y === 40, "frontend position in page px", b.frontend);
  check(b.expected?.source === "image" && typeof b.diff_image === "string", "expected and diff image reported", b);
  check(b.editor === undefined, "context defaults to frontend with expected", b.editor);

  r = await run(screenshotBlock, { expected: { image: redShort } });
  b = r.isError ? {} : body(r);
  check(
    b.mismatched_pixels === 12000 && b.total_pixels === 30000 && b.diff_percent === 40 && b.match === false,
    "smaller PNG: the rows only actual has count as mismatched",
    { m: b.mismatched_pixels, t: b.total_pixels, p: b.diff_percent },
  );
  check(/300x100 and expected is 300x60/.test(b.size_difference ?? ""), "size difference described", b.size_difference);

  r = await run(screenshotBlock, { context: "frontend", frontend_padding: { right: 20 } });
  b = r.isError ? {} : body(r);
  check(b.frontend?.width === 320 && b.frontend?.height === 100, "frontend_padding per side", b.frontend);

  r = await run(screenshotBlock, { context: "frontend", frontend_selector: 'role=region[name="Card"]' });
  b = r.isError ? {} : body(r);
  check(b.frontend?.matched_by === 'role=region[name="Card"]' && b.frontend?.match_count === 1, "role= frontend_selector", b.frontend ?? text(r));

  r = await run(screenshotBlock, { expected: { url: `${base}/static/`, selector: ".card" } });
  b = r.isError ? {} : body(r);
  check(!r.isError && b.match === false && b.expected?.source === "page", "live expected page compared", text(r).slice(0, 400));
  const area = b.diff_areas?.[0];
  check(
    area?.actual_elements?.includes("section.wp-block-acme-card") && area?.expected_elements?.includes("div.card"),
    "diff area names the element on each side",
    area,
  );

  r = await run(screenshotBlock, { context: "editor", expected: { image: red } });
  check(r.isError && /context "frontend" or "both"/.test(text(r)), "expected with context editor is refused", text(r));

  console.log("\n=== 2. Editor capture ===");
  r = await run(screenshotBlock, {});
  b = r.isError ? {} : body(r);
  check(b.editor?.area === "block" && b.client_id === "b1" && b.block_name === "acme/card", "editor block captured", text(r));
  const editorPng = b.editor ? PNG.sync.read(fs.readFileSync(b.editor.screenshot)) : null;
  check(editorPng?.width === 300 && editorPng?.height === 100, "editor capture is the block's box", editorPng && `${editorPng.width}x${editorPng.height}`);

  console.log("\n=== 3. Targets ===");
  const editorUrl = `${base}/wp-admin/post.php?post=1&action=edit`;
  const s = await sessionManager.open({ url: editorUrl });
  const tab = s.active_tab_id;
  r = await run(screenshotBlock, { session_id: s.session_id, context: "both" });
  check(!r.isError, "screenshot_block in a session", text(r));
  check(sessionManager.getPage(s.session_id).url() === editorUrl, "the session's tab is back on the editor", sessionManager.getPage(s.session_id).url());

  r = await run(getBlocks, { tab_id: tab });
  const blocks = r.isError ? [] : body(r);
  check(
    blocks[0]?.client_id === "b1" && blocks[0]?.is_valid === true && blocks[0]?.inner_block_count === 0 && blocks[0]?.clientId === undefined,
    "tab_id alone, snake_case block keys",
    blocks,
  );

  r = await run(getBlocks, { session_id: s.session_id, keep_session: true });
  check(r.isError && /keep_session sets up a new browser.*open_session/.test(text(r)), "keep_session with a session is refused", text(r));

  r = await run(screenshotBlock, { session_id: s.session_id, expected: { tab_id: tab, selector: "div" } });
  check(r.isError && /same tab|tab this tool works in/.test(text(r)), "expected on the tool's own tab is refused", text(r));

  r = await run(getBlocks, {});
  check(!r.isError && new RegExp(`session ${s.session_id} \\(tab ${tab}\\) has a tab on`).test(text(r)), "one-shot call names the session on the same site", text(r));
  check(sessionManager.list().length === 1, "the one-shot browser closed", sessionManager.list().length);

  r = await run(getBlocks, { keep_session: true });
  const kept = /stays open as session (\S+)/.exec(text(r))?.[1];
  check(!!kept && sessionManager.list().length === 2, "keep_session keeps the browser as a session", text(r));
  if (kept) await sessionManager.close(kept);
  await sessionManager.close(s.session_id);
} finally {
  await sessionManager.closeAll("test").catch(() => {});
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n=== Total: ${pass} passed, ${fail} failed ===`);
process.exit(fail > 0 ? 1 : 0);
