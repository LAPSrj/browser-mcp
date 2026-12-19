import type { Page, Frame } from "playwright";
import { hasFramePierce } from "../../../utils/locator.js";
import { frameContentBox, framePath, locate } from "../../../utils/frames.js";
import { withTarget, type TargetParams } from "../../../utils/target.js";
import { json, err, withNotes } from "../../../utils/result.js";
import { firstMatch, matchFields } from "./first-match.js";

// hit_test — geometric reachability probe. Answers "if a user tapped/clicked at
// this point, what element actually receives it?" by computing a viewport point
// (an element's center, or explicit x/y) and reading document.elementFromPoint
// + elementsFromPoint (the full z-ordered stack) there.
//
// Built for the iOS-Safari file-picker class of bug (a transparent <input
// type=file> sitting BELOW its trigger at a lower z-index, or mispositioned, so
// a genuine tap never lands on it). This is the ONE part of that bug verifiable
// on a real iOS device via the DOM — it needs no file chooser, so it runs where
// upload_file with via "click" can't. Also general: "is this control covered by an overlay?"

export interface HitTestParams extends TargetParams {
  /** Element whose center to test, AND the intended hit target when expect_selector is omitted. */
  selector?: string;
  /** Explicit point in page px (alternative to selector's center). */
  x?: number;
  y?: number;
  /** Selector the tap is expected to resolve to (defaults to `selector`). */
  expect_selector?: string;
  /** Max elements to report from the z-ordered stack (default 8). */
  stack_depth?: number;
}

