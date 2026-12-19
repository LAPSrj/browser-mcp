#!/usr/bin/env node
// `use` (plugin modes) applies whenever a call opens a browser: a one-shot
// page tool call and open_session. With session_id or tab_id the call opens
// no browser, so `use` fails and names open_session. A fake plugin registers
// a mode whose hook sets a cookie; the page shows the cookie it received.
// Launches Chromium.
import http from "node:http";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(__dirname, "..", "dist");
const load = (p) => import(pathToFileURL(path.join(dist, p)).href);
const { createServer } = await load("server.js");
const { PluginRegistry } = await load("plugins/registry.js");
const { resolveUrl } = await load("utils/url.js");
const { sessionManager } = await load("core/sessions.js");

let failures = 0;
function check(cond, label, detail) {
  if (cond) console.log(`  ok   ${label}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail !== undefined ? `\n       ${JSON.stringify(detail)}` : ""}`);
  }
}

const site = http.createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end(`<!doctype html><p id="c">${req.headers.cookie ?? "no-cookie"}</p>`);
}).listen(0);
const url = `http://127.0.0.1:${site.address().port}/`;

const hookCalls = [];
const fakePlugin = {
  name: "fake",
  version: "0.0.0",
  getConfigSchema: () => ({}),
  register(ctx) {
    ctx.registerMode(
      "login",
      [
        async (context, _page, toolName, targetUrl) => {
          hookCalls.push({ toolName, targetUrl });
          await context.addCookies([{ name: "auth", value: "yes", url }]);
        },
      ],
      "Sets the auth cookie",
    );
  },
};

const registry = new PluginRegistry();
await registry.load(fakePlugin, {}, { resolveUrl });
registry.seal();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "browser-mcp-use-"));
const server = createServer({ outputDir: tmp }, registry);
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await server.connect(serverTransport);
const client = new Client({ name: "test", version: "0.0.0" });
await client.connect(clientTransport);
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  const texts = r.content.filter((c) => c.type === "text").map((c) => c.text);
  let body;
  try { body = JSON.parse(texts[0]); } catch { body = texts[0]; }
  return { isError: !!r.isError, body, texts };
};
const cookieText = (r) => JSON.stringify(r.body);

try {
  console.log("1. one-shot call with use");
  const one = await call("dom_query", { url, use: "login", queries: [{ selector: "#c", fields: ["text"] }] });
  check(!one.isError && cookieText(one).includes("auth=yes"), "the mode's cookie reached the page", one.texts);
  check(hookCalls.at(-1)?.toolName === "dom_query" && hookCalls.at(-1)?.targetUrl === url, "the hook got the tool name and the call's url", hookCalls.at(-1));
  check(!one.texts.some((t) => /had no effect/.test(t)), "no 'had no effect' warning", one.texts);

  console.log("2. open_session with use");
  const open = await call("open_session", { url, use: "login" });
  check(!open.isError && !!open.body.session_id, "open_session accepts use", open.texts);
  const sid = open.body.session_id;
  const read = await call("dom_query", { session_id: sid, queries: [{ selector: "#c", fields: ["text"] }] });
  check(cookieText(read).includes("auth=yes"), "the session's first page got the cookie", read.texts);

  console.log("3. use with a session");
  const before = hookCalls.length;
  const bad = await call("dom_query", { session_id: sid, use: "login", queries: [{ selector: "#c" }] });
  check(bad.isError && /use/.test(bad.texts[0]) && /open_session/.test(bad.texts[0]), "use with session_id fails and names open_session", bad.texts);
  check(/Nothing was run/.test(bad.texts[0]), "the error says nothing ran", bad.texts);
  check(hookCalls.length === before, "the hook didn't run", hookCalls.length - before);
  const tabBad = await call("click", { tab_id: open.body.active_tab_id, use: "login", selector: "#c" });
  check(tabBad.isError && /open_session/.test(tabBad.texts[0]), "use with tab_id alone fails too", tabBad.texts);

  console.log("4. unknown mode");
  const unknown = await call("dom_query", { url, use: "nope", queries: [{ selector: "#c" }] });
  check(unknown.isError && /login/.test(unknown.texts[0]), "an unknown mode fails and lists the registered ones", unknown.texts);

  await call("close_session", { session_id: sid });
} finally {
  await sessionManager.closeAll("test").catch(() => {});
  await client.close().catch(() => {});
  site.close();
}

if (failures > 0) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall checks passed");
process.exit(0);
