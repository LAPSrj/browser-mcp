import type { Locator, Page } from "playwright";
import { walkAccessibilityTree } from "../../../utils/a11y-walker.js";
import { childFrames, frameContentBox, framePath } from "../../../utils/frames.js";
import { withTarget, type TargetParams } from "../../../utils/target.js";
import { json, err } from "../../../utils/result.js";
import { firstMatch, matchFields } from "./first-match.js";

export type A11yRuleName =
  | "section-has-name"
  | "details-summary-has-heading"
  | "region-has-roledescription"
  | "button-has-name"
  | "img-has-alt"
  | "form-control-has-label";

const ALL_RULES: A11yRuleName[] = [
  "section-has-name",
  "details-summary-has-heading",
  "region-has-roledescription",
  "button-has-name",
  "img-has-alt",
  "form-control-has-label",
];

export interface AccessibilitySnapshotParams extends TargetParams {
  /** Selector to scope the snapshot and the rules (default: body). */
  scope?: string;
  /** When provided, run these a11y rule checks and return pass/fail per rule. */
  assert_rules?: A11yRuleName[];
  /** If true, omit the full tree output (useful when you only want assert results). */
  skip_tree?: boolean;
  /** Replace the full tree with a role/depth aggregate. Rule results stay full. */
  summary_only?: boolean;
}

interface A11yRuleFinding {
  rule: A11yRuleName;
  passed: boolean;
  failures: Array<{ selector: string; reason: string }>;
}

export async function accessibilitySnapshotTool(params: AccessibilitySnapshotParams) {
  const { scope, assert_rules, skip_tree = false, summary_only = false } = params;

  return withTarget(params, { tool: "accessibility_snapshot" }, async ({ page }) => {
    let root: Locator = page.locator("body").first();
    const result: Record<string, unknown> = {};
    if (scope) {
      const m = await firstMatch(page, scope);
      if (!m) return err(`scope ${scope} matches nothing on the page.`);
      root = m.locator;
      Object.assign(result, matchFields(scope, m));
    }

    if (assert_rules && assert_rules.length > 0) {
      const findings = await runA11yRules(root, assert_rules);
      result.rules = {
        passed: findings.filter((f) => f.passed).length,
        failed: findings.filter((f) => !f.passed).length,
        results: findings,
      };
    }

    if (!skip_tree) {
      const snapshot = await walkAccessibilityTree(root);
      // The page walk stops at <iframe>, so a whole-page snapshot adds each
      // laid-out iframe's own tree, labelled with its selector prefix.
      const iframes = scope ? [] : await iframeTrees(page);
      if (!snapshot) {
        result.tree = null;
      } else if (summary_only) {
        const stats = summarizeA11yTree(snapshot as Record<string, unknown>);
        result.summary = {
          root_role: (snapshot as { role?: string }).role ?? null,
          total_nodes: stats.totalNodes,
          max_depth: stats.maxDepth,
          by_role: stats.byRole,
          heading_count: stats.headingCount,
          landmark_count: stats.landmarkCount,
          named_node_count: stats.namedNodeCount,
        };
        if (iframes.length > 0) {
          result.iframes = iframes.map((f) => ({
            frame: f.frame,
            url: f.url,
            total_nodes: summarizeA11yTree(f.tree as Record<string, unknown>).totalNodes,
          }));
        }
      } else {
        result.tree = snapshot;
        if (iframes.length > 0) result.iframes = iframes;
      }
      if (iframes.length > 0 && !summary_only) {
        return {
          ...json(result),
          content: [
            ...json(result).content,
            {
              type: "text",
              text:
                `To act on an element inside an iframe, put its frame value and " >>> " before the selector, ` +
                `e.g. \`${iframes[0].frame} >>> role=button[name="…"]\`.`,
            },
          ],
        };
      }
    }
    return json(result);
  });
}

async function iframeTrees(page: Page): Promise<Array<{ frame: string; url: string; tree: unknown }>> {
  const out: Array<{ frame: string; url: string; tree: unknown }> = [];
  for (const frame of childFrames(page)) {
    if (!(await frameContentBox(frame))) continue;
    const tree = await walkAccessibilityTree(frame).catch(() => null);
    if (tree) out.push({ frame: await framePath(frame), url: frame.url(), tree });
  }
  return out;
}

