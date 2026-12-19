import path from "node:path";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import { cropPng } from "./png-crop.js";
import { flattenPair, describeTransparency } from "./flatten-alpha.js";
import { findDiffClusters, type ClusterAnnotation, type DiffCluster, type ElementHint } from "./diff-clusters.js";
import { saveFile, generateFilename } from "./file.js";
import { createPreviewBuffer } from "./resize.js";

// The pixel diff every comparing tool uses (compare, align_elements,
// design_audit, screenshot_block). Both images line up at their top-left
// corners. Where only one image has pixels (they differ in size), every
// pixel counts as mismatched, so a capture that misses part of the design
// never scores better for it.

export type CompareMode = "precise" | "design";

export const MODE_THRESHOLDS: Record<CompareMode, number> = { precise: 0.1, design: 0.3 };
export const DEFAULT_MODE: CompareMode = "design";
export const DEFAULT_MAX_DIFF_PERCENT = 5;
export const DEFAULT_CLUSTERS_TOP_N = 5;

export interface DiffSettings {
  mode?: CompareMode;
  threshold?: number;
  max_diff_percent?: number;
  background?: string;
  clusters_top_n?: number;
}

export interface ImageSize {
  width: number;
  height: number;
}

export interface ImageDiff {
  /** 1 - mismatched / total, 0 to 1. */
  score: number;
  diff_percent: number;
  mismatched_pixels: number;
  /** Pixels in either image (the union of the two, lined up at the top-left). */
  total_pixels: number;
  match: boolean;
  max_diff_percent: number;
  mode: CompareMode;
  threshold: number;
  actual_size: ImageSize;
  expected_size: ImageSize;
  /** Set when the sizes differ: what counted as mismatched because of it. */
  size_difference?: string;
  /** Which image had translucent pixels and what they were compared over. */
  transparency: string[];
  /** Diff image the size of both images together; red marks mismatched pixels. */
  diff: PNG;
  /** Where the diff image's top-left is, in actual's px; (0,0) unless expected was offset up or left. */
  diff_origin: { x: number; y: number };
  /** Largest areas of mismatched pixels, in image pixels. */
  clusters: DiffCluster[];
}

const round = (n: number, digits: number) => Math.round(n * 10 ** digits) / 10 ** digits;

/**
 * Diff two images lined up at their top-left corners, or with expected's
 * top-left at `offset` (px in actual's image) when the caller aligned them
 * some other way. Both are changed in place where translucent (see
 * flattenPair) and must already be masked.
 */
export function diffImages(
  actual: PNG,
  expected: PNG,
  settings: DiffSettings = {},
  offset: { x: number; y: number } = { x: 0, y: 0 },
): ImageDiff {
  const mode = settings.mode ?? DEFAULT_MODE;
  const threshold = settings.threshold ?? MODE_THRESHOLDS[mode];
  const maxDiffPercent = settings.max_diff_percent ?? DEFAULT_MAX_DIFF_PERCENT;
  const ox = Math.round(offset.x);
  const oy = Math.round(offset.y);

  // The overlap, in actual's px.
  const x0 = Math.max(0, ox);
  const y0 = Math.max(0, oy);
  const w = Math.max(0, Math.min(actual.width, ox + expected.width) - x0);
  const h = Math.max(0, Math.min(actual.height, oy + expected.height) - y0);
  const sameRect = ox === 0 && oy === 0 && actual.width === expected.width && actual.height === expected.height;

  let transparency: string[] = [];
  const overlap = new PNG({ width: w, height: h });
  let overlapMismatch = 0;
  if (w > 0 && h > 0) {
    const a = sameRect ? actual : cropPng(actual, x0, y0, w, h);
    const e = sameRect ? expected : cropPng(expected, x0 - ox, y0 - oy, w, h);
    transparency = describeTransparency(flattenPair(a, e, settings.background), "actual", "expected").map((l) =>
      l.replace(/^\s*Transparency:\s*/, ""),
    );
    overlapMismatch = pixelmatch(e.data, a.data, overlap.data, w, h, { threshold });
  }

  // The diff image covers both images; its top-left is at (minX, minY) in actual's px.
  const minX = Math.min(0, ox);
  const minY = Math.min(0, oy);
  const W = Math.max(actual.width, ox + expected.width) - minX;
  const H = Math.max(actual.height, oy + expected.height) - minY;
  const diff = sameRect ? overlap : new PNG({ width: W, height: H, fill: true });
  if (!sameRect) {
    diff.data.fill(0);
    for (let y = 0; y < h; y++) {
      overlap.data.copy(diff.data, ((y + y0 - minY) * W + (x0 - minX)) << 2, (y * w) << 2, ((y + 1) * w) << 2);
    }
    // Pixels only one image has.
    for (let cy = 0; cy < H; cy++) {
      const y = cy + minY;
      for (let cx = 0; cx < W; cx++) {
        const x = cx + minX;
        const inActual = x >= 0 && y >= 0 && x < actual.width && y < actual.height;
        const inExpected = x >= ox && y >= oy && x < ox + expected.width && y < oy + expected.height;
        if (inActual === inExpected) continue;
        const i = (cy * W + cx) << 2;
        diff.data[i] = 255;
        diff.data[i + 1] = 0;
        diff.data[i + 2] = 0;
        diff.data[i + 3] = 255;
      }
    }
  }

  const union = actual.width * actual.height + expected.width * expected.height - w * h;
  const onlyOne = union - w * h;
  const mismatched = overlapMismatch + onlyOne;
  const diffPercent = union === 0 ? 0 : (mismatched / union) * 100;

  return {
    score: union === 0 ? 1 : round(1 - mismatched / union, 4),
    diff_percent: round(diffPercent, 2),
    mismatched_pixels: mismatched,
    total_pixels: union,
    match: diffPercent <= maxDiffPercent,
    max_diff_percent: maxDiffPercent,
    mode,
    threshold,
    actual_size: { width: actual.width, height: actual.height },
    expected_size: { width: expected.width, height: expected.height },
    ...(onlyOne === 0
      ? {}
      : {
          size_difference:
            `actual is ${actual.width}x${actual.height} and expected is ${expected.width}x${expected.height}` +
            (ox || oy ? ` placed at x=${ox} y=${oy} on it` : "") +
            `; the ${onlyOne} px only one of them has count as mismatched`,
        }),
    transparency,
    diff,
    diff_origin: { x: minX, y: minY },
    clusters: findDiffClusters(diff, { topN: settings.clusters_top_n ?? DEFAULT_CLUSTERS_TOP_N }),
  };
}

