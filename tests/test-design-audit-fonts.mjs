#!/usr/bin/env node
/**
 * design_compare and design_audit with fonts that load late or don't load.
 *
 *   1. Text an action reveals asks for its font after navigation. The tools
 *      wait for it before measuring, so the element has no font warning.
 *   2. A font that answers 404 is reported in summary.fontsNotLoaded with the
 *      request and its reason, and the element gets a font warning.
 *   3. An element set in a loaded bold face gets no font warning when the
 *      family's regular face was never requested.
 *   4. A file: reference page whose font is outside BROWSER_MCP_FILE_ROOT is
 *      reported in summary.fontsNotLoaded.reference, and the diff still runs.
 *   5. A reference page that fails to load returns an error and no diff.
 *   6. A font that never answers returns an error after the font wait, not a
 *      screenshot timeout.
 *   7. A page that fails to load returns the navigation error.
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
const { designCompareTool } = await load("plugins/design-compare/tools/design-compare.js");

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
const lastJson = (res) => JSON.parse(res.content.filter((c) => c.type === "text").at(-1).text);
const audit = (extra) => designAuditTool({ rootSelector: "#h", elements, outputDir: path.join(tmp, "out"), ...extra });

try {
  console.log("\n1. Text revealed by an action, font answers late");
  for (const [name, run] of [
    ["design_compare", () => designCompareTool({ url: `${origin}/revealed`, elements, actions: reveal })],
    ["design_audit", () => audit({ url: `${origin}/revealed`, actions: reveal, referenceUrl: `${origin}/ok` })],
  ]) {
    const out = lastJson(await run());
    const el = (out.elements ?? out.designCompare.elements)[0];
    assert(el.found, `${name} found the heading`);
    assert(!el.fontWarnings, `${name} measured after the font loaded`, JSON.stringify(el.fontWarnings));
    assert(!out.summary.fontsNotLoaded, `${name} reports no unloaded font`, JSON.stringify(out.summary.fontsNotLoaded));
  }

  console.log("\n2. Font answers 404");
  {
    const out = lastJson(await designCompareTool({ url: `${origin}/missing`, elements }));
    const f = out.summary.fontsNotLoaded;
    assert(f?.failed.length === 1 && f.failed[0].family === "TestFont", "the failed face is reported", JSON.stringify(f));
    assert(f?.failedRequests[0]?.reason === "HTTP 404", "with the request's reason", JSON.stringify(f?.failedRequests));
    assert(out.elements[0].fontWarnings?.[0]?.font === "TestFont", "the element has a font warning", JSON.stringify(out.elements[0].fontWarnings));
  }

  console.log("\n3. Bold face loaded, regular face never requested");
  {
    const out = lastJson(await designCompareTool({ url: `${origin}/two-weights`, elements }));
    assert(!out.elements[0].fontWarnings, "no font warning", JSON.stringify(out.elements[0].fontWarnings));
    assert(!out.summary.fontsNotLoaded, "no unloaded font reported", JSON.stringify(out.summary.fontsNotLoaded));
  }

  console.log("\n4. Reference page's font is outside the file root");
  {
    const out = lastJson(await audit({ url: `${origin}/ok`, referenceUrl: pathToFileURL(path.join(root, "ref-blocked-font.html")).href }));
    const f = out.summary?.fontsNotLoaded?.reference;
    assert(f?.failed.length === 1, "the reference's failed face is reported", JSON.stringify(out.summary?.fontsNotLoaded));
    assert(/ERR_ACCESS_DENIED/.test(f?.failedRequests[0]?.reason ?? ""), "with the blocked request", JSON.stringify(f?.failedRequests));
    assert(!out.summary?.fontsNotLoaded?.live, "the live page has no unloaded font");
    assert(typeof out.visualDiff?.score === "number", "the visual diff still ran");
  }

  console.log("\n5. Reference page doesn't load");
  {
    const res = await audit({ url: `${origin}/ok`, referenceUrl: pathToFileURL(path.join(outside, "ref.html")).href });
    const out = lastJson(res);
    assert(/reference page didn't load.*ERR_ACCESS_DENIED/.test(out.error ?? ""), "the error names the reference and the cause", out.error);
    assert(!out.visualDiff && out.designCompare?.elements.length === 1, "no visual diff, property results kept");
  }

  console.log("\n6. Font never answers");
  {
    const out = lastJson(await audit({ url: `${origin}/never`, referenceUrl: `${origin}/ok` }));
    assert(/still loading 1 font face/.test(out.error ?? ""), "the error says the font was still loading", out.error);
    assert(out.fontsNotLoaded?.live?.pending.length === 1, "the pending face is listed", JSON.stringify(out.fontsNotLoaded));
  }

  console.log("\n7. Page doesn't load");
  for (const [name, run] of [
    ["design_compare", () => designCompareTool({ url: "http://127.0.0.1:1/", elements })],
    ["design_audit", () => audit({ url: "http://127.0.0.1:1/", referenceUrl: `${origin}/ok` })],
  ]) {
    const res = await run();
    assert(res.isError === true && /ERR_/.test(res.content[0].text), `${name} returns the navigation error`, res.content[0].text.slice(0, 120));
  }
} finally {
  server.closeAllConnections();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
