#!/usr/bin/env node
// emulate_media and open_session's media options: the media features a
// session's tabs report to CSS media queries and matchMedia.
//
// Checked over MCP stdio against dist/index.js with the dev plugin loaded:
//
// 1. emulate_media exists, and open_session takes the same four features.
// 2. Chromium, Firefox and WebKit: open_session's settings apply before the
//    first page load; emulate_media changes one feature and keeps the others;
//    tabs opened with tabs action "open" and popup tabs get the settings; null goes back to Playwright's
//    defaults.
// 3. Chromium: the settings survive a cross-site navigation and reach a
//    cross-site iframe.
// 4. close_session with save / open_session with snapshot keeps them.
// 5. The watches tool's reopen options include them and has_touch.
// 6. attach_cdp to a dark-mode browser (endpoint URL): attaching leaves the
//    browser's own settings on session tabs and on tabs it doesn't own, null
//    shows the browser's dark scheme, session tabs act focused, a second
//    session or another connection neither resets the settings nor takes
//    over the tab, and closing the session stops the emulation on the tab
//    that stays open. On WSL, set_window refuses because a Linux browser has
//    no Windows window.
// 7. attach_cdp auto-launch (Edge/Chrome), when one is installed.
// Launches Playwright browsers.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "playwright";
import { detectInstalledChromium } from "./_helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const entry = path.resolve(__dirname, "..", "dist", "index.js");
const { isWsl } = await import(pathToFileURL(path.resolve(__dirname, "..", "dist", "utils", "wsl.js")).href);

let failures = 0;
function check(cond, label, detail) {
  if (cond) {
    console.log(`  ok   ${label}`);
  } else {
    failures++;
    console.log(`  FAIL ${label}${detail !== undefined ? `\n       ${JSON.stringify(detail)}` : ""}`);
  }
}

const PROBE_HTML =
  "<style>.c::after{content:'no-preference'}@media (prefers-reduced-motion: reduce){.c::after{content:'reduce'}}</style>" +
  "<p class=c></p><a class=pop target=_blank href=/probe>popup</a>" +
  "<script>window.__atLoad = matchMedia('(prefers-reduced-motion: reduce)').matches</script>";
const FRAME_CHILD_HTML =
  "<script>parent.postMessage({ reduce: matchMedia('(prefers-reduced-motion: reduce)').matches, " +
  "dark: matchMedia('(prefers-color-scheme: dark)').matches }, '*')</script>";

const server = http.createServer((req, res) => {
  const port = server.address().port;
  res.setHeader("content-type", "text/html");
  if (req.url === "/probe") return res.end(PROBE_HTML);
  if (req.url === "/frame-child") return res.end(FRAME_CHILD_HTML);
  if (req.url === "/frame") {
    return res.end(
      "<script>addEventListener('message', (e) => { window.__frame = e.data })</script>" +
        `<iframe src="http://127.0.0.1:${port}/frame-child"></iframe>`,
    );
  }
  res.statusCode = 404;
  res.end();
});
await new Promise((r) => server.listen(0, r));
const PORT = server.address().port;
const PROBE_URL = `http://localhost:${PORT}/probe`;
const DATA_PROBE = "data:text/html," + encodeURIComponent(PROBE_HTML);

const PROBE = `const q = (s) => matchMedia(s).matches;
return {
  reduce: q("(prefers-reduced-motion: reduce)"), dark: q("(prefers-color-scheme: dark)"),
  forced: q("(forced-colors: active)"), more: q("(prefers-contrast: more)"),
  css: getComputedStyle(document.querySelector(".c"), "::after").content.replace(/"/g, ""),
  atLoad: window.__atLoad,
};`;

const client = new Client({ name: "test", version: "0.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: { ...process.env, BROWSER_MCP_PLUGINS: "dev" },
    stderr: "ignore",
  }),
);

