#!/usr/bin/env node
// Every position a tool takes or returns is in CSS px from the page's
// top-left corner, wherever the page is scrolled: dom_query's rect,
// list_interactive_elements' rect and hit_test's x/y and point agree, also
// for an element inside an iframe. Launches Chromium.
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(__dirname, "..", "dist");
const load = (p) => import(pathToFileURL(path.join(dist, p)).href);
const { allPrimitives } = await load("core/primitives.js");
const { sessionManager } = await load("core/sessions.js");
const { hitTestTool } = await load("plugins/dev/tools/hit-test.js");
const { listInteractiveElementsTool } = await load("plugins/dev/tools/list-interactive-elements.js");

let failures = 0;
function check(cond, label, detail) {
  if (cond) console.log(`  ok   ${label}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail !== undefined ? `\n       ${JSON.stringify(detail)}` : ""}`);
  }
}
const body = (r) => JSON.parse(r.content[0].text);
const near = (a, b) => Math.abs(a - b) <= 1;

const child = `<!doctype html><body style="margin:0"><button id="inner" style="position:absolute;left:20px;top:30px;width:60px;height:20px">in</button></body>`;
const site = http.createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  if (req.url === "/child") return res.end(child);
  res.end(`<!doctype html><body style="margin:0;height:3000px">
    <button id="far" style="position:absolute;left:100px;top:1200px;width:80px;height:40px">far</button>
    <iframe src="/child" style="position:absolute;left:300px;top:1100px;width:200px;height:100px;border:0"></iframe>
  </body>`);
}).listen(0);
const url = `http://127.0.0.1:${site.address().port}/`;
const tools = allPrimitives();

try {
  const open = body(await tools.open_session.handler({ url, viewport: { width: 800, height: 600 } }));
  const tab = open.active_tab_id;
  await sessionManager.getPage(undefined, tab).evaluate(() => window.scrollTo(0, 900));

  const q = body(await tools.dom_query.handler({ tab_id: tab, queries: [{ selector: "#far", fields: ["rect"] }, { selector: "#inner", fields: ["rect"] }] }));
  const far = q.results[0].element.rect;
  const inner = q.results[1].element.rect;
  check(near(far.x, 100) && near(far.y, 1200), "dom_query rect is page px with the page scrolled", far);
  check(near(inner.x, 320) && near(inner.y, 1130), "dom_query rect of an element in an iframe is top-page px", { inner, resolved: q.results[1].resolved_selector });

  const li = body(await listInteractiveElementsTool({ tab_id: tab }));
  const liFar = li.elements.find((e) => e.text === "far");
  const liInner = li.elements.find((e) => e.text === "in");
  check(liFar && near(liFar.rect.x, 100) && near(liFar.rect.y, 1200), "list_interactive_elements rect is page px", liFar?.rect);
  check(liInner && near(liInner.rect.x, 320) && near(liInner.rect.y, 1130), "list_interactive_elements rect in an iframe is page px", liInner?.rect);

  const ht = await hitTestTool({ tab_id: tab, x: far.x + 10, y: far.y + 10, expect_selector: "#far" });
  const hb = body(ht);
  check(hb.topmost?.id === "far", "hit_test at a page-px point from dom_query finds that element", hb.topmost);
  check(near(hb.point.x, far.x + 10) && near(hb.point.y, far.y + 10), "hit_test reports the point in page px", hb.point);

  // A point below the window is scrolled into view first.
  await sessionManager.getPage(undefined, tab).evaluate(() => window.scrollTo(0, 0));
  const below = await hitTestTool({ tab_id: tab, x: far.x + 10, y: far.y + 10 });
  check(body(below).topmost?.id === "far", "hit_test scrolls to a point outside the window", body(below).topmost);
  check(below.content.some((c) => /Scrolled the page/.test(c.text)), "and says it scrolled", below.content.map((c) => c.text));

  const bySel = body(await hitTestTool({ tab_id: tab, selector: "#far" }));
  check(near(bySel.target.rect.y, 1200) && bySel.verdict.reaches_target === true, "hit_test with a selector reports the target rect in page px", bySel.target);

  await tools.close_session.handler({ session_id: open.session_id });
} finally {
  await sessionManager.closeAll("test").catch(() => {});
  site.close();
}

if (failures > 0) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall checks passed");
process.exit(0);
