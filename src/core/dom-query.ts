import type { Locator, Page } from "playwright";
import { locate } from "../utils/frames.js";
import { withTarget, type TargetParams } from "../utils/target.js";
import { json, err } from "../utils/result.js";

// Per-query cap for match:"all" — keeps payloads bounded; callers tighten the
// selector or paginate. Hit cap reports truncated:true.
const MATCH_ALL_CAP = 50;

export type DomField =
  | "rect"
  | "tag"
  | "id"
  | "classes"
  | "text"
  | "html"
  | "role"
  | "visible"
  | "attributes"
  | "computed";

export interface DomQuery {
  id?: string;
  selector: string;
  pseudo_element?: "before" | "after";
  match?: "first" | "all";
  fields?: DomField[];
  computed?: string[];
  attributes?: string[];
  require_visible?: boolean;
}

export interface DomQueryParams extends TargetParams {
  queries: DomQuery[];
  max_chars?: number;
  profile?: "walker";
}

const WALKER_PROFILE_FIELDS: DomField[] = ["rect", "tag", "id", "classes", "text"];

interface ElementData {
  rect?: { x: number; y: number; width: number; height: number; top: number; right: number; bottom: number; left: number };
  tag?: string;
  id?: string | null;
  classes?: string[];
  text?: string;
  html?: string;
  role?: string | null;
  visible?: boolean;
  attributes?: Record<string, string | null>;
  computed?: Record<string, string>;
}

interface QueryResult {
  id: string;
  selector: string;
  found: boolean;
  resolved_selector?: string;
  pseudo_element?: "before" | "after";
  element?: ElementData;
  elements?: ElementData[];
  matched_count?: number;
  truncated?: boolean;
  error?: string;
}

// Computed-style presets, expanded host-side. Callers mix preset names with
// literal property names.
const COMPUTED_PRESETS: Record<string, string[]> = {
  box: [
    "width", "height",
    "padding-top", "padding-right", "padding-bottom", "padding-left",
    "margin-top", "margin-right", "margin-bottom", "margin-left",
    "border-top-width", "border-right-width", "border-bottom-width", "border-left-width",
    "box-sizing",
  ],
  text: [
    "font-size", "font-weight", "font-family", "line-height",
    "letter-spacing", "text-transform", "color", "text-align",
  ],
  flex: [
    "display", "flex-direction", "flex-wrap",
    "justify-content", "align-items",
    "gap", "row-gap", "column-gap",
  ],
};

function expandComputedSpec(spec: string[] | undefined): string[] {
  if (!spec || spec.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of spec) {
    for (const prop of COMPUTED_PRESETS[item] ?? [item]) {
      if (!seen.has(prop)) {
        seen.add(prop);
        out.push(prop);
      }
    }
  }
  return out;
}

interface InPageArgs {
  match: "first" | "all";
  fields: DomField[];
  computed: string[];
  attributes: string[];
  require_visible: boolean;
  pseudo?: "before" | "after";
  cap: number;
  max_chars: number | null;
}

// Runs in the elements' frame (locator.evaluateAll), so it must be self-contained.
function readElements(els: Element[], a: InPageArgs): { data: ElementData[]; matched: number; truncated: boolean } {
  const clip = (s: string) =>
    a.max_chars === null || s.length <= a.max_chars ? s : s.slice(0, a.max_chars) + `…[+${s.length - a.max_chars} chars]`;
  const isVisible = (el: Element) => {
    const style = getComputedStyle(el);
    if (style.display === "none") return false;
    if (style.visibility === "hidden" || style.visibility === "collapse") return false;
    return parseFloat(style.opacity) !== 0;
  };
  let list = a.require_visible ? els.filter(isVisible) : els;
  const matched = list.length;
  let truncated = false;
  if (a.match === "first") list = list.slice(0, 1);
  else if (list.length > a.cap) {
    list = list.slice(0, a.cap);
    truncated = true;
  }
  const want = new Set(a.fields);
  const pseudoSel = a.pseudo ? `::${a.pseudo}` : null;
  const data = list.map((el) => {
    const d: ElementData = {};
    if (want.has("rect") && !a.pseudo) {
      const r = el.getBoundingClientRect();
      d.rect = { x: r.x, y: r.y, width: r.width, height: r.height, top: r.top, right: r.right, bottom: r.bottom, left: r.left };
    }
    if (want.has("tag")) d.tag = el.tagName.toLowerCase();
    if (want.has("id")) d.id = el.id || null;
    if (want.has("classes")) d.classes = el.classList ? Array.from(el.classList) : [];
    if (want.has("text")) {
      const raw = pseudoSel
        ? getComputedStyle(el, pseudoSel).getPropertyValue("content") || ""
        : ((el as HTMLElement).innerText ?? el.textContent ?? "");
      d.text = clip(raw.trim());
    }
    if (want.has("html") && !a.pseudo) d.html = clip(el.outerHTML);
    if (want.has("role")) {
      const explicit = el.getAttribute("role");
      if (explicit) d.role = explicit;
      else {
        const implicit: Record<string, string> = {
          a: "link", button: "button", nav: "navigation",
          main: "main", header: "banner", footer: "contentinfo",
          aside: "complementary", section: "region", article: "article",
          h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading",
          ul: "list", ol: "list", li: "listitem",
          img: "img", input: "textbox", textarea: "textbox", select: "combobox",
        };
        d.role = implicit[el.tagName.toLowerCase()] ?? null;
      }
    }
    if (want.has("visible") && !a.pseudo) d.visible = isVisible(el);
    if (want.has("attributes") && a.attributes.length > 0 && !a.pseudo) {
      const out: Record<string, string | null> = {};
      for (const name of a.attributes) out[name] = el.hasAttribute(name) ? el.getAttribute(name) : null;
      d.attributes = out;
    }
    if (want.has("computed") && a.computed.length > 0) {
      const cs = pseudoSel ? getComputedStyle(el, pseudoSel) : getComputedStyle(el);
      const out: Record<string, string> = {};
      for (const prop of a.computed) out[prop] = cs.getPropertyValue(prop);
      d.computed = out;
    }
    return d;
  });
  return { data, matched, truncated };
}

