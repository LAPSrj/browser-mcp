#!/usr/bin/env node
/**
 * A navigation that fails before any response must report Chromium's
 * net::ERR_* code: headless Chromium's error page has an empty body, so the
 * code only exists in page.goto's error. page_log must list the failed
 * request too. Run after `npx tsc`.
 */
import http from "node:http";
import { sessionManager } from "../dist/core/sessions.js";
import { allPrimitives } from "../dist/core/primitives.js";
import { pageLogTool } from "../dist/plugins/dev/tools/page-log.js";

const fail = (m) => { console.error("[t] FAIL", m); process.exit(1); };
const ok = (m) => console.log("[t] PASS —", m);

const server = http.createServer();
// A plain destroy() closes with FIN, which Chromium reports as ERR_EMPTY_RESPONSE when its request was already sent.
server.on("connection", (socket) => socket.resetAndDestroy());
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/`;

const session = await sessionManager.open({});
try {
  const nav = await allPrimitives().navigate.handler({ session_id: session.session_id, url });
  const navText = nav.content[0].text;
  if (!nav.isError) fail(`navigate should error, got ${navText}`);
  if (!navText.includes("ERR_CONNECTION_RESET")) fail(`navigate error lacks the net error code: ${navText}`);
  ok("navigate reports ERR_CONNECTION_RESET");

  const netlog = await pageLogTool({ session_id: session.session_id, url, console: false });
  const net = JSON.parse(netlog.content[0].text);
  const netText = JSON.stringify(net);
  if (!(net.network?.total > 0)) fail(`page_log missed the failed request: ${netText}`);
  if (!net.network.entries.some((e) => e.failure === "net::ERR_CONNECTION_RESET")) fail(`page_log lacks the failure reason: ${netText}`);
  if (!net.navigation_error) fail(`page_log lacks the navigation diagnostic: ${netText}`);
  ok("page_log lists the failed request and the page error");

  const bad = await pageLogTool({ session_id: session.session_id, filter_url: "(" });
  if (!bad.isError) fail("an invalid filter_url should error");
  ok("page_log rejects an invalid filter_url");
} finally {
  await sessionManager.close(session.session_id);
  server.close();
}
process.exit(0);
