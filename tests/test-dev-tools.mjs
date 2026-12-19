#!/usr/bin/env node
// The dev plugin's merged tools, over MCP stdio against dist/index.js with
// BROWSER_MCP_PLUGINS=dev:
//
// 1. The plugin registers exactly its 12 tools, none of the old names.
// 2. compare: two live one-shot sides load together; image vs image counts
//    pixels only one image has as mismatched; anchor and align line up
//    images of different sizes; crop_to_other_side cuts a full-page image.
// 3. Page targets: a side by tab_id alone, a session field with a session
//    (refused, naming open_session), the same tab on both sides (refused).
// 4. computed_styles with expected (pass, fail, tolerance) and a role= selector.
// 5. trace start/stop by tab_id; page_log on a session tab says it navigated.
// 6. dom_snapshot and hit_test report match_count and take role= selectors.
// Launches Playwright Chromium.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const entry = path.resolve(__dirname, "..", "dist", "index.js");
const out = await fs.mkdtemp(path.join(os.tmpdir(), "dev-tools-"));

let failures = 0;
function check(cond, label, detail) {
  if (cond) console.log(`  ok   ${label}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail !== undefined ? `\n       ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  }
}

const page = (body) =>
  "data:text/html," + encodeURIComponent(`<style>body{margin:0;background:#fff}</style>${body}`);
const BOX_AT = (x) => page(`<div id=box role=img aria-label="Red box" style="position:absolute;left:${x}px;top:100px;width:50px;height:50px;background:#f00"></div>`);

const png = async (name, w, h, red = () => false) => {
  const img = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    const r = red(x, y);
    img.data[i] = 255; img.data[i + 1] = r ? 0 : 255; img.data[i + 2] = r ? 0 : 255; img.data[i + 3] = 255;
  }
  const p = path.join(out, name);
  await fs.writeFile(p, PNG.sync.write(img));
  return p;
};

const client = new Client({ name: "test", version: "0.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: { ...process.env, BROWSER_MCP_PLUGINS: "dev", BROWSER_MCP_OUTPUT_DIR: out },
    stderr: "ignore",
  }),
);
const call = (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 120000 });
const first = (r) => r.content.find((c) => c.type === "text")?.text ?? "";
const body = (r) => JSON.parse(first(r));
const all = (r) => r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");

