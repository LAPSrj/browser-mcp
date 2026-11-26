#!/usr/bin/env node
/**
 * Unit tests for resolveEditorBlock (wp-gutenberg template-path targeting),
 * run against a fake core/block-editor store instead of a live editor.
 *
 *   1. block_name finds a block nested in a template part, not block 0
 *   2. block_name that matches nothing is an error, not block 0
 *   3. block_path / block_index win over block_name
 *   4. block_path that matches nothing is an error, not block 0
 *   5. the name comes from the store for nested blocks
 *
 * Usage: node tests/test-wp-gutenberg-resolve-editor-block.mjs
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const { resolveEditorBlock } = await import(path.join(root, "dist/plugins/wp-gutenberg/utils/wp-data.js"));

let passed = 0;
let failed = 0;
function assert(cond, name, detail) {
  if (cond) { console.log(`  PASS: ${name}`); passed++; }
  else { console.log(`  FAIL: ${name}${detail ? ` — ${detail}` : ""}`); failed++; }
}

// Template tree of a block-theme post: header part → group → header-actions.
const tree = {
  "": ["header", "main", "footer"],
  header: ["header-group"],
  "header-group": ["logo", "actions"],
  main: ["post-content"],
};
const names = {
  header: "core/template-part",
  "header-group": "core/group",
  logo: "core/site-logo",
  actions: "acme/header-actions",
  main: "core/group",
  "post-content": "core/post-content",
  footer: "core/template-part",
};
const store = {
  getBlockOrder: (cid) => tree[cid ?? ""] ?? [],
  getBlockName: (cid) => names[cid] ?? null,
  getBlocks: () => {
    const build = (clientId) => ({ clientId, innerBlocks: (tree[clientId] ?? []).map(build) });
    return tree[""].map(build);
  },
};
globalThis.window = { wp: { data: { select: () => store } } };

const page = {
  evaluate: async (fn, arg) => fn(arg),
  waitForFunction: async (fn, arg) => {
    const value = fn(arg);
    if (!value) {
      const e = new Error("Timeout exceeded");
      e.name = "TimeoutError";
      throw e;
    }
    return { jsonValue: async () => value };
  },
};

console.log("\nresolveEditorBlock");

{
  const r = await resolveEditorBlock(page, { block_name: "acme/header-actions" });
  assert(r.clientId === "actions", "block_name finds the block inside the header template part", JSON.stringify(r));
  assert(r.name === "acme/header-actions", "block_name result has the block's name");
}
{
  const r = await resolveEditorBlock(page, { block_name: "acme/missing" });
  assert("error" in r && r.error.includes("acme/missing"), "unmatched block_name is an error", JSON.stringify(r));
}
{
  const r = await resolveEditorBlock(page, { block_name: "acme/header-actions", block_index: 2 });
  assert(r.clientId === "footer", "block_index wins over block_name", JSON.stringify(r));
}
{
  const r = await resolveEditorBlock(page, { block_name: "acme/header-actions", block_path: [1, 0] });
  assert(r.clientId === "post-content", "block_path wins over block_name", JSON.stringify(r));
}
{
  const r = await resolveEditorBlock(page, { block_path: [0, 5] });
  assert("error" in r && r.error.includes("[0, 5]"), "unmatched block_path is an error", JSON.stringify(r));
}
{
  const r = await resolveEditorBlock(page, { block_path: [0, 0, 1] });
  assert(r.name === "acme/header-actions", "nested block_path gets its name from the store", JSON.stringify(r));
}
{
  const r = await resolveEditorBlock(page, {});
  assert(r.clientId === "header", "no locator defaults to top-level block 0", JSON.stringify(r));
}
{
  const r = await resolveEditorBlock(page, { client_id: "nope" });
  assert("error" in r, "unknown client_id is an error", JSON.stringify(r));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
