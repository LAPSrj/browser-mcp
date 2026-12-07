#!/usr/bin/env node
/**
 * Live test: block_html reads a block in its deselected state, so a block
 * that insert_block just inserted (and left selected) doesn't report its
 * empty fields' placeholders as editor-only markup.
 *
 *   1. Create a scratch page.
 *   2. insert_block the parent block, then insert_block the target block into
 *      it with some fields empty. Gutenberg selects the target block, and a
 *      selected shouldDisplay() block renders its empty fields' placeholders.
 *   3. block_html on the same session (publishes the scratch page).
 *   4. The editor HTML has no placeholder and matches the frontend.
 *   5. Delete the scratch page.
 *
 * The block comes from the env, because it has to be one the site registers.
 * Pick a block that hides its empty fields when deselected, and set some of
 * its fields in BLOCK_ATTRS and leave others empty:
 *
 *   WP_URL=http://example.localhost WP_USER=admin WP_PASS=admin \
 *   HOST_POST_ID=12 PARENT_BLOCK=acme/contact \
 *   PARENT_INNER_BLOCKS='[{"name":"acme/contact-person","attributes":{"name":"Alex Rivera","title":"Engineer"}}]' \
 *   BLOCK=acme/contact-person BLOCK_ATTRS='{"name":"Pat Customer","phone":"+1 555 0100"}' \
 *   PLACEHOLDER_PATTERN='href="mailto:' STRIP_ATTRIBUTES='["data-animate","style"]' STRIP_CLASSES='["is-visible"]' \
 *     node tests/test-wp-gutenberg-block-html-deselect-live.mjs
 *
 * Required: HOST_POST_ID (an existing post whose editor creates the scratch
 * page), BLOCK, BLOCK_ATTRS (JSON; its first string value must appear in the
 * block's markup), PLACEHOLDER_PATTERN (regex that matches the normalized
 * editor HTML only while an empty field's placeholder shows).
 * Optional: PARENT_BLOCK and PARENT_INNER_BLOCKS (JSON) when BLOCK must sit
 * inside a parent; STRIP_ATTRIBUTES and STRIP_CLASSES (JSON, passed to
 * block_html) for frontend runtime markup such as animation state.
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { requireWp, skip } from "./_helpers.mjs";

const wpUrl = await requireWp();
const missing = ["WP_USER", "WP_PASS", "HOST_POST_ID", "BLOCK", "BLOCK_ATTRS", "PLACEHOLDER_PATTERN"].filter((v) => !process.env[v]);
if (missing.length > 0) skip(`set ${missing.join(", ")} (see the header of this file).`);
process.env.WP_URL = wpUrl;
process.env.WP_USERNAME = process.env.WP_USER;
process.env.WP_PASSWORD = process.env.WP_PASS;
delete process.env.WP_SITES;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(__dirname, "..", "dist");
const load = (p) => import(pathToFileURL(path.join(dist, p)).href);

const { createServer } = await load("server.js");
const { sessionManager } = await load("core/sessions.js");
const { PluginRegistry } = await load("plugins/registry.js");
const { resolveUrl } = await load("utils/url.js");
const plugins = [
  (await load("plugins/wp/index.js")).default,
  (await load("plugins/wp-gutenberg/index.js")).default,
  (await load("plugins/dev/index.js")).default,
];

const HOST_POST_ID = Number(process.env.HOST_POST_ID);
const PARENT_BLOCK = process.env.PARENT_BLOCK ?? null;
const PARENT_INNER_BLOCKS = JSON.parse(process.env.PARENT_INNER_BLOCKS ?? "[]");
const BLOCK = process.env.BLOCK;
const BLOCK_ATTRS = JSON.parse(process.env.BLOCK_ATTRS);
const PLACEHOLDER_PATTERN = new RegExp(process.env.PLACEHOLDER_PATTERN);
const STRIP_ATTRIBUTES = JSON.parse(process.env.STRIP_ATTRIBUTES ?? "[]");
const STRIP_CLASSES = JSON.parse(process.env.STRIP_CLASSES ?? "[]");
const MARKER = Object.values(BLOCK_ATTRS).find((v) => typeof v === "string" && v !== "");

let failures = 0;
function check(cond, label, detail) {
  if (cond) console.log(`  ok   ${label}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail !== undefined ? `\n       ${JSON.stringify(detail)}` : ""}`);
  }
}

// The same core utils src/index.ts gives plugins.
const { launchSession, closeSession } = await load("utils/browser.js");
const { navigateTo } = await load("utils/navigate.js");
const { runActions } = await load("utils/actions.js");
const { saveFile, generateFilename } = await load("utils/file.js");
const { createPreviewBuffer } = await load("utils/resize.js");
const coreUtils = {
  launchSession,
  closeSession,
  getSessionPage: (session_id, tab_id) => {
    const page = sessionManager.getPage(session_id, tab_id);
    sessionManager.touch(session_id);
    return page;
  },
  listSessions: () => sessionManager.list(),
  navigateTo,
  runActions,
  saveFile,
  generateFilename,
  resolveUrl,
  createPreviewBuffer,
};

const registry = new PluginRegistry();
for (const p of plugins) await registry.load(p, {}, coreUtils);
registry.seal();
const server = createServer({}, registry);
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await server.connect(serverTransport);
const client = new Client({ name: "test", version: "0.0.0" });
await client.connect(clientTransport);
const call = (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 180000 });

let sid = null;
let scratchId = null;
const gbEval = async (postId, script) => {
  const r = await call("wp-gutenberg_evaluate", { session_id: sid, post_id: postId, script });
  if (r.isError) throw new Error(r.content[0].text);
  return JSON.parse(r.content[0].text).value;
};
const insert = async (args) => {
  const r = await call("wp-gutenberg_insert_block", { session_id: sid, post_id: scratchId, screenshot: false, ...args });
  const text = r.content[0]?.text ?? "";
  check(!r.isError && /Valid: true/.test(text), `insert_block ${args.block_name} succeeded`, text.slice(0, 300));
  return text.match(/Client ID: (\S+)/)?.[1] ?? null;
};

try {
  const open = await call("open_session", {});
  sid = JSON.parse(open.content[0].text).session_id;

  console.log("1. create a scratch page");
  scratchId = await gbEval(
    HOST_POST_ID,
    "const p = await wp.apiFetch({ path: '/wp/v2/pages', method: 'POST', " +
      "data: { title: 'browser-mcp block_html deselect test', status: 'draft' } }); return p.id;",
  );
  check(Number.isInteger(scratchId), "scratch page created", scratchId);

  console.log(`2. insert ${PARENT_BLOCK ? `${PARENT_BLOCK}, then ${BLOCK} into it,` : BLOCK} on page ${scratchId}`);
  const parentId = PARENT_BLOCK
    ? await insert({ block_name: PARENT_BLOCK, inner_blocks: PARENT_INNER_BLOCKS })
    : undefined;
  const targetId = await insert({
    block_name: BLOCK,
    attributes: BLOCK_ATTRS,
    ...(parentId ? { root_client_id: parentId, index: 0 } : {}),
  });
  const selected = await gbEval(scratchId, "return wp.data.select('core/block-editor').getSelectedBlockClientId();");
  check(targetId !== null && selected === targetId, "the inserted block is selected before block_html", { selected, targetId });

  console.log("3. block_html on the same session");
  const bh = await call("wp-gutenberg_block_html", {
    session_id: sid,
    post_id: scratchId,
    block_name: BLOCK,
    strip_attributes: STRIP_ATTRIBUTES,
    strip_classes: STRIP_CLASSES,
    allow_write: true,
  });
  check(!bh.isError, "block_html succeeded", bh.content[0]?.text?.slice(0, 300));
  const result = bh.isError ? {} : JSON.parse(bh.content[0].text);

  console.log("4. editor HTML is the deselected render");
  check(!!MARKER && !!result.editor?.includes(MARKER), "block_html read the inserted block", result.editor);
  check(
    !PLACEHOLDER_PATTERN.test(result.editor ?? ""),
    `editor HTML has no empty-field placeholder (${PLACEHOLDER_PATTERN})`,
    result.editor,
  );
  check(typeof result.frontend === "string", "frontend block found", result.frontend_error ?? result.frontend_tried_selectors);
  check(result.editor === result.frontend, "editor and frontend HTML are identical", {
    editor: result.editor,
    frontend: result.frontend,
  });
} finally {
  if (scratchId !== null) {
    console.log(`5. delete scratch page ${scratchId}`);
    try {
      await gbEval(scratchId, `await wp.apiFetch({ path: '/wp/v2/pages/${scratchId}?force=true', method: 'DELETE' }); return true;`);
    } catch (e) {
      failures++;
      console.log(`  FAIL couldn't delete scratch page ${scratchId}: ${e.message}`);
    }
  }
  if (sid) await call("close_session", { session_id: sid }).catch(() => {});
  await client.close();
  await server.close();
  await sessionManager.closeAll?.("test").catch(() => {});
  await registry.destroyAll();
}

if (failures > 0) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall checks passed");
process.exit(0);
