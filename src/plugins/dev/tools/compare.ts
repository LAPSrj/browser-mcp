import type { Page } from "playwright";
import { cropPng } from "../../../utils/png-crop.js";
import { applyMask, computeMaskCoverage, type MaskRegion } from "../../../utils/mask.js";
import { annotateClusters } from "../../../utils/cluster-dom-hints.js";
import type { ClusterAnnotation } from "../../../utils/diff-clusters.js";
import {
  diffImages,
  diffResultFields,
  diffAreas,
  saveDiffImage,
  diffSummaryLine,
  type DiffSettings,
} from "../../../utils/diff.js";
import { loadSides, finishSides, isLiveSide, type CompareSide, type LoadedSide, type SideName } from "../../../utils/compare-side.js";
import { firstMatch } from "./first-match.js";
import { json, withNotes, type ToolResult } from "../../../utils/result.js";

export interface CompareSideParams extends CompareSide {
  /** Image sides only: treat the image as a capture of the whole page and cut the area the other (live) side captured. */
  crop_to_other_side?: boolean;
}

type Rect = { x: number; y: number; width: number; height: number };

export interface AnchorParams {
  actual_selector?: string;
  actual_rect?: Rect;
  expected_selector?: string;
  expected_rect?: Rect;
  mode?: "top-left" | "center";
}

export interface CompareParams extends DiffSettings {
  actual?: CompareSideParams;
  expected?: CompareSideParams;
  align?: "top-left" | "center";
  anchor?: AnchorParams;
  ignore_regions?: Array<Rect & { mode?: "invisible" | "position-only"; reason?: string }>;
  summary_only?: boolean;
  output_dir?: string;
  profile?: "walker";
}

/** An anchor offset larger than this usually means the two anchors aren't the same element. */
const ANCHOR_WARNING_PX = 100;

export async function compareTool(rawParams: CompareParams): Promise<ToolResult> {
  const params: CompareParams = rawParams.profile === "walker" ? { summary_only: true, clusters_top_n: 3, ...rawParams } : rawParams;
  const { output_dir = ".browser", summary_only = false, align, anchor } = params;
  if (align && anchor) throw new Error("align and anchor both line the images up: pass one of them.");

  // crop_to_other_side is compare's own: take it off before loading the sides.
  const split = (s: CompareSideParams | undefined, name: SideName) => {
    if (!s) return { side: s, crop: false };
    const { crop_to_other_side, ...side } = s;
    if (crop_to_other_side && side.image === undefined) {
      throw new Error(`${name}.crop_to_other_side applies to an image side; ${name} is a live page.`);
    }
    return { side: side as CompareSide, crop: !!crop_to_other_side };
  };
  const a = split(params.actual, "actual");
  const e = split(params.expected, "expected");
  if (a.crop && e.crop) throw new Error("crop_to_other_side can be set on one side only: the other side has to be a live page.");
  for (const [crop, other, name] of [[a.crop, e.side, "expected"], [e.crop, a.side, "actual"]] as const) {
    if (crop && other && !isLiveSide(other)) {
      throw new Error(`crop_to_other_side needs ${name} to be a live page, whose captured area is cut from the image.`);
    }
  }

  const sides = await loadSides(a.side, e.side, { tool: "compare", output_dir });
  const [actual, expected] = sides;
  const notes: string[] = sides.flatMap((s) => s.notes);
  let result: ToolResult | undefined;
  try {
    if (a.crop) cropToOther(actual, expected);
    if (e.crop) cropToOther(expected, actual);

    const offset = align === "center"
      ? { x: Math.round((actual.png.width - expected.png.width) / 2), y: Math.round((actual.png.height - expected.png.height) / 2) }
      : anchor
        ? await anchorOffset(anchor, actual, expected, notes)
        : { x: 0, y: 0 };

    // Every mask applies to both images, at the same spot once they're lined up.
    const shift = (rs: MaskRegion[], dx: number, dy: number) => rs.map((r) => ({ ...r, x: r.x + dx, y: r.y + dy }));
    const regions: MaskRegion[] = (params.ignore_regions ?? []).map((r) => ({ ...r, mode: r.mode ?? "invisible" }));
    const onActual = [...actual.masks, ...shift(expected.masks, offset.x, offset.y), ...regions];
    const coverage = onActual.length > 0
      ? computeMaskCoverage(onActual, { x: 0, y: 0, width: actual.png.width, height: actual.png.height })
      : 0;
    if (onActual.length > 0) {
      applyMask(actual.png, onActual);
      applyMask(expected.png, shift(onActual, -offset.x, -offset.y));
    }

    const d = diffImages(actual.png, expected.png, params, offset);
    // Diff areas are in the diff image's px; place that image on each live page.
    const annotations: { actual?: ClusterAnnotation[]; expected?: ClusterAnnotation[] } = {};
    if (!summary_only && d.clusters.length > 0) {
      for (const [side, dx, dy] of [
        [actual, d.diff_origin.x, d.diff_origin.y],
        [expected, d.diff_origin.x - offset.x, d.diff_origin.y - offset.y],
      ] as const) {
        if (!side.page || !side.origin) continue;
        annotations[side.name] = await annotateClusters(side.page, d.clusters, {
          originX: side.origin.x + dx,
          originY: side.origin.y + dy,
        }).catch(() => []);
      }
    }
    const saved = await saveDiffImage(d, output_dir, { prefix: "compare-diff", summaryOnly: summary_only });

    if (coverage > 60 && hasIgnoreAllAndText(params)) {
      notes.push(
        `The masks cover ${coverage.toFixed(1)}% of actual with ignore_all_images and ignore_text, so the score measures little more than layout. Run it again without masks and report both scores.`,
      );
    } else if (coverage > 50) {
      notes.push(`The masks cover ${coverage.toFixed(1)}% of actual, so check that the score still measures enough of the image before you rely on it.`);
    }

    const body: Record<string, unknown> = {
      ...diffResultFields(d),
      actual: actual.info,
      expected: expected.info,
      ...(offset.x || offset.y ? { expected_offset: offset } : {}),
      ...(d.diff_origin.x || d.diff_origin.y ? { diff_origin: d.diff_origin } : {}),
      ...(onActual.length > 0
        ? {
            mask: {
              regions: onActual.length,
              coverage_percent: coverage,
              ...(summary_only ? {} : { noted: onActual.filter((r) => r.reason).slice(0, 20).map((r) => ({ mode: r.mode, x: Math.floor(r.x), y: Math.floor(r.y), width: Math.ceil(r.width), height: Math.ceil(r.height), reason: r.reason })) }),
            },
          }
        : {}),
      ...saved,
      diff_areas: diffAreas(d.clusters, annotations, summary_only),
    };
    result = { ...json(body), _summary: diffSummaryLine(d) };
  } finally {
    notes.push(...(await finishSides(sides, result !== undefined)));
  }
  return withNotes(result!, notes);
}