// Runs in the page. Resolves the point, reads the hit stack, and computes
// relationships against the intended target + expected selector.
//
// MUST be an ARROW function taking a JSON-STRING arg and returning a JSON
// STRING — three BrowserStack real-device-bridge quirks, all verified on real
// iOS 2026-06-03 (it's a Selenium/WebDriver bridge, not true Playwright
// protocol):
//   1. A *named function declaration* passed to page.evaluate receives NO
//      argument (arg arrives undefined). Arrow functions get it. → arrow.
//   2. An *object* arg arrives mangled in a raw-WebKit map encoding
//      ([{k,v}], 1→{n:1}), so `args.foo` reads undefined in-page. A STRING
//      arg round-trips cleanly. → pass JSON.stringify(...) and parse here.
//   3. A non-string *return* value mangles the same way. A string returns
//      cleanly. → return JSON.stringify(result), JSON.parse host-side.
// (Local Chromium tolerates all of these — this matters only on real devices.)
const runHitTest = (argsJson: string): string => {
  const args = JSON.parse(argsJson) as {
    selector?: string | null;
    x?: number | null;
    y?: number | null;
    expectSelector?: string | null;
    stackDepth: number;
  };
  const selector = args.selector ?? undefined;
  const x = args.x ?? undefined;
  const y = args.y ?? undefined;
  const expectSelector = args.expectSelector ?? undefined;
  const stackDepth = args.stackDepth;

  const describe = (el: Element | null) => {
    if (!el) return null;
    const he = el as HTMLElement;
    const isFileInput = el.tagName === "INPUT" && (el as HTMLInputElement).type === "file";
    const cls = el.classList ? Array.from(el.classList).slice(0, 6) : [];
    let text = "";
    try { text = (he.innerText ?? el.textContent ?? "").trim().slice(0, 40); } catch { /* */ }
    return {
      tag: el.tagName.toLowerCase(),
      id: (el as HTMLElement).id || null,
      classes: cls,
      isFileInput,
      text: text || undefined,
    };
  };
  // Relationship of `el` to `ref`: same / ancestor (el contains ref) /
  // descendant (ref contains el) / unrelated.
  const relation = (el: Element | null, ref: Element | null) => {
    if (!el || !ref) return "none";
    if (el === ref) return "same";
    if (el.contains(ref)) return "ancestor-of-target";
    if (ref.contains(el)) return "descendant-of-target";
    return "unrelated";
  };

  const targetEl = selector ? document.querySelector(selector) : null;
  if (selector && !targetEl) {
    return JSON.stringify({ error: `selector "${selector}" matched no element` });
  }

  // Determine the test point.
  let px = x, py = y, basedOn = "explicit";
  let targetRect: any = null;
  if (targetEl) {
    const r = targetEl.getBoundingClientRect();
    targetRect = { x: r.x, y: r.y, width: r.width, height: r.height };
    if (px === undefined || py === undefined) {
      px = r.left + r.width / 2;
      py = r.top + r.height / 2;
      basedOn = "selector-center";
    }
  }
  if (px === undefined || py === undefined) {
    return JSON.stringify({ error: "no point to test: provide `selector` or both `x` and `y`" });
  }

  const inViewport = px >= 0 && py >= 0 && px <= window.innerWidth && py <= window.innerHeight;
  const topmost = document.elementFromPoint(px, py);
  const stackEls = (document.elementsFromPoint(px, py) || []).slice(0, stackDepth);
  const expectEl = expectSelector ? document.querySelector(expectSelector) : null;

  // Does the tap reach the intended target (topmost is the target, or its
  // ancestor/descendant — i.e. the tap lands within the target's box)?
  const topRelTarget = relation(topmost, targetEl);
  const reachesTarget = targetEl ? ["same", "ancestor-of-target", "descendant-of-target"].includes(topRelTarget) : null;

  // Does the tap reach the expected selector (topmost is it or inside it)?
  let reachesExpected: boolean | null = null;
  let expectedInStack: boolean | null = null;
  if (expectEl) {
    reachesExpected = topmost ? (topmost === expectEl || expectEl.contains(topmost) || topmost.contains(expectEl)) : false;
    expectedInStack = stackEls.some((e) => e === expectEl || expectEl.contains(e) || e.contains(expectEl));
  }

  // Is a file input anywhere in the hit stack at this point?
  const fileInputInStack = stackEls.some((e) => e.tagName === "INPUT" && (e as HTMLInputElement).type === "file");

  // When the topmost isn't the target, what's covering it?
  const coveredBy = targetEl && reachesTarget === false ? describe(topmost) : null;

  return JSON.stringify({
    point: { x: Math.round(px), y: Math.round(py) },
    basedOn,
    inViewport,
    target: targetEl ? { selector, rect: targetRect } : null,
    topmost: describe(topmost),
    stack: stackEls.map(describe),
    fileInputInStack,
    expect: expectSelector ? {
      selector: expectSelector,
      found: !!expectEl,
      reachesExpected,
      presentInStack: expectedInStack,
    } : null,
    verdict: {
      reachesTarget,
      coveredBy,
      // The headline for the upload-tap bug: would a genuine tap here open the
      // file chooser (i.e. land on / forward to a file input)?
      tapWouldHitFileInput: expectEl
        ? reachesExpected
        : (topmost ? (topmost.tagName === "INPUT" && (topmost as HTMLInputElement).type === "file") : false) || fileInputInStack,
    },
  });
};

interface FrameHit {
  /** Selector prefix of the iframe; join with " >>> " and an inner selector. */
  frame: string;
  url: string;
  /** The point in the frame's own viewport. */
  point: { x: number; y: number };
  topmost: unknown;
  stack: unknown[];
}

