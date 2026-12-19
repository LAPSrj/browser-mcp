#!/usr/bin/env node
/**
 * Element captures of a block at a fractional position.
 *
 * The fixture is a blue page with red blocks: #b is 200x100 at x=20.5,
 * y=1500.5 (below the fold), #tall is 200x900 (taller than the viewport) and
 * #hdr is a fixed 300x40.5 header. Browsers paint each edge at the nearest
 * whole pixel.
 *
 *   1. Playwright's locator.screenshot of #b is 201x101 with a blue row and
 *      column from the neighbour (the bug).
 *   2. element_screenshot (Chromium, Firefox, WebKit) and
 *      screenshot({session_id, selector}) capture #b at 200x100, red to every edge.
 *   3. captureElement with padding 5 is 210x110 with the block starting at row 5.
 *   4. #tall comes out 200x900 and #hdr 300x41, and the rect is in viewport
 *      coordinates.
 *   5. A capture of an element inside the viewport fires no resize event.
 *
 * Usage: node tests/test-element-capture-rounding.mjs
 */

import http from "node:http";
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { PNG } from "pngjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(__dirname, "..", "dist");
const load = (p) => import(pathToFileURL(path.join(dist, p)).href);
const { elementScreenshotTool } = await load("core/element-screenshot.js");
const { capturePrimitives } = await load("core/primitives.js");
const { sessionManager } = await load("core/sessions.js");
const { captureElement } = await load("utils/element-capture.js");

let passed = 0;
let failed = 0;
function assert(cond, name, detail) {
  if (cond) { console.log(`  PASS: ${name}`); passed++; }
  else { console.log(`  FAIL: ${name}${detail ? ` — ${detail}` : ""}`); failed++; }
}

const HTML = `<!doctype html><html><body style="margin:0;background:rgb(0,0,255)">
  <header id="hdr" style="position:fixed;top:0;left:0;width:300px;height:40.5px;background:rgb(255,0,0)"></header>
  <div style="height:1500.5px"></div>
  <div id="b" style="margin-left:20.5px;width:200px;height:100px;background:rgb(255,0,0)"></div>
  <div style="height:300px"></div>
  <div id="tall" style="width:200px;height:900px;background:rgb(255,0,0)"></div>
  <div style="height:2000px"></div>
  <script>window.resizes = 0; addEventListener("resize", () => window.resizes++);</script>
</body></html>`;

const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end(HTML);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/`;

const isRed = (png, x, y) => {
  const i = (y * png.width + x) * 4;
  return png.data[i] > 200 && png.data[i + 1] < 60 && png.data[i + 2] < 60;
};
const redToEdges = (png) => {
  const mx = Math.floor(png.width / 2);
  const my = Math.floor(png.height / 2);
  return isRed(png, mx, 0) && isRed(png, mx, png.height - 1) && isRed(png, 0, my) && isRed(png, png.width - 1, my);
};
const size = (png) => `${png.width}x${png.height}`;

const outDir = await fs.mkdtemp(path.join(os.tmpdir(), "capture-rounding-"));
try {
  console.log("\n1. Playwright's locator.screenshot");
  {
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await page.goto(url);
    const png = PNG.sync.read(await page.locator("#b").screenshot({ type: "png" }));
    assert(size(png) === "201x101" && !isRed(png, 100, 0) && !isRed(png, 0, 50),
      "rounds outward and takes in the neighbour's row and column (the bug)", size(png));
    await browser.close();
  }

  console.log("\n2. element_screenshot and screenshot({session_id, selector})");
  for (const browser of ["chromium", "firefox", "webkit"]) {
    const res = await elementScreenshotTool({ url, selector: "#b", browser, outputDir: outDir });
    const img = res.content.find((c) => c.type === "image");
    const png = PNG.sync.read(Buffer.from(img.data, "base64"));
    assert(size(png) === "200x100" && redToEdges(png), `element_screenshot in ${browser} is the block's painted box`, size(png));
  }
  const session = await sessionManager.open({ browser: "chromium", viewport: { width: 1280, height: 720 }, url });
  try {
    const out = JSON.parse((await capturePrimitives.screenshot.handler({
      session_id: session.session_id,
      selector: "#b",
      output_dir: outDir,
    })).content[0].text);
    const png = PNG.sync.read(await fs.readFile(out.path));
    assert(size(png) === "200x100" && redToEdges(png), "screenshot({session_id, selector}) is the block's painted box", size(png));

    const page = sessionManager.getPage(session.session_id);

    console.log("\n3. Padding");
    {
      const { png: buf } = await captureElement(page.locator("#b"), { padding: 5 });
      const png = PNG.sync.read(buf);
      assert(size(png) === "210x110", "the capture is the block plus 5px on each side", size(png));
      assert(!isRed(png, 100, 4) && isRed(png, 100, 5) && isRed(png, 100, 104) && !isRed(png, 100, 105),
        "the block covers rows 5 to 104");
      assert(!isRed(png, 4, 50) && isRed(png, 5, 50) && isRed(png, 204, 50) && !isRed(png, 205, 50),
        "the block covers columns 5 to 204");
    }

    console.log("\n4. Taller than the viewport, and fixed");
    {
      const { png: buf, rect } = await captureElement(page.locator("#tall"));
      const png = PNG.sync.read(buf);
      assert(size(png) === "200x900" && redToEdges(png), "#tall is captured whole", size(png));
      const top = await page.locator("#tall").evaluate((el) => el.getBoundingClientRect().top);
      assert(rect.y === Math.round(top) && rect.height === 900, "the rect is in viewport coordinates", JSON.stringify({ rect, top }));
    }
    {
      const { png: buf } = await captureElement(page.locator("#hdr"));
      const png = PNG.sync.read(buf);
      assert(size(png) === "300x41" && redToEdges(png), "the fixed header is captured at its painted size", size(png));
    }

    console.log("\n5. No resize for an element inside the viewport");
    {
      await page.locator("#b").scrollIntoViewIfNeeded();
      const before = await page.evaluate(() => window.resizes);
      await captureElement(page.locator("#b"));
      const after = await page.evaluate(() => window.resizes);
      assert(after === before, "no resize event fired", `${before} -> ${after}`);
    }
  } finally {
    await sessionManager.close(session.session_id);
  }
} finally {
  server.closeAllConnections();
  server.close();
  await fs.rm(outDir, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
