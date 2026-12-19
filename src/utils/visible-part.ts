import type { Locator } from "playwright";
import type { Point } from "./human.js";

/** A rect from the element's padding-box top-left, the origin of Playwright's `position`. */
interface PartRect extends Point {
  width: number;
  height: number;
}

/**
 * The part of the element that no ancestor clips and the viewport shows,
 * measured by an IntersectionObserver. An element entirely out of view is
 * first scrolled to the middle of the viewport, as Playwright would scroll
 * it before acting. Null when nothing but the viewport cuts it, or when the
 * browser doesn't report it within 1 s.
 */
async function visiblePart(locator: Locator): Promise<PartRect | null> {
  return locator.evaluate(async (el) => {
    const measure = () => new Promise<IntersectionObserverEntry | null>((resolve) => {
      const timer = setTimeout(() => {
        io.disconnect();
        resolve(null);
      }, 1000);
      const io = new IntersectionObserver(([e]) => {
        clearTimeout(timer);
        io.disconnect();
        resolve(e);
      });
      io.observe(el);
    });
    let e = await measure();
    if (e && !e.isIntersecting) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      e = await measure();
    }
    if (!e?.isIntersecting || !e.rootBounds) return null;
    const box = e.boundingClientRect;
    const part = e.intersectionRect;
    const root = e.rootBounds;
    if (part.width < 1 || part.height < 1) return null;
    const near = (a: number, b: number) => Math.abs(a - b) < 0.5;
    if (
      near(part.left, Math.max(box.left, root.left)) && near(part.top, Math.max(box.top, root.top)) &&
      near(part.right, Math.min(box.right, root.right)) && near(part.bottom, Math.min(box.bottom, root.bottom))
    ) return null;
    const cs = getComputedStyle(el);
    return {
      x: part.left - box.left - parseFloat(cs.borderLeftWidth),
      y: part.top - box.top - parseFloat(cs.borderTopWidth),
      width: part.width,
      height: part.height,
    };
  });
}

/**
 * A `position` inside the part of the element an ancestor's overflow, contain
 * or clip-path leaves visible, at `fraction()` of its width and height
 * (default its middle). Playwright aims at the middle of Chromium's content
 * quads, which an overflow: clip or contain: paint ancestor doesn't cut, so it
 * can aim at a point another element covers. Undefined when no ancestor clips
 * the element, which leaves the point to Playwright as before.
 */
export async function aimInVisiblePart(
  locator: Locator,
  timeout: number | undefined,
  fraction: () => number = () => 0.5,
): Promise<Point | undefined> {
  await locator.waitFor({ state: "attached", timeout });
  const part = await visiblePart(locator).catch(() => null);
  if (!part) return undefined;
  return { x: part.x + part.width * fraction(), y: part.y + part.height * fraction() };
}

/** The page point at `position` from the element's padding-box top-left, as Playwright measures `position`. */
export async function pointAtPosition(locator: Locator, position: Point, timeout?: number): Promise<Point & { width: number }> {
  const box = await locator.boundingBox({ timeout });
  if (!box) throw new Error("the element has no box on the page (hidden or detached).");
  const border = await locator.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { left: parseFloat(cs.borderLeftWidth), top: parseFloat(cs.borderTopWidth) };
  });
  return { x: box.x + border.left + position.x, y: box.y + border.top + position.y, width: box.width };
}
