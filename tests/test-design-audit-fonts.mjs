#!/usr/bin/env node
/**
 * design_audit with fonts that load late or don't load, with and without an
 * expected side.
 *
 *   1. Text an action reveals asks for its font after navigation. The tool
 *      waits for it before measuring, so the element has no font warning.
 *   2. A font that answers 404 is reported in summary.fonts_not_loaded.actual
 *      with the request and its reason, and the element gets a font warning.
 *   3. An element set in a loaded bold face gets no font warning when the
 *      family's regular face was never requested.
 *   4. A file: expected page whose font is outside BROWSER_MCP_FILE_ROOT is
 *      reported in summary.fonts_not_loaded.expected, and the diff still runs.
 *   5. An expected page that fails to load gives visual.error and no diff.
 *   6. A font that never answers gives visual.error after the font wait, not
 *      a screenshot timeout.
 *   7. A page that fails to load fails the call with the navigation error.
 *
 * Usage: node tests/test-design-audit-fonts.mjs
 */

import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(__dirname, "..");

// Any valid font works: the checks read font statuses, not glyph shapes.
const fontDir = path.join(repo, "node_modules/playwright-core/lib/vite/traceViewer");
const fontFile = fs.existsSync(fontDir) && fs.readdirSync(fontDir).find((f) => /^codicon.*\.ttf$/.test(f));
if (!fontFile) {
  console.log("SKIP: no font file to serve (playwright-core's trace viewer codicon .ttf wasn't found).");
  process.exit(0);
}
const font = fs.readFileSync(path.join(fontDir, fontFile));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "audit-fonts-"));
const root = path.join(tmp, "root");
const outside = path.join(tmp, "outside");
fs.mkdirSync(root);
fs.mkdirSync(outside);
// Set before the tools load: the file root is read once.
process.env.BROWSER_MCP_FILE_ROOT = root;
// The page in case 6 never goes idle, so don't wait the default 15 s for it.
process.env.BROWSER_MCP_NETWORK_IDLE_TIMEOUT = "3000";

const load = (p) => import(pathToFileURL(path.join(repo, "dist", p)).href);
const { designAuditTool } = await load("plugins/design-compare/tools/design-audit.js");

let passed = 0;
let failed = 0;
function assert(cond, name, detail) {
  if (cond) { console.log(`  PASS: ${name}`); passed++; }
  else { console.log(`  FAIL: ${name}${detail ? ` — ${detail}` : ""}`); failed++; }
}

const face = (url, weight) =>
  `@font-face { font-family: 'TestFont'; src: url('${url}') format('truetype'); font-weight: ${weight}; font-display: swap; }`;
const page = (faces, body) => `<!doctype html><html><head><style>${faces}
  body { margin: 0; background: #fff; }
  h1 { font: 900 40px/1 'TestFont', sans-serif; width: 400px; margin: 0; }
</style></head><body>${body}</body></html>`;
const H1 = `<h1 id="h">overview \uea60</h1>`;

fs.writeFileSync(path.join(outside, "font.ttf"), font);
fs.writeFileSync(path.join(root, "ref-blocked-font.html"), page(face("../outside/font.ttf", 900), H1));
fs.writeFileSync(path.join(outside, "ref.html"), page("", H1));

