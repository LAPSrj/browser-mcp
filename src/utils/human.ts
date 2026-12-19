import type { Locator, Page } from "playwright";
import { aimInVisiblePart, pointAtPosition } from "./visible-part.js";

// open_session human_behavior: input that looks like a person's to bot checks
// (Cloudflare Turnstile and the like). The mouse moves along curves with
// uneven speed, presses are held, the page scrolls with the wheel in notches
// instead of jumping, and text is typed key by key at a person's rhythm.
// Pages are registered per tab by the session (setHumanBehavior).

const humanPages = new WeakSet<Page>();
const lastMouse = new WeakMap<Page, { x: number; y: number }>();

export function setHumanBehavior(page: Page, on: boolean): void {
  if (on) humanPages.add(page);
  else humanPages.delete(page);
}

export function isHuman(page: Page): boolean {
  return humanPages.has(page);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const between = (min: number, max: number) => min + Math.random() * (max - min);
/** How long a person holds a key or mouse button down. */
export const holdMs = () => between(45, 120);
/** How long a click holds the button: 50-150 ms, or `requested` give or take 500 ms (at least 50). */
export const clickHoldMs = (requested?: number) =>
  requested === undefined ? between(50, 150) : Math.max(50, requested + between(-500, 500));

async function viewportOf(page: Page): Promise<{ width: number; height: number }> {
  return page.viewportSize() ?? (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })));
}

/** Where the mouse is; puts it somewhere in the middle of the viewport the first time. */
async function mouseAt(page: Page): Promise<{ x: number; y: number }> {
  let at = lastMouse.get(page);
  if (!at) {
    const vp = await viewportOf(page);
    at = { x: Math.round(vp.width * between(0.3, 0.7)), y: Math.round(vp.height * between(0.3, 0.7)) };
    await page.mouse.move(at.x, at.y);
    lastMouse.set(page, at);
  }
  return at;
}

export type Point = { x: number; y: number };
const pick = <T>(items: T[]): T => items[Math.floor(Math.random() * items.length)];

type PathShape = (from: Point, to: Point, n: Point, dist: number) => (t: number) => Point;

// Almost straight, with a slight hand tremor.
const ALMOST_STRAIGHT: PathShape = (from, to, n, dist) => {
  const b = between(0, 0.05) * dist * pick([-1, 1]);
  const amp = between(0.5, 2);
  const waves = between(1, 3);
  return (t) => {
    const w = b * Math.sin(Math.PI * t) + amp * Math.sin(2 * Math.PI * waves * t);
    return { x: from.x + (to.x - from.x) * t + n.x * w, y: from.y + (to.y - from.y) * t + n.y * w };
  };
};

// Path shapes, picked at random for each move. Each maps t in [0, 1] to a
// point between `from` and `to`; `n` is the unit normal to the straight line.
const PATHS: PathShape[] = [
  // One arc to a side.
  (from, to, n, dist) => {
    const b = between(0.08, 0.3) * dist * pick([-1, 1]);
    const c = { x: (from.x + to.x) / 2 + n.x * b, y: (from.y + to.y) / 2 + n.y * b };
    return (t) => ({
      x: (1 - t) ** 2 * from.x + 2 * (1 - t) * t * c.x + t ** 2 * to.x,
      y: (1 - t) ** 2 * from.y + 2 * (1 - t) * t * c.y + t ** 2 * to.y,
    });
  },
  // An S: bends one way, then the other.
  (from, to, n, dist) => {
    const b = between(0.05, 0.2) * dist * pick([-1, 1]);
    const c1 = { x: from.x + (to.x - from.x) * 0.3 + n.x * b, y: from.y + (to.y - from.y) * 0.3 + n.y * b };
    const c2 = { x: from.x + (to.x - from.x) * 0.7 - n.x * b, y: from.y + (to.y - from.y) * 0.7 - n.y * b };
    return (t) => cubic(from, c1, c2, to, t);
  },
  ALMOST_STRAIGHT,
  // A lopsided arc, its widest point early or late.
  (from, to, n, dist) => {
    const b = between(0.1, 0.25) * dist * pick([-1, 1]);
    const at = pick([0.2, 0.75]);
    const c1 = { x: from.x + (to.x - from.x) * at + n.x * b, y: from.y + (to.y - from.y) * at + n.y * b };
    const c2 = { x: from.x + (to.x - from.x) * (at + 0.15) + n.x * b * 0.6, y: from.y + (to.y - from.y) * (at + 0.15) + n.y * b * 0.6 };
    return (t) => cubic(from, c1, c2, to, t);
  },
];

