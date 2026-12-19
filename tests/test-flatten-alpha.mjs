#!/usr/bin/env node
/**
 * Translucent pixels in a compared image.
 *
 * pixelmatch blends a translucent pixel over white, so a design export with
 * low-alpha pixels (black at alpha 23) mismatched every pixel of an opaque
 * black page. flattenPair makes both images opaque first.
 *
 *   1. compare (two images): black at alpha 0, 1 and 23 against opaque black matches,
 *      and the result says how many pixels were translucent.
 *   2. background "#fff" compares those pixels over white (all mismatch), and
 *      "#000" over black (all match).
 *   3. A translucent pixel with its own color still mismatches, and two opaque
 *      images are compared as before with no transparency field.
 *   4. flattenPair counts each side and the pixels translucent in both, and
 *      rejects a background that isn't a hex color.
 *
 * Usage: node tests/test-flatten-alpha.mjs (after `npx tsc`)
 */

import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PNG } from "pngjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(__dirname, "..", "dist");
const load = (p) => import(pathToFileURL(path.join(dist, p)).href);
const { compareTool } = await load("plugins/dev/tools/compare.js");
const { flattenPair } = await load("utils/flatten-alpha.js");

let passed = 0;
let failed = 0;
function assert(cond, name, detail) {
  if (cond) { console.log(`  PASS: ${name}`); passed++; }
  else { console.log(`  FAIL: ${name}${detail ? ` — ${detail}` : ""}`); failed++; }
}

const W = 10;
const H = 10;
const solid = (r, g, b, a) => {
  const png = new PNG({ width: W, height: H });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = r; png.data[i + 1] = g; png.data[i + 2] = b; png.data[i + 3] = a;
  }
  return png;
};

const outDir = await fs.mkdtemp(path.join(os.tmpdir(), "flatten-alpha-"));
const save = async (name, png) => {
  const p = path.join(outDir, name);
  await fs.writeFile(p, PNG.sync.write(png));
  return p;
};
const diff = async (a, b, extra = {}) => {
  const res = await compareTool({ actual: { image: a }, expected: { image: b }, mode: "precise", output_dir: outDir, ...extra });
  const text = res.content[0].text;
  return { text, mismatched: JSON.parse(text).mismatched_pixels };
};

try {
  const opaqueBlack = await save("black.png", solid(0, 0, 0, 255));

  console.log("\n1. Low-alpha black against opaque black");
  for (const alpha of [0, 1, 23]) {
    const fig = await save(`black-a${alpha}.png`, solid(0, 0, 0, alpha));
    const r = await diff(fig, opaqueBlack);
    assert(r.mismatched === 0, `alpha ${alpha} matches`, r.text);
    assert(r.text.includes(`actual had 100 translucent pixels (alpha ${alpha}), compared over expected's pixels`),
      `alpha ${alpha} is reported`, r.text);
    const swapped = await diff(opaqueBlack, fig);
    assert(swapped.mismatched === 0 && swapped.text.includes("expected had 100 translucent pixels"),
      `alpha ${alpha} matches as expected too`, swapped.text);
  }

  console.log("\n2. background");
  {
    const fig = await save("black-a23.png", solid(0, 0, 0, 23));
    const white = await diff(fig, opaqueBlack, { background: "#fff" });
    assert(white.mismatched === 100 && white.text.includes("compared over #ffffff"), "over #fff every pixel mismatches", white.text);
    const black = await diff(fig, opaqueBlack, { background: "000000" });
    assert(black.mismatched === 0 && black.text.includes("compared over #000000"), "over 000000 every pixel matches", black.text);
  }

  console.log("\n3. Differences that must still show");
  {
    const halfRed = await save("red-a128.png", solid(255, 0, 0, 128));
    const r = await diff(halfRed, opaqueBlack);
    assert(r.mismatched === 100, "half-transparent red over black mismatches black", r.text);
    const red = await save("red.png", solid(255, 0, 0, 255));
    const o = await diff(red, opaqueBlack);
    assert(o.mismatched === 100 && !o.text.includes("transparency"), "opaque red against black mismatches with no transparency field", o.text);
    const same = await diff(opaqueBlack, opaqueBlack);
    assert(same.mismatched === 0 && !same.text.includes("transparency"), "two opaque images match with no transparency field", same.text);
  }

  console.log("\n4. flattenPair");
  {
    const a = solid(0, 0, 0, 23);
    const b = solid(200, 100, 50, 255);
    const rep = flattenPair(a, b);
    assert(rep.a.pixels === 100 && rep.a.minAlpha === 23 && rep.a.maxAlpha === 23 && rep.b.pixels === 0 && rep.both === 0,
      "counts the translucent side", JSON.stringify(rep));
    // 200 * (1 - 23/255) = 181.96, 100 * ... = 90.98, 50 * ... = 45.49
    assert(a.data[0] === 182 && a.data[1] === 91 && a.data[2] === 45 && a.data[3] === 255,
      "the translucent pixel is composited over the other image", [...a.data.subarray(0, 4)].join(","));
    assert(b.data[0] === 200 && b.data[3] === 255, "the opaque image is unchanged");

    const c = solid(0, 0, 0, 0);
    const d = solid(0, 0, 0, 0);
    const both = flattenPair(c, d);
    assert(both.both === 100 && c.data[0] === 255 && d.data[0] === 255 && c.data[3] === 255,
      "pixels translucent in both are composited over white", JSON.stringify(both));

    let threw = false;
    try { flattenPair(solid(0, 0, 0, 0), solid(0, 0, 0, 255), "black"); } catch { threw = true; }
    assert(threw, 'background "black" is rejected');
  }
} finally {
  await fs.rm(outDir, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
