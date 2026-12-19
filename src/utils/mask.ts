import { PNG } from "pngjs";
import type { Page } from "playwright";
import { resolveLocator } from "./locator.js";

export interface IgnoreElement {
  selector: string;
  mode: "invisible" | "position-only";
}

/** A masked area. collectPageMasks returns page px; image regions are image px. */
export interface MaskRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  mode: "invisible" | "position-only";
  reason?: string;
}

export interface MaskOptions {
  ignore_images?: boolean;
  ignore_backgrounds?: boolean;
  ignore_all_images?: boolean;
  ignore_text?: boolean;
  ignore_elements?: IgnoreElement[];
}

export function hasPageMasks(o: MaskOptions): boolean {
  return !!(o.ignore_images || o.ignore_backgrounds || o.ignore_all_images || o.ignore_text || o.ignore_elements?.length);
}

/**
 * The areas a live page's mask options cover, in CSS px from the page's
 * top-left (so they don't depend on the scroll position). ignore_elements
 * take any selector syntax, iframes included; every match is masked.
 */
export async function collectPageMasks(page: Page, options: MaskOptions): Promise<MaskRegion[]> {
  const ignoreImages = options.ignore_images || options.ignore_all_images;
  const needBackgrounds = options.ignore_backgrounds || options.ignore_all_images;
  const ignoreText = !!options.ignore_text;
  const ignoreElements = options.ignore_elements ?? [];
  if (!ignoreImages && !needBackgrounds && !ignoreText && ignoreElements.length === 0) return [];

  const scroll = await page.evaluate(() => ({ x: scrollX, y: scrollY }));
  const regions: MaskRegion[] = [];
  for (const ig of ignoreElements) {
    for (const el of await resolveLocator(page, ig.selector).all()) {
      const box = await el.boundingBox().catch(() => null);
      if (box && box.width > 0 && box.height > 0) {
        regions.push({ x: box.x + scroll.x, y: box.y + scroll.y, width: box.width, height: box.height, mode: ig.mode, reason: ig.selector });
      }
    }
  }

  const result: {
    images: Array<{ x: number; y: number; width: number; height: number }>;
    backgrounds: Array<{ x: number; y: number; width: number; height: number }>;
    texts: Array<{ x: number; y: number; width: number; height: number }>;
  } = await page.evaluate(
    (args: { findImages: boolean; findBackgrounds: boolean; findText: boolean }) => {
      const sx = window.scrollX;
      const sy = window.scrollY;
      const box = (r: DOMRect) => ({ x: r.x + sx, y: r.y + sy, width: r.width, height: r.height });
      const images: Array<{ x: number; y: number; width: number; height: number }> = [];
      if (args.findImages) {
        document.querySelectorAll("img").forEach((el: Element) => {
          const rect = el.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) images.push(box(rect));
        });
      }

      const backgrounds: Array<{ x: number; y: number; width: number; height: number }> = [];
      if (args.findBackgrounds) {
        document.querySelectorAll("*").forEach((el: Element) => {
          const style = getComputedStyle(el);
          if (style.backgroundImage && style.backgroundImage !== "none") {
            const rect = el.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) backgrounds.push(box(rect));
          }
        });
      }

      // Walk text nodes, build a Range over each, and collect the per-line
      // client rects. This gives us tight text-line bboxes rather than the
      // loose bbox of the parent element (which would also mask padding/
      // adjacent siblings). Empty rects and hidden-text nodes are skipped.
      const texts: Array<{ x: number; y: number; width: number; height: number }> = [];
      if (args.findText) {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node: Node | null;
        while ((node = walker.nextNode())) {
          const text = (node.textContent ?? "").trim();
          if (!text) continue;
          const parent = (node as Text).parentElement;
          if (!parent) continue;
          const style = getComputedStyle(parent);
          if (style.display === "none" || style.visibility === "hidden") continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          const rects = range.getClientRects();
          for (let i = 0; i < rects.length; i++) {
            const r = rects[i];
            if (r.width > 0 && r.height > 0) texts.push(box(r));
          }
        }
      }

      return { images, backgrounds, texts };
    },
    { findImages: !!ignoreImages, findBackgrounds: !!needBackgrounds, findText: ignoreText },
  );

  for (const b of result.images) regions.push({ ...b, mode: "position-only", reason: "ignore_images" });
  for (const b of result.backgrounds) regions.push({ ...b, mode: "position-only", reason: "ignore_backgrounds" });
  // Text masks use position-only so the presence and location of a text run
  // is still verified — only glyph-interior pixels are hidden. A layout
  // regression that moves or resizes the text will still surface.
  for (const b of result.texts) regions.push({ ...b, mode: "position-only", reason: "ignore_text" });
  return regions;
}

