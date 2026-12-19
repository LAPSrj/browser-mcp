#!/usr/bin/env node
// BROWSER_MCP_FILE_ROOT: file:// URLs outside the folder never load, whether
// the agent navigates there, a page frames one, or a script sets location.
//
// Part 1 checks the path test. Part 2 runs a Playwright-launched session,
// part 3 the one-shot launch tools use, part 4 Firefox, which opens no
// file: URL at all but still opens web pages. Part 5
// runs an attach_cdp session on WSL/Windows when a Chromium-channel browser is
// installed, with the Windows-form URLs (file://wsl.localhost/…, file:///C:/…)
// that browser sends.
//
// Build with `npx tsc` first, then run:
//   node tests/test-file-root.mjs

import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { detectInstalledChromium, isWindowsOrWsl } from "./_helpers.mjs";

const tmp = mkdtempSync(path.join(os.tmpdir(), "bm-file-root-"));
const root = path.join(tmp, "theme");
const outside = path.join(tmp, "other-project");
mkdirSync(path.join(root, "sub"), { recursive: true });
mkdirSync(outside);
writeFileSync(path.join(outside, "secret.txt"), "OUTSIDE-SECRET");
writeFileSync(path.join(outside, "secret.zip"), "PK-not-really");
writeFileSync(path.join(root, "sub", "inside.txt"), "INSIDE-TEXT");
writeFileSync(path.join(root, "inside.zip"), "PK-inside");
writeFileSync(
  path.join(root, "page.html"),
  `<!doctype html><title>inside</title><p>INSIDE-OK</p><iframe src="../other-project/secret.txt"></iframe>`,
);
symlinkSync(outside, path.join(root, "link"));
mkdirSync(path.join(tmp, "theme-sibling"));
writeFileSync(path.join(tmp, "theme-sibling", "x.txt"), "SIBLING");

process.env.BROWSER_MCP_FILE_ROOT = root;
const { isFileUrlInside, fileRoot } = await import("../dist/utils/file-root.js");
const { allPrimitives } = await import("../dist/core/primitives.js");
const { sessionManager } = await import("../dist/core/sessions.js");
// A one-shot browser, opened the way every tool opens one without session_id.
async function launchOneShot(browser) {
  const info = await sessionManager.open({ one_shot: true, browser });
  return { id: info.session_id, page: sessionManager.getPage(info.session_id) };
}
const closeOneShot = (s) => sessionManager.close(s.id, "one_shot");
const { isWsl } = await import("../dist/utils/wsl.js");

const tools = allPrimitives();
let pass = 0, fail = 0;
function check(cond, name, detail) {
  console.log(`  ${cond ? "PASS" : "FAIL"}: ${name}${cond ? "" : ` — ${detail ?? ""}`}`);
  cond ? pass++ : fail++;
}
async function call(name, params) {
  const r = await tools[name].handler(params);
  const text = r.content[0].text;
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { isError: !!r.isError, body };
}
const url = (p) => pathToFileURL(p).href;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Every frame's URL and text, so a check sees content however it was reached. */
async function pageContents(page) {
  const out = [];
  for (const f of page.frames()) {
    let text = "";
    // Firefox never answers evaluate in an iframe whose file: load it refused.
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 3000));
    try { text = await Promise.race([f.evaluate(() => document.documentElement?.innerText ?? ""), timeout]); } catch { /* error page, detached, or no answer */ }
    out.push({ url: f.url(), text });
  }
  return out;
}
const leaks = (contents) => contents.some((c) => c.text.includes("OUTSIDE-SECRET") || c.url.includes("other-project"));

