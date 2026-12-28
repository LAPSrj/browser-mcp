#!/usr/bin/env node
// The merged core tools and how page tools pick their page, through the MCP
// server over an in-memory transport. Launches Playwright Chromium.
//
// 1. Targets: tab ids are unique across sessions and work alone; fields that
//    set up a browser fail with a session; a closed session or tab says why.
// 2. One-shot calls: a page tool with url runs in its own browser, says when
//    what it changed is gone, keep_session keeps it, and it warns when a
//    session already has a tab on that site.
// 3. Page size: 1440x900 by default; viewport with tab_id resizes that tab,
//    with only session_id every tab and the tabs opened later.
// 4. The merged tools: navigate history, check checked:false, upload_file via,
//    wait's four modes, dom_query reads, page_metadata json_ld, tabs/cookies/
//    storage/downloads actions and their field checks, save_page, screenshot
//    clips and padding and browsers x viewports, respond_prompt next,
//    close_session save + open_session snapshot, list_sessions session_id.
// 5. A selector with several matches acts on the first and reports match_count.
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { PNG } from "pngjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(__dirname, "..", "dist");
const load = (p) => import(pathToFileURL(path.join(dist, p)).href);
const { createServer } = await load("server.js");
const { sessionManager } = await load("core/sessions.js");

let failures = 0;
function check(cond, label, detail) {
  if (cond) console.log(`  ok   ${label}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail !== undefined ? `\n       ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  }
}

const PAGE = `<!doctype html><html><head><title>Core</title><meta name="description" content="core page">
<meta property="og:title" content="OG Core">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"FAQPage","mainEntity":[{"@type":"Question","name":"Why?","acceptedAnswer":{"@type":"Answer","text":"Why? Because."}}]}</script>
</head><body style="margin:0">
<div id="band" style="height:600px;background:rgb(0,0,255)"></div>
<div id="box" style="margin-left:100px;width:50px;height:40px;background:rgb(255,0,0)"></div>
<button class="b" onclick="window.hits=(window.hits||[]).concat(1)">One</button>
<button class="b" onclick="window.hits=(window.hits||[]).concat(2)">Two</button>
<input type="checkbox" id="cb" checked>
<input type="file" id="file" onchange="document.body.dataset.files=this.files.length">
<div id="drop" style="width:100px;height:50px" ondragover="event.preventDefault()" ondrop="event.preventDefault();document.body.dataset.dropped=event.dataTransfer.files[0].name">drop</div>
<p id="long">${"x".repeat(50)}</p>
<button id="confirm" onclick="window.answer=confirm('ok?')">confirm</button>
<div style="height:1500px"></div>
</body></html>`;
const server = http.createServer((req, res) => {
  if (req.url === "/two") {
    res.writeHead(200, { "content-type": "text/html" });
    return res.end("<title>Two</title><p id=two>second</p>");
  }
  res.writeHead(200, { "content-type": "text/html", ...(req.url === "/cookie" ? { "set-cookie": "flavor=oat; Path=/" } : {}) });
  res.end(PAGE);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "browser-mcp-core-tools-")));
const mcp = createServer({ outputDir: tmp });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await mcp.connect(serverTransport);
const client = new Client({ name: "test", version: "0.0.0" });
await client.connect(clientTransport);

const texts = (r) => r.content.filter((c) => c.type === "text").map((c) => c.text);
const body = (r) => {
  try { return JSON.parse(texts(r)[0]); } catch { return texts(r)[0]; }
};
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  return { isError: !!r.isError, body: body(r), notes: texts(r).slice(1), all: texts(r).join("\n"), raw: r };
};
const evalIn = async (tab_id, expr) => sessionManager.getPage(undefined, tab_id).evaluate(expr);

