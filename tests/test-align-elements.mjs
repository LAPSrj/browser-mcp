#!/usr/bin/env node
// End-to-end check for align_elements:
//   1. Serve fixtures/align-elements-fixture.html on a local port.
//   2. expected: the page with no ?shift query (the canonical layout), live.
//   3. actual: the same page with ?shift=card-b:12,-7;card-d:-5,3.
//   4. align_elements must find shifts for the moved cards and the aligned
//      diff must be smaller than the baseline.
//
// Usage: node test-align-elements.mjs   (TEST_MODE=uniform moves every card)

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, "fixtures", "align-elements-fixture.html");
const OUT_DIR = path.join(__dirname, ".browser", "align-test");

await fs.mkdir(OUT_DIR, { recursive: true });

const html = await fs.readFile(FIXTURE, "utf-8");
const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(html);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

let failed = 0;
const check = (name, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failed++;
};

try {
  const { alignElementsTool } = await import("../dist/plugins/dev/tools/align-elements.js");
  const mode = process.env.TEST_MODE || "individual";
  const shiftQuery =
    mode === "uniform"
      ? "shift=card-a:6,4;card-b:6,4;card-c:6,4;card-d:6,4;card-e:6,4"
      : "shift=card-b:12,-7;card-d:-5,3";
  console.log(`=== mode=${mode} | ${shiftQuery} ===`);

  const viewport = { width: 800, height: 600 };
  const result = await alignElementsTool({
    actual: { url: `${base}/?${shiftQuery}`, viewport },
    expected: { url: `${base}/`, viewport },
    scope: "main",
    output_dir: OUT_DIR,
    apply_transform: true,
  });
  const body = JSON.parse(result.content[0].text);
  for (const item of result.content.slice(1)) console.log("note:", item.text);
  console.log(JSON.stringify({ baseline: body.baseline?.diff_percent, aligned: body.aligned?.diff_percent, counts: body.counts }));

  check("found candidates", body.candidates > 0, `candidates=${body.candidates}`);
  check("some elements classified as translation or rigid-with-parent", body.counts.translation + body.counts.rigid_with_parent > 0, JSON.stringify(body.counts));
  check("aligned diff is smaller than the baseline", body.aligned && body.aligned.diff_percent < body.baseline.diff_percent,
    `${body.baseline.diff_percent}% -> ${body.aligned?.diff_percent}%`);
  check("both sides are live pages", body.actual.source === "page" && body.expected.source === "page");

  // An image can't be the side that moves.
  let msg = "";
  try {
    await alignElementsTool({ actual: { image: body.images.before }, expected: { url: `${base}/`, viewport }, output_dir: OUT_DIR });
  } catch (e) {
    msg = e.message;
  }
  check("an image as actual fails, saying why", /actual has to be a live page/.test(msg), msg);
} finally {
  server.close();
}
console.log(failed ? `${failed} FAILED` : "all passed");
process.exit(failed ? 1 : 0);
