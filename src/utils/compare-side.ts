import fs from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { PNG } from "pngjs";
import { acquireTarget, type Target, type TargetParams, type Viewport } from "./target.js";
import { captureArea, checkCaptureArea, type CaptureArea } from "./capture.js";
import { collectPageMasks, regionsInImage, type MaskOptions, type MaskRegion } from "./mask.js";
import { annotateClusters } from "./cluster-dom-hints.js";
import type { ClusterAnnotation, DiffCluster } from "./diff-clusters.js";
import { saveFile, generateFilename } from "./file.js";

// One side of a comparison: a PNG file, or a live page (a one-shot url, a
// session or a tab) with what to capture on it and what to mask. Used by
// every tool that compares two images: compare, align_elements,
// design_audit and screenshot_block. Sides are named for their role, actual
// (what's checked) and expected (what it should look like).

export type SideName = "actual" | "expected";

export interface CompareSide extends TargetParams, CaptureArea, MaskOptions {
  image?: string;
}

export interface LoadedSide {
  name: SideName;
  /** Decoded image; masks are not applied yet (see applySideMasks in the tool). */
  png: PNG;
  /** For the result: where the image came from and what was captured. */
  info: Record<string, unknown>;
  /** Mask areas from this side's page, in image px. Apply them to both images. */
  masks: MaskRegion[];
  /** The live page, until finish() runs. */
  page?: Page;
  target?: Target;
  /** Page position of the image's top-left pixel (live sides). */
  origin?: { x: number; y: number };
  notes: string[];
  /** Keep or close a one-shot browser; returns its notes. */
  finish(succeeded: boolean): Promise<string[]>;
}

const LIVE_FIELDS = ["url", "session_id", "tab_id"] as const;

export function isLiveSide(s: CompareSide): boolean {
  return LIVE_FIELDS.some((k) => s[k] !== undefined);
}

/** Check a side names exactly one source. Throws naming the side. */
export function checkSide(s: CompareSide | undefined, name: SideName): asserts s is CompareSide {
  if (!s) throw new Error(`${name} is required: { image } for a PNG, or { url } / { session_id } / { tab_id } for a live page.`);
  const live = isLiveSide(s);
  if (s.image !== undefined && live) {
    throw new Error(`${name} has both image and ${LIVE_FIELDS.filter((k) => s[k] !== undefined).join(", ")}: pick a PNG or a live page.`);
  }
  if (s.image === undefined && !live) {
    throw new Error(`${name} needs a source: { image } for a PNG, or { url } / { session_id } / { tab_id } for a live page.`);
  }
  if (s.image !== undefined) {
    const pageOnly = Object.keys(s).filter((k) => k !== "image" && (s as Record<string, unknown>)[k] !== undefined);
    if (pageOnly.length > 0) throw new Error(`${name}: ${pageOnly.join(", ")} apply only to a live page, not to an image.`);
  } else {
    checkCaptureArea(s);
  }
}

async function readPng(file: string, name: SideName): Promise<PNG> {
  let buf: Buffer;
  try {
    buf = await fs.readFile(file);
  } catch (e) {
    throw new Error(`${name}.image: can't read ${file} (${(e as Error).message}).`);
  }
  try {
    return PNG.sync.read(buf);
  } catch (e) {
    throw new Error(`${name}.image: ${file} isn't a PNG (${(e as Error).message}).`);
  }
}

/** True when a live side captures the whole window (no element, clip or full page). */
function capturesWindow(s: CompareSide): boolean {
  return (
    s.selector === undefined &&
    !s.full_page &&
    s.start_x === undefined &&
    s.start_y === undefined &&
    s.end_x === undefined &&
    s.end_y === undefined
  );
}

async function loadImageSide(s: CompareSide, name: SideName, png?: PNG): Promise<LoadedSide> {
  const img = png ?? (await readPng(s.image!, name));
  return {
    name,
    png: img,
    info: { source: "image", image: path.resolve(s.image!), width: img.width, height: img.height },
    masks: [],
    notes: [],
    finish: async () => [],
  };
}

export interface LoadSideOptions {
  tool: string;
  output_dir: string;
  default_viewport?: Viewport;
  /** Passed to acquireTarget: runs before the side's page navigates. */
  before_navigation?: (page: Page) => void | Promise<void>;
  /** Passed to acquireTarget: runs after the navigation, before the actions. */
  after_navigation?: (page: Page) => void | Promise<void>;
  /** Runs after the actions, right before the capture. A throw fails the side. */
  before_capture?: (page: Page) => void | Promise<void>;
}