/**
 * What to add to a getBoundingClientRect read in the element's own frame to
 * get px from the top page's top-left: the frame's position in the top
 * window (0 on the page itself) plus the top page's scroll.
 */
async function pageOffset(page: Page, el: Locator): Promise<{ x: number; y: number }> {
  const scroll = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
  const doc = (await el.evaluateHandle((e) => e.ownerDocument.documentElement)).asElement();
  if (!doc) return scroll;
  const box = await doc.boundingBox();
  const own = await doc.evaluate((d) => {
    const r = d.getBoundingClientRect();
    return { x: r.x, y: r.y };
  });
  await doc.dispose();
  return box ? { x: box.x - own.x + scroll.x, y: box.y - own.y + scroll.y } : scroll;
}

async function runQuery(page: Page, q: DomQuery, index: number, defaults: DomField[], maxChars: number | null): Promise<QueryResult> {
  const id = q.id ?? String(index);
  const base = { id, selector: q.selector, ...(q.pseudo_element ? { pseudo_element: q.pseudo_element } : {}) };
  try {
    const found = await locate(page, q.selector);
    const fields = q.fields ?? defaults;
    const { data, matched, truncated } = await found.locator.evaluateAll(readElements, {
      match: q.match ?? "first",
      fields,
      computed: expandComputedSpec(q.computed),
      attributes: q.attributes ?? [],
      require_visible: q.require_visible ?? true,
      pseudo: q.pseudo_element,
      cap: MATCH_ALL_CAP,
      max_chars: maxChars,
    } satisfies InPageArgs);
    const resolved = found.selector !== q.selector ? { resolved_selector: found.selector } : {};
    if (data.length === 0) return { ...base, ...resolved, found: false, matched_count: 0 };
    if (data.some((d) => d.rect)) {
      const o = await pageOffset(page, found.locator.first());
      for (const d of data) {
        if (!d.rect) continue;
        const r = d.rect;
        d.rect = {
          x: r.x + o.x, y: r.y + o.y, width: r.width, height: r.height,
          top: r.top + o.y, right: r.right + o.x, bottom: r.bottom + o.y, left: r.left + o.x,
        };
      }
    }
    if ((q.match ?? "first") === "all") {
      return { ...base, ...resolved, found: true, matched_count: matched, elements: data, ...(truncated ? { truncated: true } : {}) };
    }
    return { ...base, ...resolved, found: true, matched_count: matched, element: data[0] };
  } catch (e) {
    return { ...base, found: false, error: ((e as Error).message || String(e)).split("\n")[0] };
  }
}

export async function domQueryTool(params: DomQueryParams) {
  if (!Array.isArray(params.queries) || params.queries.length === 0) return err("queries must be a non-empty array.");
  if (params.max_chars !== undefined && params.max_chars < 0) return err("max_chars can't be negative.");
  const defaults: DomField[] = params.profile === "walker" ? WALKER_PROFILE_FIELDS : ["rect", "tag"];
  return withTarget(params, { tool: "dom_query" }, async (t) => {
    const results: QueryResult[] = [];
    for (let i = 0; i < params.queries.length; i++) {
      results.push(await runQuery(t.page, params.queries[i], i, defaults, params.max_chars ?? null));
    }
    const meta = {
      queries: results.length,
      found: results.filter((r) => r.found).length,
      errors: results.filter((r) => r.error).length,
    };
    return json({ url: t.page.url(), meta, results });
  });
}
