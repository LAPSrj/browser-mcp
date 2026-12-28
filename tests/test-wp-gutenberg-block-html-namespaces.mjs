#!/usr/bin/env node
/**
 * Fixture tests for block_html's compare_namespaces option
 * (markEditorBlockNames + normalizeBlockHtmlOnPage + ignoreOtherNamespaces).
 * No WordPress needed: raw editor and frontend HTML run through the same
 * steps block_html uses, on a blank page.
 *
 *   1. A core/list inside a theme block becomes <ignored-block> on both
 *      sides, so its editor-only RichText <div> and class order don't show.
 *   2. A theme block inside an ignored core/list is kept and compared.
 *   3. A difference inside that kept theme block still shows.
 *   4. Kept blocks pair with the frontend in order per name, and a block
 *      without its default class pairs by its class list.
 *   5. An ignored block the frontend doesn't have still shows a difference.
 *   6. No frontend: the editor side still gets its markers.
 *   7. Blocks that save no wrapper (core/freeform with one or several
 *      elements, or only text) match their frontend output, and the
 *      blocks after them still pair.
 *   8. A kept block inside an ignored block with no wrapper (core/block)
 *      is compared.
 *   9. An extra frontend element between two kept blocks still shows.
 *  10. A plain wrapper with a class a theme script adds on the frontend
 *      still pairs, so the core blocks inside it match, and the added
 *      class shows.
 *  11. Of two frontend elements with the same tag, a plain element pairs
 *      with the one that shares its classes.
 *
 * Usage: node tests/test-wp-gutenberg-block-html-namespaces.mjs
 */

import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const { normalizeBlockHtmlOnPage, markEditorBlockNames, ignoreOtherNamespaces } = await import(
  pathToFileURL(path.join(root, "dist/plugins/wp-gutenberg/utils/normalize-html.js")).href
);

let passed = 0;
let failed = 0;
function assert(cond, name, detail) {
  if (cond) { console.log(`  PASS: ${name}`); passed++; }
  else { console.log(`  FAIL: ${name}${detail ? ` — ${detail}` : ""}`); failed++; }
}

async function run(page, rawEditor, rawFrontend, namespaces = ["acme"]) {
  const editor = await normalizeBlockHtmlOnPage(page, await markEditorBlockNames(page, rawEditor));
  const frontend = rawFrontend === null ? null : await normalizeBlockHtmlOnPage(page, rawFrontend);
  return ignoreOtherNamespaces(page, editor, frontend, namespaces);
}

let n = 0;
const block = (name, cls, inner, tag = "div") => {
  const cid = `c${n++}`;
  return `<${tag} data-block="${cid}" data-type="${name}" class="wp-block ${cls}" tabindex="0">${inner}</${tag}>`;
};
const listItem = (text) =>
  `<li data-block="c${n++}" data-type="core/list-item" class="wp-block"><div role="textbox" contenteditable="true" class="block-editor-rich-text__editable rich-text">${text}</div></li>`;
const show = (r) => `\n    editor:   ${r.editor}\n    frontend: ${r.frontend}`;

