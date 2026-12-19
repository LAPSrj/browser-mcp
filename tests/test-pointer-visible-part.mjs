#!/usr/bin/env node
// click, hover and drag aim at the part of the element that ancestors leave
// visible, and hover and the click/hover actions steps take position.
//
// Over MCP stdio with the dev plugin. A 700 px wide element sits in a 100 px
// panel, with another element beside the panel where the element's box goes
// on. Playwright aims at the middle of Chromium's content quads, which an
// overflow: hidden panel cuts but an overflow: clip or contain: paint panel
// doesn't, so before this change it aimed at the element beside the panel.
// 1. In a regular and a human_behavior session, for overflow: clip, contain:
//    paint and overflow: hidden: hover and click succeed and land inside the
//    panel, and a drag of a clipped handle starts inside its panel.
// 2. An element with nothing clipping it is still clicked at its middle.
// 3. position counts from inside the border, as Playwright's does: in both
//    sessions a click at {x: 5, y: 5} on an element with a 20 px border lands
//    25 px from its corner, including with hold_ms.
// 4. hover takes position, and the click/hover actions steps take it and aim
//    at the visible part without it.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

let failures = 0;
function check(cond, label, detail) {
  if (cond) console.log(`  ok   ${label}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail !== undefined ? `\n       ${JSON.stringify(detail)}` : ""}`);
  }
}

const client = new Client({ name: "test", version: "0.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: { ...process.env, BROWSER_MCP_PLUGINS: "dev" },
    stderr: "ignore",
  }),
);
const call = (name, args) => client.callTool({ name, arguments: args });
const first = (r) => r.content.find((c) => c.type === "text")?.text ?? "";
const evalValue = async (sid, script) =>
  JSON.parse(first(await call("evaluate_script", { session_id: sid, script, waitForNetworkIdle: false })));

// Each row: a 100 px panel at left 0 holding a 700 px element, and a cover
// beside the panel. Rows are 120 px apart.
const row = (i, panelStyle, id) =>
  `<div style="position:absolute;left:0;top:${i * 120}px;display:flex">` +
  `<div style="width:100px;height:100px;${panelStyle}"><div id="${id}" style="width:700px;height:100px;background:red;user-select:none"></div></div>` +
  `<div id="${id}-cover" style="width:600px;height:100px;background:blue"></div></div>`;
const PAGE =
  `<body style="margin:0">` +
  row(0, "overflow:clip", "clip") +
  row(1, "contain:paint", "paint") +
  row(2, "overflow:hidden", "hidden") +
  row(3, "overflow:clip", "handle") +
  `<div id="plain" style="position:absolute;left:0;top:480px;width:300px;height:60px;background:#eee"></div>` +
  `<div id="bordered" style="position:absolute;left:400px;top:480px;width:100px;height:60px;border:20px solid #999"></div>` +
  `</body>`;
const SETUP = `
  document.documentElement.innerHTML = ${JSON.stringify(PAGE)};
  window.__ev = [];
  for (const t of ['mousemove', 'mousedown', 'click'])
    document.addEventListener(t, (e) => window.__ev.push({ t, x: e.clientX, y: e.clientY, id: e.target.id }), true);
  return true;`;
const EVENTS = "const ev = window.__ev; window.__ev = []; return ev;";

async function openOn(args) {
  const r = await call("open_session", { url: "about:blank", viewport: { width: 1000, height: 700 }, ...args });
  const sid = JSON.parse(first(r)).session_id;
  await evalValue(sid, SETUP);
  return sid;
}

const sessions = [];
try {
  for (const [label, args] of [["regular", {}], ["human", { human_behavior: true }]]) {
    console.log(`1-3. ${label} session`);
    const sid = await openOn(args);
    sessions.push(sid);

    for (const [id, top] of [["clip", 0], ["paint", 120], ["hidden", 240]]) {
      await evalValue(sid, EVENTS);
      const h = await call("hover", { session_id: sid, selector: `#${id}` });
      const hm = (await evalValue(sid, EVENTS)).filter((e) => e.t === "mousemove").at(-1);
      check(!h.isError && hm?.id === id && hm.x < 100 && hm.y >= top && hm.y < top + 100, `${label}: hover ${id} lands inside the panel`, { error: h.isError && first(h), hm });
      const c = await call("click", { session_id: sid, selector: `#${id}` });
      const click = (await evalValue(sid, EVENTS)).find((e) => e.t === "click");
      check(!c.isError && click?.id === id && click.x < 100, `${label}: click ${id} lands inside the panel`, { error: c.isError && first(c), click });
    }

    const d = await call("drag", { session_id: sid, from_selector: "#handle", by: { x: 0, y: 30 } });
    const down = (await evalValue(sid, EVENTS)).find((e) => e.t === "mousedown");
    check(!d.isError && down?.id === "handle" && down.x < 100, `${label}: drag presses inside the handle's panel`, { error: d.isError && first(d), down });

    if (label === "regular") {
      await call("click", { session_id: sid, selector: "#plain" });
      const pc = (await evalValue(sid, EVENTS)).find((e) => e.t === "click");
      check(pc?.x === 150 && pc?.y === 510, "regular: an unclipped element is clicked at its middle", pc);
    }

    for (const extra of [{}, { hold_ms: 100 }]) {
      const b = await call("click", { session_id: sid, selector: "#bordered", position: { x: 5, y: 5 }, ...extra });
      const bc = (await evalValue(sid, EVENTS)).find((e) => e.t === "mousedown");
      check(!b.isError && bc?.x === 425 && bc?.y === 505, `${label}: position counts from inside the border${extra.hold_ms ? " with hold_ms" : ""}`, { error: b.isError && first(b), bc });
    }

    const hp = await call("hover", { session_id: sid, selector: "#clip", position: { x: 20, y: 30 } });
    const hpm = (await evalValue(sid, EVENTS)).filter((e) => e.t === "mousemove").at(-1);
    check(!hp.isError && hpm?.x === 20 && hpm?.y === 30, `${label}: hover takes position`, { error: hp.isError && first(hp), hpm });
  }

  console.log("4. actions steps");
  const url = `data:text/html,${encodeURIComponent(
    PAGE.replace("<body", `<body onmouseover="if(event.target.id)this.dataset.over=event.target.id" onclick="this.dataset.clicked=event.target.id+':'+event.clientX"`),
  )}`;
  const shot = await call("element_screenshot", {
    url,
    selector: "#plain",
    inline_image: false,
    viewport: { width: 1000, height: 700 },
    actions: [
      { action: "hover", selector: "#clip" },
      { action: "assert_attribute", selector: "body", attribute: "data-over", equals: "clip" },
      { action: "click", selector: "#paint" },
      { action: "assert_attribute", selector: "body", attribute: "data-clicked", equals: "paint:50" },
      { action: "click", selector: "#bordered", position: { x: 5, y: 5 } },
      { action: "assert_attribute", selector: "body", attribute: "data-clicked", equals: "bordered:425" },
      { action: "hover", selector: "#hidden", position: { x: 10, y: 10 } },
      { action: "assert_attribute", selector: "body", attribute: "data-over", equals: "hidden" },
    ],
  });
  const text = shot.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  check(!shot.isError && text.includes("Assertions: 4 passed, 0 failed"), "steps aim at the visible part and take position", text.slice(0, 800));
} finally {
  for (const sid of sessions) await call("close_session", { session_id: sid }).catch(() => {});
  await client.close();
}

if (failures > 0) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall checks passed");
process.exit(0);
