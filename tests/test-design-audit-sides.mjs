#!/usr/bin/env node
/**
 * design_audit with actual and expected sides.
 *
 *   1. Padding on actual.selector moves the capture's corner; element and
 *      exclusion boxes follow it, so each diff area is matched to the right
 *      element: explained (property mismatch), excluded (known_exclusions,
 *      given as a role= selector) and unexplained.
 *   2. Negative padding shrinks the captured box.
 *   3. Pixels only one image has count as mismatched (no crop to the overlap).
 *   4. max_diff_percent decides the match.
 *   5. In a session, hide_selectors and freeze_animations are undone when the
 *      call ends.
 *   6. Misuse fails before anything runs: an image as actual, diff options
 *      without expected, a browser field with a session, both sides on one tab.
 *
 * Usage: node tests/test-design-audit-sides.mjs
 */

import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PNG } from "pngjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(__dirname, "..");
const load = (p) => import(pathToFileURL(path.join(repo, "dist", p)).href);
const { designAuditTool } = await load("plugins/design-compare/tools/design-audit.js");
const { sessionManager } = await load("core/sessions.js");

let passed = 0;
let failed = 0;
function assert(cond, name, detail) {
  if (cond) { console.log(`  PASS: ${name}`); passed++; }
  else { console.log(`  FAIL: ${name}${detail ? ` — ${detail}` : ""}`); failed++; }
}

const page = (variant) => `<!doctype html><html><head><style>
  body { margin: 0; background: #fff; }
  #root { position: absolute; left: 150px; top: 150px; width: 200px; height: 100px; background: #eee; }
  #root > * { position: absolute; margin: 0; }
  #badge { left: 20px; top: 20px; width: 40px; height: 40px; background: ${variant === "a" ? "red" : "blue"}; }
  #embed { left: 100px; top: 20px; width: 40px; height: 40px; background: ${variant === "a" ? "green" : "yellow"}; }
  #extra { left: 160px; top: 60px; width: 30px; height: 30px; background: purple; }
  #spin { left: 0; top: 0; width: 10px; height: 10px; transition: opacity 5s; }
</style></head><body>
  <div id="root">
    <div id="badge"></div>
    <div id="embed" role="img" aria-label="Map"></div>
    <div id="spin"></div>
    ${variant === "b" ? '<div id="extra"></div>' : ""}
  </div>
</body></html>`;

const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end(page(req.url === "/b" ? "b" : "a"));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "audit-sides-"));
const out = path.join(tmp, "out");
const viewport = { width: 800, height: 600 };
const resultJson = (res) => JSON.parse(res.content[0].text);

function writePng(name, width, height, rgb) {
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = rgb[0]; png.data[i + 1] = rgb[1]; png.data[i + 2] = rgb[2]; png.data[i + 3] = 255;
  }
  const file = path.join(tmp, name);
  fs.writeFileSync(file, PNG.sync.write(png));
  return file;
}
const fails = (p) => p.then(() => "no error", (e) => e.message);

