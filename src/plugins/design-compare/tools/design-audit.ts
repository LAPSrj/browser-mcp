import path from "node:path";
import type { ElementHandle, Page } from "playwright";
import { PNG } from "pngjs";
import { acquireTarget, type Target } from "../../../utils/target.js";
import { captureArea, type Capture } from "../../../utils/capture.js";
import { checkSide, isLiveSide, loadSide, annotateSides, type CompareSide, type LoadedSide } from "../../../utils/compare-side.js";
import { applyMask, collectPageMasks, computeMaskCoverage, regionsInImage, type MaskRegion } from "../../../utils/mask.js";
import { annotateClusters } from "../../../utils/cluster-dom-hints.js";
import type { ClusterAnnotation, ElementHint } from "../../../utils/diff-clusters.js";
import {
  diffImages,
  diffResultFields,
  saveDiffImage,
  annotationElements,
  DEFAULT_CLUSTERS_TOP_N,
  type CompareMode,
} from "../../../utils/diff.js";
import { saveFile, generateFilename } from "../../../utils/file.js";
import { locate } from "../../../utils/frames.js";
import { watchFonts, formatFontIssues, settleElementForCapture, formatSettleWarning, type FontIssues } from "../../../utils/settle-element.js";
import { json, withNotes, type ToolResult } from "../../../utils/result.js";
import {
  runStyleChecks,
  allSelectorBoxes,
  MAX_TOLERANCE,
  type Box,
  type LayoutChecks,
  type StyleElement,
  type StyleCheckResult,
} from "./style-checks.js";

const TOOL = "design_audit";

export interface DesignAuditParams {
  actual?: CompareSide;
  expected?: CompareSide;
  elements?: StyleElement[];
  layout?: LayoutChecks;
  tolerance?: number;
  freeze_animations?: boolean;
  hide_selectors?: string[];
  known_exclusions?: string[];
  coverage_manifest?: { node_names: string[]; property_counts: Record<string, number> };
  output_dir?: string;
  mode?: CompareMode;
  threshold?: number;
  max_diff_percent?: number;
  background?: string;
  ignore_regions?: Array<{ x: number; y: number; width: number; height: number; mode?: "invisible" | "position-only"; reason?: string }>;
  summary_only?: boolean;
  clusters_top_n?: number;
}

/** Options that only shape the visual diff, so they need expected. */
const VISUAL_ONLY_PARAMS = [
  "hide_selectors", "known_exclusions", "mode", "threshold", "max_diff_percent", "background",
  "ignore_regions", "summary_only", "clusters_top_n",
] as const;
const VISUAL_ONLY_SIDE_FIELDS = [
  "selector", "padding", "start_x", "start_y", "end_x", "end_y", "full_page",
  "ignore_images", "ignore_backgrounds", "ignore_all_images", "ignore_text", "ignore_elements",
] as const;

const FREEZE_CSS = "*, *::before, *::after { animation-play-state: paused !important; transition: none !important; }";

/** FontIssues with snake_case keys, for results. */
function fontIssuesResult(f: FontIssues) {
  return { failed: f.failed, pending: f.pending, failed_requests: f.failedRequests, waited_ms: f.waitedMs };
}

/** Freeze animations on a page; returns how to undo it (the page may be a session's). */
async function freeze(page: Page): Promise<() => Promise<void>> {
  const tag = await page.addStyleTag({ content: FREEZE_CSS });
  return async () => {
    await tag.evaluate((el) => (el as Element).remove()).catch(() => {});
  };
}