function hasIgnoreAllAndText(p: CompareParams): boolean {
  return [p.actual, p.expected].some((s) => s && s.ignore_all_images && s.ignore_text);
}

/** Cut from an image side the page area the other (live) side captured. */
function cropToOther(image: LoadedSide, live: LoadedSide): void {
  const o = live.origin!;
  const x = Math.round(o.x);
  const y = Math.round(o.y);
  const w = Math.min(live.png.width, image.png.width - x);
  const h = Math.min(live.png.height, image.png.height - y);
  if (w <= 0 || h <= 0) {
    throw new Error(
      `${image.name}.crop_to_other_side: ${live.name} captured the page area at x=${x} y=${y} (${live.png.width}x${live.png.height}), ` +
        `which is outside the ${image.png.width}x${image.png.height} image.`,
    );
  }
  image.png = cropPng(image.png, x, y, w, h);
  image.info = { ...image.info, crop: { x, y, width: w, height: h } };
}

/** Where expected goes on actual so the two anchors line up. */
async function anchorOffset(
  anchor: AnchorParams,
  actual: LoadedSide,
  expected: LoadedSide,
  notes: string[],
): Promise<{ x: number; y: number }> {
  const point = async (side: LoadedSide, selector: string | undefined, rect: Rect | undefined) => {
    const name = side.name;
    if ((selector === undefined) === (rect === undefined)) {
      throw new Error(`anchor needs exactly one of ${name}_selector and ${name}_rect.`);
    }
    let r: Rect;
    if (selector !== undefined) {
      if (!side.page || !side.origin) throw new Error(`anchor.${name}_selector needs ${name} to be a live page; for an image use ${name}_rect.`);
      r = await elementInImage(side.page, selector, side.origin, name);
    } else {
      r = rect!;
    }
    return anchor.mode === "center" ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : { x: r.x, y: r.y };
  };
  const pa = await point(actual, anchor.actual_selector, anchor.actual_rect);
  const pe = await point(expected, anchor.expected_selector, anchor.expected_rect);
  const offset = { x: Math.round(pa.x - pe.x), y: Math.round(pa.y - pe.y) };
  if (Math.abs(offset.x) > ANCHOR_WARNING_PX || Math.abs(offset.y) > ANCHOR_WARNING_PX) {
    notes.push(
      `The anchors are ${offset.x}, ${offset.y} px apart, over ${ANCHOR_WARNING_PX} px, so check that they mark the same element before you rely on the aligned diff.`,
    );
  }
  return offset;
}

/** An element's box in a side's image px. */
async function elementInImage(page: Page, selector: string, origin: { x: number; y: number }, name: string): Promise<Rect> {
  const m = await firstMatch(page, selector);
  const box = m ? await m.locator.boundingBox() : null;
  if (!box) throw new Error(`anchor.${name}_selector ${selector} matches nothing laid out on ${name}'s page.`);
  const scroll = await page.evaluate(() => ({ x: scrollX, y: scrollY }));
  return { x: box.x + scroll.x - origin.x, y: box.y + scroll.y - origin.y, width: box.width, height: box.height };
}