function cubic(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const u = 1 - t;
  return {
    x: u ** 3 * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t ** 3 * p3.x,
    y: u ** 3 * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t ** 3 * p3.y,
  };
}

// Speed along the path, picked at random for each move.
const SPEEDS: Array<(s: number) => number> = [
  (s) => 10 * s ** 3 - 15 * s ** 4 + 6 * s ** 5, // minimum jerk: smooth start and stop
  (s) => 1 - (1 - s) ** 3, // fast start, slow approach
  (s) => (s < 0.5 ? 2 * s * s : 1 - (-2 * s + 2) ** 2 / 2), // ease in and out
];

/**
 * One movement along a random path and speed, lasting `ms`, one whole-pixel
 * mousemove every 6-14 ms. `dragging` adds the wobble of a hand holding the
 * button down (a drifting offset of up to about 4 px) and sometimes a short
 * hesitation partway. `straight` always takes the almost-straight shape.
 */
async function sweep(page: Page, from: Point, to: Point, ms: number, dragging = false, straight = false): Promise<void> {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  const n = dist ? { x: -dy / dist, y: dx / dist } : { x: 0, y: 0 };
  const path = (straight ? ALMOST_STRAIGHT : pick(PATHS))(from, to, n, dist);
  const speed = pick(SPEEDS);
  const steps = Math.min(60, Math.max(4, Math.round(ms / 10)));
  const pauseAt = dragging && Math.random() < 0.35 ? Math.floor(steps * between(0.3, 0.7)) : -1;
  let wobble = { x: 0, y: 0 };
  let last = from;
  for (let i = 1; i <= steps; i++) {
    let p = i === steps ? to : path(speed(i / steps));
    if (dragging && i < steps) {
      // Each step keeps 60% of the last offset, so it drifts instead of buzzing.
      wobble = { x: wobble.x * 0.6 + between(-1.5, 1.5), y: wobble.y * 0.6 + between(-1.5, 1.5) };
      p = { x: p.x + wobble.x, y: p.y + wobble.y };
    }
    const next = { x: Math.round(p.x), y: Math.round(p.y) };
    if (next.x !== last.x || next.y !== last.y) await page.mouse.move(next.x, next.y);
    last = next;
    await sleep(i === pauseAt ? between(80, 250) : between(6, 14));
  }
}

/** Small moves of 1-2 px around `at` for about `ms`, ending back on it, the way a hand shifts while holding the button. */
async function tremble(page: Page, at: Point, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const off = () => pick([-2, -1, 1, 2]);
    await page.mouse.move(at.x + off(), at.y + off());
    await sleep(between(30, 90));
  }
  await page.mouse.move(at.x, at.y);
}

/**
 * Move the mouse to (x, y) from where it was left, the way a hand does: a
 * random path shape and speed profile each time, taking longer for far or
 * small targets (Fitts's law), and on longer moves sometimes overshooting
 * and correcting. Playwright's own move jumps straight there in one event.
 * `targetWidth` is the element's width in px. `dragging` (the button is
 * held) moves 20-50% slower and wobbles (see sweep). `straight` keeps the
 * path close to the line, as when sliding a handle along a track.
 */
export async function moveMouseLikeAPerson(
  page: Page,
  x: number,
  y: number,
  { targetWidth = 40, dragging = false, straight = false }: { targetWidth?: number; dragging?: boolean; straight?: boolean } = {},
): Promise<void> {
  const from = lastMouse.get(page) ?? {
    x: Math.max(0, Math.round(x + between(-300, 300))),
    y: Math.max(0, Math.round(y + between(-200, 200))),
  };
  const to = { x, y };
  const dist = Math.hypot(x - from.x, y - from.y);
  const ms = (120 + 140 * Math.log2(dist / Math.max(8, targetWidth) + 1)) * between(0.8, 1.25) * (dragging ? between(1.2, 1.5) : 1);
  await page.mouse.move(from.x, from.y);
  if (dist > 150 && Math.random() < 0.3) {
    // Overshoot by 3-8% of the distance, a little off the line, then correct.
    const over = between(0.03, 0.08);
    const off = straight ? 2 : 6;
    const past = {
      x: Math.round(x + (x - from.x) * over + between(-off, off)),
      y: Math.round(y + (y - from.y) * over + between(-off, off)),
    };
    await sweep(page, from, past, ms * 0.85, dragging, straight);
    await sleep(between(30, 90));
    await sweep(page, past, to, between(80, 160), dragging, straight);
  } else {
    await sweep(page, from, to, ms, dragging, straight);
  }
  lastMouse.set(page, to);
}

