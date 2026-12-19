import { z } from "zod";
import path from "node:path";
import fs from "node:fs/promises";
import type { ScreenshotPlugin, PluginContext, PluginConfigSchema } from "../types.js";
import { pageTargetFields, compareSideSchema, diffOptionFields, ignoreRegionSchema } from "../../utils/schemas.js";
import { sessionManager } from "../../core/sessions.js";
import { json, err } from "../../utils/result.js";
import { pageLogTool } from "./tools/page-log.js";
import { domSnapshotTool } from "./tools/dom-snapshot.js";
import { accessibilitySnapshotTool } from "./tools/accessibility.js";
import { axeAuditTool } from "./tools/axe-audit.js";
import { compareTool } from "./tools/compare.js";
import { alignElementsTool } from "./tools/align-elements.js";
import { performanceMetricsTool } from "./tools/performance.js";
import { computedStylesTool } from "./tools/computed-styles.js";
import { evaluateScriptTool } from "./tools/evaluate-script.js";
import { listInteractiveElementsTool } from "./tools/list-interactive-elements.js";
import { hitTestTool } from "./tools/hit-test.js";

// Dev plugin: developer-inspection tools that a regular user can't perform
// in a browser without DevTools. Enable via BROWSER_MCP_PLUGINS=dev.
// Declares prefixTools: false so these keep their well-known short names.
const devPlugin: ScreenshotPlugin = {
  name: "dev",
  version: "0.2.0",
  prefixTools: false,

  getConfigSchema(): PluginConfigSchema {
    return {};
  },

  async register(ctx: PluginContext): Promise<void> {
    const { config } = ctx;
    const defaultOutputDir = config.outputDir ?? ".browser";
    const urlDescription = config.baseUrl ? `Absolute URL or path relative to ${config.baseUrl}` : "Absolute URL";
    const target = (actionsNote?: string) => pageTargetFields({ urlDescription, actionsNote });
    const outputDirField = z.string().optional().describe(`Folder for files the call writes (default "${defaultOutputDir}")`);
    const withOut = <T extends { output_dir?: string }>(p: T): T => ({ ...p, output_dir: p.output_dir ?? defaultOutputDir });

    // ---------- page_log ----------
    ctx.registerTool({
      name: "page_log",
      description:
        "Record console messages, page errors and network requests (URL, method, status, content type, duration) while the call loads url " +
        "and runs its actions. With url, the log covers the whole page load; without it (session_id or tab_id only), only what happens during the call.",
      schema: {
        ...target("They run while recording."),
        console: z.boolean().optional().describe("Record console messages and page errors (default true)"),
        network: z.boolean().optional().describe("Record network requests (default true)"),
        filter_url: z.string().optional().describe("Regex; only requests whose URL matches are recorded"),
        to_file: z.boolean().optional().describe("Also write the console messages to a .log file (default false)"),
        output_dir: outputDirField,
        summary_only: z.boolean().optional().describe(
          "Counts by type and status, the slowest and failed requests and the first errors, instead of every entry (default false)",
        ),
      },
      handler: async (p) => pageLogTool(withOut(p)),
      resultFile: true,
    });

    // ---------- dom_snapshot ----------
    ctx.registerTool({
      name: "dom_snapshot",
      description:
        "Return a simplified DOM tree (tags, ids, classes, text) of the page or of one element. Use dom_query for specific fields of known elements.",
      schema: {
        ...target(),
        selector: z.string().optional().describe('Root element (default "body"; first match, the result counts the matches)'),
        max_depth: z.number().optional().describe("Default 5"),
        summary_only: z.boolean().optional().describe("Return { root_tag, total_nodes, max_depth_reached, truncated_branches, by_tag } instead of the tree (default false)"),
        profile: z.enum(["walker"]).optional().describe('"walker" presets short output (summary_only: true). Flags you pass yourself override it.'),
      },
      handler: async (p) => domSnapshotTool(p),
      resultFile: true,
    });

    // ---------- accessibility_snapshot ----------
    ctx.registerTool({
      name: "accessibility_snapshot",
      description:
        "Return the accessibility tree with roles, accessible names and values. Use it first on an unknown page, because its names work " +
        "in click selectors like `role=button[name=\"Submit\"]`. assert_rules runs the named accessibility checks. Use " +
        "list_interactive_elements for a flat list of clickable elements with ready selectors, and axe_audit for a full WCAG audit.",
      schema: {
        ...target(),
        scope: z.string().optional().describe("Element scoping the tree and the rules (default body; first match)"),
        assert_rules: z
          .array(
            z.enum([
              "section-has-name",
              "details-summary-has-heading",
              "region-has-roledescription",
              "button-has-name",
              "img-has-alt",
              "form-control-has-label",
            ]),
          )
          .optional()
          .describe("Returns pass/fail per rule"),
        skip_tree: z.boolean().optional().describe("Omit the tree, e.g. to get only assert_rules results (default false)"),
        summary_only: z.boolean().optional().describe(
          "Role counts { root_role, total_nodes, max_depth, by_role, heading_count, landmark_count, named_node_count } instead of the tree; assert_rules results stay full (default false)",
        ),
      },
      handler: async (p) => accessibilitySnapshotTool(p),
      resultFile: true,
    });

    // ---------- axe_audit ----------
    ctx.registerTool({
      name: "axe_audit",
      description:
        "Run an axe-core accessibility audit and return a summary (counts, impact) plus the violations, passes, incomplete and inapplicable results. " +
        "The default rules are WCAG 2.0/2.1 A and AA, plus best practices.",
      schema: {
        ...target(),
        include: z.array(z.string()).optional().describe("CSS selectors to limit the audit to (axe reads them, so CSS only; default the whole document)"),
        exclude: z.array(z.string()).optional().describe("CSS selectors to skip, e.g. third-party widgets (CSS only)"),
        tags: z.array(z.enum([
          "wcag2a",
          "wcag2aa",
          "wcag2aaa",
          "wcag21a",
          "wcag21aa",
          "wcag22aa",
          "best-practice",
          "ACT",
          "section508",
          "experimental",
        ])).optional().describe('Default ["wcag2a","wcag2aa","wcag21a","wcag21aa","best-practice"]. Ignored when rules is set'),
        rules: z.array(z.string()).optional().describe("axe rule IDs to run (e.g. [\"color-contrast\",\"label\"]); overrides tags"),
        disable_rules: z.array(z.string()).optional().describe("axe rule IDs to skip, on top of tags or rules"),
        result_types: z.array(z.enum(["violations", "passes", "incomplete", "inapplicable"])).optional().describe(
          'Buckets returned in full (default ["violations","incomplete"]); the summary always returns',
        ),
        summary_only: z.boolean().optional().describe("Only the summary, no per-rule details (default false)"),
      },
      handler: async (p) => axeAuditTool(p),
      resultFile: true,
    });

    // ---------- compare ----------
    const compareSide = (role: string) =>
      compareSideSchema(urlDescription)
        .extend({
          crop_to_other_side: z.boolean().optional().describe(
            "Image sides only: the image is a capture of the whole page (its top-left at the page's top-left), so cut from it " +
              "the page area the other side captured. The other side has to be a live page",
          ),
        })
        .strict()
        .optional()
        .describe(role);
    const anchorSchema = z
      .object({
        actual_selector: z.string().optional().describe("Element on actual's page (actual has to be live)"),
        actual_rect: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).optional().describe("Box in actual's image px"),
        expected_selector: z.string().optional().describe("Element on expected's page (expected has to be live)"),
        expected_rect: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).optional().describe("Box in expected's image px"),
        mode: z.enum(["top-left", "center"]).optional().describe('Line up the two boxes\' top-left corners (default) or centers'),
      })
      .strict();
    ctx.registerTool({
      name: "compare",
      description:
        "Pixel-compare two sides, actual (what you check) and expected (what it should look like). Each side is a PNG ({image}) or a live page: " +
        "a one-shot url, a session or a tab, captured as the window, an element (selector, padding), a page clip or the full page. " +
        "So it compares a page with a design, two environments (staging and production), a static build with the CMS, or two screenshots. " +
        "Two live sides load at the same time. The images line up at their top-left corners (or with align or anchor), and pixels only one image has " +
        "count as mismatched. Returns match, score, diff_percent, both sides, the diff image and the largest diff areas with the elements under each on live sides.",
      schema: {
        actual: compareSide("The side checked: { image } or a live page"),
        expected: compareSide("The side it should match: { image } or a live page"),
        ...diffOptionFields,
        ignore_regions: z.array(ignoreRegionSchema).optional().describe("Areas masked on both images, in actual's image px"),
        align: z.enum(["top-left", "center"]).optional().describe('How the images line up (default "top-left"); exclusive with anchor'),
        anchor: anchorSchema.optional().describe("Line up an element or box on actual with one on expected, e.g. when the two images frame the page differently"),
        output_dir: outputDirField,
        profile: z.enum(["walker"]).optional().describe('"walker" presets short output (summary_only: true, clusters_top_n: 3). Flags you pass yourself override it.'),
      },
      handler: async (p) => compareTool(withOut(p)),
      resultFile: true,
    });

    // ---------- align_elements ----------
    ctx.registerTool({
      name: "align_elements",
      description:
        "For each element on actual's page, find the integer translate(dx, dy) that makes its pixels best match expected (pixel search, not DOM coordinates). " +
        "actual has to be a live page; expected is a PNG or a live page, as in compare. " +
        "Candidates come from diff areas inside scope unless selectors is given. Elements sharing a shift are moved at their common ancestor. " +
        "Returns the baseline and aligned diffs, and per element its delta, scores and a class: translation, rigid-with-parent, content-change, size-mismatch, ambiguous, or no-clusters. " +
        "With apply_transform the shifts are applied to actual's page with inline transforms, which stay on a session's page until it reloads.",
      schema: {
        actual: compareSideSchema(urlDescription).optional().describe(
          "The live page whose elements move: url, session_id or tab_id, captured as the window, a clip or the full page (not one element)",
        ),
        expected: compareSideSchema(urlDescription).optional().describe("What actual should match: { image } or a live page"),
        scope: z.string().optional().describe("Element the candidates are found in (default body)"),
        selectors: z.array(z.string()).optional().describe("Elements to align (every match); skips finding candidates from the diff"),
        refine_radius: z.number().optional().describe("Min search radius, px (default 3)"),
        max_radius: z.number().optional().describe("Max search radius, px (default 60; grows once if hit)"),
        uniformity_tolerance: z.number().optional().describe("Max px distance between deltas counted as one shared shift (default 2)"),
        min_improvement: z.number().optional().describe("Min score gain 0-1 to classify as translation, else content-change (default 0.005)"),
        apply_transform: z.boolean().optional().describe("Apply the shifts to actual's page and capture it again for an aligned diff (default true)"),
        top_clusters: z.number().optional().describe("How many diff areas to search for candidates (default 12)"),
        ...diffOptionFields,
        ignore_regions: z.array(ignoreRegionSchema).optional().describe("Areas masked on both images, in image px"),
        output_dir: outputDirField,
        profile: z.enum(["walker"]).optional().describe('"walker" presets short output (summary_only: true, top_clusters: 5). Flags you pass yourself override it.'),
      },
      handler: async (p) => alignElementsTool(withOut(p)),
      resultFile: true,
    });

    // ---------- performance_metrics ----------
    ctx.registerTool({
      name: "performance_metrics",
      description:
        "Measure the page's load, DOMContentLoaded, FCP, LCP, CLS, TBT and TTFB. Without url (session_id or tab_id only), the metrics come from the page's " +
        "original navigation and may be out of date, so pass url for fresh ones. TBT is Chromium only.",
      schema: {
        ...target(),
        summary_only: z.boolean().optional().describe("One 'LCP=Xms | FCP=… | TTFB=… | DCL=… | Load=… | CLS=… | TBT=… | transfer=…' line instead of JSON (default false)"),
      },
      handler: async (p) => performanceMetricsTool(p),
    });

    // ---------- computed_styles ----------
    ctx.registerTool({
      name: "computed_styles",
      description:
        "Read an element's computed CSS (all or non-default), optionally with the source file and line of each rule (Chromium). " +
        "With expected, also check values: check.passed plus the actual value of each mismatch. Expected values must be in computed form " +
        "(`rgb(0, 0, 0)` not `#000`, `16px` not `1rem`), as this tool shows them.",
      schema: {
        ...target(),
        selector: z.string().describe("The element (first match; the result counts the matches)"),
        filter: z.enum(["all", "non-default"]).optional().describe('Default "non-default"'),
        properties: z.array(z.string()).optional().describe("Only these properties; overrides filter"),
        include_source: z.boolean().optional().describe("Source file and line per property, Chromium only, not inside iframes (default false)"),
        include_inherited: z.boolean().optional().describe("With include_source, also inherited styles from ancestors (default false)"),
        expected: z.record(z.string(), z.string()).optional().describe(
          'Kebab-case property to expected computed value, e.g. {"font-size":"24px"}. Without properties or filter, only these are read',
        ),
        tolerance_px: z.number().optional().describe(
          "px tolerance for numeric expected values (default 0); units must still match. Colors and keywords compare exactly.",
        ),
      },
      handler: async (p) => computedStylesTool(p),
      resultFile: true,
    });

    // ---------- evaluate_script ----------
    ctx.registerTool({
      name: "evaluate_script",
      description:
        "Run JS in the page and return the JSON-serialized result. Use last, only for what other tools can't do: fetch() from the page origin, page JS APIs (e.g. wp.data), JS globals, performance entries. " +
        "Use click, not el.click() (untrusted events that React/Vue handlers may ignore); type_text, not setting input.value (skips framework change detection); " +
        "dom_query, accessibility_snapshot, or list_interactive_elements to find elements; wait, not sleep loops.",
      schema: {
        ...target(),
        script: z.string().describe("Body of an async function: `await` works, use `return` to yield a value"),
      },
      handler: async (p) => evaluateScriptTool(p),
      resultFile: true,
    });

    // ---------- hit_test ----------
    ctx.registerTool({
      name: "hit_test",
      description:
        "Report which element a real tap or click would reach at a point (an element's center, or x/y). Returns the z-ordered element stack there and a verdict: " +
        "reaches_target, covered_by (an overlay on top), tap_would_hit_file_input (plus expect.reaches_expected with expect_selector). Checks whether a control is really clickable, e.g. a file input hidden under its button. " +
        "Works on real iOS devices, where a click upload can't. When the point lands on an iframe, `frames` follows it inside and " +
        "reports what is on top there, with the frame's selector prefix.",
      schema: {
        ...target(),
        selector: z.string().optional().describe("Element whose center is tested (and the expected target by default). Give this or x and y"),
        x: z.number().optional().describe("px from the page's left edge; needs y. A point outside the window is scrolled into view first"),
        y: z.number().optional().describe("px from the page's top; needs x"),
        expect_selector: z.string().optional().describe("Element the tap should reach, e.g. `input[type=file]` (default: selector)"),
        stack_depth: z.number().optional().describe("Default 8"),
      },
      handler: async (p) => hitTestTool(p),
    });

    // ---------- trace ----------
    // Playwright tracing records actions + DOM snapshots + network + console
    // as a trace.zip openable with `npx playwright show-trace <file>`.
    ctx.registerTool({
      name: "trace",
      description:
        "Record a Playwright trace (actions, DOM snapshots, network, console) of a session. action \"start\" begins it (one trace per session at a time); " +
        "\"stop\" saves trace.zip and returns its path. Open it with `npx playwright show-trace <file>`.",
      schema: {
        action: z.enum(["start", "stop"]),
        session_id: z.string().optional().describe("open_session id"),
        tab_id: z.string().optional().describe("Any tab of the session, instead of session_id"),
        screenshots: z.boolean().optional().describe('"start": screenshots in the trace (default true)'),
        snapshots: z.boolean().optional().describe('"start": DOM snapshots (default true)'),
        sources: z.boolean().optional().describe('"start": include source JS (default false)'),
        output_path: z.string().optional().describe('"stop": file to save (default <output_dir>/trace-<timestamp>.zip)'),
        output_dir: z.string().optional().describe(`"stop": base for a relative output_path (default "${defaultOutputDir}")`),
      },
      handler: async (p) => {
        const startOnly = (["screenshots", "snapshots", "sources"] as const).filter((k) => p[k] !== undefined);
        const stopOnly = (["output_path"] as const).filter((k) => p[k] !== undefined);
        if (p.action === "stop" && startOnly.length > 0) return err(`trace: ${startOnly.join(", ")} apply to action "start", not "stop".`);
        if (p.action === "start" && stopOnly.length > 0) return err(`trace: ${stopOnly.join(", ")} applies to action "stop", not "start".`);
        const { session_id } = sessionManager.resolve(p.session_id, p.tab_id);
        sessionManager.touch(session_id);
        const context = sessionManager.getContext(session_id);
        if (p.action === "start") {
          if (sessionManager.isTracing(session_id)) return err(`Session ${session_id} is already recording a trace. Call trace with action "stop" first.`);
          await context.tracing.start({
            screenshots: p.screenshots !== false,
            snapshots: p.snapshots !== false,
            sources: p.sources === true,
          });
          sessionManager.setTracing(session_id, true);
          return json({ session_id, tracing: true });
        }
        if (!sessionManager.isTracing(session_id)) return err(`Session ${session_id} isn't recording a trace. Call trace with action "start" first.`);
        const dir = p.output_dir ?? defaultOutputDir;
        const filePath = p.output_path
          ? (path.isAbsolute(p.output_path) ? p.output_path : path.join(dir, p.output_path))
          : path.join(dir, `trace-${Date.now()}.zip`);
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await context.tracing.stop({ path: filePath });
        sessionManager.setTracing(session_id, false);
        return json({ session_id, tracing: false, path: path.resolve(filePath) });
      },
    });

    // ---------- list_interactive_elements ----------
    ctx.registerTool({
      name: "list_interactive_elements",
      description:
        "List every clickable or typable element (links, buttons, form fields, contenteditable, interactive ARIA roles) with tag, type, role, " +
        "accessible name, text, value, rect, visible, and a selector_hint ready for click or type_text " +
        "(role=ROLE[name=\"NAME\"] when possible). Without scope it also lists iframe contents (cross-origin too), with the frame " +
        "prefix already in selector_hint: overlay iframes (modals, consent banners, chat widgets) before the page's elements, other " +
        "iframes (video, ads) after them. `frames` lists every iframe with its element count, even when the cap cut its elements. " +
        "Use it when a modal or widget won't respond to clicks. Use before evaluate_script to find clickables.",
      schema: {
        ...target(),
        scope: z.string().optional().describe(
          "Element to list inside (first match); a scope skips the iframe scan. `<frame selector> >>> body` lists only that iframe",
        ),
        cap: z.number().optional().describe("Max elements (default 100); truncated:true if more exist"),
        include_hidden: z.boolean().optional().describe("Include hidden and off-screen elements (default false)"),
        include_passwords: z.boolean().optional().describe(
          'Return the text in password fields (default false: a filled one reads "[hidden]"). The value goes into the session log.',
        ),
      },
      handler: async (p) => listInteractiveElementsTool(p),
      resultFile: true,
    });
  },
};

export default devPlugin;
