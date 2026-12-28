import type { CDPSession, Page, PageScreenshotOptions } from "playwright";
import { PNG } from "pngjs";

// attach_cdp tabs keep the device's own window, screen and pixel ratio.
// viewport overrides only their page size: Playwright's setViewportSize also
// fakes the screen size and sets the pixel ratio to 1 (verified live on Edge).

const devicePages = new WeakSet<Page>();
const sizeSessions = new WeakMap<Page, CDPSession>();

/** Mark a tab as an attach_cdp tab, so its screenshots are scaled to CSS px. */
export function markDevicePage(page: Page): void {
  devicePages.add(page);
}

/** Emulate a page size on an attach_cdp tab. */
export async function overridePageSize(page: Page, size: { width: number; height: number }): Promise<void> {
  let cdp = sizeSessions.get(page);
  if (!cdp) {
    // Kept attached: the override lasts only as long as its CDP session.
    cdp = await page.context().newCDPSession(page);
    sizeSessions.set(page, cdp);
  }
  // 0 keeps the device's pixel ratio.
  await cdp.send("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: 0, mobile: false });
}

/** Give an attach_cdp tab its window's own size back. */
export async function clearPageSize(page: Page): Promise<void> {
  const cdp = sizeSessions.get(page);
  if (!cdp) return;
  sizeSessions.delete(page);
  try {
    await cdp.send("Emulation.clearDeviceMetricsOverride");
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/**
 * page.screenshot as a PNG with one pixel per CSS px, also on an attach_cdp
 * tab of a scaled display. Playwright's scale "css" comes out up to 3 px
 * short there (verified live at 150%), so the full-resolution image is scaled down.
 */
export async function screenshotPng(page: Page, opts: Pick<PageScreenshotOptions, "clip" | "fullPage"> = {}): Promise<Buffer> {
  const png = await page.screenshot({ type: "png", ...opts });
  if (!devicePages.has(page)) return png;
  const ratio = await page.evaluate(() => devicePixelRatio);
  if (ratio === 1) return png;
  const width = opts.clip ? Math.round(opts.clip.width) : Math.round(png.readUInt32BE(16) / ratio);
  const height = opts.clip ? Math.round(opts.clip.height) : Math.round(png.readUInt32BE(20) / ratio);
  return resizePng(png, width, height);
}

/** For each output pixel, the input pixels it covers and how much of each. */
function coverage(from: number, to: number): Array<Array<[index: number, weight: number]>> {
  const step = from / to;
  return Array.from({ length: to }, (_, i) => {
    const start = i * step;
    const end = Math.min(from, start + step);
    const parts: Array<[number, number]> = [];
    for (let p = Math.floor(start); p < end; p++) {
      const weight = (Math.min(end, p + 1) - Math.max(start, p)) / (end - start);
      if (weight > 1e-6) parts.push([p, weight]);
    }
    return parts;
  });
}

/** Scale a PNG to an exact size, averaging the pixels each output pixel covers. */
export function resizePng(buffer: Buffer, width: number, height: number): Buffer {
  const src = PNG.sync.read(buffer);
  if (src.width === width && src.height === height) return buffer;
  const dst = new PNG({ width, height });
  const cols = coverage(src.width, width);
  const rows = coverage(src.height, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (const [sy, wy] of rows[y]) {
        for (const [sx, wx] of cols[x]) {
          const i = (sy * src.width + sx) * 4;
          const w = wx * wy;
          r += src.data[i] * w;
          g += src.data[i + 1] * w;
          b += src.data[i + 2] * w;
          a += src.data[i + 3] * w;
        }
      }
      const o = (y * width + x) * 4;
      dst.data[o] = Math.round(r);
      dst.data[o + 1] = Math.round(g);
      dst.data[o + 2] = Math.round(b);
      dst.data[o + 3] = Math.round(a);
    }
  }
  return PNG.sync.write(dst);
}