/** A random whole-pixel point in the middle of the element, or `position` from its padding-box top-left. */
async function pointIn(locator: Locator, timeout: number | undefined, position?: Point) {
  if (position) {
    const at = await pointAtPosition(locator, position, timeout);
    return { x: Math.round(at.x), y: Math.round(at.y), width: at.width };
  }
  const box = await locator.boundingBox({ timeout });
  if (!box) throw new Error("the element has no box on the page (hidden or detached).");
  return {
    x: Math.round(box.x + box.width * between(0.3, 0.7)),
    y: Math.round(box.y + box.height * between(0.3, 0.7)),
    width: box.width,
  };
}

/** `position` if given, else a random point in the middle of the part no ancestor clips (undefined when none does). */
const aimLikeAPerson = (locator: Locator, timeout: number | undefined, position?: Point) =>
  position ? Promise.resolve(position) : aimInVisiblePart(locator, timeout, () => between(0.3, 0.7));

/**
 * Scroll with the mouse wheel, a few notches at a time, until the element is
 * in the viewport. Returns without scrolling further when the wheel moves
 * nothing (an inner scroll box under the mouse, the end of the page); the
 * caller's Playwright action then scrolls the rest the instant way.
 */
export async function scrollIntoViewLikeAPerson(locator: Locator, timeout?: number): Promise<void> {
  const page = locator.page();
  await locator.waitFor({ state: "attached", timeout });
  const vp = await viewportOf(page);
  let box = await locator.boundingBox({ timeout });
  if (!box) return;
  await mouseAt(page);
  for (let round = 0; round < 60; round++) {
    const visibleHeight = Math.min(box.height, vp.height);
    if (box.y >= 0 && box.y + visibleHeight <= vp.height && box.x >= 0 && box.x + Math.min(box.width, vp.width) <= vp.width) return;
    // Aim the element's middle at 35-65% of the viewport height.
    const dy = box.y + visibleHeight / 2 - vp.height * between(0.35, 0.65);
    const notches = Math.min(4, Math.max(1, Math.round(Math.abs(dy) / 110)));
    for (let n = 0; n < notches; n++) {
      await page.mouse.wheel(0, Math.sign(dy) * Math.round(between(95, 125)));
      await sleep(between(30, 80));
    }
    await sleep(between(100, 180)); // smooth scrolling finishing
    const after = await locator.boundingBox({ timeout });
    if (!after || after.y === box.y) return;
    box = after;
  }
}

/**
 * Click or hover the way a person would: wheel the element into view,
 * Playwright's actionability checks (a trial run that doesn't act), a curved
 * mouse path to a random point in the middle of the element's visible part (or `position`),
 * and a press held for clickHoldMs(opts.delay) for each click.
 */
export async function pointerLikeAPerson(
  locator: Locator,
  kind: "click" | "hover",
  opts: { timeout?: number; force?: boolean } & Record<string, unknown>,
  timeout: number | undefined,
): Promise<void> {
  if (!opts.force) await scrollIntoViewLikeAPerson(locator, timeout);
  const position = await aimLikeAPerson(locator, timeout, opts.position as Point | undefined);
  if (!opts.force) {
    if (kind === "click") await locator.click({ ...opts, position, timeout, trial: true });
    else await locator.hover({ ...opts, position, timeout, trial: true });
  }
  const page = locator.page();
  const { x, y, width } = await pointIn(locator, timeout, position);
  await moveMouseLikeAPerson(page, x, y, { targetWidth: width });
  if (kind === "hover") return;
  const button = (opts.button as "left" | "right" | "middle" | undefined) ?? "left";
  const clickCount = (opts.clickCount as number | undefined) ?? 1;
  await sleep(between(40, 150)); // the hand settles before pressing
  for (let i = 1; i <= clickCount; i++) {
    if (i > 1) await sleep(between(80, 140));
    await page.mouse.down({ button, clickCount: i });
    await sleep(clickHoldMs(opts.delay as number | undefined));
    await page.mouse.up({ button, clickCount: i });
  }
}

