#!/usr/bin/env node
/**
 * Element captures on a page that reveals content on scroll.
 *
 * The fixture page (served locally) has `scroll-behavior: smooth` and red
 * cards that start at opacity 0 and fade in when an IntersectionObserver
 * adds `.is-visible`, the pattern of scroll-entrance animations:
 *
 *   #row     three cards below the fold, staggered 0 / 300 / 600 ms
 *   #tall    a section 2500px tall with a card at its top and one at its
 *            bottom, each revealed by its own observer
 *   #spin    a revealed card next to an infinite spinner
 *
 *   1. A plain Playwright element screenshot catches the cards hidden (the bug).
 *   2. screenshot({url, selector}) shows every card in #row.
 *   3. screenshot({session_id, selector}) shows every card in #row.
 *   4. A capture of #tall shows its bottom card, which sits below the viewport.
 *   5. Full-page captures (screenshot({full_page}) in a session and one-shot)
 *      show every card and leave the page at its starting scroll position.
 *      A lazy image inside a hidden element (like the WP admin bar avatar)
 *      never loads and must not hold the wait.
 *   6. An infinite animation doesn't hold the capture until the timeout.
 *   7. screenshot's clip is measured from the page top, whatever the
 *      actions' scroll position, and shows the revealed cards below the fold.
 *   8. design_audit and compare (an element and the window) score the cards
 *      once their reveal has finished, not mid-fade.
 *   9. align_elements captures an element with a transform transition after
 *      the transition has finished.
 *  10. The wait covers an iframe's document when given its frame, which the
 *      editor captures use for the editor canvas.
 *
 * Usage: node tests/test-element-capture-settle.mjs
 */

import http from "node:http";
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { PNG } from "pngjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(__dirname, "..", "dist");
const load = (p) => import(pathToFileURL(path.join(dist, p)).href);
const { screenshotTool } = await load("core/screenshot.js");
const capturePrimitives = { screenshot: { handler: screenshotTool } };
/** The saved path of a screenshot call's result. */
const savedPath = (res) => (res.isError ? undefined : JSON.parse(res.content[0].text).path);
const { sessionManager } = await load("core/sessions.js");
const { settleElementForCapture, settlePageForCapture } = await load("utils/settle-element.js");
const { alignElementsTool } = await load("plugins/dev/tools/align-elements.js");
const { designAuditTool } = await load("plugins/design-compare/tools/design-audit.js");
const { compareTool } = await load("plugins/dev/tools/compare.js");

let passed = 0;
let failed = 0;
function assert(cond, name, detail) {
  if (cond) { console.log(`  PASS: ${name}`); passed++; }
  else { console.log(`  FAIL: ${name}${detail ? ` — ${detail}` : ""}`); failed++; }
}

const HTML = `<!doctype html><html><head><style>
  html { scroll-behavior: smooth; }
  body { margin: 0; background: #fff; }
  .spacer { height: 1500px; }
  .row { display: flex; width: 600px; height: 100px; }
  .card { width: 200px; height: 100px; background: rgb(220, 20, 20); }
  .reveal { opacity: 0; translate: 0 24px; transition: opacity 600ms ease-out, translate 600ms ease-out; }
  .reveal.is-visible { opacity: 1; translate: none; }
  #tall { position: relative; width: 600px; height: 2500px; }
  #tall .card { position: absolute; left: 0; }
  #spin { display: flex; width: 600px; height: 100px; }
  .spinner { width: 100px; height: 100px; animation: turn 1s linear infinite; background: rgb(20, 20, 220); }
  @keyframes turn { to { rotate: 360deg; } }
</style></head><body>
  <div style="display: none"><img loading="lazy" width="64" height="64" src="/never.png" alt=""></div>
  <div class="spacer"></div>
  <div id="row" class="row">
    <div class="card reveal"></div>
    <div class="card reveal" style="transition-delay: 300ms"></div>
    <div class="card reveal" style="transition-delay: 600ms"></div>
  </div>
  <div class="spacer"></div>
  <section id="tall">
    <div class="card reveal" style="top: 0"></div>
    <div class="card reveal" style="top: 2300px"></div>
  </section>
  <div class="spacer"></div>
  <div id="spin"><div class="card reveal"></div><div class="spinner"></div></div>
  <div class="spacer"></div>
  <script>
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (e.isIntersecting) { e.target.classList.add("is-visible"); io.unobserve(e.target); }
      }
    }, { threshold: 0.15 });
    document.querySelectorAll(".reveal").forEach((el) => io.observe(el));
  </script>
</body></html>`;

