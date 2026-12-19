import path from "node:path";
import { PNG } from "pngjs";
import type { Locator, Page } from "playwright";
import { saveFile, generateFilename } from "../../../utils/file.js";
import { applyMask, type MaskRegion } from "../../../utils/mask.js";
import { flattenPair } from "../../../utils/flatten-alpha.js";
import { clusterShiftRadius, findBestShift, groupSimilarShifts, type BBox } from "../../../utils/diff-shift.js";
import { captureArea } from "../../../utils/capture.js";
import { resolveLocator } from "../../../utils/locator.js";
import { diffImages, diffResultFields, diffSummaryLine, type DiffSettings, type ImageDiff } from "../../../utils/diff.js";
import { loadSides, finishSides, checkSide, isLiveSide, type CompareSide } from "../../../utils/compare-side.js";
import { json, withNotes, type ToolResult } from "../../../utils/result.js";
import { firstMatch } from "./first-match.js";

export interface AlignElementsParams extends DiffSettings {
  actual?: CompareSide;
  expected?: CompareSide;
  scope?: string;
  selectors?: string[];
  refine_radius?: number;
  max_radius?: number;
  uniformity_tolerance?: number;
  min_improvement?: number;
  apply_transform?: boolean;
  top_clusters?: number;
  ignore_regions?: Array<{ x: number; y: number; width: number; height: number; mode?: "invisible" | "position-only"; reason?: string }>;
  summary_only?: boolean;
  output_dir?: string;
  profile?: "walker";
}

const DATA_ATTR = "data-align-id";

type AlignClassification =
  | "translation"          // clear, unique shift; transform applied
  | "rigid-with-parent"    // shift absorbed by an ancestor; per-element delta zeroed
  | "content-change"       // template found no improvement — pixels differ in kind, not position
  | "size-mismatch"        // template + ref crop differ in shape/extent — translate alone cannot fix
  | "ambiguous"            // multiple equally-good positions — likely repetitive UI
  | "no-clusters";         // no diff in this element's region — already aligned

interface NamedAncestor {
  tag: string;
  id: string | null;
  classes: string[];
}

interface PerElementResult {
  align_id: string;
  element: string;
  tag: string;
  id: string | null;
  classes: string[];
  /** Nearest ancestor with an id or class. Set only when the element itself has neither. */
  nearest_named_ancestor?: NamedAncestor;
  /** The element's box in actual's image px. */
  bbox: BBox;
  delta: { x: number; y: number };
  search_radius: number;
  baseline_score: number; // 0..1 SAD-normalised
  aligned_score: number; // 0..1 SAD-normalised
  improvement: number;
  classification: AlignClassification;
  warnings: string[];
  committed_at?: string;
}

/** A copy of an image on a width x height canvas, top-left aligned; the rest transparent. */
function padTo(src: PNG, width: number, height: number): PNG {
  const dst = new PNG({ width, height });
  dst.data.fill(0);
  for (let y = 0; y < src.height; y++) {
    src.data.copy(dst.data, (y * width) << 2, (y * src.width) << 2, ((y + 1) * src.width) << 2);
  }
  return dst;
}

const copyPng = (p: PNG) => {
  const c = new PNG({ width: p.width, height: p.height });
  p.data.copy(c.data);
  return c;
};