/** Page-px regions moved into an image whose top-left pixel is at `origin` on the page. */
export function regionsInImage(regions: MaskRegion[], origin: { x: number; y: number }): MaskRegion[] {
  return regions.map((r) => ({ ...r, x: r.x - origin.x, y: r.y - origin.y }));
}

export interface CoverageBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

// Returns percentage (0-100, 1 decimal) of `bounds` covered by the union of
// `regions`. Overlapping regions are deduplicated via a coverage bitmap, so a
// child mask + parent mask of the same area do not double-count. Regions are
// intersected with `bounds` before being counted — masks that extend outside
// the comparison area only contribute their inside-bounds portion.
export function computeMaskCoverage(
  regions: MaskRegion[],
  bounds: CoverageBounds,
): number {
  const w = Math.max(0, Math.floor(bounds.width));
  const h = Math.max(0, Math.floor(bounds.height));
  if (w === 0 || h === 0 || regions.length === 0) return 0;

  const bitmap = new Uint8Array(w * h);
  const bx0 = bounds.x;
  const by0 = bounds.y;
  const bx1 = bounds.x + bounds.width;
  const by1 = bounds.y + bounds.height;

  for (const region of regions) {
    const rx0 = Math.max(bx0, region.x);
    const ry0 = Math.max(by0, region.y);
    const rx1 = Math.min(bx1, region.x + region.width);
    const ry1 = Math.min(by1, region.y + region.height);
    if (rx1 <= rx0 || ry1 <= ry0) continue;

    const x0 = Math.floor(rx0 - bx0);
    const y0 = Math.floor(ry0 - by0);
    const x1 = Math.min(w, Math.ceil(rx1 - bx0));
    const y1 = Math.min(h, Math.ceil(ry1 - by0));

    for (let y = y0; y < y1; y++) {
      const rowOff = y * w;
      for (let x = x0; x < x1; x++) {
        bitmap[rowOff + x] = 1;
      }
    }
  }

  let covered = 0;
  for (let i = 0; i < bitmap.length; i++) {
    if (bitmap[i]) covered++;
  }
  return Math.round((covered / (w * h)) * 1000) / 10;
}

export function applyMask(
  png: PNG,
  regions: MaskRegion[],
  offsetX = 0,
  offsetY = 0,
): void {
  for (const region of regions) {
    const rx = region.x - offsetX;
    const ry = region.y - offsetY;
    const x0 = Math.max(0, Math.floor(rx));
    const y0 = Math.max(0, Math.floor(ry));
    const x1 = Math.min(png.width, Math.ceil(rx + region.width));
    const y1 = Math.min(png.height, Math.ceil(ry + region.height));

    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const idx = (y * png.width + x) << 2;
        if (region.mode === "invisible") {
          png.data[idx] = 0;
          png.data[idx + 1] = 0;
          png.data[idx + 2] = 0;
          png.data[idx + 3] = 0;
        } else {
          png.data[idx] = 128;
          png.data[idx + 1] = 128;
          png.data[idx + 2] = 128;
          png.data[idx + 3] = 255;
        }
      }
    }
  }
}