// A red box 12px right of where the reference has it, with a transition on transform.
const ALIGN_HTML = `<!doctype html><html><head><style>
  body { margin: 0; background: #fff; }
  #box { position: absolute; left: 112px; top: 100px; width: 100px; height: 100px; background: rgb(220, 20, 20); transition: transform 600ms linear; }
</style></head><body><main><div id="box"></div></main></body></html>`;

// An iframe whose box fades in over 800ms after load.
const FRAME_HTML = `<!doctype html><html><body style="margin:0">
  <iframe style="width:300px;height:200px;border:0" srcdoc="${`<style>#fade{width:100px;height:100px;background:red;opacity:0;transition:opacity 800ms linear}#fade.in{opacity:1}</style><div id='fade'></div><script>requestAnimationFrame(()=>requestAnimationFrame(()=>document.getElementById('fade').classList.add('in')))</script>`.replace(/"/g, "&quot;")}"></iframe>
</body></html>`;

const server = http.createServer((req, res) => {
  // Never answers, so the hidden lazy image would stay incomplete for good.
  if (req.url === "/never.png") return;
  res.writeHead(200, { "content-type": "text/html" });
  res.end(req.url === "/align" ? ALIGN_HTML : req.url === "/frame" ? FRAME_HTML : HTML);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/`;

const isRed = (png, x, y) => {
  const i = (y * png.width + x) * 4;
  return png.data[i] > 200 && png.data[i + 1] < 60 && png.data[i + 2] < 60;
};
const rowCardsRed = (png) => [100, 300, 500].map((x) => isRed(png, x, 50));