export async function alignElementsTool(rawParams: AlignElementsParams): Promise<ToolResult> {
  const params: AlignElementsParams = rawParams.profile === "walker" ? { summary_only: true, top_clusters: 5, ...rawParams } : rawParams;
  const {
    scope,
    selectors,
    refine_radius: refineRadius = 3,
    max_radius: maxRadius = 60,
    uniformity_tolerance: uniformityTolerance = 2,
    min_improvement: minImprovement = 0.005,
    apply_transform: applyTransform = true,
    top_clusters: topClusters = 12,
    output_dir: outputDir = ".browser",
    summary_only: summaryOnly = false,
  } = params;

  checkSide(params.actual, "actual");
  if (!isLiveSide(params.actual)) {
    throw new Error("actual has to be a live page (url, session_id or tab_id): align_elements moves its elements, and an image can't move.");
  }
  if (params.actual.selector !== undefined) {
    throw new Error(
      "actual can't capture one element (selector): the elements move during the call, so the capture area has to stay put. " +
        "Use a clip (start_x/start_y/end_x/end_y) or the window, and scope to limit which elements are aligned.",
    );
  }
  const area = {
    start_x: params.actual.start_x,
    start_y: params.actual.start_y,
    end_x: params.actual.end_x,
    end_y: params.actual.end_y,
    full_page: params.actual.full_page,
  };

  const sides = await loadSides(params.actual, params.expected, { tool: "align_elements", output_dir: outputDir });
  const [actual, expected] = sides;
  const notes: string[] = sides.flatMap((s) => s.notes);
  let result: ToolResult | undefined;
  let finished = false;
  try {
    const page = actual.page!;
    const origin = actual.origin!;
    const W = Math.max(actual.png.width, expected.png.width);
    const H = Math.max(actual.png.height, expected.png.height);

    // Masks apply to the scoring images only, both sides' on both images.
    const masks: MaskRegion[] = [
      ...actual.masks,
      ...expected.masks,
      ...(params.ignore_regions ?? []).map((r) => ({ ...r, mode: r.mode ?? ("invisible" as const) })),
    ];
    const scoring = (img: PNG) => {
      const c = copyPng(img);
      if (masks.length > 0) applyMask(c, masks);
      return c;
    };
    const baseline = diffImages(scoring(actual.png), scoring(expected.png), { ...params, clusters_top_n: topClusters });
    // The shift search runs on opaque images of one size.
    const liveForScore = padTo(scoring(actual.png), W, H);
    const refForScore = padTo(scoring(expected.png), W, H);
    flattenPair(refForScore, liveForScore, params.background);

    // Image px to window px on actual's page, and back.
    const scroll = await page.evaluate(() => ({ x: scrollX, y: scrollY }));
    const toWindow = { x: origin.x - scroll.x, y: origin.y - scroll.y };

    let scopeRoot: Locator = page.locator("body").first();
    if (scope !== undefined) {
      const m = await firstMatch(page, scope);
      if (!m) throw new Error(`scope ${scope} matches nothing on actual's page.`);
      scopeRoot = m.locator;
    }

    const candidates = await resolveCandidates(page, {
      scopeRoot,
      selectors,
      clusters: baseline.clusters,
      toWindow,
    });

    if (candidates.length === 0) {
      result = json({
        candidates: 0,
        baseline: diffResultFields(baseline),
        reason: selectors
          ? "The selectors matched nothing laid out on actual's page."
          : `No diff area overlapped an element small enough to align${scope ? ` inside ${scope}` : ""}.`,
        actual: actual.info,
        expected: expected.info,
      });
      finished = true;
      return withNotes(result, [...notes, ...(await finishSides(sides, true))]);
    }

    // Per-element predict + refine. The bbox only seeds the search; the
    // chosen delta comes from the pixels, so a bbox a few px off still works
    // as long as the real shift fits in the search radius.
    const results: PerElementResult[] = [];
    for (const cand of candidates) {
      const bbox = cand.bbox;
      const predicted = clusterShiftRadius(baseline.clusters, bbox, { floor: refineRadius, ceiling: maxRadius, pad: 4 });
      let shift = findBestShift(refForScore, liveForScore, bbox, { radius: predicted });
      if (shift.hitEdge && predicted < maxRadius) {
        const grown = Math.min(maxRadius, Math.max(predicted * 2, predicted + 8));
        shift = findBestShift(refForScore, liveForScore, bbox, { radius: grown });
      }

      const warnings: string[] = [];
      if (shift.hitEdge) warnings.push("hit-search-edge");
      if (shift.ambiguous) warnings.push("ambiguous-minimum");

      let classification: AlignClassification;
      if (shift.templatePixels === 0) {
        classification = "size-mismatch";
        warnings.push("zero-template-area");
      } else if (shift.baselineScore < 0.001) {
        classification = "no-clusters";
      } else if (shift.improvement < minImprovement) {
        classification = "content-change";
      } else if (shift.ambiguous) {
        classification = "ambiguous";
      } else {
        classification = "translation";
      }

      results.push({
        align_id: cand.alignId,
        element: elementLabel(cand),
        tag: cand.tag,
        id: cand.id,
        classes: cand.classes,
        ...(cand.nearestNamedAncestor ? { nearest_named_ancestor: cand.nearestNamedAncestor } : {}),
        bbox,
        delta: shift.delta,
        search_radius: shift.searchRadius,
        baseline_score: shift.baselineScore,
        aligned_score: shift.alignedScore,
        improvement: shift.improvement,
        classification,
        warnings,
      });
    }

    // Hierarchical commit: group elements with similar deltas, find a
    // common ancestor for each multi-member group, and move the ancestor.
    const translatable = results.filter((r) => r.classification === "translation");
    const groups = groupSimilarShifts(translatable.map((r) => ({ value: r, delta: r.delta })), uniformityTolerance);
    const parentTransforms: Array<{ alignId: string; element: string; delta: { x: number; y: number } }> = [];
    let parentTagSeq = 0;
    for (const g of groups) {
      if (g.members.length < 2) continue;
      const ancestor = await findCommonAncestor(scopeRoot, g.members.map((m) => m.align_id), `align-parent-${parentTagSeq++}`);
      if (!ancestor) continue;
      parentTransforms.push({ alignId: ancestor.alignId, element: ancestor.label, delta: g.delta });
      for (const m of g.members) {
        m.classification = "rigid-with-parent";
        m.committed_at = ancestor.label;
      }
    }

    let aligned: ImageDiff | undefined;
    const images: Record<string, string> = {
      before: actual.info.capture as string,
      diff_before: await saveFile(
        path.join(outputDir, generateFilename({ prefix: "align-diff-before", extension: "png" })),
        PNG.sync.write(baseline.diff),
      ),
    };
    let transformsApplied = 0;
    if (applyTransform) {
      const elementTransforms = results
        .filter((r) => r.classification === "translation" && (r.delta.x !== 0 || r.delta.y !== 0))
        .map((r) => ({ alignId: r.align_id, delta: r.delta }));
      const all = [...parentTransforms, ...elementTransforms];
      if (all.length > 0) {
        await applyTransforms(page, all);
        transformsApplied = all.length;
        // The same area again; an element with a transition on transform animates the shift, and captureArea waits for it.
        const after = await captureArea(page, area);
        if (after.settle_warning) notes.push(`actual after aligning: ${after.settle_warning}`);
        images.after = await saveFile(path.join(outputDir, generateFilename({ prefix: "align-after", extension: "png" })), after.png);
        aligned = diffImages(scoring(PNG.sync.read(after.png)), scoring(expected.png), params);
        images.diff_after = await saveFile(
          path.join(outputDir, generateFilename({ prefix: "align-diff-after", extension: "png" })),
          PNG.sync.write(aligned.diff),
        );
      }
    }

    // Take the data-align-id markers off the page; the transforms stay.
    await stripAttribute(page);
    if (transformsApplied > 0 && !actual.target?.one_shot) {
      notes.push(`The ${transformsApplied} transforms stay on actual's page until it reloads.`);
    }

    const count = (c: AlignClassification) => results.filter((r) => r.classification === c).length;
    const interesting = results.filter(
      (r) =>
        r.classification === "translation" ||
        r.classification === "ambiguous" ||
        (r.classification === "content-change" && r.baseline_score > 0.02),
    );
    result = {
      ...json({
        ...(scope ? { scope } : {}),
        candidates: candidates.length,
        baseline: diffResultFields(baseline),
        aligned: aligned ? diffResultFields(aligned) : null,
        counts: {
          translation: count("translation"),
          rigid_with_parent: count("rigid-with-parent"),
          content_change: count("content-change"),
          size_mismatch: count("size-mismatch"),
          ambiguous: count("ambiguous"),
          no_clusters: count("no-clusters"),
        },
        ...(parentTransforms.length > 0
          ? { parent_transforms: parentTransforms.map((p) => ({ element: p.element, delta: p.delta })) }
          : {}),
        elements: summaryOnly ? interesting.slice(0, 8) : results,
        actual: actual.info,
        expected: expected.info,
        images,
      }),
      _summary: `Baseline ${diffSummaryLine(baseline)}${aligned ? ` Aligned ${diffSummaryLine(aligned)}` : ""}`,
    };
  } finally {
    if (!finished) notes.push(...(await finishSides(sides, result !== undefined)));
  }
  return withNotes(result!, notes);
}