let session;
try {
  console.log("\n1. Padding shifts element and exclusion boxes with the capture");
  {
    const padding = { left: 100, top: 80, right: 100, bottom: 20 };
    const o = resultJson(await designAuditTool({
      actual: { url: `${origin}/a`, viewport, selector: "#root", padding },
      expected: { url: `${origin}/b`, viewport, selector: "#root", padding },
      elements: [{ name: "badge", selector: "#badge", expected: { "background-color": "blue" } }],
      known_exclusions: ['role=img[name="Map"]'],
      output_dir: out,
    }));
    const v = o.visual;
    assert(v.actual.width === 400 && v.actual.height === 200, "capture is the root plus padding", `${v.actual.width}x${v.actual.height}`);
    assert(v.actual.page_x === 50 && v.actual.page_y === 70, "capture corner is the root's minus left/top padding", `${v.actual.page_x},${v.actual.page_y}`);
    assert(o.elements[0].bounding_box.x === 170 && o.elements[0].bounding_box.y === 170, "element boxes are in page px", JSON.stringify(o.elements[0].bounding_box));
    const at = (x, y) => v.diff_areas.find((a) => a.x <= x && x < a.x + a.width && a.y <= y && y < a.y + a.height);
    // Image px = page px - (50, 70).
    assert(at(140, 120)?.status === "explained", "the badge's area is explained", JSON.stringify(at(140, 120)));
    assert(at(140, 120)?.mismatches.includes("background-color"), "by its background-color mismatch");
    assert(at(220, 120)?.status === "excluded", "the role= exclusion's area is excluded", JSON.stringify(at(220, 120)));
    assert(at(275, 155)?.status === "unexplained", "the element only expected has is unexplained", JSON.stringify(at(275, 155)));
    assert(v.explained_areas === 1 && v.excluded_areas === 1 && v.unexplained_areas === 1, "area counts", JSON.stringify([v.explained_areas, v.excluded_areas, v.unexplained_areas]));
    assert(v.max_diff_percent === 5 && v.match === v.diff_percent <= 5 && v.mode === "design", "default max_diff_percent 5 and mode design", JSON.stringify([v.match, v.diff_percent, v.mode]));
  }

  console.log("\n2. Negative padding shrinks the box");
  {
    const o = resultJson(await designAuditTool({
      actual: { url: `${origin}/a`, viewport, selector: "#root", padding: -10 },
      expected: { image: writePng("gray-180x80.png", 180, 80, [238, 238, 238]) },
      output_dir: out,
    }));
    assert(o.visual.actual.width === 180 && o.visual.actual.height === 80, "180x80 captured", `${o.visual.actual.width}x${o.visual.actual.height}`);
    assert(o.visual.actual.page_x === 160 && o.visual.actual.page_y === 160, "corner moved in by 10px");
  }

  console.log("\n3. A size difference counts as mismatched");
  {
    const o = resultJson(await designAuditTool({
      actual: { url: `${origin}/a`, viewport, selector: "#root", padding: -10 },
      expected: { image: writePng("gray-180x100.png", 180, 100, [238, 238, 238]) },
      output_dir: out,
    }));
    const v = o.visual;
    assert(v.total_pixels === 18000, "total is both images together", String(v.total_pixels));
    assert(v.mismatched_pixels >= 3600 && /180x80.*180x100/.test(v.size_difference ?? ""), "the 3600 px only expected has are mismatched", `${v.mismatched_pixels} / ${v.size_difference}`);
  }

  console.log("\n4. max_diff_percent decides the match");
  {
    const run = (max) => designAuditTool({
      actual: { url: `${origin}/a`, viewport, selector: "#root" },
      expected: { url: `${origin}/b`, viewport, selector: "#root" },
      max_diff_percent: max,
      output_dir: out,
    }).then(resultJson);
    const [loose, strict] = await Promise.all([run(50), run(0)]);
    assert(loose.visual.match === true && strict.visual.match === false, "50% matches, 0% doesn't", `${loose.visual.diff_percent}%`);
    assert(loose.visual.max_diff_percent === 50, "echoed in the result");
  }

  console.log("\n5. In a session, hidden elements and frozen animations are put back");
  {
    const info = await sessionManager.open({ url: `${origin}/a`, viewport });
    session = info.session_id;
    const res = await designAuditTool({
      actual: { session_id: session, selector: "#root" },
      expected: { image: writePng("gray-200x100.png", 200, 100, [238, 238, 238]) },
      hide_selectors: ["#badge"],
      freeze_animations: true,
      output_dir: out,
    });
    const o = resultJson(res);
    assert(o.session_id === session && o.visual.hidden_area_percent === 8, "the badge was hidden for the capture", String(o.visual.hidden_area_percent));
    const p = sessionManager.getPage(session);
    const after = await p.evaluate(() => ({
      visibility: getComputedStyle(document.getElementById("badge")).visibility,
      inline: document.getElementById("badge").style.visibility,
      frozen: [...document.querySelectorAll("style")].some((s) => s.textContent.includes("animation-play-state")),
    }));
    assert(after.visibility === "visible" && after.inline === "", "the badge is visible again", JSON.stringify(after));
    assert(!after.frozen, "the freeze style is removed");
  }

  console.log("\n6. Misuse fails before anything runs");
  {
    const img = writePng("any.png", 10, 10, [0, 0, 0]);
    assert(/has to be a live page/.test(await fails(designAuditTool({ actual: { image: img } }))), "an image as actual");
    assert(
      /only shape the pixel diff/.test(await fails(designAuditTool({ actual: { url: `${origin}/a`, selector: "#root" }, mode: "precise" }))),
      "diff options without expected",
    );
    assert(
      /open_session/.test(await fails(designAuditTool({ actual: { session_id: session, browser: "firefox" }, elements: [] }))),
      "a browser field with a session names open_session",
    );
    assert(
      /same tab/.test(await fails(designAuditTool({ actual: { session_id: session }, expected: { session_id: session } }))),
      "both sides on one tab",
    );
  }
} finally {
  if (session) await sessionManager.close(session).catch(() => {});
  server.closeAllConnections();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
