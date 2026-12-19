import type { AxeBuilder } from "@axe-core/playwright";
import { withTarget, type TargetParams } from "../../../utils/target.js";
import { json } from "../../../utils/result.js";

export type AxeTag =
  | "wcag2a"
  | "wcag2aa"
  | "wcag2aaa"
  | "wcag21a"
  | "wcag21aa"
  | "wcag22aa"
  | "best-practice"
  | "ACT"
  | "section508"
  | "experimental";

export interface AxeAuditParams extends TargetParams {
  include?: string[];
  exclude?: string[];
  tags?: AxeTag[];
  rules?: string[];
  disable_rules?: string[];
  result_types?: Array<"violations" | "passes" | "incomplete" | "inapplicable">;
  summary_only?: boolean;
}

export async function axeAuditTool(params: AxeAuditParams) {
  const { include, exclude, tags, rules, disable_rules: disableRules, result_types: resultTypes, summary_only: summaryOnly = false } = params;

  return withTarget(params, { tool: "axe_audit" }, async ({ page }) => {
    const { AxeBuilder } = await import("@axe-core/playwright");
    let axe = new AxeBuilder({ page });
    if (include && include.length > 0) axe = axe.include(include);
    if (exclude && exclude.length > 0) axe = axe.exclude(exclude);
    if (rules && rules.length > 0) {
      axe = axe.options({ runOnly: { type: "rule", values: rules } });
    } else if (tags && tags.length > 0) {
      axe = axe.withTags(tags);
    }
    if (disableRules && disableRules.length > 0) axe = axe.disableRules(disableRules);

    const raw = await axe.analyze();

    const summary = {
      url: raw.url,
      timestamp: raw.timestamp,
      counts: {
        violations: raw.violations.length,
        passes: raw.passes.length,
        incomplete: raw.incomplete.length,
        inapplicable: raw.inapplicable.length,
      },
      violations_by_impact: countByImpact(raw.violations),
      test_engine: raw.testEngine,
    };

    const wanted = new Set(resultTypes ?? ["violations", "incomplete"]);
    const body: Record<string, unknown> = { summary };
    if (wanted.has("violations")) body.violations = compactResults(raw.violations);
    if (wanted.has("incomplete")) body.incomplete = compactResults(raw.incomplete);
    if (wanted.has("passes")) body.passes = compactResults(raw.passes);
    if (wanted.has("inapplicable")) body.inapplicable = compactResults(raw.inapplicable);

    return {
      ...json(summaryOnly ? { summary } : body),
      _summary: `${raw.violations.length} violations, ${raw.incomplete.length} incomplete.`,
    };
  });
}

type AxeResult = Awaited<ReturnType<InstanceType<typeof AxeBuilder>["analyze"]>>;
type AxeRuleResult = AxeResult["violations"][number];

function countByImpact(results: AxeRuleResult[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of results) {
    const k = r.impact ?? "none";
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

function compactResults(results: AxeRuleResult[]): Array<Record<string, unknown>> {
  return results.map((r) => ({
    id: r.id,
    impact: r.impact ?? null,
    tags: r.tags,
    help: r.help,
    help_url: r.helpUrl,
    nodes: r.nodes.map((n) => ({
      target: n.target,
      html: n.html,
      failure_summary: n.failureSummary ?? null,
    })),
  }));
}