const opened = [];
try {
  // -------------------------------------------------------------------------
  console.log("1. targets");
  const a = await call("open_session", { url: `${base}/` });
  const b = await call("open_session", { url: `${base}/two` });
  opened.push(a.body.session_id, b.body.session_id);
  const tabA = a.body.active_tab_id;
  const tabB = b.body.active_tab_id;
  check(tabA && tabB && tabA !== tabB && tabA !== "main", "each session's first tab has its own id", { tabA, tabB });
  check(a.body.viewport?.width === 1440 && a.body.viewport?.height === 900, "default page size is 1440x900", a.body.viewport);

  const onB = await call("dom_query", { tab_id: tabB, queries: [{ selector: "#two", fields: ["text"] }] });
  check(onB.body.results?.[0]?.element?.text === "second", "tab_id alone finds the other session's tab", onB.body);

  const dup = await call("tabs", { action: "open", session_id: a.body.session_id, tab_id: tabB });
  check(dup.isError && /already used by session/.test(dup.all), "a custom tab id another session uses is refused", dup.all);

  const mismatch = await call("dom_query", { session_id: a.body.session_id, tab_id: tabB, queries: [{ selector: "p" }] });
  check(mismatch.isError && /belongs to session/.test(mismatch.all), "session_id with another session's tab_id fails", mismatch.all);

  const setup = await call("click", { session_id: a.body.session_id, selector: "#box", browser: "firefox", has_touch: true });
  check(setup.isError && /browser, has_touch set up a new browser/.test(setup.all) && /open_session/.test(setup.all), "browser setup fields with a session fail, naming open_session", setup.all);

  const keepWithSession = await call("dom_query", { tab_id: tabA, keep_session: true, queries: [{ selector: "p" }] });
  check(keepWithSession.isError && /keep_session/.test(keepWithSession.all), "keep_session with a session fails", keepWithSession.all);

  const noPage = await call("click", { selector: "#box" });
  check(noPage.isError && /needs a page/.test(noPage.all), "a page tool without url, session_id or tab_id says what it needs", noPage.all);

  await call("close_session", { session_id: b.body.session_id });
  opened.pop();
  const closedSession = await call("dom_query", { session_id: b.body.session_id, queries: [{ selector: "p" }] });
  check(closedSession.isError && /closed at .* because close_session closed it/.test(closedSession.all), "a closed session says when and why", closedSession.all);
  const closedTab = await call("dom_query", { tab_id: tabB, queries: [{ selector: "p" }] });
  check(closedTab.isError && /its session closed/.test(closedTab.all), "a closed session's tab says why", closedTab.all);

  // -------------------------------------------------------------------------
  console.log("2. one-shot calls");
  const oneShot = await call("click", { url: `${base}/`, selector: "#box" });
  check(!oneShot.isError && oneShot.body.match_count === 1, "click with url runs in a one-shot browser", oneShot.all);
  check(oneShot.notes.some((n) => /one-shot browser closed/.test(n)), "it says what it changed is gone", oneShot.notes);
  check(oneShot.notes.some((n) => new RegExp(`session ${a.body.session_id} \\(tab ${tabA}\\) has a tab on`).test(n)), "it names the session already on that site", oneShot.notes);
  check(sessionManager.list().length === 1, "the one-shot browser isn't listed and is closed");

  const kept = await call("click", { url: `${base}/`, selector: "#box", keep_session: true });
  const keptSession = sessionManager.list().find((s) => s.session_id !== a.body.session_id);
  check(!kept.isError && keptSession && kept.notes.some((n) => n.includes(keptSession.session_id)), "keep_session keeps the browser as a session", kept.notes);
  if (keptSession) {
    opened.push(keptSession.session_id);
    const still = await call("dom_query", { tab_id: keptSession.active_tab_id, queries: [{ selector: "#box", fields: ["tag"] }] });
    check(still.body.results?.[0]?.found === true, "the kept session's tab is usable by tab_id", still.body);
  }

  // -------------------------------------------------------------------------
  console.log("3. page size");
  const t2 = await call("tabs", { action: "open", session_id: a.body.session_id, url: `${base}/two` });
  const tab2 = t2.body.tab_id;
  const one = await call("dom_query", { tab_id: tab2, viewport: { width: 500, height: 400 }, queries: [{ selector: "p" }] });
  check(one.notes.some((n) => n === `Tab ${tab2} is now 500x400, and stays that size for later calls.`), "viewport with tab_id resizes that tab", one.notes);
  check((await evalIn(tab2, () => innerWidth)) === 500 && (await evalIn(tabA, () => innerWidth)) === 1440, "only that tab changed");
  const all = await call("dom_query", { session_id: a.body.session_id, viewport: { width: 800, height: 600 }, queries: [{ selector: "p" }] });
  check(all.notes.some((n) => /Every tab of session .* is now 800x600/.test(n)), "viewport with only session_id resizes every tab", all.notes);
  check((await evalIn(tab2, () => innerWidth)) === 800 && (await evalIn(tabA, () => innerWidth)) === 800, "both tabs are 800 wide");
  const t3 = await call("tabs", { action: "open", session_id: a.body.session_id });
  check((await evalIn(t3.body.tab_id, () => innerWidth)) === 800, "a tab opened later gets the session's size");
  const listed = await call("list_sessions", { session_id: a.body.session_id });
  check(listed.body.viewport?.width === 800 && listed.body.tabs.every((t) => t.viewport.width === 800) && listed.body.shared_browser === null,
    "list_sessions with session_id shows the sizes and no shared browser", listed.body);
  await call("tabs", { action: "close", tab_id: t3.body.tab_id });
  await call("tabs", { action: "close", tab_id: tab2 });
  await call("tabs", { action: "switch", tab_id: tabA });
  await call("dom_query", { tab_id: tabA, viewport: { width: 1440, height: 900 }, queries: [{ selector: "p" }] });

  // -------------------------------------------------------------------------
  console.log("4. merged tools");
  const T = { tab_id: tabA };
  await call("navigate", { ...T, url: `${base}/two` });
  const back = await call("navigate", { ...T, history: "back" });
  check(!back.isError && back.body.url === `${base}/` && back.body.from === `${base}/two`, "navigate history back", back.body);
  const fwd = await call("navigate", { ...T, history: "forward" });
  check(fwd.body.url === `${base}/two`, "navigate history forward", fwd.body);
  await call("navigate", { ...T, history: "back" });
  const reload = await call("navigate", { ...T, history: "reload" });
  check(reload.body.status === 200, "navigate history reload", reload.body);
  const bothNav = await call("navigate", { ...T, url: base, history: "back" });
  check(bothNav.isError, "url and history together fail");

  const unchecked = await call("check", { ...T, selector: "#cb", checked: false });
  check(unchecked.body.checked === false && (await evalIn(tabA, () => document.getElementById("cb").checked)) === false, "check checked:false unchecks", unchecked.body);
  await call("check", { ...T, selector: "#cb" });
  check((await evalIn(tabA, () => document.getElementById("cb").checked)) === true, "check checks again");

  const upFile = path.join(tmp, "up.txt");
  fs.writeFileSync(upFile, "hello");
  const upInput = await call("upload_file", { ...T, selector: "#file", paths: [upFile] });
  check(!upInput.isError && (await evalIn(tabA, () => document.body.dataset.files)) === "1", "upload_file via input", upInput.all);
  const upDrop = await call("upload_file", { ...T, selector: "#drop", paths: [upFile], via: "drop" });
  check(!upDrop.isError && (await evalIn(tabA, () => document.body.dataset.dropped)) === "up.txt", "upload_file via drop", upDrop.all);

  const w1 = await call("wait", { ms: 10 });
  check(w1.body.waited_ms === 10, "wait ms needs no page", w1.body);
  const w2 = await call("wait", { ...T, selector: "role=button[name=\"One\"]" });
  check(!w2.isError && w2.body.match_count === 1, "wait selector takes role= syntax", w2.all);
  const w3 = await call("wait", { ...T, url_pattern: "/127\\.0\\.0\\.1/" });
  check(!w3.isError, "wait url_pattern", w3.all);
  const w4 = await call("wait", { ...T, load_state: "load" });
  check(!w4.isError, "wait load_state", w4.all);
  const wBoth = await call("wait", { ...T, ms: 5, selector: "p" });
  check(wBoth.isError && /exactly one of/.test(wBoth.all), "wait with two modes fails", wBoth.all);

  const q = await call("dom_query", {
    ...T,
    max_chars: 10,
    queries: [
      { id: "text", selector: "#long", fields: ["text"] },
      { id: "attr", selector: "#cb", fields: ["attributes"], attributes: ["type", "nope"] },
      { id: "html", selector: "html", fields: ["html"] },
      { id: "role", selector: "role=button[name=\"Two\"]", fields: ["text"] },
      { id: "all", selector: ".b", match: "all", fields: ["text"] },
    ],
  });
  const r = Object.fromEntries((q.body.results ?? []).map((x) => [x.id, x]));
  check(r.text?.element?.text === "xxxxxxxxxx…[+40 chars]", "max_chars cuts text", r.text);
  check(r.attr?.element?.attributes?.type === "checkbox" && r.attr.element.attributes.nope === null, "attributes read and missing ones are null", r.attr);
  check(r.html?.element?.html?.startsWith("<html>") || r.html?.element?.html?.startsWith("<html"), "selector html returns the document", r.html?.element?.html?.slice(0, 40));
  check(r.role?.element?.text === "Two", "dom_query takes role= selectors", r.role);
  check(r.all?.matched_count === 2 && r.all.elements.length === 2, "match all", r.all);

  const meta = await call("page_metadata", { ...T, json_ld: true });
  check(meta.body.url === `${base}/` && meta.body.title === "Core" && meta.body.og_tags?.["og:title"] === "OG Core", "page_metadata returns url, title and og_tags", meta.body);
  check(meta.body.json_ld?.summary?.types_found?.includes("FAQPage") && meta.body.json_ld.blocks[0].issues.includes("faq-question-in-answer"), "json_ld finds the FAQ issue", meta.body.json_ld);
  const metaBad = await call("page_metadata", { ...T, summary_only: true });
  check(metaBad.isError, "summary_only without json_ld fails");

  const tabsBad = await call("tabs", { action: "open", session_id: a.body.session_id, url_pattern: "x" });
  check(tabsBad.isError && /url_pattern doesn't apply to action "open"/.test(tabsBad.all), "a field another action takes is an error naming the action", tabsBad.all);
  const tabsList = await call("tabs", { action: "list", tab_id: tabA });
  check(tabsList.body.tabs?.length === 1 && tabsList.body.tabs[0].owner === "self", "tabs list by tab_id", tabsList.body);

  await call("navigate", { ...T, url: `${base}/cookie` });
  const cookies = await call("cookies", { action: "get", ...T });
  check(Array.isArray(cookies.body) && cookies.body.some((c) => c.name === "flavor" && "http_only" in c && "same_site" in c), "cookies get returns snake_case keys", cookies.body);
  await call("cookies", { action: "set", ...T, cookies: [{ name: "x", value: "1", url: base, http_only: true }] });
  const after = await call("cookies", { action: "get", ...T, url: base });
  check(after.body.some?.((c) => c.name === "x" && c.http_only === true), "cookies set takes http_only", after.body);
  const partitioned = { name: "p", value: "1", domain: "shop.test", path: "/", secure: true, same_site: "None", partition_key: "https://embedder.test", has_cross_site_ancestor: false };
  const partitionedNow = async () => (await call("cookies", { action: "get", ...T })).body.filter((c) => c.name === "p");
  await call("cookies", { action: "set", ...T, cookies: [partitioned] });
  const stored = await partitionedNow();
  check(stored.length === 1 && stored[0].partition_key === "https://embedder.test" && stored[0].has_cross_site_ancestor === false && !("partitionKey" in stored[0]), "cookies get returns partition_key and has_cross_site_ancestor", stored);
  await call("cookies", { action: "set", ...T, cookies: stored.map((c) => ({ ...c, value: "2" })) });
  const updated = await partitionedNow();
  check(updated.length === 1 && updated[0].value === "2", "cookies set with a cookie from get updates that partitioned cookie", updated);
  await call("cookies", { action: "set", ...T, cookies: updated.map((c) => ({ ...c, expires: 1 })) });
  check((await partitionedNow()).length === 0, "cookies set with a past expires removes a partitioned cookie", await partitionedNow());
  await call("cookies", { action: "clear", ...T });
  check((await call("cookies", { action: "get", ...T })).body.length === 0, "cookies clear");
  const cookieBad = await call("cookies", { action: "clear", ...T, url: base });
  check(cookieBad.isError && /url doesn't apply to action "clear"/.test(cookieBad.all), "cookies clear with url fails", cookieBad.all);

  const st = await call("storage", { action: "set", ...T, key: "k", value: "v" });
  check(st.body.entries?.k === "v" && st.body.origin === base, "storage set returns the entries and origin", st.body);
  const stClear = await call("storage", { action: "clear", ...T });
  check(Object.keys(stClear.body.entries ?? { x: 1 }).length === 0, "storage clear", stClear.body);

  const dl = await call("downloads", { action: "list", ...T });
  check(Array.isArray(dl.body.downloads), "downloads list by tab_id", dl.body);

  const pdf = await call("save_page", { ...T, format: "pdf", paper_format: "A4" });
  check(!pdf.isError && fs.existsSync(pdf.body.path) && pdf.body.bytes > 0, "save_page pdf", pdf.all);
  const html = await call("save_page", { ...T, format: "html" });
  check(!html.isError && fs.readFileSync(html.body.path, "utf8").includes("<title>Core</title>"), "save_page html", html.all);
  const htmlBad = await call("save_page", { ...T, format: "html", landscape: true });
  check(htmlBad.isError && /apply only to format "pdf"/.test(htmlBad.all), "pdf options with html fail", htmlBad.all);

  const clip = await call("screenshot", { ...T, start_y: 590, end_y: 610, end_x: 50, inline_image: false });
  const clipPng = PNG.sync.read(fs.readFileSync(clip.body.path));
  const px = (png, x, y) => Array.from(png.data.slice((y * png.width + x) * 4, (y * png.width + x) * 4 + 3)).join(",");
  check(clipPng.width === 50 && clipPng.height === 20 && px(clipPng, 5, 5) === "0,0,255" && px(clipPng, 5, 15) === "255,255,255",
    "a clip is measured from the page top", { size: `${clipPng.width}x${clipPng.height}`, top: px(clipPng, 5, 5), bottom: px(clipPng, 5, 15) });
  check(clip.raw.content.every((c) => c.type === "text"), "inline_image:false returns no image");
  const padded = await call("screenshot", { ...T, selector: "#box", padding: { top: 10, right: 0, bottom: 0, left: -10 } });
  const padPng = PNG.sync.read(fs.readFileSync(padded.body.path));
  check(padded.body.width === 40 && padded.body.height === 50 && padded.body.page_x === 110 && padded.body.page_y === 590 && px(padPng, 5, 5) === "0,0,255" && px(padPng, 5, 15) === "255,0,0",
    "per-side and negative padding", padded.body);
  check(padded.raw.content.some((c) => c.type === "image"), "one capture returns the image by default");
  const pathBad = await call("screenshot", { ...T, browsers: ["chromium"] });
  check(pathBad.isError && /don't apply with session_id or tab_id/.test(pathBad.all), "browsers with a session fails", pathBad.all);
  const multi = await call("screenshot", {
    url: `${base}/two`,
    browsers: ["chromium", "firefox"],
    viewports: [{ width: 400, height: 300 }, { width: 600, height: 300, label: "wide" }],
  });
  check(multi.body.screenshots?.length === 4 && multi.body.screenshots.every((s) => fs.existsSync(s.path)), "browsers x viewports gives 4 captures", multi.body);
  check(multi.body.screenshots?.some((s) => s.browser === "firefox" && s.viewport === "wide" && s.width === 600), "labels and sizes per capture", multi.body.screenshots);
  check(multi.raw.content.every((c) => c.type === "text"), "several captures don't inline images by default");

  // -------------------------------------------------------------------------
  console.log("5. first of several matches");
  const firstB = await call("click", { ...T, selector: ".b" });
  check(!firstB.isError && firstB.body.match_count === 2 && JSON.stringify(await evalIn(tabA, () => window.hits)) === "[1]", "click acts on the first match and reports 2", firstB.body);

  // -------------------------------------------------------------------------
  console.log("6. respond_prompt next, close_session save, open_session snapshot");
  const armed = await call("respond_prompt", { ...T, next: true, action: "accept" });
  check(armed.body.next_dialog === "accept" && armed.body.tab_id === tabA, "respond_prompt next arms the tab", armed.body);
  await call("click", { ...T, selector: "#confirm" });
  check((await evalIn(tabA, () => window.answer)) === true, "the next dialog was accepted without holding");
  const bothPrompt = await call("respond_prompt", { ...T, next: true, prompt_id: "p1", action: "accept" });
  check(bothPrompt.isError, "next and prompt_id together fail");

  await call("storage", { action: "set", ...T, key: "saved", value: "yes" });
  const saved = await call("close_session", { session_id: a.body.session_id, save: true });
  opened.splice(opened.indexOf(a.body.session_id), 1);
  check(saved.body.snapshot?.viewport?.width === 1440, "close_session save returns the snapshot", saved.body);
  const reopened = await call("open_session", { snapshot: saved.body.snapshot, viewport: { width: 700, height: 500 } });
  opened.push(reopened.body.session_id);
  const ls = await call("storage", { action: "get", session_id: reopened.body.session_id });
  check(ls.body.entries?.saved === "yes" && reopened.body.viewport.width === 700, "open_session snapshot restores storage; a passed field wins", { ls: ls.body, vp: reopened.body.viewport });
  const wrongEngine = await call("open_session", { snapshot: saved.body.snapshot, browser: "firefox" });
  check(wrongEngine.isError && /can't open in firefox/.test(wrongEngine.all), "a snapshot from another engine is refused", wrongEngine.all);
} finally {
  for (const sid of opened) await sessionManager.close(sid).catch(() => {});
  await client.close();
  await mcp.close();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures > 0) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall checks passed");
process.exit(0);