/** Hide every match of the selectors; returns the hidden area in page px² and how to undo it. */
async function hideMatches(page: Page, selectors: string[]): Promise<{ area: number; restore: () => Promise<void> }> {
  const hidden: Array<{ handle: ElementHandle; prev: [string, string] }> = [];
  let area = 0;
  for (const sel of new Set(selectors)) {
    let found;
    try {
      found = await locate(page, sel);
    } catch {
      continue;
    }
    for (const handle of await found.locator.elementHandles().catch(() => [] as ElementHandle[])) {
      const r = await handle.evaluate((el) => {
        const s = (el as HTMLElement).style;
        const prev: [string, string] = [s.getPropertyValue("visibility"), s.getPropertyPriority("visibility")];
        const rect = (el as Element).getBoundingClientRect();
        s.setProperty("visibility", "hidden", "important");
        return { prev, area: rect.width * rect.height };
      });
      area += r.area;
      hidden.push({ handle, prev: r.prev });
    }
  }
  return {
    area,
    restore: async () => {
      for (const h of hidden) {
        await h.handle
          .evaluate((el, [value, priority]) => {
            const s = (el as HTMLElement).style;
            if (value) s.setProperty("visibility", value, priority);
            else s.removeProperty("visibility");
          }, h.prev)
          .catch(() => {});
        await h.handle.dispose().catch(() => {});
      }
    },
  };
}

function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

const inImage = (b: Box, origin: { x: number; y: number }): Box => ({
  x: Math.round((b.x - origin.x) * 100) / 100,
  y: Math.round((b.y - origin.y) * 100) / 100,
  width: b.width,
  height: b.height,
});

function coverageResult(elements: StyleElement[], m: NonNullable<DesignAuditParams["coverage_manifest"]>) {
  const tested = new Set(elements.map((e) => e.name));
  const unmapped = m.node_names.filter((n) => !tested.has(n)).map((n) => ({ name: n, property_count: m.property_counts[n] ?? 0 }));
  const testedNodes = m.node_names.filter((n) => tested.has(n)).length;
  let total = 0;
  let testedProps = 0;
  for (const [name, count] of Object.entries(m.property_counts)) {
    total += count;
    if (tested.has(name)) testedProps += Object.keys(elements.find((e) => e.name === name)?.expected ?? {}).length;
  }
  const perElement = elements
    .filter((e) => m.node_names.includes(e.name))
    .map((e) => ({ name: e.name, tested_properties: Object.keys(e.expected), manifest_count: m.property_counts[e.name] ?? 0 }));
  const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);
  return {
    element_coverage: { tested: testedNodes, total: m.node_names.length, percentage: pct(testedNodes, m.node_names.length) },
    property_coverage: { tested: testedProps, total, percentage: pct(testedProps, total) },
    unmapped_nodes: unmapped,
    ...(perElement.length > 0 ? { per_element: perElement } : {}),
  };
}