const text = (r) => r.content.find((c) => c.type === "text")?.text ?? "";
const parse = (r) => {
  try { return JSON.parse(text(r)); } catch { return null; }
};
const call = (name, args) => client.callTool({ name, arguments: args });
const probe = async (session_id, tab_id) => parse(await call("evaluate_script", { session_id, tab_id, script: PROBE }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A Chromium the test starts itself with dark mode on, as a user's own browser behind attach_cdp: "http://…". */
async function launchDarkChromium() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bm-emulate-media-"));
  const proc = spawn(
    chromium.executablePath(),
    ["--headless=new", "--force-dark-mode", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "about:blank"],
    { stdio: "ignore" },
  );
  const file = path.join(dir, "DevToolsActivePort");
  for (let i = 0; i < 100 && !fs.existsSync(file); i++) await sleep(100);
  return { proc, dir, port: fs.readFileSync(file, "utf8").split("\n")[0] };
}

/** matchMedia read over a CDP connection of its own, which emulates nothing. */
async function rawProbe(port, urlPrefix) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = list.find((t) => t.type === "page" && t.url.startsWith(urlPrefix));
  if (!target) return null;
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  const expression =
    "({ reduce: matchMedia('(prefers-reduced-motion: reduce)').matches, dark: matchMedia('(prefers-color-scheme: dark)').matches })";
  const res = await new Promise((r) => {
    ws.onmessage = (e) => r(JSON.parse(e.data));
    ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
  });
  ws.close();
  return res.result.result.value;
}

const ALL_OFF = { reduce: false, dark: false, forced: false, more: false, css: "no-preference" };
const matches = (m, want) => m && Object.entries(want).every(([k, v]) => m[k] === v);

