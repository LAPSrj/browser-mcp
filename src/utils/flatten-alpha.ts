import { PNG } from "pngjs";

export const BACKGROUND_PATTERN = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;
export const BACKGROUND_DESC =
  'Hex color put behind translucent pixels of both images, e.g. "#000". Default: a translucent pixel is compared over the other image\'s pixel, so it always matches when fully transparent';

export interface TranslucentStats {
  pixels: number;
  minAlpha: number;
  maxAlpha: number;
}

export interface FlattenReport {
  a: TranslucentStats;
  b: TranslucentStats;
  /** Pixels translucent in both images, which had no opaque pixel to sit on. */
  both: number;
  /** Normalised "#rrggbb" when the caller chose a backdrop. */
  background?: string;
}

function parseBackground(hex: string): [number, number, number] {
  const m = BACKGROUND_PATTERN.exec(hex);
  if (!m) throw new Error(`background must be a hex color like "#000" or "#1a2b3c", got "${hex}"`);
  const digits = m[1].length === 3 ? m[1].replace(/./g, "$&$&") : m[1];
  const n = parseInt(digits, 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}

/**
 * Make two same-size images opaque in place. pixelmatch blends any translucent
 * pixel over white, so a transparent design export never matches a dark page.
 * With no `background`, a translucent pixel is composited over the other
 * image's pixel, and over white where both are translucent.
 */
export function flattenPair(a: PNG, b: PNG, background?: string): FlattenReport {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`flattenPair needs images of one size, got ${a.width}x${a.height} and ${b.width}x${b.height}`);
  }
  const bg = background === undefined ? undefined : parseBackground(background);
  const report: FlattenReport = {
    a: { pixels: 0, minAlpha: 255, maxAlpha: 0 },
    b: { pixels: 0, minAlpha: 255, maxAlpha: 0 },
    both: 0,
    ...(bg ? { background: "#" + bg.map((c) => c.toString(16).padStart(2, "0")).join("") } : {}),
  };
  const white = [255, 255, 255];
  const count = (s: TranslucentStats, alpha: number) => {
    s.pixels++;
    if (alpha < s.minAlpha) s.minAlpha = alpha;
    if (alpha > s.maxAlpha) s.maxAlpha = alpha;
  };
  const over = (img: Buffer, i: number, alpha: number, back: ArrayLike<number>, backOff: number) => {
    const t = alpha / 255;
    for (let c = 0; c < 3; c++) img[i + c] = Math.round(img[i + c] * t + back[backOff + c] * (1 - t));
    img[i + 3] = 255;
  };

  const da = a.data;
  const db = b.data;
  for (let i = 0; i < da.length; i += 4) {
    const alphaA = da[i + 3];
    const alphaB = db[i + 3];
    if (alphaA === 255 && alphaB === 255) continue;
    if (alphaA < 255) count(report.a, alphaA);
    if (alphaB < 255) count(report.b, alphaB);
    if (alphaA < 255 && alphaB < 255) report.both++;

    if (bg || (alphaA < 255 && alphaB < 255)) {
      const back = bg ?? white;
      if (alphaA < 255) over(da, i, alphaA, back, 0);
      if (alphaB < 255) over(db, i, alphaB, back, 0);
    } else if (alphaA < 255) {
      over(da, i, alphaA, db, i);
    } else {
      over(db, i, alphaB, da, i);
    }
  }
  return report;
}

/** Result lines saying which image had translucent pixels and what they were compared over. */
export function describeTransparency(report: FlattenReport, nameA: string, nameB: string): string[] {
  const lines: string[] = [];
  const side = (s: TranslucentStats, name: string, other: string) => {
    if (s.pixels === 0) return;
    const range = s.minAlpha === s.maxAlpha ? `alpha ${s.minAlpha}` : `alpha ${s.minAlpha}-${s.maxAlpha}`;
    const backdrop = report.background ?? `${other}'s pixels`;
    lines.push(`  Transparency: ${name} had ${s.pixels} translucent pixels (${range}), compared over ${backdrop}`);
  };
  side(report.a, nameA, nameB);
  side(report.b, nameB, nameA);
  if (!report.background && report.both > 0) {
    lines.push(`  Transparency: ${report.both} pixels were translucent in both images, compared over white`);
  }
  return lines;
}