async function runA11yRules(scope: Locator, rules: A11yRuleName[]): Promise<A11yRuleFinding[]> {
  return scope.evaluate(
    (root, rules) => {

      function shortId(el: Element): string {
        const tag = el.tagName.toLowerCase();
        if (el.id) return `${tag}#${el.id}`;
        const cls = el.getAttribute("class");
        if (cls) {
          const first = cls.split(/\s+/).find(Boolean);
          if (first) return `${tag}.${first}`;
        }
        return tag;
      }

      function hasAccessibleName(el: Element): boolean {
        if (el.getAttribute("aria-label")?.trim()) return true;
        const labelledby = el.getAttribute("aria-labelledby");
        if (labelledby) {
          for (const id of labelledby.split(/\s+/)) {
            const ref = document.getElementById(id);
            if (ref && (ref.textContent ?? "").trim()) return true;
          }
        }
        return false;
      }

      function hasHeadingChild(el: Element): boolean {
        return !!el.querySelector(":scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6, :scope > [role=\"heading\"]");
      }

      function matchAll(selector: string): Element[] {
        return [...(root.matches(selector) ? [root] : []), ...Array.from(root.querySelectorAll(selector))];
      }

      const results: Array<{ rule: string; passed: boolean; failures: Array<{ selector: string; reason: string }> }> = [];

      for (const rule of rules) {
        const failures: Array<{ selector: string; reason: string }> = [];
        switch (rule) {
          case "section-has-name": {
            for (const el of matchAll("section, [role=\"region\"]")) {
              if (!hasAccessibleName(el)) {
                failures.push({ selector: shortId(el), reason: "missing aria-label / aria-labelledby" });
              }
            }
            break;
          }
          case "details-summary-has-heading": {
            for (const el of matchAll("details > summary")) {
              if (!hasHeadingChild(el)) {
                failures.push({ selector: shortId(el), reason: "no heading child (h1-h6 or role=heading)" });
              }
            }
            break;
          }
          case "region-has-roledescription": {
            for (const el of matchAll("[role=\"region\"]")) {
              if (!el.getAttribute("aria-roledescription")?.trim()) {
                failures.push({ selector: shortId(el), reason: "missing aria-roledescription" });
              }
            }
            break;
          }
          case "button-has-name": {
            for (const el of matchAll("button, [role=\"button\"]")) {
              const txt = (el.textContent ?? "").trim();
              if (!txt && !hasAccessibleName(el)) {
                failures.push({ selector: shortId(el), reason: "empty textContent and no aria-label" });
              }
            }
            break;
          }
          case "img-has-alt": {
            for (const el of matchAll("img")) {
              if (el.getAttribute("alt") === null) {
                failures.push({ selector: shortId(el), reason: "missing alt attribute" });
              }
            }
            break;
          }
          case "form-control-has-label": {
            for (const el of matchAll("input:not([type=\"hidden\"]):not([type=\"submit\"]):not([type=\"button\"]), select, textarea")) {
              if (hasAccessibleName(el)) continue;
              const id = el.getAttribute("id");
              if (id && document.querySelector(`label[for="${id}"]`)) continue;
              if (el.closest("label")) continue;
              failures.push({ selector: shortId(el), reason: "no associated <label> and no aria-label" });
            }
            break;
          }
        }
        results.push({ rule, passed: failures.length === 0, failures });
      }
      return results;
    },
    rules,
  ) as Promise<A11yRuleFinding[]>;
}

export const A11Y_RULE_NAMES = ALL_RULES;

const LANDMARK_ROLES = new Set([
  "banner", "complementary", "contentinfo", "form",
  "main", "navigation", "region", "search",
]);

function summarizeA11yTree(node: Record<string, unknown>): {
  totalNodes: number;
  maxDepth: number;
  byRole: Record<string, number>;
  headingCount: number;
  landmarkCount: number;
  namedNodeCount: number;
} {
  const byRole: Record<string, number> = {};
  let totalNodes = 0;
  let maxDepth = 0;
  let headingCount = 0;
  let landmarkCount = 0;
  let namedNodeCount = 0;

  function walk(n: Record<string, unknown>, depth: number) {
    totalNodes++;
    if (depth > maxDepth) maxDepth = depth;
    const role = typeof n.role === "string" ? n.role : "?";
    byRole[role] = (byRole[role] ?? 0) + 1;
    if (role === "heading") headingCount++;
    if (LANDMARK_ROLES.has(role)) landmarkCount++;
    if (typeof n.name === "string" && n.name.length > 0) namedNodeCount++;
    const children = n.children;
    if (Array.isArray(children)) {
      for (const c of children) {
        if (c && typeof c === "object") walk(c as Record<string, unknown>, depth + 1);
      }
    }
  }

  walk(node, 0);
  return { totalNodes, maxDepth, byRole, headingCount, landmarkCount, namedNodeCount };
}