/** The fields every diff result has, in this order. */
export function diffResultFields(d: ImageDiff) {
  return {
    match: d.match,
    score: d.score,
    diff_percent: d.diff_percent,
    mismatched_pixels: d.mismatched_pixels,
    total_pixels: d.total_pixels,
    max_diff_percent: d.max_diff_percent,
    mode: d.mode,
    threshold: d.threshold,
    ...(d.size_difference ? { size_difference: d.size_difference } : {}),
    ...(d.transparency.length > 0 ? { transparency: d.transparency } : {}),
  };
}

/** "Diff 3.21% (1234 of 38400 px), match" — the one-line summary for result_path. */
export function diffSummaryLine(d: ImageDiff): string {
  return `Diff ${d.diff_percent}% (${d.mismatched_pixels} of ${d.total_pixels} px), ${d.match ? "match" : "no match"}.`;
}

/** One element of an annotateClusters list as a short selector, e.g. "header.site-header > p". */
export function elementLabel(h: ElementHint): string {
  const self = `${h.tag}${h.id ? `#${h.id}` : ""}${h.classes.length > 0 ? "." + h.classes.slice(0, 3).join(".") : ""}`;
  if (!h.id && h.classes.length === 0 && h.nearestNamedAncestor) {
    const a = h.nearestNamedAncestor;
    return `${a.tag}${a.id ? `#${a.id}` : ""}${a.classes.length > 0 ? "." + a.classes.slice(0, 3).join(".") : ""} > ${h.tag}`;
  }
  return self;
}

/** The elements an annotation names, most specific first, as labels. */
export function annotationElements(a: ClusterAnnotation | undefined, max = 4): string[] {
  if (!a) return [];
  const list = a.intersecting.length > 0 ? a.intersecting : a.centerStack.length > 0 ? a.centerStack : a.containerHint ? [a.containerHint] : [];
  return list.slice(0, max).map(elementLabel);
}

/**
 * The diff areas as result entries, with the elements under each area on
 * each live side when annotations are given (indexed like clusters).
 */
export function diffAreas(
  clusters: DiffCluster[],
  annotations: { actual?: ClusterAnnotation[]; expected?: ClusterAnnotation[] } = {},
  summaryOnly = false,
) {
  return clusters.map((c, i) => {
    const area: Record<string, unknown> = { x: c.x, y: c.y, width: c.width, height: c.height, pixels: c.pixels };
    if (!summaryOnly) {
      const actual = annotationElements(annotations.actual?.[i]);
      const expected = annotationElements(annotations.expected?.[i]);
      if (actual.length > 0) area.actual_elements = actual;
      if (expected.length > 0) area.expected_elements = expected;
    }
    return area;
  });
}

/** Save the diff image, plus a small preview unless summary_only. */
export async function saveDiffImage(
  d: ImageDiff,
  outputDir: string,
  opts: { prefix?: string; summaryOnly?: boolean } = {},
): Promise<{ diff_image: string; diff_preview?: string }> {
  const prefix = opts.prefix ?? "diff";
  const buf = PNG.sync.write(d.diff);
  const diff_image = await saveFile(path.join(outputDir, generateFilename({ prefix, extension: "png" })), buf);
  if (opts.summaryOnly) return { diff_image };
  const diff_preview = await saveFile(
    path.join(outputDir, generateFilename({ prefix: `${prefix}-preview`, extension: "png" })),
    createPreviewBuffer(buf),
  );
  return { diff_image, diff_preview };
}