const SLOW_MS = 1500;
const server = http.createServer((req, res) => {
  const send = (type, body) => { res.writeHead(200, { "content-type": type, "cache-control": "no-store" }); res.end(body); };
  switch (req.url) {
    case "/ok.ttf": return send("font/ttf", font);
    case "/slow.ttf": return void setTimeout(() => send("font/ttf", font), SLOW_MS);
    case "/missing.ttf": res.writeHead(404); return res.end("not found");
    case "/never.ttf": return;
    case "/ok": return send("text/html", page(face("/ok.ttf", 900), H1));
    case "/revealed": return send("text/html", page(face("/slow.ttf", 900), `<div id="wrap" hidden>${H1}</div>`));
    case "/missing": return send("text/html", page(face("/missing.ttf", 900), H1));
    case "/two-weights": return send("text/html", page(face("/ok.ttf", 900) + face("/never.ttf", 400), H1));
    case "/never": return send("text/html", page(face("/never.ttf", 900), H1));
    default: res.writeHead(404); return res.end();
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;

const elements = [{ name: "Heading", selector: "#h", expected: { "font-family": "TestFont, sans-serif", "font-size": "40px" } }];
const reveal = [{ action: "evaluate", script: "document.getElementById('wrap').hidden = false" }];
const resultJson = (res) => JSON.parse(res.content[0].text);
const out = path.join(tmp, "out");
// The CSS checks alone (no expected side), and with a pixel diff against a reference page.
const checks = (url, extra = {}) => designAuditTool({ actual: { url, ...extra }, elements });
const audit = (url, expectedUrl, extra = {}) =>
  designAuditTool({ actual: { url, selector: "#h", ...extra }, expected: { url: expectedUrl, full_page: true }, elements, output_dir: out });

try {
  console.log("\n1. Text revealed by an action, font answers late");
  for (const [name, run] of [
    ["CSS checks only", () => checks(`${origin}/revealed`, { actions: reveal })],
    ["with expected", () => audit(`${origin}/revealed`, `${origin}/ok`, { actions: reveal })],
  ]) {
    const o = resultJson(await run());
    const el = o.elements[0];
    assert(el.found, `${name}: found the heading`);
    assert(!el.font_warnings, `${name}: measured after the font loaded`, JSON.stringify(el.font_warnings));
    assert(!o.summary.fonts_not_loaded, `${name}: reports no unloaded font`, JSON.stringify(o.summary.fonts_not_loaded));
  }

  console.log("\n2. Font answers 404");
  {
    const res = await checks(`${origin}/missing`);
    const o = resultJson(res);
    const f = o.summary.fonts_not_loaded?.actual;
    assert(f?.failed.length === 1 && f.failed[0].family === "TestFont", "the failed face is reported", JSON.stringify(f));
    assert(f?.failed_requests[0]?.reason === "HTTP 404", "with the request's reason", JSON.stringify(f?.failed_requests));
    assert(o.elements[0].font_warnings?.[0]?.font === "TestFont", "the element has a font warning", JSON.stringify(o.elements[0].font_warnings));
    assert(res.content.slice(1).some((c) => /didn't load 1 font face/.test(c.text)), "a note says so after the result");
  }

  console.log("\n3. Bold face loaded, regular face never requested");
  {
    const o = resultJson(await checks(`${origin}/two-weights`));
    assert(!o.elements[0].font_warnings, "no font warning", JSON.stringify(o.elements[0].font_warnings));
    assert(!o.summary.fonts_not_loaded, "no unloaded font reported", JSON.stringify(o.summary.fonts_not_loaded));
  }

  console.log("\n4. Expected page's font is outside the file root");
  {
    const o = resultJson(await audit(`${origin}/ok`, pathToFileURL(path.join(root, "ref-blocked-font.html")).href));
    const f = o.summary.fonts_not_loaded?.expected;
    assert(f?.failed.length === 1, "the expected page's failed face is reported", JSON.stringify(o.summary.fonts_not_loaded));
    assert(/ERR_ACCESS_DENIED/.test(f?.failed_requests[0]?.reason ?? ""), "with the blocked request", JSON.stringify(f?.failed_requests));
    assert(!o.summary.fonts_not_loaded?.actual, "the actual page has no unloaded font");
    assert(typeof o.visual?.score === "number", "the visual diff still ran", JSON.stringify(o.visual?.error));
  }

  console.log("\n5. Expected page doesn't load");
  {
    const o = resultJson(await audit(`${origin}/ok`, pathToFileURL(path.join(outside, "ref.html")).href));
    assert(/expected side couldn't be captured.*ERR_ACCESS_DENIED/.test(o.visual?.error ?? ""), "the error names the expected side and the cause", o.visual?.error);
    assert(o.visual?.score === undefined && o.elements.length === 1, "no visual diff, property results kept");
  }

  console.log("\n6. Font never answers");
  {
    const o = resultJson(await audit(`${origin}/never`, `${origin}/ok`));
    assert(/still loading 1 font face/.test(o.visual?.error ?? ""), "the error says the font was still loading", o.visual?.error);
    assert(o.summary.fonts_not_loaded?.actual?.pending.length === 1, "the pending face is listed", JSON.stringify(o.summary.fonts_not_loaded));
  }

  console.log("\n7. Page doesn't load");
  for (const [name, run] of [
    ["CSS checks only", () => checks("http://127.0.0.1:1/")],
    ["with expected", () => audit("http://127.0.0.1:1/", `${origin}/ok`)],
  ]) {
    const msg = await run().then(() => "no error", (e) => e.message);
    assert(/ERR_/.test(msg), `${name}: fails with the navigation error`, msg.slice(0, 120));
  }
} finally {
  server.closeAllConnections();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
