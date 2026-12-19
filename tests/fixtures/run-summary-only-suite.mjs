#!/usr/bin/env node
// Smoke: summary_only across the blob-returning dev tools. Verifies each
// tool (a) accepts the flag, (b) produces a smaller payload, (c) keeps the
// high-signal fields.

import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const testHtml = `file://${path.resolve(__dirname, "design-compare-test.html")}`;

const { domSnapshotTool } = await import("../../dist/plugins/dev/tools/dom-snapshot.js");
const { accessibilitySnapshotTool } = await import("../../dist/plugins/dev/tools/accessibility.js");
const { pageLogTool } = await import("../../dist/plugins/dev/tools/page-log.js");
const { performanceMetricsTool } = await import("../../dist/plugins/dev/tools/performance.js");

let pass = 0, fail = 0;
function check(cond, name, detail) {
  const tag = cond ? "PASS" : "FAIL";
  console.log(`  ${tag}: ${name}${cond ? "" : ` — ${detail ?? ""}`}`);
  cond ? pass++ : fail++;
}
const joinText = (r) => r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
const firstJSON = (r) => {
  try { return JSON.parse(r.content[0].text); } catch { return null; }
};

// ---------- dom_snapshot ----------
console.log("\n=== dom_snapshot ===");
{
  const full = await domSnapshotTool({ url: testHtml });
  const summary = await domSnapshotTool({ url: testHtml, summary_only: true });
  check(joinText(summary).length < joinText(full).length, "summary smaller than full");
  const j = firstJSON(summary);
  check(j && typeof j.total_nodes === "number" && j.total_nodes > 0, "summary has total_nodes");
  check(j && j.by_tag && typeof j.by_tag.div === "number", "summary has by_tag with div");
  check(j && j.root_tag === "body", "summary has root_tag");
  check(firstJSON(full)?.tree?.tag === "body", "full result has the tree");
}

// ---------- accessibility_snapshot ----------
console.log("\n=== accessibility_snapshot ===");
{
  const full = await accessibilitySnapshotTool({ url: testHtml });
  const summary = await accessibilitySnapshotTool({ url: testHtml, summary_only: true });
  check(joinText(summary).length < joinText(full).length, "summary smaller than full");
  const j = firstJSON(summary)?.summary;
  check(j && typeof j.total_nodes === "number", "summary has total_nodes");
  check(j && j.by_role && typeof j.by_role === "object", "summary has by_role");
  check(j && typeof j.heading_count === "number", "summary has heading_count");

  // assert_rules results stay in summary mode.
  const withRules = firstJSON(await accessibilitySnapshotTool({ url: testHtml, assert_rules: ["img-has-alt"], summary_only: true }));
  check(withRules?.rules?.results?.[0]?.rule === "img-has-alt", "summary mode keeps rule results", JSON.stringify(withRules?.rules));
}

// ---------- page_log (console) ----------
console.log("\n=== page_log console ===");
{
  const setup = [
    {
      action: "evaluate",
      script: "for (let i=0; i<30; i++) console.log('log message ' + i + ' with a fair bit of content padding'); console.warn('warn one'); console.error('error one'); console.error('error two with a longer body to test truncation');",
    },
  ];
  const full = await pageLogTool({ url: testHtml, actions: setup, network: false });
  const summary = await pageLogTool({ url: testHtml, actions: setup, network: false, summary_only: true });
  check(joinText(summary).length < joinText(full).length, "summary smaller than full at high volume");
  const j = firstJSON(summary)?.console;
  check(j && j.total >= 30, "summary has the console total", JSON.stringify(j));
  check(j && j.by_type && typeof j.by_type === "object", "summary has by_type");
  check(j && Array.isArray(j.error_previews) && j.error_previews.some((p) => p.type === "error"), "error_previews include error type");
  check(firstJSON(full)?.network === undefined, "network: false leaves the network out");
}

// ---------- page_log (network) ----------
console.log("\n=== page_log network ===");
{
  const r = firstJSON(await pageLogTool({ url: testHtml, console: false }));
  check(r?.network?.total >= 1, "the page load is recorded", JSON.stringify(r?.network).slice(0, 200));
  check(r?.network?.entries?.[0]?.url?.startsWith("file://"), "entries keep the request URL");
  check(r?.console === undefined, "console: false leaves the console out");
  const s = firstJSON(await pageLogTool({ url: testHtml, console: false, summary_only: true }));
  check(s?.network?.by_status && Array.isArray(s.network.slowest), "network summary has by_status and slowest");
}

// ---------- performance_metrics ----------
console.log("\n=== performance_metrics ===");
{
  const full = await performanceMetricsTool({ url: testHtml });
  const summary = await performanceMetricsTool({ url: testHtml, summary_only: true });
  const summaryText = joinText(summary);
  check(summaryText.length < joinText(full).length, "summary smaller than full");
  check(/LCP=/.test(summaryText) && /CLS=/.test(summaryText), "summary has LCP + CLS in pipe-format");
  check(typeof firstJSON(full)?.load_time_ms === "number", "full result uses snake_case keys");
}

console.log(`\nResult: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