interface CandidateRecord {
  alignId: string;
  bbox: BBox;
  tag: string;
  id: string | null;
  classes: string[];
  nearestNamedAncestor?: NamedAncestor;
}

/**
 * Tag each candidate element with the data-align-id attribute and return
 * its box in actual's image px. Two paths:
 *   - explicit selectors: each match on the page becomes a candidate
 *   - cluster-driven: per diff area, the smallest element inside scope
 *     whose box is at most 4x the area's size
 */
async function resolveCandidates(
  page: Page,
  opts: {
    scopeRoot: Locator;
    selectors?: string[];
    clusters: Array<{ x: number; y: number; width: number; height: number }>;
    toWindow: { x: number; y: number };
  },
): Promise<CandidateRecord[]> {
  const { toWindow } = opts;
  const toImage = (b: BBox): BBox => ({ x: b.x - toWindow.x, y: b.y - toWindow.y, width: b.width, height: b.height });

  if (opts.selectors && opts.selectors.length > 0) {
    const out: CandidateRecord[] = [];
    let seq = 0;
    for (const sel of opts.selectors) {
      for (const el of await resolveLocator(page, sel).all()) {
        const alignId = `align-${seq}`;
        const rec = await el
          .evaluate((node, args) => {
            const classListOf = (e: Element) => (e instanceof HTMLElement || e instanceof SVGElement ? Array.from(e.classList) : []);
            const rect = node.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return null;
            node.setAttribute(args.attr, args.alignId);
            let named: { tag: string; id: string | null; classes: string[] } | undefined;
            if (!node.id && classListOf(node).length === 0) {
              for (let cur = node.parentElement; cur; cur = cur.parentElement) {
                if (cur.id || classListOf(cur).length > 0) {
                  named = { tag: cur.tagName.toLowerCase(), id: cur.id || null, classes: classListOf(cur) };
                  break;
                }
              }
            }
            return {
              bbox: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
              tag: node.tagName.toLowerCase(),
              id: node.id || null,
              classes: classListOf(node),
              nearestNamedAncestor: named,
            };
          }, { attr: DATA_ATTR, alignId })
          .catch(() => null);
        if (!rec) continue;
        seq++;
        out.push({ alignId, ...rec, bbox: toImage(rec.bbox) });
      }
    }
    return out;
  }

  const boxes = opts.clusters.map((c) => ({ x: c.x + toWindow.x, y: c.y + toWindow.y, width: c.width, height: c.height }));
  if (boxes.length === 0) return [];

  const found = await opts.scopeRoot.evaluate(
    (root, args) => {
      function classListOf(el: Element): string[] {
        return el instanceof HTMLElement || el instanceof SVGElement ? Array.from(el.classList) : [];
      }
      function nearestNamedAncestor(el: Element): { tag: string; id: string | null; classes: string[] } | undefined {
        if (el.id || classListOf(el).length > 0) return undefined;
        for (let cur = el.parentElement; cur; cur = cur.parentElement) {
          const cls = classListOf(cur);
          if (cur.id || cls.length > 0) return { tag: cur.tagName.toLowerCase(), id: cur.id || null, classes: cls };
        }
        return undefined;
      }

      const all = Array.from(root.querySelectorAll<HTMLElement | SVGElement>("*"));
      const taken = new Set<Element>();
      const out: Array<{
        alignId: string;
        bbox: { x: number; y: number; width: number; height: number };
        tag: string;
        id: string | null;
        classes: string[];
        nearestNamedAncestor?: { tag: string; id: string | null; classes: string[] };
      }> = [];
      let seq = 0;

      for (const cb of args.boxes) {
        const clusterArea = cb.width * cb.height;
        const cap = clusterArea * args.wrapperRatio;
        let best: Element | null = null;
        let bestArea = Infinity;
        for (const el of all) {
          if (taken.has(el)) continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          const area = r.width * r.height;
          if (area > cap) continue;
          const ix = Math.max(cb.x, r.left);
          const iy = Math.max(cb.y, r.top);
          const ix2 = Math.min(cb.x + cb.width, r.left + r.width);
          const iy2 = Math.min(cb.y + cb.height, r.top + r.height);
          if (ix2 <= ix || iy2 <= iy) continue;
          if ((ix2 - ix) * (iy2 - iy) < clusterArea * 0.2) continue;
          if (area < bestArea) {
            best = el;
            bestArea = area;
          }
        }
        if (!best) continue;
        taken.add(best);
        const r = best.getBoundingClientRect();
        const alignId = `align-${seq++}`;
        best.setAttribute(args.attr, alignId);
        out.push({
          alignId,
          bbox: { x: r.x, y: r.y, width: r.width, height: r.height },
          tag: best.tagName.toLowerCase(),
          id: best.id || null,
          classes: classListOf(best),
          nearestNamedAncestor: nearestNamedAncestor(best),
        });
      }
      return out;
    },
    { boxes, attr: DATA_ATTR, wrapperRatio: 4 },
  );
  return found.map((c) => ({ ...c, bbox: toImage(c.bbox) }));
}