const outDir = await fs.mkdtemp(path.join(os.tmpdir(), "capture-settle-"));
try {
  console.log("\n1. Plain element screenshot (no wait)");
  {
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await page.goto(url);
    const png = PNG.sync.read(await page.locator("#row").screenshot({ type: "png" }));
    const red = rowCardsRed(png);
    assert(red.some((r) => !r), "a capture without the wait misses cards (the bug)", JSON.stringify(red));
    await browser.close();
  }

  console.log("\n2. screenshot({url, selector})");
  {
    const res = await screenshotTool({ url, selector: "#row", viewport: { width: 1280, height: 720 }, output_dir: outDir });
    const img = res.content.find((c) => c.type === "image");
    const png = PNG.sync.read(Buffer.from(img.data, "base64"));
    assert(rowCardsRed(png).every(Boolean), "every card in the row is fully shown", JSON.stringify(rowCardsRed(png)));
    assert(!res.content.some((c) => c.type === "text" && /mid-animation/.test(c.text)), "no unsettled warning");
  }

  console.log("\n3. screenshot({session_id, selector})");
  {
    const session = await sessionManager.open({ browser: "chromium", viewport: { width: 1280, height: 720 }, url });
    try {
      const res = await capturePrimitives.screenshot.handler({
        session_id: session.session_id,
        selector: "#row",
        output_dir: outDir,
      });
      const out = JSON.parse(res.content[0].text);
      const png = PNG.sync.read(await fs.readFile(out.path));
      assert(rowCardsRed(png).every(Boolean), "every card in the row is fully shown", JSON.stringify(rowCardsRed(png)));
      assert(!res.content.some((c) => c.type === "text" && /mid-animation/.test(c.text)), "no unsettled warning");

      const tall = JSON.parse((await capturePrimitives.screenshot.handler({
        session_id: session.session_id,
        selector: "#tall",
        output_dir: outDir,
      })).content[0].text);
      const tallPng = PNG.sync.read(await fs.readFile(tall.path));
      console.log("\n4. Element taller than the viewport");
      assert(tallPng.height === 2500, "the capture covers the whole section", `height ${tallPng.height}`);
      assert(isRed(tallPng, 100, 50), "the top card is shown");
      assert(isRed(tallPng, 100, 2350), "the bottom card, below the viewport, is shown");
    } finally {
      await sessionManager.close(session.session_id);
    }
  }

  // Page y of each card's centre, for the full-page checks.
  const cardCentres = async (page) => page.evaluate(() =>
    Array.from(document.querySelectorAll(".card")).map((c) => {
      const r = c.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + scrollY + r.height / 2) };
    }));

  console.log("\n5. Full-page captures");
  {
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await page.goto(url);
    const centres = await cardCentres(page);
    const plain = PNG.sync.read(await page.screenshot({ type: "png", fullPage: true }));
    const plainRed = centres.filter((c) => isRed(plain, c.x, c.y)).length;
    assert(plainRed === 0, "a full-page capture without the wait shows no cards (the bug)", `${plainRed}/${centres.length}`);
    await browser.close();

    const session = await sessionManager.open({ browser: "chromium", viewport: { width: 1280, height: 720 }, url });
    try {
      const fullRes = await capturePrimitives.screenshot.handler({
        session_id: session.session_id,
        full_page: true,
        output_dir: outDir,
      });
      const out = JSON.parse(fullRes.content[0].text);
      const png = PNG.sync.read(await fs.readFile(out.path));
      const red = centres.filter((c) => isRed(png, c.x, c.y)).length;
      assert(red === centres.length, "screenshot({full_page}) shows every card", `${red}/${centres.length}`);
      assert(!fullRes.content.some((c) => c.type === "text" && /mid-animation/.test(c.text)), "no unsettled warning");
      const scrollY = await sessionManager.getPage(session.session_id).evaluate(() => scrollY);
      assert(scrollY === 0, "the page is back at its starting scroll position", `scrollY ${scrollY}`);
    } finally {
      await sessionManager.close(session.session_id);
    }

    const res = await screenshotTool({ url, full_page: true, viewport: { width: 1280, height: 720 }, output_dir: outDir });
    const text = res.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
    const saved = savedPath(res);
    assert(!!saved, "a one-shot full-page screenshot saved a file", text.slice(0, 200));
    if (saved) {
      const png = PNG.sync.read(await fs.readFile(saved));
      const red = centres.filter((c) => isRed(png, c.x, c.y)).length;
      assert(red === centres.length, "a one-shot full-page screenshot shows every card", `${red}/${centres.length}`);
    }
    assert(!/mid-animation/.test(text), "no unsettled warning");
  }

  console.log("\n6. Infinite animation next to a reveal");
  {
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await page.goto(url);
    const loc = page.locator("#spin");
    const r = await settleElementForCapture(loc, { timeoutMs: 4000 });
    assert(r.settled, "the wait reports settled");
    assert(r.waitedMs < 2000, "the spinner didn't hold the wait", `${r.waitedMs} ms`);
    const png = PNG.sync.read(await loc.screenshot({ type: "png" }));
    assert(isRed(png, 100, 50), "the revealed card is shown");
    await browser.close();
  }

  // #row sits at page y 1500-1600, x 0-600; the page is 8700px tall.
  const instantScroll = (y) => ({ action: "evaluate", script: `window.scrollTo({ top: ${y}, behavior: "instant" })` });
  const vp = { width: 1280, height: 720 };

  console.log("\n7. screenshot clip, measured from the page top");
  {
    const atTop = await screenshotTool({ url, viewport: vp, start_y: 1500, end_y: 1600, end_x: 600, output_dir: outDir });
    const top = savedPath(atTop) && PNG.sync.read(await fs.readFile(savedPath(atTop)));
    assert(top && top.width === 600 && top.height === 100, "the clip is 600x100", top && `${top.width}x${top.height}`);
    assert(top && rowCardsRed(top).every(Boolean), "the clip below the fold shows every revealed card", top && JSON.stringify(rowCardsRed(top)));

    const scrolled = await screenshotTool({ url, viewport: vp, actions: [instantScroll(4000)], start_y: 1500, end_y: 1600, end_x: 600, output_dir: outDir });
    const s = savedPath(scrolled) && PNG.sync.read(await fs.readFile(savedPath(scrolled)));
    assert(s && rowCardsRed(s).every(Boolean), "the same clip after the actions scroll to 4000 still shows the row", s && JSON.stringify(rowCardsRed(s)));

    const toBottom = await screenshotTool({ url, viewport: vp, start_y: 8600, output_dir: outDir });
    const b = savedPath(toBottom) && PNG.sync.read(await fs.readFile(savedPath(toBottom)));
    assert(b && b.height === 100, "a clip with only startY ends at the page bottom", b ? `height ${b.height}` : JSON.stringify(toBottom.content).slice(0, 200));
  }

  console.log("\n8. Diff tools score the cards after their reveal");
  {
    const solid = (w, h, red) => {
      const png = new PNG({ width: w, height: h });
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const r = red(x, y);
        png.data[i] = r ? 220 : 255; png.data[i + 1] = r ? 20 : 255; png.data[i + 2] = r ? 20 : 255; png.data[i + 3] = 255;
      }
      return PNG.sync.write(png);
    };
    const rowRef = path.join(outDir, "row-ref.png");
    await fs.writeFile(rowRef, solid(600, 100, () => true));
    // The viewport after scrolling to 1400: the row at y 100-200.
    const viewRef = path.join(outDir, "view-ref.png");
    await fs.writeFile(viewRef, solid(1280, 720, (x, y) => x < 600 && y >= 100 && y < 200));

    const audit = await designAuditTool({
      actual: { url, selector: "#row", viewport: { width: 1280, height: 720 } }, expected: { image: rowRef }, output_dir: outDir,
    });
    const result = JSON.parse(audit.content[0].text);
    assert(result.visual.score === 1, "design_audit scores the revealed row 1", `score ${result.visual.score}`);
    const unsettled = audit.content.slice(1).filter((c) => /mid-animation/.test(c.text));
    assert(unsettled.length === 0, "design_audit has no unsettled warning", JSON.stringify(unsettled));

    const diffOf = (res) => JSON.parse(res.content[0].text).diff_percent;
    const el = await compareTool({
      actual: { url, selector: "#row", actions: [instantScroll(1400)], viewport: { width: 1280, height: 720 } },
      expected: { image: rowRef },
      mode: "precise",
      output_dir: outDir,
    });
    assert(diffOf(el) === 0, "compare (element) finds no difference", `diff ${diffOf(el)}%`);
    const shot = await compareTool({
      actual: { url, actions: [instantScroll(1400)] }, expected: { image: viewRef }, mode: "precise", output_dir: outDir,
    });
    assert(diffOf(shot) === 0, "compare (window) finds no difference", `diff ${diffOf(shot)}%`);

    console.log("\n9. align_elements captures the shift after its transition");
    const alignRef = path.join(outDir, "align-ref.png");
    await fs.writeFile(alignRef, solid(400, 300, (x, y) => x >= 100 && x < 200 && y >= 100 && y < 200));
    const aligned = JSON.parse((await alignElementsTool({
      actual: { url: `${url}align` }, expected: { image: alignRef }, selectors: ["#box"], output_dir: outDir, mode: "precise",
    })).content[0].text);
    assert(aligned.aligned?.diff_percent === 0, "the aligned capture matches the reference", `baseline ${aligned.baseline?.diff_percent}%, aligned ${aligned.aligned?.diff_percent}%`);
  }

  console.log("\n10. Waiting on an iframe's document");
  {
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
    await page.goto(`${url}frame`);
    const frame = page.frames()[1];
    const opacity = () => frame.evaluate(() => getComputedStyle(document.getElementById("fade")).opacity);
    await frame.waitForFunction(() => document.getElementById("fade").classList.contains("in"));
    await settlePageForCapture(page, { scrollThrough: false });
    assert(Number(await opacity()) < 1, "waiting on the top page doesn't wait for the iframe's fade (the bug)", `opacity ${await opacity()}`);
    const r = await settlePageForCapture(frame, { scrollThrough: false });
    assert(r.settled && (await opacity()) === "1", "waiting on the iframe ends after its fade", `opacity ${await opacity()}`);
    await browser.close();
  }
} finally {
  server.closeAllConnections();
  server.close();
  await fs.rm(outDir, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
