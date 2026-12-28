import type { Locator } from "playwright";
import { screenshotPng } from "./device-page.js";

/**
 * Screenshot an element with each edge rounded to the nearest CSS pixel, where
 * browsers paint it. locator.screenshot rounds outward, so a block at y=10.5
 * gains its neighbour's row. Full-page clips only for elements outside the
 * viewport, because Chromium fires a resize event for them.
 */
export async function captureElement(
  locator: Locator,
  opts: { padding?: number } = {},
): Promise<{ png: Buffer; rect: { x: number; y: number; width: number; height: number } }> {
  const padding = opts.padding ?? 0;
  await locator.scrollIntoViewIfNeeded({ timeout: 10000 });
  const box = await locator.boundingBox();
  if (!box) throw new Error(`${locator} has no layout box to capture.`);
  const page = locator.page();
  const view = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, scrollX, scrollY }));

  const left = Math.round(box.x) - padding;
  const top = Math.round(box.y) - padding;
  const right = Math.max(Math.round(box.x + box.width), Math.round(box.x) + 1) + padding;
  const bottom = Math.max(Math.round(box.y + box.height), Math.round(box.y) + 1) + padding;

  if (left >= 0 && top >= 0 && right <= view.width && bottom <= view.height) {
    const rect = { x: left, y: top, width: right - left, height: bottom - top };
    return { png: await screenshotPng(page, { clip: rect }), rect };
  }
  const x = Math.max(0, left + view.scrollX);
  const y = Math.max(0, top + view.scrollY);
  const clip = { x, y, width: right + view.scrollX - x, height: bottom + view.scrollY - y };
  const png = await screenshotPng(page, { fullPage: true, clip });
  return { png, rect: { ...clip, x: x - view.scrollX, y: y - view.scrollY } };
}
