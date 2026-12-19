import type { Page } from "playwright";
import { withTarget, type TargetParams } from "../utils/target.js";
import { json } from "../utils/result.js";

export interface PageMetadataParams extends TargetParams {
  json_ld?: boolean;
  summary_only?: boolean;
}

interface JsonLdBlock {
  index: number;
  parse_ok: boolean;
  parse_error?: string;
  raw_length: number;
  /** The script's raw text, cut to 200 chars; use parsed to inspect. */
  raw_preview?: string;
  types?: string[];
  parsed?: unknown;
  /** Heuristic findings for the common "looks OK, isn't OK" failures. */
  issues: string[];
}

async function readMetadata(page: Page) {
  const meta = await page.evaluate(() => {
    const getMeta = (name: string): string | null => {
      const el = document.querySelector(`meta[name="${name}"]`) || document.querySelector(`meta[property="${name}"]`);
      return el?.getAttribute("content") || null;
    };
    const og_tags: Record<string, string> = {};
    document.querySelectorAll('meta[property^="og:"]').forEach((el) => {
      const prop = el.getAttribute("property");
      const content = el.getAttribute("content");
      if (prop && content) og_tags[prop] = content;
    });
    const meta_tags: Record<string, string> = {};
    document.querySelectorAll("meta[name]").forEach((el) => {
      const name = el.getAttribute("name");
      const content = el.getAttribute("content");
      if (name && content) meta_tags[name] = content;
    });
    const favicon =
      (document.querySelector('link[rel="icon"]') as HTMLLinkElement)?.href ||
      (document.querySelector('link[rel="shortcut icon"]') as HTMLLinkElement)?.href ||
      null;
    return {
      title: document.title || null,
      description: getMeta("description"),
      og_tags,
      meta_tags,
      favicon,
      lang: document.documentElement.lang || null,
      charset: document.characterSet || document.querySelector("meta[charset]")?.getAttribute("charset") || null,
    };
  });
  return { url: page.url(), ...meta };
}

/**
 * Parse every JSON-LD block, collect its schema.org @types and flag common
 * issues (parse failure, unescaped whitespace runs, a FAQ question repeated
 * in its answer, an empty answer).
 */
async function readJsonLd(page: Page, summaryOnly: boolean) {
  const raws: string[] = await page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLScriptElement>('script[type="application/ld+json"]')).map((s) => s.textContent ?? ""),
  );
  const blocks: JsonLdBlock[] = raws.map((raw, index) => {
    const trimmed = raw.trim();
    const preview = summaryOnly ? {} : { raw_preview: trimmed.slice(0, 200) };
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (e) {
      return { index, parse_ok: false, parse_error: (e as Error).message, raw_length: raw.length, ...preview, issues: ["json-parse-failed"] };
    }
    const types = collectTypes(parsed);
    const issues: string[] = [];
    walk(parsed, (value) => {
      if (typeof value !== "string") return;
      if (/\t{2,}|\n{2,}/.test(value)) issues.push("whitespace-run");
      if (/\\t|\\n/.test(value) && !value.includes(" ")) issues.push("escape-chars-in-string");
    });
    if (types.includes("FAQPage")) {
      const mainEntity = (parsed as Record<string, unknown>).mainEntity;
      if (Array.isArray(mainEntity)) {
        for (const q of mainEntity) {
          if (typeof q !== "object" || q === null) continue;
          const qObj = q as Record<string, unknown>;
          const name = typeof qObj.name === "string" ? qObj.name.trim() : "";
          const answer = qObj.acceptedAnswer as Record<string, unknown> | undefined;
          const text = answer && typeof answer.text === "string" ? answer.text.trim() : "";
          if (name && text && text.includes(name)) issues.push("faq-question-in-answer");
          if (name && !text) issues.push("faq-empty-answer");
        }
      }
    }
    return {
      index,
      parse_ok: true,
      raw_length: raw.length,
      ...preview,
      types,
      ...(summaryOnly ? {} : { parsed }),
      issues: Array.from(new Set(issues)),
    };
  });
  return {
    summary: {
      block_count: blocks.length,
      all_parse_ok: blocks.every((b) => b.parse_ok),
      types_found: Array.from(new Set(blocks.flatMap((b) => b.types ?? []))),
      blocks_with_issues: blocks.filter((b) => b.issues.length > 0).length,
    },
    blocks,
  };
}

function collectTypes(obj: unknown, acc: string[] = []): string[] {
  if (Array.isArray(obj)) {
    for (const item of obj) collectTypes(item, acc);
    return acc;
  }
  if (obj && typeof obj === "object") {
    const rec = obj as Record<string, unknown>;
    const t = rec["@type"];
    if (typeof t === "string") acc.push(t);
    else if (Array.isArray(t)) for (const s of t) if (typeof s === "string") acc.push(s);
    for (const key of Object.keys(rec)) if (key !== "@type") collectTypes(rec[key], acc);
  }
  return acc;
}

function walk(obj: unknown, visit: (value: unknown) => void): void {
  visit(obj);
  if (Array.isArray(obj)) for (const item of obj) walk(item, visit);
  else if (obj && typeof obj === "object") for (const value of Object.values(obj as Record<string, unknown>)) walk(value, visit);
}

export async function pageMetadataTool(params: PageMetadataParams) {
  return withTarget(params, { tool: "page_metadata" }, async (t) => {
    const meta = await readMetadata(t.page);
    if (!params.json_ld) return json(meta);
    return json({ ...meta, json_ld: await readJsonLd(t.page, params.summary_only === true) });
  });
}
