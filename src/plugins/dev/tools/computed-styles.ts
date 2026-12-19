import type { BrowserContext, Locator, Page } from "playwright";
import { withTarget, type TargetParams } from "../../../utils/target.js";
import { json, err, withNotes } from "../../../utils/result.js";
import { firstMatch, matchFields } from "./first-match.js";

export interface ComputedStylesParams extends TargetParams {
  selector: string;
  filter?: "all" | "non-default";
  properties?: string[];
  include_source?: boolean;
  include_inherited?: boolean;
  /** Kebab-case property to expected computed value; the result says pass or fail per property. */
  expected?: Record<string, string>;
  tolerance_px?: number;
}

interface StyleEntry {
  value: string;
  source?: string;
  selector?: string;
  inherited?: boolean;
}

interface StylesResult {
  tag: string;
  property_count: number;
  total_computed?: number;
  styles: Record<string, string> | Record<string, StyleEntry>;
  inherited_chain?: InheritedEntry[];
}

interface InheritedEntry {
  tag: string;
  selector: string;
  properties: Record<string, StyleEntry>;
}

function valuesMatch(expected: string, actual: string, tolerancePx: number): "exact" | "tolerance" | false {
  if (expected === actual) return "exact";
  if (tolerancePx <= 0) return false;
  const expNum = parseFloat(expected);
  const actNum = parseFloat(actual);
  if (isNaN(expNum) || isNaN(actNum)) return false;
  const expUnit = expected.replace(/^[\d.\-+]+/, "");
  const actUnit = actual.replace(/^[\d.\-+]+/, "");
  if (expUnit !== actUnit) return false;
  return Math.abs(expNum - actNum) <= tolerancePx ? "tolerance" : false;
}

/** Compare each expected property with its computed value. */
function checkExpected(expected: Record<string, string>, actual: Record<string, string>, tolerancePx: number) {
  const failures: Array<{ property: string; expected: string; actual: string }> = [];
  const within_tolerance: Array<{ property: string; expected: string; actual: string }> = [];
  for (const [property, exp] of Object.entries(expected)) {
    const act = actual[property] ?? "";
    const m = valuesMatch(exp, act, tolerancePx);
    if (!m) failures.push({ property, expected: exp, actual: act });
    else if (m === "tolerance") within_tolerance.push({ property, expected: exp, actual: act });
  }
  const total = Object.keys(expected).length;
  return {
    passed: failures.length === 0,
    total,
    matched: total - failures.length,
    failed: failures.length,
    ...(failures.length > 0 ? { failures } : {}),
    ...(within_tolerance.length > 0 ? { within_tolerance } : {}),
    ...(tolerancePx > 0 ? { tolerance_px: tolerancePx } : {}),
  };
}

export async function computedStylesTool(params: ComputedStylesParams) {
  const { selector, filter = "non-default", include_source = false, include_inherited = false, expected, tolerance_px = 0 } = params;
  if (expected && Object.keys(expected).length === 0) return err("expected must name at least one CSS property.");
  if (include_inherited && !include_source) return err("include_inherited works only with include_source: true.");
  // With expected and no properties or filter of its own, read only the expected properties.
  const properties =
    params.properties || !expected || params.filter
      ? [...new Set([...(params.properties ?? []), ...(params.properties && expected ? Object.keys(expected) : [])])]
      : Object.keys(expected);
  const props = properties.length > 0 ? properties : undefined;

  return withTarget(params, { tool: "computed_styles" }, async ({ page, context }) => {
    const m = await firstMatch(page, selector);
    if (!m) return err(`${selector} matches nothing on the page.`);
    const notes: string[] = [];

    let result: StylesResult;
    const chromium = context.browser()?.browserType().name() === "chromium";
    if (include_source && chromium && m.selector === selector) {
      result = await getStylesWithSource(page, context, m.locator, filter, props, include_inherited);
    } else {
      result = await getComputedStyles(m.locator, filter, props);
      if (include_source) {
        notes.push(
          m.selector !== selector
            ? "include_source doesn't reach inside iframes, so the result has no source files."
            : "include_source needs Chromium's DevTools protocol, which this browser doesn't have, so the result has no source files.",
        );
      }
    }

    const out: Record<string, unknown> = { selector, ...matchFields(selector, m), ...result };
    if (expected) {
      const actual: Record<string, string> = {};
      const styles = await getComputedStyles(m.locator, "all", Object.keys(expected));
      for (const [k, v] of Object.entries(styles.styles)) actual[k] = typeof v === "string" ? v : v.value;
      out.check = checkExpected(expected, actual, tolerance_px);
    }
    const check = out.check as { passed: boolean; failed: number } | undefined;
    return {
      ...withNotes(json(out), notes),
      ...(check ? { _summary: check.passed ? "Every expected property matches." : `${check.failed} expected properties don't match.` } : {}),
    };
  });
}