try {
  // -------------------------------------------------------------------------
  console.log("1. tool schemas");
  const { tools } = await client.listTools();
  const features = ["reduced_motion", "color_scheme", "forced_colors", "contrast"];
  const em = tools.find((t) => t.name === "emulate_media");
  check(em && features.every((f) => f in em.inputSchema.properties), "emulate_media takes the four features", em?.inputSchema);
  const os_ = tools.find((t) => t.name === "open_session");
  check(features.every((f) => f in os_.inputSchema.properties), "open_session takes the four features");

  // -------------------------------------------------------------------------
  for (const browser of ["chromium", "firefox", "webkit"]) {
    console.log(`2. ${browser}`);
    const open = await call("open_session", {
      browser, url: PROBE_URL, reduced_motion: "reduce", color_scheme: "dark", forced_colors: "active", contrast: "more",
    });
    check(!open.isError, `${browser}: open_session with media options`, text(open));
    const sid = parse(open).session_id;
    const first = parse(open).active_tab_id;
    let m = await probe(sid);
    check(
      matches(m, { reduce: true, dark: true, forced: true, more: true, css: "reduce", atLoad: true }),
      `${browser}: all four features match from the first load`, m,
    );

    const changed = await call("emulate_media", { session_id: sid, color_scheme: "light" });
    check(
      !changed.isError &&
        JSON.stringify(parse(changed)?.media) ===
          JSON.stringify({ reduced_motion: "reduce", color_scheme: "light", forced_colors: "active", contrast: "more" }),
      `${browser}: emulate_media returns the merged settings`, text(changed),
    );
    m = await probe(sid);
    check(matches(m, { reduce: true, dark: false, forced: true, more: true }), `${browser}: light, the rest kept`, m);

    const tab = await call("tabs", { action: "open", session_id: sid, tab_id: "t2", url: PROBE_URL });
    check(!tab.isError, `${browser}: tabs open`, text(tab));
    m = await probe(sid, "t2");
    check(
      matches(m, { reduce: true, dark: false, forced: true, more: true, atLoad: true }),
      `${browser}: the opened tab has the settings from its first load`, m,
    );
    await call("navigate", { session_id: sid, tab_id: "t2", url: `http://127.0.0.1:${PORT}/probe` });
    m = await probe(sid, "t2");
    check(matches(m, { reduce: true, dark: false, forced: true, more: true, atLoad: true }), `${browser}: kept across a navigation`, m);

    const before = parse(await call("tabs", { action: "list", session_id: sid })).tabs.map((t) => t.tab_id);
    await call("click", { session_id: sid, tab_id: "t2", selector: ".pop" });
    let popupId;
    for (let i = 0; i < 50 && !popupId; i++) {
      await sleep(100);
      popupId = parse(await call("tabs", { action: "list", session_id: sid })).tabs.map((t) => t.tab_id).find((t) => !before.includes(t));
    }
    check(!!popupId, `${browser}: the popup is tracked`);
    if (popupId) {
      await call("wait", { tab_id: popupId, load_state: "load" });
      await sleep(300);
      m = await probe(sid, popupId);
      check(matches(m, { reduce: true, dark: false, forced: true, more: true, css: "reduce" }), `${browser}: popup tab has the settings`, m);
    }

    const off = await call("emulate_media", {
      session_id: sid, reduced_motion: null, color_scheme: null, forced_colors: null, contrast: null,
    });
    check(!off.isError, `${browser}: emulate_media with nulls`, text(off));
    for (const t of [first, "t2"]) {
      m = await probe(sid, t);
      check(matches(m, ALL_OFF), `${browser}: null goes back to the defaults on tab ${t}`, m);
    }
    await call("close_session", { session_id: sid });
  }

  // -------------------------------------------------------------------------
  console.log("3. cross-site navigation and iframe (chromium)");
  {
    const sid = parse(await call("open_session", { url: PROBE_URL, reduced_motion: "reduce" })).session_id;
    await call("navigate", { session_id: sid, url: `http://127.0.0.1:${PORT}/probe` });
    const m = await probe(sid);
    check(matches(m, { reduce: true, atLoad: true }), "kept across a cross-site navigation (new renderer process)", m);
    await call("navigate", { session_id: sid, url: `http://localhost:${PORT}/frame` });
    let frame = null;
    for (let i = 0; i < 30 && !frame; i++) {
      frame = parse(await call("evaluate_script", { session_id: sid, script: "return window.__frame ?? null" }));
      if (!frame) await sleep(100);
    }
    check(frame?.reduce === true, "a cross-site iframe sees it", frame);
    await call("close_session", { session_id: sid });
  }

  // -------------------------------------------------------------------------
  console.log("3b. a tab with a dialog waiting (chromium)");
  {
    const opened = parse(await call("open_session", { url: PROBE_URL, reduced_motion: "reduce" }));
    const sid = opened.session_id;
    await call("tabs", { action: "open", session_id: sid, tab_id: "t2", url: PROBE_URL });
    await call("evaluate_script", { session_id: sid, tab_id: "t2", script: "setTimeout(() => alert('held'), 0); return 1" });
    let prompt;
    for (let i = 0; i < 30 && !prompt; i++) {
      prompt = parse(await call("list_prompts", { session_id: sid }))?.find?.((p) => p.tab_id === "t2");
      if (!prompt) await sleep(100);
    }
    check(!!prompt, "the alert on t2 is held", prompt);
    const t0 = Date.now();
    const r = await call("emulate_media", { session_id: sid, color_scheme: "dark" });
    const ms = Date.now() - t0;
    check(!r.isError && ms < 5000, `emulate_media returns without waiting for the dialog (${ms} ms)`, text(r));
    check(JSON.stringify(parse(r)?.applies_after_dialog) === '["t2"]', "t2 is listed in applies_after_dialog", text(r));
    let m = await probe(sid, opened.active_tab_id);
    check(matches(m, { reduce: true, dark: true }), "the first tab has the new setting", m);
    await call("respond_prompt", { session_id: sid, prompt_id: prompt.prompt_id, action: "accept" });
    await sleep(300);
    m = await probe(sid, "t2");
    check(matches(m, { reduce: true, dark: true }), "t2 has it once the dialog is answered", m);
    await call("close_session", { session_id: sid });
  }

  // -------------------------------------------------------------------------
  console.log("4. pause / resume");
  {
    const sid = parse(await call("open_session", { url: PROBE_URL, reduced_motion: "reduce" })).session_id;
    await call("emulate_media", { session_id: sid, color_scheme: "dark" });
    const snapshot = parse(await call("close_session", { session_id: sid, save: true }))?.snapshot;
    check(matches(snapshot?.media, { reduced_motion: "reduce", color_scheme: "dark" }), "snapshot records the settings", snapshot?.media);
    const resumed = await call("open_session", { snapshot });
    check(!resumed.isError, "open_session with the snapshot", text(resumed));
    const rid = parse(resumed).session_id;
    const m = await probe(rid);
    check(matches(m, { reduce: true, dark: true, atLoad: true }), "resumed session has the settings", m);
    await call("close_session", { session_id: rid });
  }

  // -------------------------------------------------------------------------
  console.log("5. watches reopen options");
  {
    const { sessionManager } = await import(pathToFileURL(path.resolve(__dirname, "..", "dist", "core", "sessions.js")).href);
    const info = await sessionManager.open({ has_touch: true, reduced_motion: "reduce" });
    await sessionManager.emulateMedia(info.session_id, { color_scheme: "dark", contrast: null });
    const { open } = await sessionManager.watchSource(info.session_id);
    check(open.has_touch === true, "has_touch is in the reopen options", open);
    check(
      open.reduced_motion === "reduce" && open.color_scheme === "dark" && open.contrast === null,
      "the current media settings are in the reopen options", open,
    );
    await sessionManager.close(info.session_id);
  }

  // -------------------------------------------------------------------------
  console.log("6. attach_cdp endpoint to a dark-mode browser");
  {
    const dark = await launchDarkChromium();
    try {
      const raw = await rawProbe(dark.port, "about:blank");
      check(raw?.dark === true, "the browser itself reports dark", raw);
      const open = await call("open_session", { attach_cdp: `http://127.0.0.1:${dark.port}`, url: PROBE_URL, reduced_motion: "reduce" });
      check(!open.isError, "open_session attach_cdp endpoint with reduced_motion", text(open));
      const sid = parse(open).session_id;
      const first = parse(open).active_tab_id;
      let m = await probe(sid);
      check(matches(m, { reduce: true, dark: true, atLoad: true }), "reduced motion from the first load, the browser's dark scheme kept", m);

      await fetch(`http://127.0.0.1:${dark.port}/json/new?http://127.0.0.1:${PORT}/probe?user`, { method: "PUT" });
      await sleep(500);
      const userTab = await rawProbe(dark.port, `http://127.0.0.1:${PORT}/probe?user`);
      check(userTab && userTab.dark === true && userTab.reduce === false, "a tab the session doesn't own keeps the browser's settings", userTab);

      await call("emulate_media", { session_id: sid, color_scheme: "light" });
      m = await probe(sid);
      check(matches(m, { reduce: true, dark: false }), "emulate_media light", m);
      await call("emulate_media", { session_id: sid, color_scheme: null });
      m = await probe(sid);
      check(matches(m, { reduce: true, dark: true }), "color_scheme null shows the browser's own dark scheme", m);

      await call("tabs", { action: "open", session_id: sid, tab_id: "t2", url: PROBE_URL });
      const focus = await Promise.all(
        [first, "t2"].map(async (t) => parse(await call("evaluate_script", { session_id: sid, tab_id: t, script: "return document.hasFocus()" }))),
      );
      check(focus[0] === true && focus[1] === true, "session tabs act focused", focus);

      await call("navigate", { session_id: sid, url: `http://127.0.0.1:${PORT}/probe` });
      m = await probe(sid);
      check(matches(m, { reduce: true, dark: true, atLoad: true }), "kept across a cross-site navigation", m);

      const other = await call("open_session", { attach_cdp: `http://127.0.0.1:${dark.port}`, url: DATA_PROBE });
      check(!other.isError, "a second session opens on the same browser", text(other));
      await chromium.connectOverCDP(`http://127.0.0.1:${dark.port}`, { noDefaults: true });
      m = await probe(sid);
      check(matches(m, { reduce: true, dark: true }), "a second session and another connection leave the settings alone", m);
      const url = parse(await call("page_metadata", { session_id: sid }));
      check(String(url?.url ?? url).includes(`127.0.0.1:${PORT}/probe`), "the second session didn't take over the first one's tab", url);
      await call("close_session", { session_id: parse(other).session_id });

      if (isWsl()) {
        const win = await call("set_window", { session_id: sid, state: "show" });
        check(win.isError && /process id is known/.test(text(win)), "set_window refuses: a Linux browser has no Windows window", text(win));
      }

      await call("evaluate_script", { session_id: sid, script: "setTimeout(() => alert('held'), 0); return 1" });
      await sleep(500);
      const t0 = Date.now();
      const closed = await call("close_session", { session_id: sid });
      const ms = Date.now() - t0;
      check(!closed.isError && ms < 10000, `close_session with a dialog waiting returns (${ms} ms)`, text(closed));
      await sleep(300);
      const after = await rawProbe(dark.port, `http://127.0.0.1:${PORT}/probe`);
      check(after && after.reduce === false && after.dark === true, "the tab left open stops emulating once the session closes", after);
    } finally {
      dark.proc.kill();
    }
  }

  // -------------------------------------------------------------------------
  console.log("7. attach_cdp auto-launch");
  const installed = detectInstalledChromium();
  if (!installed) {
    console.log("  skip: no Chromium-family browser installed");
  } else {
    const env = { ...process.env, BROWSER_MCP_PLUGINS: "dev", BROWSER_MCP_PRODUCT: installed.product, BROWSER_MCP_EXECUTABLE_PATH: installed.executablePath };
    const cdpClient = new Client({ name: "test-cdp", version: "0.0.0" });
    await cdpClient.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: "ignore" }));
    const cdpCall = (name, args) => cdpClient.callTool({ name, arguments: args });
    try {
      const open = await cdpCall("open_session", { attach_cdp: true, url: DATA_PROBE, reduced_motion: "reduce" });
      check(!open.isError, `${installed.product}: open_session attach_cdp:true with reduced_motion`, text(open));
      const sid = parse(open).session_id;
      const first = parse(open).active_tab_id;
      const p = async (tab_id) => parse(await cdpCall("evaluate_script", { session_id: sid, tab_id, script: PROBE }));
      let m = await p();
      check(matches(m, { reduce: true, css: "reduce", atLoad: true }), `${installed.product}: reduced motion from the first load`, m);
      await cdpCall("emulate_media", { session_id: sid, color_scheme: "dark", forced_colors: "active" });
      m = await p();
      check(matches(m, { reduce: true, dark: true, forced: true }), `${installed.product}: emulate_media adds dark + forced colors`, m);
      await cdpCall("tabs", { action: "open", session_id: sid, tab_id: "t2", url: DATA_PROBE });
      m = await p("t2");
      check(matches(m, { reduce: true, dark: true, forced: true, atLoad: true }), `${installed.product}: the opened tab has the settings`, m);
      const focus = await Promise.all(
        [first, "t2"].map(async (t) => parse(await cdpCall("evaluate_script", { session_id: sid, tab_id: t, script: "return document.hasFocus()" }))),
      );
      check(focus[0] === true && focus[1] === true, `${installed.product}: both tabs of the hidden window act focused`, focus);
      await cdpCall("close_session", { session_id: sid });
    } finally {
      await cdpClient.close();
    }
  }
} finally {
  await client.close();
  server.close();
}

if (failures > 0) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall checks passed");
process.exit(0);
