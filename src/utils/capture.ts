import type { Page } from "playwright";
import { screenshotPng } from "./device-page.js";
import { locate } from "./frames.js";
import { settleElementForCapture, settlePageForCapture, formatSettleWarning } from "./settle-element.js";

// Every live capture goes through captureArea: the screenshot tool, compare,
// align_elements, design_audit and screenshot_block. Positions are CSS px
// from the page's top-left corner, so they don't depend on where the page
// is scrolled.

export type Padding = number | { top?: number; right?: number; bottom?: number; left?: number };

export interface Sides {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export function paddingSides(p: Padding | undefined): Sides {
  if (p === undefined) return { top: 0, right: 0, bottom: 0, left: 0 };
  if (typeof p === "number") return { top: p, right: p, bottom: p, left: p };
  return { top: p.top ?? 0, right: p.right ?? 0, bottom: p.bottom ?? 0, left: p.left ?? 0 };
}

export interface CaptureArea {
  selector?: string;
  padding?: Padding;
  start_x?: number;
  start_y?: number;
  end_x?: number;
  end_y?: number;
  full_page?: boolean;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Capture {
  png: Buffer;
  width: number;
  height: number;
  /** Page position of the image's top-left pixel, in CSS px from the page's top-left. */
  origin: { x: number; y: number };
  /** What was captured: "element", "clip", "full_page" or "viewport". */
  kind: "element" | "clip" | "full_page" | "viewport";
  /** With a selector: how many elements matched (the first was captured). */
  match_count?: number;
  /** With a selector: the selector used, when it was found inside an iframe. */
  frame_selector?: string;
  /** With a selector: the element's box without padding, in page px. */
  element_box?: Rect;
  /** Set when content was still animating or loading at the capture. */
  settle_warning?: string;
}

const hasClip = (a: CaptureArea) =>
  a.start_x !== undefined || a.start_y !== undefined || a.end_x !== undefined || a.end_y !== undefined;

/** Check that a capture area names one kind of area. Throws with the conflict. */
export function checkCaptureArea(a: CaptureArea): void {
  if (a.selector !== undefined && (hasClip(a) || a.full_page)) {
    throw new Error("selector can't be combined with start_x/start_y/end_x/end_y or full_page: pick an element or a page area.");
  }
  if (a.full_page && hasClip(a)) {
    throw new Error("full_page can't be combined with start_x/start_y/end_x/end_y: a clip already reaches below the window.");
  }
  if (a.padding !== undefined && a.selector === undefined) {
    throw new Error("padding applies only with selector.");
  }
}

/**
 * Capture an element (first match, plus padding), a page clip, the full page,
 * or the window. Waits for scroll-revealed content, animations and images
 * first. A full-page or clipped capture scrolls through the page and back;
 * an element capture scrolls only when the padded area isn't fully in the
 * window, and only as far as needed.
 */
export async function captureArea(page: Page, area: CaptureArea): Promise<Capture> {
  checkCaptureArea(area);
  if (area.selector !== undefined) return captureElementArea(page, area.selector, paddingSides(area.padding));

  if (area.full_page || hasClip(area)) {
    const settle = await settlePageForCapture(page, { scrollThrough: true });
    const settle_warning = settle.settled ? undefined : formatSettleWarning(settle, "The page");
    if (area.full_page) {
      const png = await screenshotPng(page, { fullPage: true });
      const size = pngSize(png);
      return { png, ...size, origin: { x: 0, y: 0 }, kind: "full_page", settle_warning };
    }
    const doc = await page.evaluate(() => ({
      width: document.documentElement.scrollWidth,
      height: document.documentElement.scrollHeight,
    }));
    const x = area.start_x ?? 0;
    const y = area.start_y ?? 0;
    const right = area.end_x ?? doc.width;
    const bottom = area.end_y ?? doc.height;
    if (right <= x || bottom <= y) {
      throw new Error(`The clip is empty: x ${x} to ${right}, y ${y} to ${bottom} (the page is ${doc.width}x${doc.height}).`);
    }
    const png = await screenshotPng(page, { fullPage: true, clip: { x, y, width: right - x, height: bottom - y } });
    return { png, ...pngSize(png), origin: { x, y }, kind: "clip", settle_warning };
  }

  const settle = await settlePageForCapture(page, { scrollThrough: false });
  const scroll = await page.evaluate(() => ({ x: scrollX, y: scrollY }));
  const png = await screenshotPng(page);
  return {
    png,
    ...pngSize(png),
    origin: scroll,
    kind: "viewport",
    settle_warning: settle.settled ? undefined : formatSettleWarning(settle, "The page"),
  };
}

async function captureElementArea(page: Page, selector: string, pad: Sides): Promise<Capture> {
  const found = await locate(page, selector);
  const all = found.locator;
  const el = all.first();
  await el.waitFor({ state: "visible", timeout: 10000 }).catch(async (e) => {
    const n = await all.count().catch(() => 0);
    throw new Error(
      n === 0
        ? `${selector} matches nothing on the page.`
        : `${selector} matches ${n} element${n === 1 ? "" : "s"}, but the first isn't visible (${(e as Error).message.split("\n")[0]}).`,
    );
  });
  const match_count = await all.count();
  const settle = await settleElementForCapture(el);
  const settle_warning = settle.settled ? undefined : formatSettleWarning(settle);

  const measure = async () => {
    const box = await el.boundingBox();
    if (!box) throw new Error(`${selector} has no layout box to capture.`);
    const view = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, scrollX, scrollY }));
    // Each edge rounded to the nearest CSS pixel, where browsers paint it.
    const left = Math.round(box.x) - pad.left;
    const top = Math.round(box.y) - pad.top;
    const right = Math.max(Math.round(box.x + box.width), Math.round(box.x) + 1) + pad.right;
    const bottom = Math.max(Math.round(box.y + box.height), Math.round(box.y) + 1) + pad.bottom;
    return { box, view, left, top, right, bottom };
  };

  let m = await measure();
  if (m.right <= m.left || m.bottom <= m.top) {
    throw new Error(
      `The padding leaves nothing of ${selector}: its box is ${Math.round(m.box.width)}x${Math.round(m.box.height)} and the padded area is ` +
        `${m.right - m.left}x${m.bottom - m.top}.`,
    );
  }
  const inView = (r: typeof m) => r.left >= 0 && r.top >= 0 && r.right <= r.view.width && r.bottom <= r.view.height;
  const fits = m.right - m.left <= m.view.width && m.bottom - m.top <= m.view.height;

  if (!inView(m) && fits) {
    // Scroll only as far as the padded area needs.
    const dx = m.left < 0 ? m.left : m.right > m.view.width ? m.right - m.view.width : 0;
    const dy = m.top < 0 ? m.top : m.bottom > m.view.height ? m.bottom - m.view.height : 0;
    await page.evaluate(
      ([x, y]) =>
        new Promise<void>((r) => {
          window.scrollBy({ left: x, top: y, behavior: "instant" as ScrollBehavior });
          requestAnimationFrame(() => requestAnimationFrame(() => r()));
        }),
      [dx, dy],
    );
    m = await measure();
  }

  const element_box = {
    x: m.box.x + m.view.scrollX,
    y: m.box.y + m.view.scrollY,
    width: m.box.width,
    height: m.box.height,
  };
  const common = {
    kind: "element" as const,
    match_count,
    element_box,
    settle_warning,
    ...(found.selector !== selector ? { frame_selector: found.selector } : {}),
  };

  if (inView(m)) {
    const clip = { x: m.left, y: m.top, width: m.right - m.left, height: m.bottom - m.top };
    const png = await screenshotPng(page, { clip });
    return { png, ...pngSize(png), origin: { x: m.left + m.view.scrollX, y: m.top + m.view.scrollY }, ...common };
  }
  // Larger than the window: a full-page clip, which in Chromium resizes the window for the capture.
  const x = Math.max(0, m.left + m.view.scrollX);
  const y = Math.max(0, m.top + m.view.scrollY);
  const clip = { x, y, width: m.right + m.view.scrollX - x, height: m.bottom + m.view.scrollY - y };
  const png = await screenshotPng(page, { fullPage: true, clip });
  return { png, ...pngSize(png), origin: { x, y }, ...common };
}

/** Width and height from a PNG's IHDR chunk. */
export function pngSize(png: Buffer): { width: number; height: number } {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}
