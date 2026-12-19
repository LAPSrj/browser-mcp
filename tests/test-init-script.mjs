#!/usr/bin/env node
// open_session's and evaluate_script's init_script runs before the page's own
// scripts, in the main page, its iframes, popups and new tabs, and survives
// close_session({ save }) and open_session({ snapshot }). A script that doesn't parse is refused.
//
// Build with `npx tsc` first, then run:
//   node tests/test-init-script.mjs

import http from "node:http";
import { sessionManager } from "../dist/core/sessions.js";
import { evaluateScriptTool } from "../dist/plugins/dev/tools/evaluate-script.js";

let pass = 0, fail = 0;
function check(cond, name, detail) {
  console.log(`  ${cond ? "PASS" : "FAIL"}: ${name}${cond ? "" : ` — ${detail ?? ""}`}`);
  cond ? pass++ : fail++;
}

const INIT = `(() => {
  const regs = (window.__regs = []);
  const add = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, fn, opts) {
    regs.push(type + "@" + (this === window ? "window" : this === document ? "document" : this.nodeName));
    return add.call(this, type, fn, opts);
  };
  const IO = window.IntersectionObserver;
  window.IntersectionObserver = class extends IO {
    observe(el) { regs.push("intersection@" + el.nodeName); return super.observe(el); }
  };
})();`;

const PAGES = {
  "/": `<script>window.addEventListener("scroll", () => {}); new IntersectionObserver(() => {}).observe(document.documentElement);</script>
<a id="pop" target="_blank" href="/popup">popup</a><iframe src="/child"></iframe>`,
  "/child": `<script>document.addEventListener("click", () => {});</script>child`,
  "/popup": `<script>window.addEventListener("resize", () => {});</script>popup`,
};
const server = http.createServer((req, res) => {
  const body = PAGES[req.url];
  res.writeHead(body ? 200 : 404, { "content-type": "text/html" });
  res.end(body ?? "");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}`;

const regsOf = (frame) => frame.evaluate(() => window.__regs ?? null);
const opened = [];

try {
  for (const browser of ["chromium", "firefox", "webkit"]) {
    console.log(`\n=== ${browser}: the main page's startup registrations ===`);
    const s = await sessionManager.open({ browser, url: `${BASE}/`, init_script: INIT });
    opened.push(s.session_id);
    const regs = await regsOf(sessionManager.getPage(s.session_id));
    check(regs?.includes("scroll@window"), "a scroll listener added by an inline script is logged", JSON.stringify(regs));
    check(regs?.includes("intersection@HTML"), "an IntersectionObserver.observe call is logged", JSON.stringify(regs));
    if (browser !== "chromium") {
      await sessionManager.close(s.session_id);
      opened.pop();
    }
  }

  const id = opened[0];
  const mainTab = sessionManager.describe(id).active_tab_id;
  const main = sessionManager.getPage(id);

  console.log("\n=== chromium: iframe, popup, new tab ===");
  const child = main.frames().find((f) => f.url().endsWith("/child"));
  await child.waitForLoadState();
  const childRegs = await regsOf(child);
  check(childRegs?.includes("click@document"), "the iframe's own startup listener is logged", JSON.stringify(childRegs));

  const popupEvent = main.context().waitForEvent("page");
  await main.click("#pop");
  const popup = await popupEvent;
  await popup.waitForLoadState();
  const popupRegs = await regsOf(popup);
  check(popupRegs?.includes("resize@window"), "a popup's first page is covered", JSON.stringify(popupRegs));

  await sessionManager.addTab(id, "second", `${BASE}/popup`);
  const tabRegs = await regsOf(sessionManager.getPage(id, "second"));
  check(tabRegs?.includes("resize@window"), "a tab from tabs open is covered", JSON.stringify(tabRegs));

  console.log("\n=== close_session save / open_session snapshot ===");
  await sessionManager.switchTab(id, mainTab);
  const paused = await sessionManager.pauseSession(id);
  opened.shift();
  check(paused.snapshot.init_script === INIT, "the snapshot keeps init_script", String(paused.snapshot.init_script).slice(0, 60));
  const resumed = await sessionManager.resumeSession({ snapshot: paused.snapshot });
  opened.push(resumed.session_id);
  const resumedRegs = await regsOf(sessionManager.getPage(resumed.session_id));
  check(resumedRegs?.includes("scroll@window"), "the resumed session runs it", JSON.stringify(resumedRegs));

  console.log("\n=== without init_script, and with one that doesn't parse ===");
  const plain = await sessionManager.open({ url: `${BASE}/` });
  opened.push(plain.session_id);
  check(await regsOf(sessionManager.getPage(plain.session_id)) === null, "a session without it doesn't run it");
  const count = sessionManager.list().length;
  const bad = await sessionManager.open({ init_script: "function (" }).then(() => null, (e) => e.message);
  check(bad?.startsWith("init_script doesn't parse"), "open_session refuses a script that doesn't parse", bad);
  check(sessionManager.list().length === count, "no session is left open after the refusal");

  console.log("\n=== evaluate_script ===");
  const one = await evaluateScriptTool({ url: `${BASE}/`, init_script: INIT, script: "return window.__regs" });
  check(!one.isError && JSON.parse(one.content[0].text).includes("scroll@window"), "the one-shot browser runs it", one.content[0].text);
  const withSession = await evaluateScriptTool({ session_id: plain.session_id, init_script: INIT, script: "return 1" }).then(() => "", (e) => e.message);
  check(/open_session/.test(withSession), "with session_id it's refused", withSession);
  const oneBad = await evaluateScriptTool({ url: `${BASE}/`, init_script: "}", script: "return 1" }).then(() => null, (e) => e.message);
  check(oneBad?.startsWith("init_script doesn't parse"), "the one-shot browser refuses a script that doesn't parse", oneBad);
} finally {
  for (const sid of opened) await sessionManager.close(sid).catch(() => {});
  server.close();
}

console.log(`\n=== Total: ${pass} passed, ${fail} failed ===`);
process.exit(fail > 0 ? 1 : 0);