try {
  console.log("1. tool list");
  const names = (await client.listTools()).tools.map((t) => t.name);
  const dev = [
    "page_log", "dom_snapshot", "accessibility_snapshot", "axe_audit", "compare", "align_elements",
    "performance_metrics", "computed_styles", "evaluate_script", "hit_test", "trace", "list_interactive_elements",
  ];
  const gone = [
    "console_capture", "network_log", "visual_diff", "compare_screenshot", "compare_element", "style_check",
    "trace_start", "trace_stop", "schema_extract",
  ];
  check(dev.every((n) => names.includes(n)), "every dev tool is registered", dev.filter((n) => !names.includes(n)));
  check(gone.every((n) => !names.includes(n)), "no old dev tool name is left", gone.filter((n) => names.includes(n)));

  console.log("2. compare");
  const viewport = { width: 400, height: 300 };
  const same = await call("compare", { actual: { url: BOX_AT(100), viewport }, expected: { url: BOX_AT(100), viewport } });
  check(!same.isError && body(same).match === true && body(same).diff_percent === 0, "two live one-shot sides of the same page match", all(same));
  const moved = await call("compare", { actual: { url: BOX_AT(130), viewport }, expected: { url: BOX_AT(100), viewport } });
  const mb = body(moved);
  check(mb.mismatched_pixels > 0 && mb.actual.source === "page" && mb.expected.source === "page", "a moved box mismatches", mb);
  check(mb.diff_areas.some((a) => a.actual_elements?.includes("div#box")) && mb.diff_areas.some((a) => a.expected_elements?.includes("div#box")),
    "diff areas name the element on each live side", mb.diff_areas);

  const short = await png("short.png", 10, 6);
  const tall = await png("tall.png", 10, 10);
  const sized = body(await call("compare", { actual: { image: short }, expected: { image: tall } }));
  check(sized.mismatched_pixels === 40 && sized.total_pixels === 100 && sized.size_difference, "pixels only one image has count as mismatched", sized);

  const redSquare = await png("red50.png", 50, 50, () => true);
  const anchored = body(await call("compare", {
    actual: { url: BOX_AT(100), viewport },
    expected: { image: redSquare },
    anchor: { actual_selector: "#box", expected_rect: { x: 0, y: 0, width: 50, height: 50 } },
  }));
  // Only the pixels outside the 50x50 overlap mismatch, so the overlap lined up exactly.
  check(anchored.expected_offset?.x === 100 && anchored.expected_offset?.y === 100 && anchored.mismatched_pixels === anchored.total_pixels - 2500,
    "anchor places expected on the element", anchored);

  const framed = await png("framed.png", 30, 30, (x, y) => x >= 10 && x < 20 && y >= 10 && y < 20);
  const red10 = await png("red10.png", 10, 10, () => true);
  const centered = body(await call("compare", { actual: { image: framed }, expected: { image: red10 }, align: "center" }));
  const topLeft = body(await call("compare", { actual: { image: framed }, expected: { image: red10 } }));
  check(centered.mismatched_pixels === 900 - 100 && topLeft.mismatched_pixels === 900,
    "align center lines up a smaller image (only the area outside it mismatches)", { centered: centered.mismatched_pixels, top_left: topLeft.mismatched_pixels });

  const full = await png("full.png", 400, 300, (x, y) => x >= 100 && x < 150 && y >= 100 && y < 150);
  const cut = body(await call("compare", { actual: { url: BOX_AT(100), viewport, selector: "#box", padding: 10 }, expected: { image: full, crop_to_other_side: true } }));
  check(cut.diff_percent === 0 && cut.expected.crop?.x === 90 && cut.expected.width === 400, "crop_to_other_side cuts the padded element's area", cut);
  const cutBad = await call("compare", { actual: { image: full, crop_to_other_side: true }, expected: { image: full } });
  check(cutBad.isError && /live page/.test(first(cutBad)), "crop_to_other_side without a live side fails", first(cutBad));

  console.log("3. page targets");
  const open = body(await call("open_session", { url: BOX_AT(100), viewport }));
  const sid = open.session_id;
  const tab = open.active_tab_id ?? open.tabs?.[0]?.tab_id;
  try {
    const byTab = await call("compare", { actual: { tab_id: tab }, expected: { url: BOX_AT(100), viewport } });
    check(!byTab.isError && body(byTab).actual.tab_id === tab && body(byTab).match, "a side by tab_id alone", all(byTab));
    const misuse = await call("compare", { actual: { session_id: sid, browser: "firefox" }, expected: { image: full } });
    check(misuse.isError && /open_session/.test(first(misuse)), "a browser field with a session is refused", first(misuse));
    const sameTab = await call("compare", { actual: { tab_id: tab }, expected: { session_id: sid, tab_id: tab } });
    check(sameTab.isError && /same tab/.test(first(sameTab)), "the same tab on both sides is refused", first(sameTab));
    const noPage = await call("dom_snapshot", {});
    check(noPage.isError && /url/.test(first(noPage)) && /session_id/.test(first(noPage)), "no page at all names url and session_id", first(noPage));

    console.log("4. computed_styles");
    const pass = body(await call("computed_styles", { tab_id: tab, selector: 'role=img[name="Red box"]', expected: { "background-color": "rgb(255, 0, 0)", width: "50px" } }));
    check(pass.check?.passed === true && pass.match_count === 1, "expected values pass, role= selector works", pass);
    const tol = body(await call("computed_styles", { tab_id: tab, selector: "#box", expected: { width: "51px", height: "40px" }, tolerance_px: 1 }));
    check(tol.check?.passed === false && tol.check.failed === 1 && tol.check.within_tolerance?.[0]?.property === "width",
      "tolerance_px lets 1px through and still fails 10px", tol.check);

    console.log("5. trace and page_log on a tab");
    const started = await call("trace", { action: "start", tab_id: tab });
    check(!started.isError && body(started).tracing === true, "trace starts by tab_id", all(started));
    const wrong = await call("trace", { action: "start", tab_id: tab, output_path: "x.zip" });
    check(wrong.isError && /stop/.test(first(wrong)), "a stop-only field on start is refused", first(wrong));
    const stopped = await call("trace", { action: "stop", session_id: sid });
    const zip = body(stopped).path;
    check(!stopped.isError && zip && (await fs.stat(zip)).size > 0, "trace stops and saves the zip", all(stopped));
    const log = await call("page_log", { tab_id: tab, url: BOX_AT(120), actions: [{ action: "evaluate", script: "console.error('boom')" }] });
    check(body(log).console?.entries?.some((e) => e.text === "boom") && /Navigated tab/.test(all(log)), "page_log records the call and says the tab navigated", all(log));

    console.log("6. match_count and role= selectors");
    const snap = body(await call("dom_snapshot", { tab_id: tab, selector: "div" }));
    check(snap.match_count === 1 && snap.tree?.tag === "div", "dom_snapshot reports match_count", snap);
    const hit = body(await call("hit_test", { tab_id: tab, selector: 'role=img[name="Red box"]' }));
    check(hit.verdict?.reaches_target === true && hit.match_count === 1, "hit_test takes a role= selector", hit);
  } finally {
    await call("close_session", { session_id: sid });
  }
} finally {
  await client.close();
  await fs.rm(out, { recursive: true, force: true });
}

console.log(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