/**
 * Where a drag releases: on an element (near its middle, or at `position`
 * from its top-left), or `by` px from the point where the drag grabbed.
 */
export type DragTarget = { to: Locator; position?: Point } | { by: Point };

/**
 * Drag an element: press, shift a pixel or two while gripping, carry the
 * pointer slower than a plain move with a wobble and sometimes a hesitation,
 * settle over the target, and release on the point aimed at. A drag within
 * about 6 degrees of horizontal or vertical takes the almost-straight path.
 */
export async function dragLikeAPerson(from: Locator, target: DragTarget, timeout?: number): Promise<void> {
  const page = from.page();
  await scrollIntoViewLikeAPerson(from, timeout);
  const grab = await aimLikeAPerson(from, timeout);
  await from.hover({ timeout, trial: true, position: grab });
  const start = await pointIn(from, timeout, grab);
  await moveMouseLikeAPerson(page, start.x, start.y, { targetWidth: start.width });
  await sleep(between(40, 150));
  await page.mouse.down();
  await tremble(page, start, between(120, 250));
  let end: { x: number; y: number; width: number };
  if ("by" in target) {
    // An offset drop needs pixel precision, so aim as at a target 10 px wide.
    end = { x: Math.round(start.x + target.by.x), y: Math.round(start.y + target.by.y), width: 10 };
  } else {
    const drop = await aimLikeAPerson(target.to, timeout, target.position);
    await target.to.hover({ timeout, trial: true, position: drop });
    end = await pointIn(target.to, timeout, drop);
  }
  const dx = Math.abs(end.x - start.x);
  const dy = Math.abs(end.y - start.y);
  const straight = Math.min(dx, dy) <= 0.1 * Math.max(dx, dy);
  await moveMouseLikeAPerson(page, end.x, end.y, { targetWidth: end.width, dragging: true, straight });
  await tremble(page, end, between(80, 200));
  await page.mouse.up();
}

/**
 * Wheel the page by about (dx, dy), in notches. Returns the distance it
 * actually moved, which differs from the request at the ends of the page and
 * because a notch is about 110 px.
 */
export async function wheelLikeAPerson(page: Page, dx: number, dy: number): Promise<{ x: number; y: number }> {
  const pos = () => page.evaluate(() => ({ x: scrollX, y: scrollY }));
  const start = await pos();
  await mouseAt(page);
  let moved = { x: 0, y: 0 };
  for (let round = 0; round < 400; round++) {
    const leftY = dy - moved.y;
    const leftX = dx - moved.x;
    if (Math.abs(leftY) < 60 && Math.abs(leftX) < 60) break;
    const stepY = Math.abs(leftY) < 60 ? 0 : Math.sign(leftY) * Math.min(Math.abs(leftY), Math.round(between(95, 125)));
    const stepX = Math.abs(leftX) < 60 ? 0 : Math.sign(leftX) * Math.min(Math.abs(leftX), Math.round(between(95, 125)));
    await page.mouse.wheel(stepX, stepY);
    await sleep(between(30, 80));
    if (round % 4 === 3) {
      await sleep(between(100, 180));
      const now = await pos();
      const next = { x: now.x - start.x, y: now.y - start.y };
      if (next.x === moved.x && next.y === moved.y) break; // end of the page
      moved = next;
    } else {
      moved = { x: moved.x + stepX, y: moved.y + stepY };
    }
  }
  await sleep(between(100, 180));
  const end = await pos();
  return { x: end.x - start.x, y: end.y - start.y };
}