/**
 * Find the lowest common ancestor of the tagged elements inside the scope,
 * tag it, and return its alignId and a label. null when it would be the
 * document root, or escapes the scope.
 */
async function findCommonAncestor(
  scopeRoot: Locator,
  alignIds: string[],
  newAlignId: string,
): Promise<{ alignId: string; label: string } | null> {
  return scopeRoot.evaluate(
    (root, args) => {
      const els = args.ids.map((id) => document.querySelector(`[${args.attr}="${id}"]`));
      if (els.some((e) => !e) || els.length < 2) return null;
      const ancestors = (el: Element) => {
        const chain: Element[] = [];
        for (let cur: Element | null = el; cur; cur = cur.parentElement) chain.push(cur);
        return chain;
      };
      const chains = els.map((e) => ancestors(e!));
      const lca = chains[0].find((node) => chains.every((c) => c.includes(node))) ?? null;
      if (!lca) return null;
      if (!root.contains(lca) && lca !== root) return null;
      // Moving the document root would also pull elements outside the candidates.
      if (lca === document.documentElement || lca === document.body) return null;
      lca.setAttribute(args.attr, args.newId);
      const cls = lca instanceof HTMLElement || lca instanceof SVGElement ? Array.from(lca.classList).slice(0, 2) : [];
      return { alignId: args.newId, label: `${lca.tagName.toLowerCase()}${lca.id ? `#${lca.id}` : ""}${cls.length ? "." + cls.join(".") : ""}` };
    },
    { ids: alignIds, attr: DATA_ATTR, newId: newAlignId },
  );
}

async function applyTransforms(page: Page, transforms: Array<{ alignId: string; delta: { x: number; y: number } }>): Promise<void> {
  await page.evaluate(
    (args: { transforms: Array<{ alignId: string; delta: { x: number; y: number } }>; attr: string }) => {
      for (const t of args.transforms) {
        const el = document.querySelector(`[${args.attr}="${t.alignId}"]`);
        if (!el) continue;
        const styled = el as HTMLElement | SVGElement;
        // Add the shift to any inline transform the page set.
        const prior = styled.style.transform || "";
        styled.style.transform = `${prior} translate(${t.delta.x}px, ${t.delta.y}px)`.trim();
      }
    },
    { transforms, attr: DATA_ATTR },
  );
}

async function stripAttribute(page: Page): Promise<void> {
  await page.evaluate((a: string) => {
    document.querySelectorAll(`[${a}]`).forEach((el) => el.removeAttribute(a));
  }, DATA_ATTR);
}

function elementLabel(r: CandidateRecord): string {
  const named = (n: { tag: string; id: string | null; classes: string[] }) =>
    `${n.tag}${n.id ? `#${n.id}` : ""}${n.classes.length > 0 ? "." + n.classes.slice(0, 2).join(".") : ""}`;
  // A bare tag says little; name it by its nearest named ancestor.
  if (!r.id && r.classes.length === 0 && r.nearestNamedAncestor) return `${named(r.nearestNamedAncestor)} > ${r.tag}`;
  return named(r) || r.alignId;
}
