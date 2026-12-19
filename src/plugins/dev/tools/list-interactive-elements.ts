import type { Page, Frame, Locator } from "playwright";
import { childFrames, frameContentBox, framePath } from "../../../utils/frames.js";
import { withTarget, type TargetParams } from "../../../utils/target.js";
import { json, err } from "../../../utils/result.js";
import { firstMatch, matchFields } from "./first-match.js";

// Bundled discovery: returns every clickable / form element on the page with
// the metadata an agent needs to drive it — role, accessible name, visible
// text, bbox, and a Playwright-ready `selector_hint` you can drop straight
// into click() / type_text() / etc. Collapses the common dom_query +
// accessibility_snapshot multi-call pattern into one round-trip and adds the
// value the agent always reconstructs by hand: a click-ready selector string.

export interface ListInteractiveElementsParams extends TargetParams {
  /** Element to scope the scan to (default: the whole page, iframes included). */
  scope?: string;
  /** Max elements to return. Default 100. */
  cap?: number;
  /** Include non-visible elements (hidden, off-screen) in the result. Default false. */
  include_hidden?: boolean;
  /** Return the text typed into password fields. Default false: a filled one reads "[hidden]". */
  include_passwords?: boolean;
}

interface InteractiveElement {
  tag: string;
  type: string;
  role: string | null;
  name: string;
  text: string | null;
  value: string | null;
  rect: { x: number; y: number; width: number; height: number };
  visible: boolean;
  selector_hint: string;
  /** Selector prefix of the iframe holding the element; absent on the page itself. */
  frame?: string;
}

interface Result {
  count: number;
  truncated: boolean;
  total_matched: number;
  elements: InteractiveElement[];
}

export async function listInteractiveElementsTool(params: ListInteractiveElementsParams) {
  const { scope, cap = 100, include_hidden = false, include_passwords = false } = params;
  const opts: ScanOptions = { cap, includeHidden: include_hidden, includePasswords: include_passwords };

  return withTarget(params, { tool: "list_interactive_elements" }, async ({ page }) => {
    if (scope !== undefined) {
      const m = await firstMatch(page, scope);
      if (!m) return err(`scope ${scope} matches nothing on the page.`);
      const owner = await (await m.locator.elementHandle({ timeout: 5000 }))?.ownerFrame();
      const inFrameScope = !!owner && owner !== page.mainFrame();
      const r = inFrameScope ? await scanInFrame(scope, m.locator, opts) : await m.locator.evaluate(runInPage, opts);
      return json({ scope, ...matchFields(scope, m), ...r, elements: await inPagePx(page, (r as { elements: InteractiveElement[] }).elements) });
    }
    const own: Result = await page.locator("body").first().evaluate(runInPage, opts);
    // A whole-page scan also covers iframes (cross-origin and closed-shadow-root
    // ones too). Overlay iframes (modals, consent banners, chat widgets) come
    // before the page's elements, because they block it. Embeds (video, ads,
    // maps) come after, so they can't push the page's own elements past the cap.
    const framed = await scanFrames(page, opts);
    const overlays = framed.elements.filter((e) => framed.overlay.has(e.frame!));
    const embeds = framed.elements.filter((e) => !framed.overlay.has(e.frame!));
    const elements = [...overlays, ...own.elements, ...embeds].slice(0, cap);
    const totalMatched = own.total_matched + framed.totalMatched;
    const frames = framed.frames.map((f) => ({
      ...f,
      listed: elements.filter((e) => e.frame === f.selector).length,
    }));
    return json({
      count: elements.length,
      truncated: elements.length < totalMatched,
      total_matched: totalMatched,
      ...(frames.length > 0 ? { frames } : {}),
      elements: await inPagePx(page, elements),
    });
  });
}

/** Rects are read in window px; report them in px from the page's top-left, like every other tool. */
async function inPagePx(page: Page, elements: InteractiveElement[]): Promise<InteractiveElement[]> {
  const s = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
  if (s.x === 0 && s.y === 0) return elements;
  return elements.map((e) => ({ ...e, rect: { ...e.rect, x: e.rect.x + Math.round(s.x), y: e.rect.y + Math.round(s.y) } }));
}