// When the point (page viewport px) lands on an iframe that is on top there,
// probe inside it, and repeat for nested iframes. Returns one entry per frame
// entered, outermost first. Covers iframes in closed shadow roots, where
// elementFromPoint on the page returns the shadow host instead of the iframe.
async function followFrames(page: Page, x: number, y: number, stackDepth: number): Promise<FrameHit[]> {
  const hits: FrameHit[] = [];
  let current: Frame = page.mainFrame();
  let origin = { x: 0, y: 0 };
  descend: for (;;) {
    for (const child of current.childFrames()) {
      if (child.isDetached()) continue;
      const box = await frameContentBox(child);
      if (!box || x < box.x || y < box.y || x >= box.x + box.width || y >= box.y + box.height) continue;
      const el = await child.frameElement().catch(() => null);
      if (!el) continue;
      const onTop = await el.evaluate((iframe, pt) => {
        const top = document.elementFromPoint(pt.x, pt.y);
        // Walk up through shadow roots: a closed one retargets `top` to its host.
        for (let n: Node | null = iframe; n; n = n.parentNode ?? (n as ShadowRoot).host ?? null) {
          if (n === top) return true;
        }
        return false;
      }, { x: x - origin.x, y: y - origin.y }).catch(() => false);
      if (!onTop) continue;
      const raw = await child.evaluate(runHitTest, JSON.stringify({
        selector: null, x: x - box.x, y: y - box.y, expectSelector: null, stackDepth,
      })).catch(() => null);
      if (!raw) break descend;
      const r = JSON.parse(raw);
      hits.push({ frame: await framePath(child), url: child.url(), point: r.point, topmost: r.topmost, stack: r.stack });
      current = child;
      origin = { x: box.x, y: box.y };
      continue descend;
    }
    return hits;
  }
  return hits;
}

// hit_test through Playwright locators, for selectors document.querySelector
// can't read (role=, text=, iframes with ` >>> `, or a match only inside an
// iframe): probe the page at the target's center (or x/y), follow the iframes
// there, and check whether the innermost topmost element is the target.
async function hitTestByLocator(
  page: Page,
  selector: string,
  x: number | undefined,
  y: number | undefined,
  expectSelector: string | undefined,
  stackDepth: number,
): Promise<Record<string, unknown>> {
  const { locator, selector: used } = await locate(page, selector);
  const handle = await locator.first().elementHandle({ timeout: 5000 }).catch(() => null);
  const rect = handle ? await handle.boundingBox() : null;
  if (!handle || !rect) return { error: `selector "${used}" matched an element that isn't laid out (hidden or detached)` };
  const px = x ?? rect.x + rect.width / 2;
  const py = y ?? rect.y + rect.height / 2;
  const top = JSON.parse(await page.evaluate(runHitTest, JSON.stringify({
    selector: null, x: px, y: py, expectSelector: null, stackDepth,
  })));
  const frames = await followFrames(page, px, py, stackDepth);
  const innermost = frames[frames.length - 1];
  // The frame whose document the point finally lands in, and the point there.
  const landing = innermost ? { frame: innermost.frame, point: innermost.point } : { frame: "", point: { x: px, y: py } };
  const framePathOf = async (f: Frame | null) => (!f || f === page.mainFrame() ? "" : framePath(f));
  const reaches = async (h: typeof handle) => {
    if (!h || (await framePathOf(await h.ownerFrame())) !== landing.frame) return false;
    return h.evaluate((t, pt) => {
      const hit = document.elementFromPoint(pt.x, pt.y);
      return !!hit && (hit === t || t.contains(hit) || hit.contains(t));
    }, landing.point).catch(() => false);
  };
  const reachesTarget = await reaches(handle);
  let expect: Record<string, unknown> | null = null;
  if (expectSelector) {
    const e = await locate(page, expectSelector);
    const eh = (await e.locator.count()) > 0 ? await e.locator.first().elementHandle({ timeout: 5000 }).catch(() => null) : null;
    expect = { selector: e.selector, found: !!eh, reaches_expected: eh ? await reaches(eh) : false };
  }
  return {
    point: { x: Math.round(px), y: Math.round(py) },
    based_on: x !== undefined && y !== undefined ? "explicit" : "selector-center",
    in_viewport: top.inViewport,
    target: { selector: used, rect },
    topmost: top.topmost,
    stack: top.stack,
    ...(frames.length > 0 ? { frames } : {}),
    expect,
    verdict: {
      reaches_target: reachesTarget,
      covered_by: reachesTarget ? null : (innermost ? { frame: innermost.frame, element: innermost.topmost } : top.topmost),
      ...(expect ? { tap_would_hit_file_input: expect.reaches_expected } : {}),
    },
  };
}

/** True when the page's document.querySelector accepts the selector (string in, string out for BrowserStack devices). */
async function isPlainCss(page: Page, selector: string): Promise<boolean> {
  if (hasFramePierce(selector)) return false;
  const r = await page.evaluate((s: string) => {
    try {
      document.querySelector(s);
      return "1";
    } catch {
      return "0";
    }
  }, selector);
  return r === "1";
}