const browser = await chromium.launch();
try {
  const page = await browser.newPage();

  console.log("\n1. core/list inside a theme block");
  {
    const editor = block("acme/text", "wp-block-acme-text",
      `<ul data-block="L" data-type="core/list" class="wp-block wp-block-list is-style-square">${listItem("One")}${listItem("Two")}</ul>`, "section");
    const frontend = `<section class="wp-block-acme-text"><ul class="is-style-square wp-block-list"><li>One</li><li>Two</li></ul></section>`;
    const r = await run(page, editor, frontend);
    const expected = `<section class="wp-block-acme-text"><ignored-block name="core/list"></ignored-block></section>`;
    assert(r.editor === expected && r.frontend === expected, "both sides have the marker", show(r));
    assert(JSON.stringify(r.ignored) === JSON.stringify([{ name: "core/list", count: 1 }]), "counts core/list 1, not its items", JSON.stringify(r.ignored));
  }

  console.log("\n2-3. Theme block inside an ignored core/list");
  {
    const editorFor = (href) => block("acme/text", "wp-block-acme-text",
      `<ul data-block="L" data-type="core/list" class="wp-block wp-block-list">${listItem("One")}` +
      block("acme/button-row", "wp-block-acme-button-row", `<a href="${href}">Go</a>`, "li") + `</ul>`);
    const frontend = `<div class="wp-block-acme-text"><ul class="wp-block-list"><li>One</li><li class="wp-block-acme-button-row"><a href="#x">Go</a></li></ul></div>`;
    const r = await run(page, editorFor("#x"), frontend);
    const expected = `<div class="wp-block-acme-text"><ignored-block name="core/list"><li class="wp-block-acme-button-row"><a href="#x">Go</a></li></ignored-block></div>`;
    assert(r.editor === expected && r.frontend === expected, "button row kept on both sides", show(r));
    const r2 = await run(page, editorFor("#other"), frontend);
    assert(r2.editor !== r2.frontend && r2.editor.includes("#other") && r2.frontend.includes("#x"), "a difference in the button row shows", show(r2));
  }

  console.log("\n4. Pairing kept blocks in order, with and without the default class");
  {
    const editor = block("acme/text", "wp-block-acme-text",
      block("core/group", "wp-block-group is-layout-flow wp-block-group-is-layout-flow",
        block("acme/card", "wp-block-acme-card", "A") +
        block("core/paragraph", "", "between", "p") +
        block("acme/card", "wp-block-acme-card", "B") +
        block("acme/plain", "plain", "P")));
    const frontend =
      `<div class="wp-block-acme-text"><div class="wp-block-group is-layout-flow wp-block-group-is-layout-flow">` +
      `<div class="wp-block-acme-card">A</div><p>between</p><div class="wp-block-acme-card">B</div><div class="plain">P</div></div></div>`;
    const r = await run(page, editor, frontend);
    const expected =
      `<div class="wp-block-acme-text"><ignored-block name="core/group">` +
      `<div class="wp-block-acme-card">A</div><div class="wp-block-acme-card">B</div><div class="plain">P</div></ignored-block></div>`;
    assert(r.editor === expected && r.frontend === expected, "cards pair in order, plain pairs by class list", show(r));
    assert(JSON.stringify(r.ignored) === JSON.stringify([{ name: "core/group", count: 1 }]), "paragraph inside the group isn't counted", JSON.stringify(r.ignored));
  }

  console.log("\n5. Ignored block missing on the frontend");
  {
    const editor = block("acme/text", "wp-block-acme-text", block("core/paragraph", "", "Hi", "p"));
    const r = await run(page, editor, `<div class="wp-block-acme-text"></div>`);
    assert(r.editor === `<div class="wp-block-acme-text"><ignored-block name="core/paragraph"></ignored-block></div>`, "editor has the marker", r.editor);
    assert(r.frontend === `<div class="wp-block-acme-text"></div>`, "frontend unchanged, so the sides differ", r.frontend);
  }

  console.log("\n6. No frontend");
  {
    const editor = block("acme/text", "wp-block-acme-text", block("core/paragraph", "", "Hi", "p"));
    const r = await run(page, editor, null);
    assert(r.frontend === null && r.editor === `<div class="wp-block-acme-text"><ignored-block name="core/paragraph"></ignored-block></div>`, "editor has the marker", r.editor);
  }

  console.log("\n7. Blocks that save no wrapper");
  {
    const freeform = (content) => block("core/freeform", "", content);
    const card = block("acme/card", "wp-block-acme-card", "A");
    const cases = [
      ["one element", freeform("<p>One</p>") + card,
        `<p>One</p><div class="wp-block-acme-card">A</div>`,
        `<ignored-block name="core/freeform"></ignored-block><div class="wp-block-acme-card">A</div>`],
      ["several elements, then an ignored heading", freeform("<p>One</p><p>Two</p>") + block("core/heading", "wp-block-heading", "H", "h2") + card,
        `<p>One</p><p>Two</p><h2 class="wp-block-heading">H</h2><div class="wp-block-acme-card">A</div>`,
        `<ignored-block name="core/freeform"></ignored-block><ignored-block name="core/heading"></ignored-block><div class="wp-block-acme-card">A</div>`],
      ["only text, then an ignored paragraph", freeform("Plain text") + block("core/paragraph", "", "Hi", "p") + card,
        `Plain text<p>Hi</p><div class="wp-block-acme-card">A</div>`,
        `<ignored-block name="core/freeform"></ignored-block><ignored-block name="core/paragraph"></ignored-block><div class="wp-block-acme-card">A</div>`],
      ["a div, before a kept div", freeform("<div>Box</div>") + card,
        `<div>Box</div><div class="wp-block-acme-card">A</div>`,
        `<ignored-block name="core/freeform"></ignored-block><div class="wp-block-acme-card">A</div>`],
    ];
    for (const [label, inner, frontendInner, expectedInner] of cases) {
      const r = await run(page, block("acme/text", "wp-block-acme-text", inner), `<div class="wp-block-acme-text">${frontendInner}</div>`);
      const expected = `<div class="wp-block-acme-text">${expectedInner}</div>`;
      assert(r.editor === expected && r.frontend === expected, label, show(r));
    }
  }

  console.log("\n8. Kept block inside an ignored block with no wrapper");
  {
    const cardFor = (text) => block("acme/card", "wp-block-acme-card", text);
    const editorFor = (text) => block("acme/text", "wp-block-acme-text",
      block("core/block", "wp-block-block", cardFor(text) + block("core/paragraph", "", "Hi", "p")));
    const frontend = `<div class="wp-block-acme-text"><div class="wp-block-acme-card">A</div><p>Hi</p></div>`;
    const r = await run(page, editorFor("A"), frontend);
    const expected = `<div class="wp-block-acme-text"><ignored-block name="core/block"><div class="wp-block-acme-card">A</div></ignored-block></div>`;
    assert(r.editor === expected && r.frontend === expected, "card kept on both sides", show(r));
    const r2 = await run(page, editorFor("B"), frontend);
    assert(r2.editor !== r2.frontend && r2.editor.includes(">B<") && r2.frontend.includes(">A<"), "a difference in the card shows", show(r2));
  }

  console.log("\n9. Extra frontend element between kept blocks");
  {
    const editor = block("acme/text", "wp-block-acme-text",
      block("acme/card", "wp-block-acme-card", "A") + block("acme/card", "wp-block-acme-card", "B"));
    const r = await run(page, editor,
      `<div class="wp-block-acme-text"><div class="wp-block-acme-card">A</div><span>extra</span><div class="wp-block-acme-card">B</div></div>`);
    assert(r.editor !== r.frontend && r.frontend.includes("<span>extra</span>"), "the extra element shows", show(r));
  }

  console.log("\n10. Plain wrapper with a class added on the frontend");
  {
    const panelFor = (inner) => block("acme/tabs", "wp-block-acme-tabs",
      `<div class="panels"><div class="panels-content">` +
      block("acme/tab", "wp-block-acme-tab", `<div class="tab-content" role="tabpanel">${inner}</div>`) +
      `</div></div>`, "section");
    const frontendFor = (inner, contentAttrs) =>
      `<section class="wp-block-acme-tabs"><div class="panels"><div ${contentAttrs}>` +
      `<div class="wp-block-acme-tab"><div class="tab-content" role="tabpanel">${inner}</div></div></div></div></section>`;
    const cases = [
      ["core/heading", block("core/heading", "wp-block-heading", "Roles", "h3"), `<h3 class="wp-block-heading">Roles</h3>`],
      ["core/list", `<ul data-block="L2" data-type="core/list" class="wp-block wp-block-list">${listItem("One")}</ul>`, `<ul class="wp-block-list"><li>One</li></ul>`],
      ["core/freeform", block("core/freeform", "", "<p>Close in March.</p>"), `<p>Close in March.</p>`],
    ];
    for (const [name, editorInner, frontendInner] of cases) {
      const r = await run(page, panelFor(editorInner), frontendFor(frontendInner, `class="panels-content is-visible" data-animate="fade-up"`));
      const marker = `<ignored-block name="${name}"></ignored-block>`;
      assert(r.editor.includes(marker) && r.frontend.includes(marker), `${name} has the marker on both sides`, show(r));
      const plain = await run(page, panelFor(editorInner), frontendFor(frontendInner, `class="panels-content"`));
      assert(plain.editor === plain.frontend, `${name} matches when the wrapper matches`, show(plain));
    }
  }

  console.log("\n11. Choosing between frontend elements with the same tag");
  {
    const editor = block("acme/text", "wp-block-acme-text",
      block("core/freeform", "", "<div>Box</div>") + `<div class="note">N</div>`);
    const r = await run(page, editor, `<div class="wp-block-acme-text"><div>Box</div><div class="note">N</div></div>`);
    const expected = `<div class="wp-block-acme-text"><ignored-block name="core/freeform"></ignored-block><div class="note">N</div></div>`;
    assert(r.editor === expected && r.frontend === expected, "the note pairs with the note", show(r));
  }
} finally {
  await browser.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
