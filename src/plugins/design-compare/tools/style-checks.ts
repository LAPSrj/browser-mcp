import type { Page } from "playwright";
import { locate } from "../../../utils/frames.js";
import { hasFramePierce } from "../../../utils/locator.js";

// The CSS and layout checks of design_audit: each element's computed styles
// against the design's values, and gaps and containment between elements.
// Every selector takes the full selector syntax (CSS, role=, text=, >>> into
// iframes). Boxes are in page px (from the page's top-left), so they don't
// depend on the scroll position.

export interface PseudoElementExpected {
  "::before"?: Record<string, string>;
  "::after"?: Record<string, string>;
}

export interface StyleElement {
  name: string;
  selector: string;
  expected: Record<string, string>;
  pseudo_elements?: PseudoElementExpected;
  expected_tag?: string;
  expected_text?: string;
}

export interface GapCheck {
  between: [string, string];
  expected: string;
  axis: "vertical" | "horizontal";
}

export interface ContainmentCheck {
  child: string;
  parent: string;
  expect_clipped: boolean;
}

export interface LayoutChecks {
  gaps?: GapCheck[];
  containment?: ContainmentCheck[];
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface PropertyResult {
  property: string;
  expected: string;
  actual: string;
  match: boolean;
  delta?: string;
}

interface PseudoElementResult {
  pseudo: string;
  found: boolean;
  results: PropertyResult[];
  matches: number;
  mismatches: number;
}

export interface ElementResult {
  name: string;
  selector: string;
  found: boolean;
  match_count: number;
  /** The selector used, when the element was found inside an iframe. */
  frame_selector?: string;
  /** Why the selector couldn't be resolved (e.g. it matches inside several iframes). */
  error?: string;
  /** In page px. */
  bounding_box?: Box;
  results: PropertyResult[];
  pseudo_elements?: PseudoElementResult[];
  font_warnings?: Array<{ property: string; font: string }>;
  tag_mismatch?: { expected: string; actual: string };
  text_mismatch?: { expected: string; actual: string };
  matches: number;
  mismatches: number;
}

interface GapResult {
  between: [string, string];
  axis: string;
  expected: string;
  actual: string;
  match: boolean;
  delta?: string;
  error?: string;
}

interface ContainmentResult {
  child: string;
  parent: string;
  contained: boolean;
  expect_clipped: boolean;
  match: boolean;
  overflow?: { top?: number; right?: number; bottom?: number; left?: number };
  error?: string;
}

export interface LayoutResult {
  gaps?: GapResult[];
  containment?: ContainmentResult[];
}

export interface StyleCheckResult {
  elements: ElementResult[];
  layout?: LayoutResult;
  summary: {
    total_elements: number;
    elements_found: number;
    total_properties: number;
    property_matches: number;
    property_mismatches: number;
    layout_checks?: number;
    layout_passed?: number;
    layout_failed?: number;
  };
}

const COLOR_PROPERTIES = new Set([
  "color", "background-color", "border-color", "border-top-color",
  "border-right-color", "border-bottom-color", "border-left-color",
  "outline-color", "text-decoration-color", "box-shadow", "fill", "stroke",
]);

const KEYWORD_PROPERTIES = new Set([
  "font-weight", "text-transform", "display", "position", "visibility",
  "overflow", "overflow-x", "overflow-y", "flex-direction", "flex-wrap",
  "justify-content", "align-items", "align-self", "text-align", "white-space",
  "word-break", "box-sizing", "float", "clear", "cursor", "pointer-events",
  "font-style", "text-decoration-line", "text-decoration-style",
  "list-style-type", "border-style", "border-top-style", "border-right-style",
  "border-bottom-style", "border-left-style",
]);

/** Dimensions within this many px match; larger requests are capped at 2. */
export const MAX_TOLERANCE = 2;

interface ReadArgs {
  properties: string[];
  expected: Record<string, string>;
  beforeProps: string[] | null;
  beforeValues: Record<string, string> | null;
  afterProps: string[] | null;
  afterValues: Record<string, string> | null;
}

interface ElementData {
  count: number;
  styles: Record<string, string>;
  resolvedExpected: Record<string, string>;
  rect: Box;
  pseudoBefore: Record<string, string> | null;
  pseudoAfter: Record<string, string> | null;
  resolvedPseudoBefore: Record<string, string> | null;
  resolvedPseudoAfter: Record<string, string> | null;
  pseudoBeforeExists: boolean;
  pseudoAfterExists: boolean;
  fontChecks: Array<{ property: string; font: string }>;
  tag: string;
  textContent: string;
  direction: string;
}

/**
 * Runs in the page on every element a selector matches; reads the first.
 * Expected values are resolved to computed form on a hidden clone of the
 * element (so "1.5rem" compares with "24px").
 */
function readFirstInPage(els: Element[], args: ReadArgs): ElementData | null {
  if (els.length === 0) return null;
  const el = els[0];
  const resolve = (expected: Record<string, string>, properties: string[]) => {
    const parent = el.parentElement ?? document.body;
    const clone = document.createElement(el.tagName.toLowerCase());
    clone.style.cssText = "position:fixed;left:-99999px;top:-99999px;visibility:hidden;pointer-events:none;";
    clone.style.setProperty("font-size", getComputedStyle(el).getPropertyValue("font-size"));
    for (const [prop, val] of Object.entries(expected)) clone.style.setProperty(prop, val);
    parent.appendChild(clone);
    const resolved: Record<string, string> = {};
    const cc = getComputedStyle(clone);
    for (const prop of properties) resolved[prop] = cc.getPropertyValue(prop);
    parent.removeChild(clone);
    return resolved;
  };
  const computed = getComputedStyle(el);
  const styles: Record<string, string> = {};
  for (const prop of args.properties) styles[prop] = computed.getPropertyValue(prop);

  const fontChecks: Array<{ property: string; font: string }> = [];
  for (const prop of ["font-family", "font"]) {
    if (!args.properties.includes(prop)) continue;
    // Style and weight pick the face the element renders with; size and family alone test the regular face.
    const face = `${computed.getPropertyValue("font-style")} ${computed.getPropertyValue("font-weight")} ${computed.getPropertyValue("font-size")}`;
    const text = el.textContent?.trim() || " ";
    const families = computed.getPropertyValue("font-family").split(",").map((f) => f.trim().replace(/^["']|["']$/g, ""));
    for (const family of families) {
      if (!document.fonts.check(`${face} "${family}"`, text)) fontChecks.push({ property: prop, font: family });
    }
  }

  const pseudo = (which: "::before" | "::after", props: string[] | null, values: Record<string, string> | null) => {
    if (!props) return { styles: null, resolved: null, exists: false };
    const pc = getComputedStyle(el, which);
    const content = pc.getPropertyValue("content");
    const s: Record<string, string> = {};
    for (const prop of props) s[prop] = pc.getPropertyValue(prop);
    return { styles: s, resolved: values ? resolve(values, props) : null, exists: content !== "none" && content !== "" };
  };
  const before = pseudo("::before", args.beforeProps, args.beforeValues);
  const after = pseudo("::after", args.afterProps, args.afterValues);
  const r = el.getBoundingClientRect();
  return {
    count: els.length,
    styles,
    resolvedExpected: resolve(args.expected, args.properties),
    rect: { x: r.x + window.scrollX, y: r.y + window.scrollY, width: r.width, height: r.height },
    pseudoBefore: before.styles,
    pseudoAfter: after.styles,
    resolvedPseudoBefore: before.resolved,
    resolvedPseudoAfter: after.resolved,
    pseudoBeforeExists: before.exists,
    pseudoAfterExists: after.exists,
    fontChecks,
    tag: el.tagName.toLowerCase(),
    textContent: (el.textContent ?? "").trim().slice(0, 200),
    direction: computed.getPropertyValue("direction"),
  };
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const roundBox = (b: Box): Box => ({ x: round2(b.x), y: round2(b.y), width: round2(b.width), height: round2(b.height) });

/** The first match's box in page px, through the main frame for elements inside iframes. */
async function pageBox(page: Page, locator: ReturnType<Page["locator"]>): Promise<Box | null> {
  const box = await locator.boundingBox().catch(() => null);
  if (!box) return null;
  const scroll = await page.evaluate(() => ({ x: scrollX, y: scrollY }));
  return { x: box.x + scroll.x, y: box.y + scroll.y, width: box.width, height: box.height };
}

async function readElement(page: Page, el: StyleElement): Promise<{ data: ElementData | null; frame_selector?: string; error?: string }> {
  let found;
  try {
    found = await locate(page, el.selector);
  } catch (e) {
    return { data: null, error: (e as Error).message };
  }
  const args: ReadArgs = {
    properties: Object.keys(el.expected),
    expected: el.expected,
    beforeProps: el.pseudo_elements?.["::before"] ? Object.keys(el.pseudo_elements["::before"]) : null,
    beforeValues: el.pseudo_elements?.["::before"] ?? null,
    afterProps: el.pseudo_elements?.["::after"] ? Object.keys(el.pseudo_elements["::after"]) : null,
    afterValues: el.pseudo_elements?.["::after"] ?? null,
  };
  let data: ElementData | null;
  try {
    data = await found.locator.evaluateAll(readFirstInPage, args);
  } catch (e) {
    return { data: null, error: (e as Error).message.split("\n")[0] };
  }
  const frame_selector = found.selector !== el.selector ? found.selector : undefined;
  // getBoundingClientRect inside an iframe is relative to that frame.
  if (data && hasFramePierce(found.selector)) {
    const box = await pageBox(page, found.locator.first());
    if (box) data.rect = box;
  }
  return { data, ...(frame_selector ? { frame_selector } : {}) };
}

/** Page-px boxes of each selector's first match (null when it matches nothing). */
export async function selectorBoxes(page: Page, selectors: string[]): Promise<Map<string, Box | null>> {
  const out = new Map<string, Box | null>();
  for (const sel of new Set(selectors)) {
    try {
      const found = await locate(page, sel);
      out.set(sel, await pageBox(page, found.locator.first()));
    } catch {
      out.set(sel, null);
    }
  }
  return out;
}

/** Page-px boxes of every match of each selector. */
export async function allSelectorBoxes(page: Page, selectors: string[]): Promise<Array<{ selector: string; box: Box }>> {
  const out: Array<{ selector: string; box: Box }> = [];
  for (const sel of new Set(selectors)) {
    let found;
    try {
      found = await locate(page, sel);
    } catch {
      continue;
    }
    for (const el of await found.locator.all()) {
      const box = await pageBox(page, el);
      if (box && box.width > 0 && box.height > 0) out.push({ selector: sel, box: roundBox(box) });
    }
  }
  return out;
}

export async function runStyleChecks(
  page: Page,
  elements: StyleElement[],
  layout: LayoutChecks | undefined,
  tolerance: number,
): Promise<StyleCheckResult> {
  let totalMatches = 0;
  let totalMismatches = 0;
  let totalProperties = 0;
  let elementsFound = 0;

  const elementResults: ElementResult[] = [];
  for (const el of elements) {
    const { data, frame_selector, error } = await readElement(page, el);
    if (!data) {
      const propCount = countExpectedProperties(el);
      totalProperties += propCount;
      totalMismatches += propCount;
      elementResults.push({
        name: el.name,
        selector: el.selector,
        found: false,
        match_count: 0,
        ...(error ? { error } : {}),
        results: Object.entries(el.expected).map(([property, expected]) => ({
          property, expected, actual: "(element not found)", match: false,
        })),
        matches: 0,
        mismatches: propCount,
      });
      continue;
    }

    elementsFound++;
    let elMatches = 0;
    let elMismatches = 0;
    const results: PropertyResult[] = Object.entries(el.expected).map(([property, expectedValue]) => {
      const actualValue = data.styles[property] ?? "";
      const resolved = data.resolvedExpected[property] ?? expectedValue;
      totalProperties++;
      const match = compareValues(property, resolved, actualValue, tolerance, data.direction);
      if (match) { elMatches++; totalMatches++; } else { elMismatches++; totalMismatches++; }
      return {
        property, expected: expectedValue, actual: actualValue, match,
        ...(match ? {} : { delta: computeDelta(property, resolved, actualValue) }),
      };
    });

    const pseudoResults: PseudoElementResult[] = [];
    const pairs: Array<["::before" | "::after", Record<string, string> | null, Record<string, string> | null, boolean]> = [
      ["::before", data.pseudoBefore, data.resolvedPseudoBefore, data.pseudoBeforeExists],
      ["::after", data.pseudoAfter, data.resolvedPseudoAfter, data.pseudoAfterExists],
    ];
    for (const [which, actual, resolved, exists] of pairs) {
      const expected = el.pseudo_elements?.[which];
      if (!expected || !actual) continue;
      const pr = comparePseudoElement(which, expected, actual, resolved, exists, tolerance, data.direction);
      pseudoResults.push(pr);
      totalProperties += pr.results.length;
      totalMatches += pr.matches;
      totalMismatches += pr.mismatches;
      elMatches += pr.matches;
      elMismatches += pr.mismatches;
    }

    const tagMismatch = el.expected_tag && data.tag !== el.expected_tag.toLowerCase()
      ? { expected: el.expected_tag.toLowerCase(), actual: data.tag }
      : undefined;
    const expectedText = el.expected_text?.trim().slice(0, 200);
    const textMismatch = expectedText !== undefined && data.textContent !== expectedText
      ? { expected: expectedText, actual: data.textContent }
      : undefined;

    elementResults.push({
      name: el.name,
      selector: el.selector,
      found: true,
      match_count: data.count,
      ...(frame_selector ? { frame_selector } : {}),
      bounding_box: roundBox(data.rect),
      results,
      ...(pseudoResults.length > 0 ? { pseudo_elements: pseudoResults } : {}),
      ...(data.fontChecks.length > 0 ? { font_warnings: data.fontChecks } : {}),
      ...(tagMismatch ? { tag_mismatch: tagMismatch } : {}),
      ...(textMismatch ? { text_mismatch: textMismatch } : {}),
      matches: elMatches,
      mismatches: elMismatches,
    });
  }

  let layoutResult: LayoutResult | undefined;
  let layoutChecks = 0;
  let layoutPassed = 0;
  let layoutFailed = 0;
  const count = (match: boolean) => {
    layoutChecks++;
    if (match) layoutPassed++;
    else layoutFailed++;
  };

  if (layout && (layout.gaps?.length || layout.containment?.length)) {
    layoutResult = {};
    const boxes = await selectorBoxes(page, [
      ...(layout.gaps ?? []).flatMap((g) => g.between),
      ...(layout.containment ?? []).flatMap((c) => [c.child, c.parent]),
    ]);

    if (layout.gaps?.length) {
      layoutResult.gaps = layout.gaps.map((g) => {
        const a = boxes.get(g.between[0]);
        const b = boxes.get(g.between[1]);
        if (!a || !b) {
          count(false);
          return {
            between: g.between, axis: g.axis, expected: g.expected, actual: "(element not found)", match: false,
            error: `Selector not found: ${!a ? g.between[0] : g.between[1]}`,
          };
        }
        const gap = round2(g.axis === "vertical" ? b.y - (a.y + a.height) : b.x - (a.x + a.width));
        const expectedNum = parseNumericValue(g.expected.trim().toLowerCase());
        const match = expectedNum !== null && Math.abs(gap - expectedNum.value) <= tolerance;
        count(match);
        const actual = `${gap}px`;
        return {
          between: g.between, axis: g.axis, expected: g.expected, actual, match,
          ...(match ? {} : { delta: computeDelta("gap", g.expected, actual) }),
        };
      });
    }

    if (layout.containment?.length) {
      layoutResult.containment = layout.containment.map((c) => {
        const child = boxes.get(c.child);
        const parent = boxes.get(c.parent);
        if (!child || !parent) {
          count(false);
          return {
            child: c.child, parent: c.parent, contained: false, expect_clipped: c.expect_clipped, match: false,
            error: `Selector not found: ${!child ? c.child : c.parent}`,
          };
        }
        const overflow: { top?: number; right?: number; bottom?: number; left?: number } = {};
        const top = parent.y - child.y;
        const right = child.x + child.width - (parent.x + parent.width);
        const bottom = child.y + child.height - (parent.y + parent.height);
        const left = parent.x - child.x;
        if (top > tolerance) overflow.top = round2(top);
        if (right > tolerance) overflow.right = round2(right);
        if (bottom > tolerance) overflow.bottom = round2(bottom);
        if (left > tolerance) overflow.left = round2(left);
        const contained = Object.keys(overflow).length === 0;
        const match = c.expect_clipped ? !contained : contained;
        count(match);
        return {
          child: c.child, parent: c.parent, contained, expect_clipped: c.expect_clipped, match,
          ...(contained ? {} : { overflow }),
        };
      });
    }
  }

  return {
    elements: elementResults,
    ...(layoutResult ? { layout: layoutResult } : {}),
    summary: {
      total_elements: elements.length,
      elements_found: elementsFound,
      total_properties: totalProperties,
      property_matches: totalMatches,
      property_mismatches: totalMismatches,
      ...(layoutChecks > 0 ? { layout_checks: layoutChecks, layout_passed: layoutPassed, layout_failed: layoutFailed } : {}),
    },
  };
}

function countExpectedProperties(el: StyleElement): number {
  let count = Object.keys(el.expected).length;
  if (el.pseudo_elements?.["::before"]) count += Object.keys(el.pseudo_elements["::before"]).length;
  if (el.pseudo_elements?.["::after"]) count += Object.keys(el.pseudo_elements["::after"]).length;
  return count;
}

function comparePseudoElement(
  pseudo: string,
  expected: Record<string, string>,
  actual: Record<string, string>,
  resolved: Record<string, string> | null,
  exists: boolean,
  tolerance: number,
  direction: string,
): PseudoElementResult {
  if (!exists) {
    return {
      pseudo,
      found: false,
      results: Object.entries(expected).map(([property, exp]) => ({
        property, expected: exp, actual: "(pseudo-element not rendered)", match: false,
      })),
      matches: 0,
      mismatches: Object.keys(expected).length,
    };
  }
  let matches = 0;
  let mismatches = 0;
  const results: PropertyResult[] = Object.entries(expected).map(([property, expectedValue]) => {
    const actualValue = actual[property] ?? "";
    const resolvedExpected = resolved?.[property] ?? expectedValue;
    const match = compareValues(property, resolvedExpected, actualValue, tolerance, direction);
    if (match) matches++;
    else mismatches++;
    return {
      property, expected: expectedValue, actual: actualValue, match,
      ...(match ? {} : { delta: computeDelta(property, resolvedExpected, actualValue) }),
    };
  });
  return { pseudo, found: true, results, matches, mismatches };
}

function compareValues(property: string, expected: string, actual: string, tolerance: number, direction: string): boolean {
  const e = expected.trim().toLowerCase();
  const a = actual.trim().toLowerCase();
  if (e === a) return true;
  if (property === "font-family" || property === "font") return compareFontFamily(e, a);
  if (COLOR_PROPERTIES.has(property)) return colorsMatch(e, a);
  if (property === "text-align") return normalizeTextAlign(e, direction) === normalizeTextAlign(a, direction);
  if (KEYWORD_PROPERTIES.has(property)) return e === a;
  const en = parseNumericValue(e);
  const an = parseNumericValue(a);
  if (en !== null && an !== null && en.unit === an.unit) return Math.abs(en.value - an.value) <= tolerance;
  return false;
}

function computeDelta(property: string, expected: string, actual: string): string {
  if (COLOR_PROPERTIES.has(property)) return `expected '${expected}' got '${actual}'`;
  const en = parseNumericValue(expected.trim().toLowerCase());
  const an = parseNumericValue(actual.trim().toLowerCase());
  if (en !== null && an !== null && en.unit === an.unit) {
    const diff = an.value - en.value;
    return `${diff > 0 ? "+" : ""}${round2(diff)}${an.unit}`;
  }
  return `expected '${expected}' got '${actual}'`;
}

function parseNumericValue(value: string): { value: number; unit: string } | null {
  const m = value.match(/^(-?\d+(?:\.\d+)?)\s*(px|em|rem|%|vh|vw|pt|cm|mm|in|deg|s|ms)?$/);
  if (!m) return null;
  return { value: parseFloat(m[1]), unit: m[2] ?? "" };
}

/** start/end mean left/right in a left-to-right element and right/left in a right-to-left one. */
function normalizeTextAlign(value: string, direction: string): string {
  const rtl = direction.trim().toLowerCase() === "rtl";
  if (value === "start") return rtl ? "right" : "left";
  if (value === "end") return rtl ? "left" : "right";
  return value;
}

interface Rgba { r: number; g: number; b: number; a: number }

const ALPHA_TOLERANCE = 0.02;

function colorsMatch(expected: string, actual: string): boolean {
  const e = parseColor(expected);
  const a = parseColor(actual);
  if (!e || !a) return expected === actual;
  return e.r === a.r && e.g === a.g && e.b === a.b && Math.abs(e.a - a.a) <= ALPHA_TOLERANCE;
}

function parseColor(color: string): Rgba | null {
  return parseHexColor(color) ?? parseRgbColor(color) ?? parseRgbColor(NAMED_COLORS[color] ?? "");
}

function parseHexColor(color: string): Rgba | null {
  const m = color.match(/^#([0-9a-f]{3,8})$/);
  if (!m) return null;
  let hex = m[1];
  if (hex.length === 3) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
  else if (hex.length === 4) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2] + hex[3] + hex[3];
  const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
  return { r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16), a };
}

function parseRgbColor(color: string): Rgba | null {
  const m = color.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/);
  if (!m) return null;
  return { r: parseInt(m[1]), g: parseInt(m[2]), b: parseInt(m[3]), a: m[4] !== undefined ? parseFloat(m[4]) : 1 };
}

const NAMED_COLORS: Record<string, string> = {
  white: "rgb(255,255,255)", black: "rgb(0,0,0)", red: "rgb(255,0,0)",
  green: "rgb(0,128,0)", blue: "rgb(0,0,255)", transparent: "rgba(0,0,0,0)",
};

function compareFontFamily(expected: string, actual: string): boolean {
  const stack = (v: string) => v.split(",").map((f) => f.trim().replace(/^["']|["']$/g, "").toLowerCase());
  const e = stack(expected);
  if (e.length === 0) return false;
  return e[0] === stack(actual)[0];
}