try {
  console.log("\n=== path check ===");
  const r = fileRoot();
  check(r === root, "fileRoot() is the configured folder", r);
  check(isFileUrlInside(url(root), r), "the root itself is inside");
  check(isFileUrlInside(url(path.join(root, "sub", "inside.txt")), r), "a file under the root is inside");
  check(isFileUrlInside(url(path.join(root, "not-yet.txt")), r), "a missing file under the root is inside");
  check(!isFileUrlInside(url(path.join(outside, "secret.txt")), r), "a file in another folder is outside");
  check(!isFileUrlInside(url(path.join(tmp, "theme-sibling", "x.txt")), r), "a sibling folder that starts with the root's name is outside");
  check(!isFileUrlInside(`${url(root)}/../other-project/secret.txt`, r), "../ out of the root is outside");
  check(!isFileUrlInside(`${url(root)}/%2E%2E/other-project/secret.txt`, r), "percent-encoded ../ is outside");
  check(!isFileUrlInside(url(path.join(root, "link", "secret.txt")), r), "a symlink under the root that points outside is outside");
  check(!isFileUrlInside(url(path.join(root, "link", "missing.txt")), r), "a missing file under an outward symlink is outside");
  check(!isFileUrlInside("file://some-host/share/x.txt", r), "a file URL with another host is outside");
  if (isWsl() && process.env.WSL_DISTRO_NAME) {
    const unc = (p) => `file://wsl.localhost/${process.env.WSL_DISTRO_NAME}${p}`;
    check(isFileUrlInside(unc(path.join(root, "page.html")), r), "file://wsl.localhost/<distro>/<root>/… is inside");
    check(!isFileUrlInside(unc(path.join(outside, "secret.txt")), r), "file://wsl.localhost/<distro>/<outside>/… is outside");
    check(!isFileUrlInside(`file://wsl.localhost/NoSuchDistro${root}/page.html`, r), "another distro's share is outside");
    check(!isFileUrlInside("file:///C:/Windows/win.ini", r), "a Windows drive path is outside");
  }

  console.log("\n=== Playwright-launched session ===");
  const outDir = path.join(tmp, "out");
  const open = await call("open_session", { output_dir: outDir, url: url(path.join(root, "page.html")) });
  const sid = open.body.session_id;
  try {
    const page = sessionManager.getPage(sid);
    await sleep(300);
    let contents = await pageContents(page);
    check(contents[0].text.includes("INSIDE-OK"), "a page inside the root loads", JSON.stringify(contents));
    check(!leaks(contents), "its iframe to a file outside the root doesn't load", JSON.stringify(contents));

    const nav = await call("navigate", { session_id: sid, url: url(path.join(outside, "secret.txt")) });
    const navText = JSON.stringify(nav.body);
    check(nav.isError && /ERR_ACCESS_DENIED/.test(navText), "navigate to a file outside the root fails with ERR_ACCESS_DENIED", navText);
    check(/BROWSER_MCP_FILE_ROOT/.test(navText), "the error names BROWSER_MCP_FILE_ROOT", navText);
    check(!leaks(await pageContents(page)), "the outside file isn't on the page after navigate");

    await call("navigate", { session_id: sid, url: url(path.join(root, "page.html")) });
    await page.evaluate((u) => { location.href = u; }, url(path.join(outside, "secret.txt"))).catch(() => {});
    await sleep(1000);
    contents = await pageContents(page);
    check(!leaks(contents), "a script setting location.href to an outside file doesn't load it", JSON.stringify(contents));

    await page.goto(`view-source:${url(path.join(outside, "secret.txt"))}`).catch(() => {});
    check(!leaks(await pageContents(page)), "view-source: of an outside file doesn't load");

    await page.goto(url(path.join(root, "link", "secret.txt"))).catch(() => {});
    check(!leaks(await pageContents(page)), "an outside file reached through a symlink in the root doesn't load");

    const inside = await call("navigate", { session_id: sid, url: url(path.join(root, "sub", "inside.txt")) });
    contents = await pageContents(page);
    check(!inside.isError && contents[0].text.includes("INSIDE-TEXT"), "navigate to a file inside the root works", JSON.stringify(inside.body));

    await call("navigate", { session_id: sid, url: url(path.join(root, "page.html")) });
    await page.evaluate((u) => { const a = document.createElement("a"); a.href = u; document.body.append(a); a.click(); }, url(path.join(outside, "secret.zip")));
    const dlOut = await call("downloads", { action: "wait", session_id: sid, timeout: 1500 });
    check(dlOut.isError || dlOut.body.state !== "completed", "a download from an outside file doesn't happen", JSON.stringify(dlOut.body));
    await page.goto(url(path.join(outside, "secret.zip"))).catch(() => {});
    const dlOut2 = await call("downloads", { action: "wait", session_id: sid, timeout: 1500 });
    check(dlOut2.isError || dlOut2.body.state !== "completed", "navigating to an outside .zip doesn't download it", JSON.stringify(dlOut2.body));
    await page.goto(url(path.join(root, "inside.zip"))).catch(() => {});
    const dlIn = await call("downloads", { action: "wait", session_id: sid, timeout: 5000 });
    check(dlIn.body.state === "completed", "a download from a file inside the root still works", JSON.stringify(dlIn.body));

    const popup = page.waitForEvent("popup", { timeout: 3000 }).catch(() => null);
    await page.goto(url(path.join(root, "page.html")));
    await page.evaluate((u) => { window.open(u); }, url(path.join(outside, "secret.txt")));
    const pop = await popup;
    if (pop) {
      await sleep(800);
      check(!leaks(await pageContents(pop)), "a popup a page inside the root opens on an outside file doesn't load it");
    } else {
      check(false, "window.open from an inside page opens a popup to check", "no popup event");
    }
  } finally {
    await call("close_session", { session_id: sid });
  }

  console.log("\n=== one-shot launch ===");
  for (const browser of ["chromium", "webkit"]) {
    const s = await launchOneShot(browser);
    try {
      let err = "";
      await s.page.goto(url(path.join(outside, "secret.txt"))).catch((e) => { err = e.message; });
      check(!leaks(await pageContents(s.page)), `${browser}: one-shot goto to an outside file doesn't load it`, err);
      await s.page.goto(url(path.join(root, "page.html")));
      await sleep(500);
      const contents = await pageContents(s.page);
      check(contents[0].text.includes("INSIDE-OK") && !leaks(contents), `${browser}: one-shot inside page loads without its outside iframe`, JSON.stringify(contents));
    } finally {
      await closeOneShot(s);
    }
  }

  console.log("\n=== Firefox ===");
  // Firefox opens no file: URL at all, inside the root or not; web pages work.
  const web = http.createServer((req, res) => {
    if (req.url === "/redir") { res.writeHead(302, { location: url(path.join(outside, "secret.txt")) }); return res.end(); }
    res.setHeader("content-type", "text/html");
    if (req.url === "/meta") return res.end(`<meta http-equiv="refresh" content="0;url=${url(path.join(outside, "secret.txt"))}"><p>META</p>`);
    res.end("<!doctype html><title>web</title><p>WEB-OK</p>");
  }).listen(0);
  const webUrl = `http://127.0.0.1:${web.address().port}/`;
  const ffLeaks = (contents) => contents.some((c) => /^(?:file|jar|view-source):/.test(c.url) || /OUTSIDE-SECRET|INSIDE-TEXT|INSIDE-OK/.test(c.text));
  const ff = await call("open_session", { browser: "firefox", output_dir: outDir, url: webUrl });
  const fid = ff.body.session_id;
  try {
    const page = sessionManager.getPage(fid);
    check((await pageContents(page))[0].text.includes("WEB-OK"), "a Firefox session opens a web page", JSON.stringify(ff.body));
    for (const [label, target] of [
      ["a file inside the root", url(path.join(root, "sub", "inside.txt"))],
      ["a file outside the root", url(path.join(outside, "secret.txt"))],
      ["a jar:file: URL", `jar:${url(path.join(root, "inside.zip"))}!/x`],
      ["a view-source:file: URL", `view-source:${url(path.join(outside, "secret.txt"))}`],
    ]) {
      const r = await call("navigate", { session_id: fid, url: target });
      const text = JSON.stringify(r.body);
      check(r.isError && /ERR_ACCESS_DENIED/.test(text), `Firefox navigate to ${label} fails with ERR_ACCESS_DENIED`, text);
      check(!ffLeaks(await pageContents(page)), `Firefox doesn't open ${label}`);
    }
    for (const [label, fn] of [
      ["location.href", (u) => { location.href = u; }],
      ["an iframe", (u) => { const f = document.createElement("iframe"); f.src = u; document.body.append(f); }],
      ["a link click", (u) => { const a = document.createElement("a"); a.href = u; document.body.append(a); a.click(); }],
      ["window.open", (u) => { window.open(u); }],
    ]) {
      await page.goto(webUrl);
      await page.evaluate(fn, url(path.join(outside, "secret.txt"))).catch(() => {});
      await sleep(800);
      const all = (await Promise.all(sessionManager.get(fid).context.pages().map(pageContents))).flat();
      check(!ffLeaks(all), `a web page can't open a file in Firefox with ${label}`, JSON.stringify(all));
    }
    for (const start of ["about:blank", "data:text/html,<p>d</p>"]) {
      await page.goto(start);
      await page.evaluate((u) => { location.href = u; }, url(path.join(outside, "secret.txt"))).catch(() => {});
      await sleep(800);
      check(!ffLeaks(await pageContents(page)), `${start.slice(0, 5)} page can't open a file in Firefox with location.href`);
    }
    for (const p of ["redir", "meta"]) {
      await page.goto(webUrl + p).catch(() => {});
      await sleep(1000);
      check(!ffLeaks(await pageContents(page)), `a ${p === "redir" ? "302 redirect" : "meta refresh"} to a file doesn't open it in Firefox`);
    }
    const tab = await call("tabs", { action: "open", session_id: fid, url: url(path.join(outside, "secret.txt")) });
    const tabPage = tab.body?.tab_id ? sessionManager.getPage(fid, tab.body.tab_id) : null;
    check(!tabPage || !ffLeaks(await pageContents(tabPage)), "tabs open on a file doesn't open it in Firefox", JSON.stringify(tab.body));
  } finally {
    await call("close_session", { session_id: fid }).catch(() => {});
    web.close();
  }
  const s = await launchOneShot("firefox");
  try {
    let err = "";
    await s.page.goto(url(path.join(root, "page.html"))).catch((e) => { err = e.message; });
    check(/ERR_ACCESS_DENIED/.test(err) && !ffLeaks(await pageContents(s.page)), "Firefox one-shot goto to a file fails", err || "loaded");
  } finally {
    await closeOneShot(s);
  }

  const cdpBrowser = isWindowsOrWsl() ? detectInstalledChromium() : null;
  if (!cdpBrowser || !isWsl() || !process.env.WSL_DISTRO_NAME) {
    console.log("\n(attach_cdp part skipped: needs WSL and an installed Chromium-channel browser)");
  } else {
    process.env.BROWSER_MCP_PRODUCT = cdpBrowser.product;
    process.env.BROWSER_MCP_EXECUTABLE_PATH = cdpBrowser.executablePath;
    console.log(`\n=== attach_cdp session (${cdpBrowser.product}) ===`);
    const unc = (p) => `file://wsl.localhost/${process.env.WSL_DISTRO_NAME}${p}`;
    const cdp = await call("open_session", { attach_cdp: true, url: unc(path.join(root, "page.html")) });
    const cid = cdp.body.session_id;
    try {
      const page = sessionManager.getPage(cid);
      await page.waitForLoadState().catch(() => {});
      await sleep(800);
      let contents = await pageContents(page);
      check(contents[0].text.includes("INSIDE-OK"), "a page inside the root loads through file://wsl.localhost", JSON.stringify(contents));
      check(!leaks(contents), "its iframe to an outside file doesn't load", JSON.stringify(contents));

      await page.evaluate((u) => { location.href = u; }, unc(path.join(outside, "secret.txt"))).catch(() => {});
      await sleep(1500);
      contents = await pageContents(page);
      check(!leaks(contents), "location.href to an outside file:// wsl.localhost URL doesn't load it", JSON.stringify(contents));

      await page.goto("file:///C:/Windows/win.ini").catch(() => {});
      contents = await pageContents(page);
      check(!contents.some((c) => /\[fonts\]|for 16-bit app support/i.test(c.text)) && !contents.some((c) => c.url.startsWith("file:///C:")), "a Windows file outside the root doesn't load", JSON.stringify(contents));
    } finally {
      await call("close_session", { session_id: cid });
    }
  }
} finally {
  await sessionManager.closeAll("test").catch(() => {});
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