/** The in-page result's keys in snake_case. */
function snakeKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(snakeKeys);
  if (!v || typeof v !== "object") return v;
  return Object.fromEntries(
    Object.entries(v as Record<string, unknown>).map(([k, val]) => [k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), snakeKeys(val)]),
  );
}

export async function hitTestTool(params: HitTestParams) {
  const { selector, x, y, expect_selector, stack_depth = 8 } = params;

  if (!selector && (x === undefined || y === undefined)) {
    return err("hit_test: provide `selector` (its center is tested) or both `x` and `y`.");
  }

  return withTarget(params, { tool: "hit_test" }, async ({ page }) => {
    let match: Record<string, unknown> = {};
    const m = selector ? await firstMatch(page, selector) : null;
    if (selector && !m) return err(`hit_test: ${selector} matches nothing on the page.`);
    if (selector && m) match = matchFields(selector, m);

    // x/y and every position in the result are page px, like every other
    // tool. The probe itself works in window px, so bring the point (or the
    // element, as click does) into the window first.
    const notes: string[] = [];
    let wx: number | undefined;
    let wy: number | undefined;
    if (x !== undefined && y !== undefined) {
      const s = JSON.parse(await page.evaluate(scrollPointIntoView, JSON.stringify({ x, y })));
      if (s.scrolled) notes.push(`Scrolled the page to x=${s.sx} y=${s.sy} so the point is in the window.`);
      wx = x - s.sx;
      wy = y - s.sy;
    } else if (m) {
      await m.locator.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
    }
    const scroll = JSON.parse(await page.evaluate(() => JSON.stringify({ x: window.scrollX, y: window.scrollY })));

    // runHitTest is an arrow taking a JSON-string arg and returning a JSON
    // string — see its note for the BrowserStack real-device-bridge quirks
    // this works around. null (not undefined) for absent values.
    const probe = (sel: string | null) => page.evaluate(runHitTest, JSON.stringify({
      selector: sel,
      x: wx ?? null,
      y: wy ?? null,
      expectSelector: expect_selector ?? null,
      stackDepth: stack_depth,
    }));

    let result: any;
    if (selector && m) {
      // Plain CSS in the page's own document runs in-page in one call, which
      // also works on BrowserStack real devices; anything else goes through locators.
      const inPage =
        m.selector === selector &&
        (await isPlainCss(page, selector)) &&
        (expect_selector === undefined || (await isPlainCss(page, expect_selector)));
      result = inPage
        ? snakeKeys(JSON.parse(await probe(selector)))
        : await hitTestByLocator(page, selector, wx, wy, expect_selector, stack_depth);
    } else {
      result = snakeKeys(JSON.parse(await probe(null)));
    }
    if (result.error) return err(`hit_test: ${result.error}`);
    if (!result.frames) {
      const frames = await followFrames(page, result.point.x, result.point.y, stack_depth);
      if (frames.length > 0) result.frames = snakeKeys(frames);
    }
    result.point = { x: result.point.x + scroll.x, y: result.point.y + scroll.y };
    if (result.target?.rect) {
      const r = result.target.rect;
      result.target.rect = { x: r.x + scroll.x, y: r.y + scroll.y, width: r.width, height: r.height };
    }
    return withNotes(json({ ...match, ...result }), notes);
  });
}

/** Scroll so a page-px point is in the window, unless it already is; returns the scroll position. */
const scrollPointIntoView = (argsJson: string): string => {
  const { x, y } = JSON.parse(argsJson) as { x: number; y: number };
  const inside = x >= window.scrollX && y >= window.scrollY && x < window.scrollX + innerWidth && y < window.scrollY + innerHeight;
  if (!inside) window.scrollTo({ left: x - innerWidth / 2, top: y - innerHeight / 2, behavior: "instant" as ScrollBehavior });
  return JSON.stringify({ scrolled: !inside, sx: window.scrollX, sy: window.scrollY });
};