// Characters typed with Shift held on a US keyboard.
const SHIFTED = /[A-Z~!@#$%^&*()_+{}|:"<>?]/;

/** Time between two keys: faster inside words, slower after spaces and punctuation, with an occasional pause. */
function keyGap(prev: string): number {
  let ms = between(45, 140);
  if (prev === " ") ms += between(30, 150);
  if (/[.,;:!?]/.test(prev)) ms += between(150, 400);
  if (prev === "\n") ms += between(300, 700);
  if (Math.random() < 0.03) ms += between(400, 1000);
  return ms;
}

/**
 * Type into the focused element key by key at a person's rhythm, holding
 * Shift for capitals and shifted symbols. Characters a US keyboard doesn't
 * have (accents, emoji) are inserted the way an input method commits them.
 */
export async function typeLikeAPerson(page: Page, text: string): Promise<void> {
  let prev = "";
  for (const ch of text) {
    if (prev) await sleep(keyGap(prev));
    prev = ch;
    if (ch === "\n") {
      await page.keyboard.press("Enter", { delay: holdMs() });
    } else if (/^[\x20-\x7e]$/.test(ch)) {
      const shift = SHIFTED.test(ch);
      if (shift) {
        await page.keyboard.down("Shift");
        await sleep(between(30, 80));
      }
      await page.keyboard.press(ch, { delay: holdMs() });
      if (shift) {
        await sleep(between(20, 60));
        await page.keyboard.up("Shift");
      }
    } else {
      await page.keyboard.insertText(ch);
    }
  }
}

/**
 * Paste `text` into the focused element without touching the OS clipboard
 * (on attach_cdp that's the user's). The page sees real Ctrl+V key events and
 * a paste event carrying the text; if the page doesn't handle the paste
 * itself (rich editors do), the text goes in as one input event. A page can
 * still tell it apart from a real paste: the paste event has isTrusted
 * false, and the input event's inputType is "insertText", not
 * "insertFromPaste". `field` is the element being typed into; the event goes
 * to whatever has focus in its document.
 *
 * On Windows the browser runs its own paste on the Ctrl+V keystroke, which
 * would insert the OS clipboard in front of `text` (verified live on Edge).
 * A capture listener on the window, added before the key goes down, cancels
 * that trusted paste before the page's later listeners see it.
 */
export async function pasteLikeAPerson(page: Page, field: Locator, text: string): Promise<void> {
  const blocker = "browser-mcp:block-native-paste";
  await field.evaluate((el, key) => {
    const win = el.ownerDocument.defaultView!;
    const block = (e: Event) => {
      if (!e.isTrusted) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    win.addEventListener("paste", block, true);
    Object.defineProperty(win, Symbol.for(key), { value: block, configurable: true });
    // If a step below throws, the user's own pastes still work after this.
    setTimeout(() => win.removeEventListener("paste", block, true), 10_000);
  }, blocker);
  await page.keyboard.down("ControlOrMeta");
  await sleep(between(40, 110));
  await page.keyboard.down("v");
  const unhandled = await field.evaluate((el, [t, key]) => {
    const win = el.ownerDocument.defaultView!;
    const sym = Symbol.for(key);
    const block = (win as unknown as Record<symbol, EventListener>)[sym];
    if (block) {
      win.removeEventListener("paste", block, true);
      delete (win as unknown as Record<symbol, unknown>)[sym];
    }
    const target = el.ownerDocument.activeElement ?? el;
    const data = new DataTransfer();
    data.setData("text/plain", t);
    return target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true, composed: true }));
  }, [text, blocker] as const);
  if (unhandled) await page.keyboard.insertText(text);
  await sleep(holdMs());
  await page.keyboard.up("v");
  await sleep(between(20, 70));
  await page.keyboard.up("ControlOrMeta");
}

/**
 * Press a key or combo ("Control+a") with the keys held a person's time: each
 * modifier goes down a moment before the next key, and they come up after it.
 */
export async function pressLikeAPerson(page: Page, key: string): Promise<void> {
  // "+" alone, or a trailing "+" as in "Control++", is the key itself.
  const parts = key.length > 1 ? key.split(/\+(?!$)/) : [key];
  const modifiers = parts.slice(0, -1);
  for (const m of modifiers) {
    await page.keyboard.down(m);
    await sleep(between(40, 110));
  }
  await page.keyboard.press(parts[parts.length - 1], { delay: holdMs() });
  for (const m of modifiers.reverse()) {
    await sleep(between(20, 70));
    await page.keyboard.up(m);
  }
}