export async function designAuditTool(params: DesignAuditParams): Promise<ToolResult> {
  const { actual, expected } = params;
  if (actual?.image !== undefined) {
    throw new Error(
      "actual is the audited page, so it has to be a live page: pass url, session_id or tab_id. A design PNG goes in expected.",
    );
  }
  checkSide(actual, "actual");
  if (expected) {
    checkSide(expected, "expected");
    const sameTab =
      isLiveSide(expected) &&
      ((actual.tab_id !== undefined && actual.tab_id === expected.tab_id) ||
        (actual.tab_id === undefined && expected.tab_id === undefined && actual.session_id !== undefined && actual.session_id === expected.session_id));
    if (sameTab) {
      throw new Error("actual and expected point at the same tab. Open the expected page in another tab (tabs open) or another session.");
    }
  } else {
    const visualOnly = [
      ...VISUAL_ONLY_PARAMS.filter((k) => params[k] !== undefined),
      ...VISUAL_ONLY_SIDE_FIELDS.filter((k) => actual[k] !== undefined).map((k) => `actual.${k}`),
    ];
    if (visualOnly.length > 0) {
      throw new Error(
        `${visualOnly.join(", ")} only shape the pixel diff, which runs when expected is given (a design PNG or a live page). ` +
          `Pass expected, or leave ${visualOnly.length === 1 ? "it" : "them"} out to run only the CSS and layout checks. Nothing was run.`,
      );
    }
  }

  const elements = params.elements ?? [];
  const tolerance = Math.min(params.tolerance ?? 0.5, MAX_TOLERANCE);
  const outputDir = params.output_dir ?? ".browser";

  // A one-shot actual page that captures the whole window takes a PNG's size, so the two line up.
  let expectedSide: LoadedSide | undefined;
  if (expected?.image !== undefined) expectedSide = await loadSide(expected, "expected", { tool: TOOL, output_dir: outputDir });
  const capturesWindow =
    actual.selector === undefined && !actual.full_page &&
    actual.start_x === undefined && actual.start_y === undefined && actual.end_x === undefined && actual.end_y === undefined;

  let fonts: ReturnType<typeof watchFonts> | undefined;
  const undo: Array<() => Promise<void>> = [];
  const target: Target = await acquireTarget(actual, {
    tool: TOOL,
    default_viewport: expectedSide && capturesWindow ? { width: expectedSide.png.width, height: expectedSide.png.height } : undefined,
    before_navigation: (page) => {
      fonts = watchFonts(page);
    },
    after_navigation: async (page) => {
      if (params.freeze_animations) undo.push(await freeze(page));
    },
  });

  const notes: string[] = [...target.notes];
  let expectedFonts: ReturnType<typeof watchFonts> | undefined;
  let result: ToolResult | undefined;
  try {
    result = await audit();
  } finally {
    const succeeded = !!result && !result.isError;
    for (const u of undo.reverse()) await u();
    fonts?.stop();
    expectedFonts?.stop();
    notes.push(...(expectedSide ? await expectedSide.finish(succeeded) : []), ...(await target.finish(succeeded)));
  }
  return withNotes(result, notes);

  async function audit(): Promise<ToolResult> {
    const page = target.page;
    const liveFonts = (await fonts?.settle()) ?? null;
    if (liveFonts) notes.push(formatFontIssues(liveFonts, "The actual page"));

    // Before styles are read, so a scroll-revealed root isn't measured at opacity 0 or mid-fade.
    if (expected && actual!.selector !== undefined) {
      const root = await locate(page, actual!.selector).catch(() => null);
      if (root && (await root.locator.count().catch(() => 0)) > 0) {
        const settle = await settleElementForCapture(root.locator.first());
        if (!settle.settled) notes.push(formatSettleWarning(settle, "The root element"));
      }
    }

    const checks: StyleCheckResult = await runStyleChecks(page, elements, params.layout, tolerance);
    const base = {
      url: page.url(),
      ...(target.one_shot ? {} : { session_id: target.session_id, tab_id: target.tab_id }),
      viewport: page.viewportSize() ?? (await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))),
      tolerance,
      summary: {
        ...checks.summary,
        ...(liveFonts ? { fonts_not_loaded: { actual: fontIssuesResult(liveFonts) } } : {}),
      } as Record<string, unknown>,
      elements: checks.elements,
      ...(checks.layout ? { layout: checks.layout } : {}),
      ...(params.coverage_manifest ? { coverage: coverageResult(elements, params.coverage_manifest) } : {}),
    };

    const finish = (r: Record<string, unknown>, summary: string): ToolResult => ({ ...json(r), _summary: summary });
    const checksSummary = () => {
      const s = checks.summary;
      const parts = [`elements found ${s.elements_found}/${s.total_elements}`, `properties matching ${s.property_matches}/${s.total_properties}`];
      if (s.layout_checks) parts.push(`layout checks passed ${s.layout_passed}/${s.layout_checks}`);
      return parts;
    };
    const noVisualDiff = (error: string) =>
      finish({ ...base, visual: { error } }, `${[...checksSummary(), `no visual diff: ${error}`].join("; ")}.`);

    if (!expected) return finish(base, `${checksSummary().join("; ")}.`);

    // A screenshot waits for pending fonts and would only time out.
    if (liveFonts?.pending.length) return noVisualDiff(formatFontIssues(liveFonts, "The actual page"));

    const exclusions = await allSelectorBoxes(page, params.known_exclusions ?? []);
    let hiddenArea = 0;
    if (params.hide_selectors?.length) {
      const h = await hideMatches(page, params.hide_selectors);
      hiddenArea = h.area;
      undo.push(h.restore);
    }

    let cap: Capture;
    try {
      cap = await captureArea(page, actual!);
    } catch (e) {
      return noVisualDiff(`The actual capture failed: ${(e as Error).message}`);
    }
    if (cap.settle_warning && !notes.includes(cap.settle_warning)) notes.push(cap.settle_warning);
    const masks = regionsInImage(await collectPageMasks(page, actual!), cap.origin);
    const captureFile = await saveFile(
      path.join(outputDir, generateFilename({ prefix: `${TOOL}-actual`, extension: "png" })),
      cap.png,
    );

    if (!expectedSide) {
      let referenceFonts = null as FontIssues | null;
      const reportExpectedFonts = () => {
        if (!referenceFonts) return;
        base.summary.fonts_not_loaded = {
          ...(base.summary.fonts_not_loaded as object | undefined),
          expected: fontIssuesResult(referenceFonts),
        };
      };
      try {
        expectedSide = await loadSide(expected, "expected", {
          tool: TOOL,
          output_dir: outputDir,
          before_navigation: (p) => {
            expectedFonts = watchFonts(p);
          },
          after_navigation: async (p) => {
            if (params.freeze_animations) undo.push(await freeze(p));
          },
          before_capture: async () => {
            referenceFonts = (await expectedFonts?.settle()) ?? null;
            if (referenceFonts?.pending.length) throw new Error(formatFontIssues(referenceFonts, "The expected page"));
          },
        });
      } catch (e) {
        reportExpectedFonts();
        return noVisualDiff(`The expected side couldn't be captured: ${(e as Error).message}`);
      }
      notes.push(...expectedSide.notes);
      if (referenceFonts) {
        notes.push(formatFontIssues(referenceFonts, "The expected page"));
        reportExpectedFonts();
      }
    }

    const actualPng = PNG.sync.read(cap.png);
    const expectedPng = expectedSide.png;
    const allMasks: MaskRegion[] = [
      ...masks,
      ...expectedSide.masks,
      ...(params.ignore_regions ?? []).map((r) => ({ ...r, mode: r.mode ?? ("invisible" as const) })),
    ];
    let maskCoverage = 0;
    if (allMasks.length > 0) {
      maskCoverage = computeMaskCoverage(allMasks, {
        x: 0,
        y: 0,
        width: Math.max(actualPng.width, expectedPng.width),
        height: Math.max(actualPng.height, expectedPng.height),
      });
      applyMask(actualPng, allMasks);
      applyMask(expectedPng, allMasks);
    }

    const d = diffImages(actualPng, expectedPng, {
      mode: params.mode,
      threshold: params.threshold,
      max_diff_percent: params.max_diff_percent,
      background: params.background,
      clusters_top_n: params.clusters_top_n ?? DEFAULT_CLUSTERS_TOP_N,
    });
    const images = await saveDiffImage(d, outputDir, { prefix: `${TOOL}-diff`, summaryOnly: params.summary_only });

    // Element and exclusion boxes in image px: page px minus the image's page position.
    // With padding, that position is the root's corner minus the left and top padding.
    const elementBoxes = checks.elements
      .filter((e) => e.found && e.bounding_box)
      .map((e) => ({
        name: e.name,
        box: inImage(e.bounding_box!, cap.origin),
        mismatches: [...e.results, ...(e.pseudo_elements ?? []).flatMap((p) => p.results)].filter((r) => !r.match).map((r) => r.property),
      }));
    const exclusionBoxes = exclusions.map((x) => ({ selector: x.selector, box: inImage(x.box, cap.origin) }));

    const actualAnnotations: ClusterAnnotation[] = params.summary_only
      ? []
      : await annotateClusters(page, d.clusters, { originX: cap.origin.x, originY: cap.origin.y }).catch(() => []);
    const expectedAnnotations = params.summary_only ? {} : await annotateSides([expectedSide], d.clusters);

    const areas = d.clusters.map((c, i) => {
      const box = { x: c.x, y: c.y, width: c.width, height: c.height };
      const over = elementBoxes.filter((e) => overlaps(box, e.box));
      const mismatches = over.flatMap((o) => o.mismatches);
      const status: "explained" | "excluded" | "unexplained" = mismatches.length > 0
        ? "explained"
        : exclusionBoxes.some((x) => overlaps(box, x.box))
          ? "excluded"
          : "unexplained";
      const area: Record<string, unknown> = {
        ...box,
        pixels: c.pixels,
        status,
        overlaps_elements: over.map((o) => o.name),
        mismatches,
      };
      if (status === "unexplained") {
        const ann = actualAnnotations[i];
        if (ann) {
          area.center_stack = ann.centerStack.map(hintResult);
          area.intersecting = ann.intersecting.map(hintResult);
          if (ann.containerHint) area.container_hint = hintResult(ann.containerHint);
        }
        area.note = over.length > 0
          ? "Visual mismatch not explained by the property checks: look at pseudo-elements, the cascade, or how the parts combine"
          : "Visual mismatch in an area with no checked element: an element may be missing from elements";
      }
      const exp = annotationElements(expectedAnnotations.expected?.[i]);
      if (exp.length > 0) area.expected_elements = exp;
      return area;
    });
    const statusCount = (s: string) => areas.filter((a) => a.status === s).length;

    const capturedArea = cap.width * cap.height;
    const visual = {
      ...diffResultFields(d),
      actual: {
        source: "page",
        url: page.url(),
        capture: captureFile,
        width: cap.width,
        height: cap.height,
        area: cap.kind,
        page_x: cap.origin.x,
        page_y: cap.origin.y,
        ...(cap.match_count !== undefined ? { match_count: cap.match_count } : {}),
        ...(cap.frame_selector ? { frame_selector: cap.frame_selector } : {}),
      },
      expected: expectedSide.info,
      ...(allMasks.length > 0 ? { mask: { regions: allMasks.length, coverage_percent: maskCoverage } } : {}),
      ...(params.hide_selectors?.length
        ? { hidden_area_percent: capturedArea > 0 ? Math.round((hiddenArea / capturedArea) * 1000) / 10 : 0 }
        : {}),
      ...images,
      explained_areas: statusCount("explained"),
      excluded_areas: statusCount("excluded"),
      unexplained_areas: statusCount("unexplained"),
      diff_areas: areas,
    };

    const summary = [
      ...checksSummary(),
      `visual score ${d.score} (${d.diff_percent}%, ${d.match ? "match" : "no match"})`,
      `diff areas ${visual.explained_areas} explained, ${visual.excluded_areas} excluded, ${visual.unexplained_areas} unexplained`,
      ...(d.size_difference ? [`sizes differ: ${d.size_difference}`] : []),
      `diff image ${images.diff_image}`,
      ...(notes.length > 0 ? [`${notes.length} note${notes.length === 1 ? "" : "s"} in the file`] : []),
    ];
    return finish({ ...base, visual }, `${summary.join("; ")}.`);
  }
}

function hintResult(h: ElementHint & { offsetWithin?: { x: number; y: number } }) {
  return {
    tag: h.tag,
    id: h.id,
    classes: h.classes,
    bbox: h.bbox,
    ...(h.intersectionArea !== undefined ? { intersection_area: h.intersectionArea } : {}),
    ...(h.intersectionRatio !== undefined ? { intersection_ratio: h.intersectionRatio } : {}),
    ...(h.nearestNamedAncestor ? { nearest_named_ancestor: h.nearestNamedAncestor } : {}),
    ...(h.offsetWithin ? { offset_within: h.offsetWithin } : {}),
  };
}
