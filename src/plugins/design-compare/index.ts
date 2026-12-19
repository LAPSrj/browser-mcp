import { z } from "zod";
import type {
  ScreenshotPlugin,
  PluginContext,
  PluginConfigSchema,
} from "../types.js";
import { compareSideSchema, diffOptionFields, useSchemaField } from "../../utils/schemas.js";
import { urlDescription } from "../../utils/url.js";
import { designAuditTool } from "./tools/design-audit.js";

const pseudoElementsSchema = z
  .object({
    "::before": z.record(z.string(), z.string()).optional(),
    "::after": z.record(z.string(), z.string()).optional(),
  })
  .strict()
  .optional()
  .describe("Expected CSS for ::before / ::after");

const elementSchema = z
  .object({
    name: z.string().describe("Label, e.g. 'heading'; coverage_manifest matches it"),
    selector: z.string().describe("Any selector syntax; the first match is checked and match_count says how many matched"),
    expected: z.record(z.string(), z.string()).describe(
      'Kebab-case property to CSS value, e.g. {"font-size":"72px","color":"#ffffff"}',
    ),
    pseudo_elements: pseudoElementsSchema,
    expected_tag: z.string().optional().describe("e.g. 'h1'; confirms the selector hit the right element"),
    expected_text: z.string().optional().describe("Trimmed text (max 200 chars); confirms the selector hit the right element"),
  })
  .strict();

const gapSchema = z
  .object({
    between: z.tuple([z.string(), z.string()]).describe("Gap from the end of the first to the start of the second"),
    expected: z.string().describe("e.g. '24px'"),
    axis: z.enum(["vertical", "horizontal"]),
  })
  .strict();

const containmentSchema = z
  .object({
    child: z.string().describe("Any selector syntax"),
    parent: z.string().describe("Any selector syntax"),
    expect_clipped: z.boolean().describe("true: the child should overflow the parent; false: fully inside it"),
  })
  .strict();

const layoutSchema = z
  .object({
    gaps: z.array(gapSchema).optional().describe("Box gaps between element pairs"),
    containment: z.array(containmentSchema).optional().describe("Child inside (or overflowing) its parent"),
  })
  .strict()
  .optional()
  .describe("Checks between elements");

const designComparePlugin: ScreenshotPlugin = {
  name: "design-compare",
  version: "0.4.0",

  getConfigSchema(): PluginConfigSchema {
    return {};
  },

  async register(ctx: PluginContext): Promise<void> {
    const { config } = ctx;
    const side = compareSideSchema(urlDescription());

    ctx.registerTool({
      name: "design_audit",
      description:
        "Check a live page against a design. The CSS checks compare each element's computed styles with the design's values " +
        "(colors normalized, numeric tolerance, ::before/::after, gaps and containment). With expected (a design PNG or a live page), " +
        "it also captures actual and pixel-diffs it with expected, then sorts each diff area: 'explained' when it covers an element " +
        "with a property mismatch, 'excluded' when it covers a known_exclusions element, else 'unexplained'. " +
        "The result is often tens of thousands of characters, so pass result_path to keep it out of context.",
      schema: {
        actual: side.describe(
          "The audited page: url (one-shot browser), session_id or tab_id, plus what to capture for the diff. " +
            "selector is the root element and padding grows or shrinks its captured box. Element boxes are matched to diff areas " +
            "from the captured image's corner, so padding shifts them with it",
        ),
        expected: side.optional().describe(
          "The design: { image } for a PNG, or a live page (e.g. a file:// HTML export) with what to capture on it. Without it, only the CSS and layout checks run",
        ),
        elements: z.array(elementSchema).optional().describe("Elements whose computed styles to check (default none)"),
        layout: layoutSchema,
        tolerance: z.number().optional().describe("px tolerance for dimensions and gaps (default 0.5, max 2)"),
        freeze_animations: z.boolean().optional().describe(
          "Pause animations and transitions on both pages before the actions (default false). The style is removed when the call ends",
        ),
        hide_selectors: z.array(z.string()).optional().describe(
          "Hidden (visibility: hidden) on the actual page for the capture only, e.g. dynamic images or text. Every match is hidden and shown again when the call ends",
        ),
        known_exclusions: z.array(z.string()).optional().describe(
          "Elements with expected differences (embeds, script content); diff areas over any of their matches are 'excluded'",
        ),
        coverage_manifest: z
          .object({
            node_names: z.array(z.string()).describe("Every element name in the design, matched against elements[].name"),
            property_counts: z.record(z.string(), z.number()).describe("Number of CSS properties the design gives each element name"),
          })
          .strict()
          .optional()
          .describe(
            "The design's full list of elements and their property counts. Adds coverage to the result: how many of those elements " +
              "and properties this call checks, and which element names it leaves out (unmapped_nodes).",
          ),
        ...diffOptionFields,
        output_dir: z.string().optional().describe(`Captures and diff images (default "${config.outputDir ?? ".browser"}")`),
        ...useSchemaField,
      },
      handler: async (params) => (await designAuditTool(params)) as any,
      resultFile: true,
    });
  },
};

export default designComparePlugin;