/** Load one side on its own (loadSides loads a pair with the same rules). */
export async function loadSide(s: CompareSide | undefined, name: SideName, opts: LoadSideOptions): Promise<LoadedSide> {
  checkSide(s, name);
  return s.image !== undefined ? loadImageSide(s, name) : loadLiveSide(s, name, opts);
}

async function loadLiveSide(s: CompareSide, name: SideName, opts: LoadSideOptions): Promise<LoadedSide> {
  const target = await acquireTarget(s, {
    tool: opts.tool,
    default_viewport: opts.default_viewport,
    before_navigation: opts.before_navigation,
    after_navigation: opts.after_navigation,
  });
  try {
    await opts.before_capture?.(target.page);
    const cap = await captureArea(target.page, s);
    const masks = regionsInImage(await collectPageMasks(target.page, s), cap.origin);
    const file = await saveFile(
      path.join(opts.output_dir, generateFilename({ prefix: `${opts.tool}-${name}`, extension: "png" })),
      cap.png,
    );
    const notes = [...target.notes.map((n) => `${name}: ${n}`)];
    if (cap.settle_warning) notes.push(`${name}: ${cap.settle_warning}`);
    const info: Record<string, unknown> = {
      source: "page",
      url: target.page.url(),
      ...(target.one_shot ? {} : { session_id: target.session_id, tab_id: target.tab_id }),
      capture: file,
      width: cap.width,
      height: cap.height,
      area: cap.kind,
      page_x: cap.origin.x,
      page_y: cap.origin.y,
      ...(cap.match_count !== undefined ? { match_count: cap.match_count } : {}),
      ...(cap.frame_selector ? { frame_selector: cap.frame_selector } : {}),
    };
    return {
      name,
      png: PNG.sync.read(cap.png),
      info,
      masks,
      page: target.page,
      target,
      origin: cap.origin,
      notes,
      finish: async (ok: boolean) => (await target.finish(ok)).map((n) => `${name}: ${n}`),
    };
  } catch (e) {
    await target.finish(false);
    throw e;
  }
}

/**
 * Load both sides. Two live sides open at the same time. A one-shot live
 * side that captures the whole window defaults its page size to the other
 * side's image size when that side is a PNG, so the two line up.
 */
export async function loadSides(
  actual: CompareSide | undefined,
  expected: CompareSide | undefined,
  opts: { tool: string; output_dir: string },
): Promise<[LoadedSide, LoadedSide]> {
  checkSide(actual, "actual");
  checkSide(expected, "expected");
  const sameTab =
    isLiveSide(actual) &&
    isLiveSide(expected) &&
    ((actual.tab_id !== undefined && actual.tab_id === expected.tab_id) ||
      (actual.tab_id === undefined && expected.tab_id === undefined && actual.session_id !== undefined && actual.session_id === expected.session_id));
  if (sameTab) {
    throw new Error("actual and expected point at the same tab. Open the second page in another tab (tabs open) or another session.");
  }

  const actualPng = actual.image !== undefined ? await readPng(actual.image, "actual") : undefined;
  const expectedPng = expected.image !== undefined ? await readPng(expected.image, "expected") : undefined;
  const sizeOf = (p: PNG | undefined) => (p ? { width: p.width, height: p.height } : undefined);

  const load = (s: CompareSide, name: SideName, png: PNG | undefined, other: PNG | undefined) =>
    s.image !== undefined
      ? loadImageSide(s, name, png)
      : loadLiveSide(s, name, { ...opts, default_viewport: capturesWindow(s) ? sizeOf(other) : undefined });

  const results = await Promise.allSettled([
    load(actual, "actual", actualPng, expectedPng),
    load(expected, "expected", expectedPng, actualPng),
  ]);
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) {
    for (const r of results) if (r.status === "fulfilled") await r.value.finish(false);
    throw failed.reason;
  }
  return [(results[0] as PromiseFulfilledResult<LoadedSide>).value, (results[1] as PromiseFulfilledResult<LoadedSide>).value];
}

/** The elements under each diff area on each live side, before the sides finish. */
export async function annotateSides(
  sides: LoadedSide[],
  clusters: DiffCluster[],
): Promise<{ actual?: ClusterAnnotation[]; expected?: ClusterAnnotation[] }> {
  const out: { actual?: ClusterAnnotation[]; expected?: ClusterAnnotation[] } = {};
  for (const s of sides) {
    if (!s.page || !s.origin || clusters.length === 0) continue;
    out[s.name] = await annotateClusters(s.page, clusters, { originX: s.origin.x, originY: s.origin.y }).catch(() => []);
  }
  return out;
}

/** Finish every side and collect their notes. */
export async function finishSides(sides: LoadedSide[], succeeded: boolean): Promise<string[]> {
  const notes: string[] = [];
  for (const s of sides) notes.push(...(await s.finish(succeeded)));
  return notes;
}
