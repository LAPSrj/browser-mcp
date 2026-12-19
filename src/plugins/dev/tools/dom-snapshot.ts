import { withTarget, type TargetParams } from "../../../utils/target.js";
import { json, err } from "../../../utils/result.js";
import { firstMatch, matchFields } from "./first-match.js";

export interface DomSnapshotParams extends TargetParams {
  selector?: string;
  max_depth?: number;
  summary_only?: boolean;
  profile?: "walker";
}

export async function domSnapshotTool(rawParams: DomSnapshotParams) {
  const params: DomSnapshotParams = rawParams.profile === "walker" ? { summary_only: true, ...rawParams } : rawParams;
  const { selector = "body", max_depth = 5, summary_only = false } = params;

  return withTarget(params, { tool: "dom_snapshot" }, async ({ page }) => {
    const m = await firstMatch(page, selector);
    if (!m) return err(`${selector} matches nothing on the page.`);
    const tree = (await m.locator.evaluate((root, depth) => {
      function walk(el: Element, currentDepth: number): unknown {
        const node: Record<string, unknown> = { tag: el.tagName.toLowerCase() };
        if (el.id) node.id = el.id;
        const classes = Array.from(el.classList);
        if (classes.length > 0) node.classes = classes;
        // Direct text only, not the children's.
        const textParts: string[] = [];
        for (const child of el.childNodes) {
          if (child.nodeType === Node.TEXT_NODE) {
            const text = (child.textContent || "").trim();
            if (text) textParts.push(text);
          }
        }
        if (textParts.length > 0) node.text = textParts.join(" ").substring(0, 200);
        if (currentDepth < depth) {
          const children: unknown[] = [];
          for (const child of el.children) children.push(walk(child, currentDepth + 1));
          if (children.length > 0) node.children = children;
        } else if (el.children.length > 0) {
          node.children = `[${el.children.length} children truncated]`;
        }
        return node;
      }
      return walk(root, 0);
    }, max_depth)) as Record<string, unknown>;

    if (summary_only) {
      const stats = summarizeTree(tree);
      return json({
        root_tag: (tree as { tag?: string }).tag ?? null,
        total_nodes: stats.totalNodes,
        max_depth_reached: stats.maxDepth,
        truncated_branches: stats.truncatedBranches,
        by_tag: stats.byTag,
        ...matchFields(selector, m),
      });
    }
    return json({ ...matchFields(selector, m), tree });
  });
}

function summarizeTree(node: Record<string, unknown>): {
  totalNodes: number;
  maxDepth: number;
  truncatedBranches: number;
  byTag: Record<string, number>;
} {
  const byTag: Record<string, number> = {};
  let totalNodes = 0;
  let maxDepth = 0;
  let truncatedBranches = 0;

  function walk(n: Record<string, unknown>, depth: number) {
    totalNodes++;
    if (depth > maxDepth) maxDepth = depth;
    const tag = typeof n.tag === "string" ? n.tag : "?";
    byTag[tag] = (byTag[tag] ?? 0) + 1;
    const children = n.children;
    if (Array.isArray(children)) {
      for (const c of children) {
        if (c && typeof c === "object") walk(c as Record<string, unknown>, depth + 1);
      }
    } else if (typeof children === "string") {
      // "[N children truncated]" sentinel from the in-page walker.
      truncatedBranches++;
    }
  }

  walk(node, 0);
  return { totalNodes, maxDepth, truncatedBranches, byTag };
}