interface ScanOptions {
  cap: number;
  includeHidden: boolean;
  includePasswords: boolean;
}

interface FrameSummary {
  /** Selector prefix for the frame; join with " >>> " and an inner selector. */
  selector: string;
  url: string;
  /** True for an iframe laid over the page (fixed position and on top), such as a modal. */
  overlay: boolean;
  /** Interactive elements found in the frame (before the cap). */
  elements: number;
}

// Iframes smaller than this (tracking pixels, hidden helpers) aren't scanned.
const MIN_FRAME_PX = 5;

// Runs the collector in every laid-out child frame. Each element's
// selector_hint gets the frame prefix, and its rect moves to page coordinates.
async function scanFrames(
  page: Page,
  opts: ScanOptions,
): Promise<{ elements: InteractiveElement[]; totalMatched: number; frames: FrameSummary[]; overlay: Set<string> }> {
  const elements: InteractiveElement[] = [];
  const frames: FrameSummary[] = [];
  const overlay = new Set<string>();
  const overlayFrames = new Set<Frame>();
  let totalMatched = 0;
  for (const frame of childFrames(page)) {
    const box = await frameContentBox(frame);
    if (!opts.includeHidden && (!box || box.width < MIN_FRAME_PX || box.height < MIN_FRAME_PX)) continue;
    // A nested frame is an overlay when the frame holding it is one.
    const parent = frame.parentFrame();
    const isOverlay = parent && parent !== page.mainFrame()
      ? overlayFrames.has(parent)
      : await isOverlayIframe(frame);
    if (isOverlay) overlayFrames.add(frame);
    const r = await frame.locator("body").first().evaluate(runInPage, opts, { timeout: 5000 }).catch(() => null);
    if (!r) continue;
    const prefix = await framePath(frame);
    if (isOverlay) overlay.add(prefix);
    frames.push({ selector: prefix, url: frame.url(), overlay: isOverlay, elements: r.total_matched });
    totalMatched += r.total_matched;
    elements.push(...r.elements.map((el) => inFrame(el, prefix, box)));
  }
  return { elements, totalMatched, frames, overlay };
}

function inFrame(
  el: InteractiveElement,
  prefix: string,
  box: { x: number; y: number } | null,
): InteractiveElement {
  return {
    ...el,
    frame: prefix,
    rect: box ? { ...el.rect, x: el.rect.x + Math.round(box.x), y: el.rect.y + Math.round(box.y) } : el.rect,
    selector_hint: `${prefix} >>> ${el.selector_hint}`,
  };
}

// An overlay iframe is position:fixed (itself or an ancestor, through shadow
// roots) and on top at its own center. That matches modals, consent banners,
// and chat widgets, but not video, ad, or map embeds in the page flow.
async function isOverlayIframe(frame: Frame): Promise<boolean> {
  const el = await frame.frameElement().catch(() => null);
  if (!el) return false;
  return el.evaluate((iframe) => {
    const up = (n: Node): Node | null => n.parentNode ?? (n as ShadowRoot).host ?? null;
    let fixed = false;
    for (let n: Node | null = iframe; n && !fixed; n = up(n)) {
      fixed = n.nodeType === Node.ELEMENT_NODE && getComputedStyle(n as Element).position === "fixed";
    }
    if (!fixed) return false;
    const r = (iframe as Element).getBoundingClientRect();
    const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    for (let n: Node | null = iframe; n; n = up(n)) if (n === top) return true;
    return false;
  }).catch(() => false);
}

// A scope inside an iframe (e.g. `iframe[title="Video"] >>> body`): list only
// the contents of that element, with the frame prefix on each selector_hint.
async function scanInFrame(scope: string, root: Locator, opts: ScanOptions): Promise<Record<string, unknown>> {
  const handle = await root.elementHandle({ timeout: 5000 });
  const frame = handle ? await handle.ownerFrame() : null;
  if (!frame) throw new Error(`scope "${scope}" matched nothing`);
  const prefix = await framePath(frame);
  const r: Result = await root.evaluate(runInPage, opts);
  const box = await frameContentBox(frame);
  return { ...r, frame: prefix, elements: r.elements.map((el) => inFrame(el, prefix, box)) };
}

