#!/usr/bin/env node
// Smoke: verify summary_only on compare (window capture and element capture)
// returns a smaller payload and skips the preview file.
//
// Run after `npm run build`.

import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const testHtml = `file://${path.resolve(__dirname, "design-compare-test.html")}`;
const tmpDir = path.resolve(__dirname, "../.browser/summary-smoke");
await fs.rm(tmpDir, { recursive: true, force: true });
await fs.mkdir(tmpDir, { recursive: true });

const { chromium } = await import("playwright");
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1024, height: 768 } });
const page = await ctx.newPage();
await page.goto(testHtml, { waitUntil: "networkidle" });
const refPath = path.join(tmpDir, "ref.png");
await page.screenshot({ path: refPath });
await browser.close();

const { compareTool } = await import("../../dist/plugins/dev/tools/compare.js");

const text = (result) => result.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
const body = (result) => JSON.parse(result.content[0].text);
const countFiles = async () => (await fs.readdir(tmpDir)).length;

let pass = 0, fail = 0;
function check(cond, name, detail) {
  const tag = cond ? "PASS" : "FAIL";
  console.log(`  ${tag}: ${name}${cond ? "" : ` — ${detail ?? ""}`}`);
  cond ? pass++ : fail++;
}

async function run(args) {
  const before = await countFiles();
  const r = await compareTool({ output_dir: tmpDir, ...args });
  return { r, files: (await countFiles()) - before, chars: text(r).length };
}

// ---- window capture: full vs summary ----
const win = { actual: { url: testHtml }, expected: { image: refPath } };
const full = await run(win);
const summary = await run({ ...win, summary_only: true });
console.log(`  window: full chars=${full.chars} files=${full.files}; summary chars=${summary.chars} files=${summary.files}`);
check(summary.chars <= full.chars, "summary isn't larger than full", `summary=${summary.chars} full=${full.chars}`);
check(summary.files < full.files, "summary writes fewer files", `summary=${summary.files} full=${full.files}`);
check(body(summary.r).match === true, "summary: match true");
check(body(summary.r).diff_percent === 0, "summary: diff_percent 0", body(summary.r).diff_percent);
check(body(summary.r).diff_preview === undefined, "summary omits diff_preview");
check(body(full.r).actual.width === 1024 && body(full.r).actual.height === 768, "window defaults to the image size", JSON.stringify(body(full.r).actual));

// ---- element capture cut from the full-page reference ----
const el = { actual: { url: testHtml, viewport: { width: 1024, height: 768 }, selector: ".heading" }, expected: { image: refPath, crop_to_other_side: true } };
const elFull = await run(el);
const elSummary = await run({ ...el, summary_only: true });
check(body(elFull.r).match === true, "element cut from the reference matches", JSON.stringify(body(elFull.r)).slice(0, 300));
check(body(elFull.r).expected.crop !== undefined, "expected reports its crop");
check(elSummary.files < elFull.files, "element summary writes fewer files");

// ---- mismatch: blank reference, clusters in compact form ----
const { PNG } = await import("pngjs");
const refPng = PNG.sync.read(await fs.readFile(refPath));
const blank = new PNG({ width: refPng.width, height: refPng.height });
blank.data.fill(255);
const blankRefPath = path.join(tmpDir, "blank-ref.png");
await fs.writeFile(blankRefPath, PNG.sync.write(blank));
const mismatch = await run({ actual: { url: testHtml }, expected: { image: blankRefPath }, summary_only: true });
const mb = body(mismatch.r);
check(mb.match === false, "mismatch: match false");
check(Array.isArray(mb.diff_areas) && mb.diff_areas.length > 0, "mismatch: diff_areas listed");
check(mb.diff_areas.every((a) => a.actual_elements === undefined), "summary leaves out the elements under each area");

console.log(`\nResult: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
