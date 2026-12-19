#!/usr/bin/env node
// With attach_cdp, open_session's init_script runs only in the session's own
// tabs: the browser context is shared with other sessions and the user's
// tabs. A claimed tab gets it from its next navigation, and close_session
// removes it from a tab that stays open.
//
// Build with `npx tsc` first, then run:
//   node tests/test-init-script-attach-cdp.mjs

import { execFileSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { sessionManager } from "../dist/core/sessions.js";
import { requireWindows, requireChromium } from "./_helpers.mjs";

requireWindows();
const { processName: BROWSER_PROC } = requireChromium();

let pass = 0, fail = 0;
function check(cond, name, detail) {
  console.log(`  ${cond ? "PASS" : "FAIL"}: ${name}${cond ? "" : ` — ${detail ?? ""}`}`);
  cond ? pass++ : fail++;
}

const PS = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const runPS = (s) => execFileSync(PS, ["-NoProfile", "-Command", s], { encoding: "utf8", timeout: 10000 }).trim();
const PROFILE_WIN = runPS('Join-Path $env:TEMP ("bm-init-" + (Get-Random -Maximum 99999))');
runPS(`New-Item -ItemType Directory -Force -Path '${PROFILE_WIN}' | Out-Null`);

const INIT = `(() => {
  const regs = (window.__regs = []);
  const add = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, fn, opts) {
    regs.push(type + "@" + (this === window ? "window" : "node"));
    return add.call(this, type, fn, opts);
  };
})();`;
const page = (name) => "data:text/html," + encodeURIComponent(`<title>${name}</title><script>window.addEventListener("scroll", () => {});</script>${name}`);
const regsOf = (p) => p.evaluate(() => window.__regs ?? null);
const logged = (regs) => Array.isArray(regs) && regs.includes("scroll@window");

let other = null, withScript = null;
try {
  console.log("\n=== a session without init_script, then one with it on the same profile ===");
  other = await sessionManager.open({ attach_cdp: true, user_data_dir: PROFILE_WIN, url: page("other-main") });
  withScript = await sessionManager.open({ attach_cdp: true, user_data_dir: PROFILE_WIN, url: page("main"), init_script: INIT });

  check(logged(await regsOf(sessionManager.getPage(withScript.session_id))), "the session's main tab runs it before the page's scripts");
  await sessionManager.addTab(withScript.session_id, "t2", page("t2"));
  check(logged(await regsOf(sessionManager.getPage(withScript.session_id, "t2"))), "a tab from tabs open runs it");

  const otherMain = sessionManager.getPage(other.session_id);
  await otherMain.goto(page("other-main-2"));
  check(await regsOf(otherMain) === null, "the other session's tab doesn't run it");

  // A tab neither session opened, like the user's own.
  const loose = await sessionManager.get(other.session_id).context.newPage();
  await loose.goto(page("loose"));
  check(await regsOf(loose) === null, "a tab no session owns doesn't run it");

  console.log("\n=== tabs claim, then close_session ===");
  await sessionManager.claimTab({ session_id: withScript.session_id, url_pattern: "loose" });
  await wait(500);
  await loose.goto(page("loose-claimed"));
  check(logged(await regsOf(loose)), "a claimed tab runs it from its next navigation");

  await sessionManager.close(withScript.session_id);
  withScript = null;
  await loose.goto(page("loose-after-close"));
  check(!loose.isClosed() && await regsOf(loose) === null, "after close_session, the claimed tab stays open without it");
} finally {
  if (withScript) await sessionManager.close(withScript.session_id).catch(() => {});
  if (other) await sessionManager.close(other.session_id).catch(() => {});
  try { runPS(`Get-CimInstance Win32_Process -Filter "Name='${BROWSER_PROC}'" | Where-Object { $_.CommandLine -like '*${PROFILE_WIN}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`); } catch {}
  try { runPS(`Remove-Item -Recurse -Force '${PROFILE_WIN}' -ErrorAction SilentlyContinue`); } catch {}
}

console.log(`\n=== Total: ${pass} passed, ${fail} failed ===`);
process.exit(fail > 0 ? 1 : 0);