async function getComputedStyles(
  el: Locator,
  filter: "all" | "non-default",
  properties?: string[],
): Promise<StylesResult> {
  return el.evaluate(
    (el, { filterMode, props }) => {
      const computed = getComputedStyle(el);
      const tag = el.tagName.toLowerCase();

      // Specific properties requested — just return those
      if (props && props.length > 0) {
        const styles: Record<string, string> = {};
        for (const prop of props) {
          styles[prop] = computed.getPropertyValue(prop);
        }
        return { tag, property_count: props.length, styles };
      }

      // Collect all computed properties
      const allStyles: Record<string, string> = {};
      for (let i = 0; i < computed.length; i++) {
        const prop = computed[i];
        allStyles[prop] = computed.getPropertyValue(prop);
      }

      if (filterMode === "all") {
        return {
          tag,
          property_count: Object.keys(allStyles).length,
          styles: allStyles,
        };
      }

      // Non-default: diff against a fresh reference element of the same tag
      const container = document.createElement("div");
      container.style.cssText =
        "position:fixed;left:-99999px;top:-99999px;visibility:hidden;all:initial;";
      document.body.appendChild(container);

      const ref = document.createElement(tag);
      // Copy attributes that affect default styles
      for (const attr of ["type", "role", "contenteditable"]) {
        if (el.hasAttribute(attr)) ref.setAttribute(attr, el.getAttribute(attr)!);
      }
      container.appendChild(ref);

      const refComputed = getComputedStyle(ref);
      const nonDefault: Record<string, string> = {};

      for (const prop of Object.keys(allStyles)) {
        if (allStyles[prop] !== refComputed.getPropertyValue(prop)) {
          nonDefault[prop] = allStyles[prop];
        }
      }

      document.body.removeChild(container);

      return {
        tag,
        property_count: Object.keys(nonDefault).length,
        total_computed: Object.keys(allStyles).length,
        styles: nonDefault,
      };
    },
    { filterMode: filter, props: properties },
  );
}