// In-page collector, run on the root element. Stays self-contained — no external function refs.
function runInPage(root: Element, args: ScanOptions): Result {
  const { cap, includeHidden, includePasswords } = args;

  // Interactive-element query. Broad enough to catch ARIA-roled elements
  // that aren't semantic HTML, narrow enough that we don't drown the agent
  // in keyboard-tabbable but not-meaningful elements.
  const INTERACTIVE_SELECTOR = [
    "a[href]",
    "button",
    "input:not([type=hidden])",
    "select",
    "textarea",
    "[contenteditable=\"true\"]",
    "[contenteditable=\"\"]",
    "[role=\"button\"]",
    "[role=\"link\"]",
    "[role=\"menuitem\"]",
    "[role=\"menuitemcheckbox\"]",
    "[role=\"menuitemradio\"]",
    "[role=\"tab\"]",
    "[role=\"option\"]",
    "[role=\"combobox\"]",
    "[role=\"textbox\"]",
    "[role=\"searchbox\"]",
    "[role=\"checkbox\"]",
    "[role=\"radio\"]",
    "[role=\"switch\"]",
    "[role=\"slider\"]",
  ].join(", ");

  const all = Array.from(root.querySelectorAll(INTERACTIVE_SELECTOR));

  function isVisible(el: Element): boolean {
    if (!(el instanceof HTMLElement)) return false;
    const cs = getComputedStyle(el);
    if (cs.display === "none") return false;
    if (cs.visibility === "hidden" || cs.visibility === "collapse") return false;
    if (parseFloat(cs.opacity) === 0) return false;
    if (el.offsetParent === null && cs.position !== "fixed") return false;
    return true;
  }

  function getRole(el: Element): string | null {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    const implicit: Record<string, string> = {
      a: "link", button: "button",
      textarea: "textbox", select: "combobox",
    };
    if (tag === "input") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      const inputRole: Record<string, string> = {
        button: "button", submit: "button", reset: "button", image: "button",
        checkbox: "checkbox", radio: "radio",
        range: "slider",
        text: "textbox", email: "textbox", password: "textbox", tel: "textbox",
        search: "searchbox", url: "textbox", number: "spinbutton",
      };
      return inputRole[t] ?? "textbox";
    }
    return implicit[tag] ?? null;
  }

  function getType(el: Element): string {
    const tag = el.tagName.toLowerCase();
    if (tag === "a") return "link";
    if (tag === "button") return "button";
    if (tag === "select") return "select";
    if (tag === "textarea") return "textarea";
    if (tag === "input") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      const map: Record<string, string> = {
        text: "text-input", email: "email-input", password: "password-input",
        tel: "tel-input", search: "search-input", url: "url-input",
        number: "number-input", date: "date-input", time: "time-input",
        checkbox: "checkbox", radio: "radio",
        submit: "submit", button: "button", reset: "reset",
        file: "file", range: "range",
      };
      return map[t] ?? `input-${t}`;
    }
    if (el.getAttribute("contenteditable")) return "contenteditable";
    const role = el.getAttribute("role");
    if (role) return role;
    return tag;
  }

  function clip(s: string, n: number): string {
    if (!s) return s;
    return s.length <= n ? s : s.slice(0, n) + "…";
  }

  function getAccessibleName(el: Element): string {
    // aria-labelledby (resolve refs)
    const lblby = el.getAttribute("aria-labelledby");
    if (lblby) {
      const parts: string[] = [];
      for (const id of lblby.split(/\s+/)) {
        const ref = document.getElementById(id);
        if (ref && (ref.textContent || "").trim()) parts.push((ref.textContent || "").trim());
      }
      if (parts.length > 0) return clip(parts.join(" "), 120);
    }
    const ariaLabel = (el.getAttribute("aria-label") || "").trim();
    if (ariaLabel) return clip(ariaLabel, 120);

    const tag = el.tagName.toLowerCase();

    // <label for=> association for form controls
    if (el.id && (tag === "input" || tag === "select" || tag === "textarea")) {
      const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (lbl && (lbl.textContent || "").trim()) return clip((lbl.textContent || "").trim(), 120);
    }
    // wrapping <label>
    const wrapLabel = el.closest("label");
    if (wrapLabel && (wrapLabel.textContent || "").trim()) {
      return clip((wrapLabel.textContent || "").trim(), 120);
    }

    // <img alt=...> when this IS the img
    if (tag === "img") {
      const alt = (el.getAttribute("alt") || "").trim();
      if (alt) return clip(alt, 120);
    }

    // value as last resort for submit/button inputs
    if (tag === "input") {
      const t = (el.getAttribute("type") || "").toLowerCase();
      if (t === "submit" || t === "button" || t === "reset") {
        const v = ((el as HTMLInputElement).value || "").trim();
        if (v) return clip(v, 120);
      }
      const placeholder = ((el as HTMLInputElement).placeholder || "").trim();
      if (placeholder) return clip(placeholder, 120);
    }
    // textarea placeholder fallback
    if (tag === "textarea") {
      const placeholder = ((el as HTMLTextAreaElement).placeholder || "").trim();
      if (placeholder) return clip(placeholder, 120);
    }

    // textContent fallback (for buttons, links, role=button on divs)
    const t = ((el as HTMLElement).innerText || el.textContent || "").trim().replace(/\s+/g, " ");
    if (t) return clip(t, 120);

    // title attribute very last resort
    const title = (el.getAttribute("title") || "").trim();
    if (title) return clip(title, 120);

    return "";
  }

  function makeSelectorHint(el: Element, role: string | null, name: string, text: string | null): string {
    // Escape inner quotes for the Playwright selector syntax.
    const escape = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    // 1. role + name — most robust
    if (role && name) return `role=${role}[name=${JSON.stringify(name)}]`;
    // 2. id-anchored CSS — stable
    if (el.id) return `${el.tagName.toLowerCase()}#${CSS.escape(el.id)}`;
    // 3. text= for elements with short, unique-ish visible text
    if (text && text.length <= 60) return `text=${JSON.stringify(text)}`;
    if (name && name.length <= 60) return `text=${JSON.stringify(name)}`;
    // 4. aria-label CSS attribute selector
    const al = el.getAttribute("aria-label");
    if (al) return `${el.tagName.toLowerCase()}[aria-label=${JSON.stringify(al)}]`;
    // 5. name attribute
    const nameAttr = el.getAttribute("name");
    if (nameAttr) return `${el.tagName.toLowerCase()}[name=${JSON.stringify(nameAttr)}]`;
    // 6. Last resort: tag + nth-of-type within parent — fragile, flag with `?`
    const parent = el.parentElement;
    if (parent) {
      const siblings = Array.from(parent.children).filter((s) => s.tagName === el.tagName);
      const idx = siblings.indexOf(el);
      if (idx >= 0) return `${el.tagName.toLowerCase()}:nth-of-type(${idx + 1})`;
    }
    return el.tagName.toLowerCase();
  }

  // Build the result
  const collected: InteractiveElement[] = [];
  let totalMatched = 0;

  for (const el of all) {
    const visible = isVisible(el);
    if (!includeHidden && !visible) continue;
    totalMatched++;
    if (collected.length >= cap) continue;

    const role = getRole(el);
    const type = getType(el);
    const name = getAccessibleName(el);
    const rawText = ((el as HTMLElement).innerText || el.textContent || "").trim().replace(/\s+/g, " ");
    const text = rawText.length > 0 ? clip(rawText, 120) : null;
    let value = el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement
      ? (el.value ?? "").slice(0, 200)
      : null;
    // Saved or typed passwords would otherwise end up in the agent's log.
    // Show only whether the field is filled.
    if (value && !includePasswords && el instanceof HTMLInputElement && el.type === "password") {
      value = "[hidden]";
    }
    const r = el.getBoundingClientRect();
    const rect = { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
    const selector_hint = makeSelectorHint(el, role, name, text);

    collected.push({
      tag: el.tagName.toLowerCase(),
      type,
      role,
      name,
      text,
      value,
      rect,
      visible,
      selector_hint,
    });
  }

  return {
    count: collected.length,
    truncated: collected.length < totalMatched,
    total_matched: totalMatched,
    elements: collected,
  };
}