async function getStylesWithSource(
  page: Page,
  context: BrowserContext,
  el: Locator,
  filter: "all" | "non-default",
  properties?: string[],
  includeInherited?: boolean,
): Promise<StylesResult> {
  // CDP finds nodes by CSS only, so give it the element's child-index path from <html>.
  const selector = await el.evaluate((node) => {
    const parts: string[] = [];
    for (let e: Element | null = node; e && e.parentElement; e = e.parentElement) {
      parts.unshift(`${e.tagName.toLowerCase()}:nth-child(${Array.from(e.parentElement.children).indexOf(e) + 1})`);
    }
    return ["html", ...parts].join(" > ");
  });
  const cdp = await context.newCDPSession(page);

  // Collect stylesheet headers as they are reported during CSS.enable
  const stylesheetHeaders = new Map<string, { sourceURL: string; startLine: number }>();
  cdp.on("CSS.styleSheetAdded", (event: any) => {
    const h = event.header;
    stylesheetHeaders.set(h.styleSheetId, {
      sourceURL: h.sourceURL || "",
      startLine: h.startLine ?? 0,
    });
  });

  try {
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");

    const { root } = await cdp.send("DOM.getDocument", { depth: 0 });

    const { nodeId } = await cdp.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector,
    });

    if (!nodeId) throw new Error(`Couldn't find the element through the DevTools protocol at ${selector}.`);

    // Get tag name
    const { node } = await cdp.send("DOM.describeNode", { nodeId });
    const tag = (node.localName as string) ?? "";

    // Get all computed properties (authoritative list for filtering)
    const { computedStyle } = await cdp.send("CSS.getComputedStyleForNode", { nodeId });
    const computedMap: Record<string, string> = {};
    for (const entry of computedStyle as Array<{ name: string; value: string }>) {
      computedMap[entry.name] = entry.value;
    }

    // Get matched rules for source tracing
    const matched = await cdp.send("CSS.getMatchedStylesForNode", { nodeId });

    // Resolve a source string from a rule
    function resolveSource(rule: any): string {
      const origin: string = rule.origin ?? "regular";
      if (origin === "user-agent") return "(user-agent)";
      if (origin === "inspector") return "(inspector)";

      const sheetId: string | undefined = rule.styleSheetId ?? rule.style?.styleSheetId;
      if (!sheetId) return `(${origin})`;

      const header = stylesheetHeaders.get(sheetId);
      if (!header) return `(${origin})`;

      const range = rule.style?.range;
      if (!range) {
        return header.sourceURL ? header.sourceURL : `(${origin})`;
      }

      const line = header.startLine + (range.startLine as number) + 1;
      const col = (range.startColumn as number) + 1;
      const file = header.sourceURL || "(inline <style>)";
      return `${file}:${line}:${col}`;
    }

    // Build property -> best source mapping by walking the cascade
    // CDP returns matchedCSSRules from least to most specific, so later entries win
    const propertySource = new Map<string, StyleEntry>();

    // User-agent / inherited base
    if (matched.matchedCSSRules) {
      for (const ruleMatch of matched.matchedCSSRules as any[]) {
        const rule = ruleMatch.rule;
        const selectorText: string = rule.selectorList?.text ?? "";
        const source = resolveSource(rule);

        for (const prop of (rule.style?.cssProperties ?? []) as Array<{
          name: string;
          value: string;
          disabled?: boolean;
          parsedOk?: boolean;
          important?: boolean;
        }>) {
          if (!prop.name || prop.disabled || prop.parsedOk === false) continue;
          propertySource.set(prop.name, {
            value: prop.value,
            source,
            selector: selectorText,
          });
        }
      }
    }

    // Inline styles override everything
    if (matched.inlineStyle) {
      for (const prop of (matched.inlineStyle.cssProperties ?? []) as Array<{
        name: string;
        value: string;
        disabled?: boolean;
        parsedOk?: boolean;
      }>) {
        if (!prop.name || prop.disabled || prop.parsedOk === false) continue;
        propertySource.set(prop.name, {
          value: prop.value,
          source: "(inline style)",
          selector: "(inline)",
        });
      }
    }

    // Mark inherited properties from ancestor chain
    if (includeInherited && matched.inherited) {
      for (const entry of matched.inherited as any[]) {
        for (const ruleMatch of entry.matchedCSSRules ?? []) {
          const rule = ruleMatch.rule;
          const selectorText: string = rule.selectorList?.text ?? "";
          const source = resolveSource(rule);
          for (const prop of (rule.style?.cssProperties ?? []) as Array<{
            name: string;
            value: string;
            disabled?: boolean;
            parsedOk?: boolean;
          }>) {
            if (!prop.name || prop.disabled || prop.parsedOk === false) continue;
            if (!propertySource.has(prop.name)) {
              propertySource.set(prop.name, {
                value: prop.value,
                source,
                selector: selectorText,
                inherited: true,
              });
            }
          }
        }
      }
    }

    // Determine which properties to include
    let propsToInclude: string[];
    if (properties && properties.length > 0) {
      propsToInclude = properties;
    } else if (filter === "non-default") {
      // Use the page to compute defaults for this tag
      const defaults = await page.evaluate((tagName: string) => {
        const container = document.createElement("div");
        container.style.cssText =
          "position:fixed;left:-99999px;top:-99999px;visibility:hidden;all:initial;";
        document.body.appendChild(container);
        const ref = document.createElement(tagName);
        container.appendChild(ref);
        const refComputed = getComputedStyle(ref);
        const result: Record<string, string> = {};
        for (let i = 0; i < refComputed.length; i++) {
          const p = refComputed[i];
          result[p] = refComputed.getPropertyValue(p);
        }
        document.body.removeChild(container);
        return result;
      }, tag);

      propsToInclude = Object.keys(computedMap).filter(
        (p) => computedMap[p] !== (defaults[p] ?? ""),
      );
    } else {
      propsToInclude = Object.keys(computedMap);
    }

    // Build final styles object
    const styles: Record<string, StyleEntry> = {};
    for (const prop of propsToInclude) {
      const entry = propertySource.get(prop);
      if (entry) {
        styles[prop] = entry;
      } else {
        // Computed but no matched rule — browser default or inherited without a rule
        styles[prop] = { value: computedMap[prop] ?? "", source: "(user-agent)" };
      }
    }

    // Build inheritedChain if requested
    let inheritedChain: InheritedEntry[] | undefined;
    if (includeInherited && matched.inherited) {
      inheritedChain = [];
      for (const entry of matched.inherited as any[]) {
        const ancestorNodeId: number = entry.nodeId ?? 0;
        let ancestorTag = "";
        let ancestorSelector = "";
        if (ancestorNodeId) {
          try {
            const { node: ancestorNode } = await cdp.send("DOM.describeNode", {
              nodeId: ancestorNodeId,
            });
            ancestorTag = (ancestorNode.localName as string) ?? "";
            const idAttr = (ancestorNode.attributes as string[])?.indexOf("id");
            const classAttr = (ancestorNode.attributes as string[])?.indexOf("class");
            if (idAttr !== undefined && idAttr >= 0) {
              ancestorSelector = `${ancestorTag}#${(ancestorNode.attributes as string[])[idAttr + 1]}`;
            } else if (classAttr !== undefined && classAttr >= 0) {
              ancestorSelector = `${ancestorTag}.${(ancestorNode.attributes as string[])[classAttr + 1].split(" ").join(".")}`;
            } else {
              ancestorSelector = ancestorTag;
            }
          } catch {
            ancestorTag = "(unknown)";
            ancestorSelector = "(unknown)";
          }
        }

        const chainProps: Record<string, StyleEntry> = {};
        for (const ruleMatch of entry.matchedCSSRules ?? []) {
          const rule = ruleMatch.rule;
          const selectorText: string = rule.selectorList?.text ?? "";
          const source = resolveSource(rule);
          for (const prop of (rule.style?.cssProperties ?? []) as Array<{
            name: string;
            value: string;
            disabled?: boolean;
            parsedOk?: boolean;
          }>) {
            if (!prop.name || prop.disabled || prop.parsedOk === false) continue;
            chainProps[prop.name] = { value: prop.value, source, selector: selectorText };
          }
        }

        if (Object.keys(chainProps).length > 0) {
          inheritedChain.push({ tag: ancestorTag, selector: ancestorSelector, properties: chainProps });
        }
      }
    }

    const result: StylesResult = {
      tag,
      property_count: Object.keys(styles).length,
      styles,
    };
    if (filter === "non-default" && !properties) {
      result.total_computed = Object.keys(computedMap).length;
    }
    if (inheritedChain && inheritedChain.length > 0) {
      result.inherited_chain = inheritedChain;
    }

    return result;
  } finally {
    await cdp.send("CSS.disable").catch(() => {});
    await cdp.send("DOM.disable").catch(() => {});
    await cdp.detach().catch(() => {});
  }
}
