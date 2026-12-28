import type { Page } from "playwright";

/**
 * Normalize a block's outerHTML so editor and frontend strings can be
 * structurally compared.
 *
 * Runs inside the current page's DOM via page.evaluate(), so the input is
 * parsed by a real HTML parser and re-serialized through outerHTML. That
 * canonicalizes attribute quoting, boolean attributes, and HTML entity
 * encoding (&amp; vs &, &quot; vs ", smart quotes, etc.) on both sides
 * symmetrically — no byte-level entity drift.
 *
 * The strip rules are scoped, not blanket:
 *   - Editor chrome (components-*, block-editor-block-toolbar wrappers) is
 *     removed as whole subtrees — that's editor UI noise by definition.
 *   - RichText UX attributes (aria-label, aria-readonly, aria-multiline,
 *     role, contenteditable, spellcheck, tabindex, the white-space:pre-wrap
 *     + min-width:1px style declarations) are stripped ONLY on elements
 *     identified as RichText (class="rich-text", role="textbox", or
 *     contenteditable) — leaves real frontend aria-label/style alone.
 *   - The block wrapper (originally data-block) gets its useBlockProps
 *     decoration stripped: aria-label="Block: …", draggable="true" (or
 *     data-draggable="true", its name while the caret is in the block),
 *     tabindex="0", and the bare "wp-block" class — but only on the
 *     wrapper, so user content keeps its own draggable/aria-label/tabindex.
 *     A wrapper whose block the store disables also loses tabindex="-1",
 *     inert="true" and is-editing-disabled. A wrapper whose block changed
 *     position loses the inline transform-origin: center center that
 *     Gutenberg's move animation never clears, and the z-index: 1 that
 *     older versions leave next to it.
 *   - Attributes are sorted by name on every element.
 *   - Generated ids are left alone here. The editor wrapper's
 *     id="block-{clientId}" and whatever id the theme generates on the
 *     frontend have different values by design; reconcileGeneratedIds()
 *     pairs the two normalized trees and gives both the same value.
 *   - Editor-only data attributes (data-block, data-type, data-title,
 *     data-wp-block, data-rich-text-*, data-is-drop-zone, data-empty,
 *     data-rich-text-placeholder) and editor-state classes (is-selected,
 *     is-hovered, …, block-editor-* prefix) are stripped everywhere.
 *   - Semantic no-ops are dropped: target="_self" on <a> (HTML default),
 *     empty aria-label / rel / class / style, a trailing ";" in style. target="_blank" without
 *     rel="noopener noreferrer" is intentionally NOT normalized — that's
 *     a real behavior diff and should surface.
 *
 * The same function runs on both editor and frontend strings. On frontend
 * input most rules are no-ops (no data-block, no contenteditable, no
 * components-*) — they exist defensively in case server-rendered HTML
 * happens to include matching markers.
 */
export interface NormalizeOptions {
  /**
   * Default block classes to strip from both editor and frontend HTML.
   *
   * Some core blocks declare `supports.className: false` (e.g. core/paragraph,
   * core/heading) — for those the save-side `useBlockProps.save` correctly
   * omits the `wp-block-{slug}` class, but the editor-side `useBlockProps`
   * still adds it for editor scaffolding. That produces an editor-only
   * asymmetry the normalizer can't detect from HTML alone.
   *
   * Caller (block_html) is expected to query
   * `wp.blocks.getBlockType(name).supports.className` for every registered
   * block type, derive the default class via
   * `wp.blocks.getBlockDefaultClassName`, and pass the list here. The strip
   * is applied symmetrically on both sides — safe because:
   *   - On the editor side, the class is editor-only chrome that needs to go.
   *   - On the frontend side, the class is already absent (per
   *     `supports.className: false`), so stripping is a no-op.
   */
  stripDefaultClasses?: string[];

  /**
   * Project-specific attributes to strip globally on every element.
   *
   * Each entry is either an exact attribute name (e.g.
   * "data-scroll-rotate-ready") or a trailing-`*` prefix pattern (e.g.
   * "data-scroll-rotate-*" matches any attribute starting with
   * "data-scroll-rotate-").
   *
   * Use case: client-side runtime artifacts written by project scripts
   * (intersection observers, scroll listeners, hydration markers) that
   * the editor and frontend may have in different states at capture time.
   * The normalizer is project-agnostic; the caller passes the list.
   */
  stripAttributes?: string[];

  /**
   * Project-specific classes to strip from class lists everywhere
   * (exact match, applied to all elements). Same use case as
   * stripAttributes — runtime-applied state classes that aren't part
   * of the block's structural output.
   */
  stripClasses?: string[];

  /**
   * CSS custom property names to remove from inline `style` attributes
   * everywhere. Each entry must include the leading `--` (e.g.
   * "--scroll-rotate"). Matching declarations are dropped; non-matching
   * declarations on the same element are preserved.
   */
  stripCssVars?: string[];

  /**
   * Class names marking project-specific editor chrome. Any element
   * bearing one of these classes is removed entirely with its subtree
   * — same mechanism as the built-in components-* / block-list-appender
   * removal, but extensible per-project.
   */
  stripSubtrees?: string[];
}

export async function normalizeBlockHtmlOnPage(
  page: Page,
  rawHtml: string,
  options: NormalizeOptions = {},
): Promise<string> {
  const stripDefaultClasses = options.stripDefaultClasses ?? [];
  const stripAttributes = options.stripAttributes ?? [];
  const stripClasses = options.stripClasses ?? [];
  const stripCssVars = options.stripCssVars ?? [];
  const stripSubtrees = options.stripSubtrees ?? [];
  return page.evaluate(({
    raw,
    stripDefaults,
    extraAttrs,
    extraClasses,
    extraCssVars,
    extraSubtrees,
  }) => {
    const tpl = document.createElement("template");
    tpl.innerHTML = raw;
    const root = tpl.content.firstElementChild;
    if (!root) return raw;
    const stripDefaultsSet = new Set<string>(stripDefaults);

    // Compile project-supplied attribute patterns into exact + prefix sets.
    const extraAttrExact = new Set<string>();
    const extraAttrPrefixes: string[] = [];
    for (const p of extraAttrs) {
      if (p.endsWith("*")) extraAttrPrefixes.push(p.slice(0, -1));
      else extraAttrExact.add(p);
    }
    const extraClassesSet = new Set<string>(extraClasses);
    const extraSubtreesSet = new Set<string>(extraSubtrees);
    const extraCssVarsSet = new Set<string>(extraCssVars);
    const extraCssVarPatterns: RegExp[] = [];
    for (const v of extraCssVars) {
      // Match a CSS declaration whose property is exactly this custom
      // property name. Anchored at start of the trimmed declaration.
      extraCssVarPatterns.push(
        new RegExp(`^${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:`, "i"),
      );
    }

    const EDITOR_STATE_CLASSES = new Set([
      "is-selected",
      "is-hovered",
      "is-highlighted",
      "has-child-selected",
      "is-multi-selected",
      "is-typing",
      "is-focused",
      "is-focus-mode",
      "is-reusable",
      "wp-block-post-content",
      "rich-text",
    ]);

    const RICH_TEXT_STYLE_DROP = [
      /^white-space\s*:\s*pre-wrap$/i,
      /^min-width\s*:\s*1px$/i,
    ];

    // useMovingAnimation writes both in one callback and clears only the
    // transform, so the z-index is its leftover only next to the origin.
    const MOVED_BLOCK_ORIGIN = /^transform-origin\s*:\s*center center$/i;
    const MOVED_BLOCK_STYLE_DROP = [MOVED_BLOCK_ORIGIN, /^z-index\s*:\s*1$/i];

    // The block wrapper is the element that originally carried data-block.
    // Identify it BEFORE stripping data-block so wrapper-specific rules
    // (aria-label="Block: …", draggable="true", bare "wp-block" class) can
    // fire only on it.
    const isWrapperElement = (el: Element): boolean =>
      el.hasAttribute("data-block");

    // Only on the editor page; the frontend has no data-block wrappers.
    const blockEditor = (window as any).wp?.data?.select?.("core/block-editor");
    const isStoreDisabled = (el: Element): boolean => {
      const cid = el.getAttribute("data-block");
      return !!cid && typeof blockEditor?.getBlockEditingMode === "function" &&
        blockEditor.getBlockEditingMode(cid) === "disabled";
    };

    const stripStyleDeclarations = (
      el: Element,
      patterns: RegExp[],
    ): void => {
      const style = el.getAttribute("style");
      if (!style) return;
      const kept = style
        .split(";")
        .map((d) => d.trim())
        .filter((d) => d && !patterns.some((p) => p.test(d)))
        .join("; ");
      if (kept) el.setAttribute("style", kept);
      else el.removeAttribute("style");
    };

    const stripClasses = (el: Element, predicate: (c: string) => boolean): void => {
      const cls = el.getAttribute("class");
      if (!cls) return;
      const kept = cls.split(/\s+/).filter((c) => c && !predicate(c));
      if (kept.length) el.setAttribute("class", kept.join(" "));
      else el.removeAttribute("class");
    };

    const removeDataAttrs = (el: Element, predicate: (name: string) => boolean): void => {
      // Snapshot attributes first — modifying during iteration is unsafe.
      const names: string[] = [];
      for (const a of Array.from(el.attributes)) names.push(a.name);
      for (const name of names) {
        if (predicate(name)) el.removeAttribute(name);
      }
    };

    const walk = (el: Element): void => {
      const classList = (el.getAttribute("class") || "").split(/\s+/).filter(Boolean);

      // 1. Remove editor chrome subtrees entirely. These elements have NO
      //    equivalent in the frontend output — keeping them as anonymous
      //    empty wrappers (after class-strip) would still leave structural
      //    diff noise. Subtree-remove based on the original (pre-strip)
      //    class list:
      //      - components-*  : @wordpress/components (popovers, dropdowns,
      //                        inserter buttons inside InnerBlocks zones)
      //      - block-editor-block-toolbar : floating toolbar (rare)
      //      - block-list-appender / is-default-block-appender :
      //                        InnerBlocks "+ Add block" appender at the
      //                        end of every drop zone
      //      - block-editor-inserter / block-editor-block-list-appender :
      //                        the inserter chrome wrapping the appender
      const isChromeSubtree = classList.some(
        (c) =>
          c.startsWith("components-") ||
          c === "block-editor-block-toolbar" ||
          c === "block-list-appender" ||
          c === "block-list-appender__toggle" ||
          c === "is-default-block-appender" ||
          c === "wp-block-list-appender" ||
          // Any block-editor-* appender or inserter variant. Covers
          // block-editor-inserter, block-editor-default-block-appender,
          // block-editor-button-block-appender,
          // block-editor-block-list-appender, *-inserter__toggle, etc.
          (c.startsWith("block-editor-") &&
            (c.includes("appender") || c.includes("inserter"))) ||
          // Project-supplied subtree markers.
          extraSubtreesSet.has(c),
      );
      if (isChromeSubtree) {
        el.remove();
        return;
      }

      // 2. RichText scope — strip UX attrs ONLY here, not globally.
      const isRichText =
        classList.includes("rich-text") ||
        el.getAttribute("role") === "textbox" ||
        el.hasAttribute("contenteditable");

      if (isRichText) {
        el.removeAttribute("aria-label");
        el.removeAttribute("aria-readonly");
        el.removeAttribute("aria-multiline");
        el.removeAttribute("aria-describedby");
        el.removeAttribute("aria-autocomplete");
        el.removeAttribute("role");
        el.removeAttribute("contenteditable");
        el.removeAttribute("spellcheck");
        el.removeAttribute("tabindex");
        // Drop only the specific RichText-injected style declarations.
        stripStyleDeclarations(el, RICH_TEXT_STYLE_DROP);
      }

      // 3. Block-wrapper-only strips (identified by data-block presence).
      if (isWrapperElement(el)) {
        const al = el.getAttribute("aria-label");
        if (al && /^Block:\s/.test(al)) el.removeAttribute("aria-label");
        if (el.getAttribute("draggable") === "true") el.removeAttribute("draggable");
        // While the caret is in a RichText or input, Gutenberg's Firefox
        // drag fix renames the wrapper's draggable to data-draggable.
        if (el.getAttribute("data-draggable") === "true") el.removeAttribute("data-draggable");
        // useBlockProps applies tabindex={0} for editor focusability — only
        // the exact value "0" on the wrapper, not user-set tabindex on
        // nested content.
        if (el.getAttribute("tabindex") === "0") el.removeAttribute("tabindex");
        // Bare "wp-block" class is wrapper-only editor decoration; the
        // frontend keeps wp-block-{slug} but not bare wp-block.
        stripClasses(el, (c) => c === "wp-block");
        const moved = (el.getAttribute("style") ?? "")
          .split(";")
          .some((d) => MOVED_BLOCK_ORIGIN.test(d.trim()));
        if (moved) stripStyleDeclarations(el, MOVED_BLOCK_STYLE_DROP);
        // A block the store disables (e.g. template parts in a post editor)
        // gets these from useBlockProps. Stale markers on a block the store
        // doesn't disable stay, because they mean the read came too early.
        if (isStoreDisabled(el)) {
          if (el.getAttribute("tabindex") === "-1") el.removeAttribute("tabindex");
          if (el.getAttribute("inert") === "true") el.removeAttribute("inert");
          stripClasses(el, (c) => c === "is-editing-disabled");
        }
      }

      // 3b. Semantic-no-op attributes some block authors emit always vs.
      //     conditionally. These are HTML/ARIA no-ops — stripping them is
      //     canonical-form normalization, not hiding behavior drift:
      //       - <a target="_self"> is the HTML default; identical to no target.
      //       - aria-label="" falls back to accessible name from content.
      //       - rel="" / class="" / style="" are byte-noise.
      //     Note: target="_blank" without rel="noopener noreferrer" is a
      //     REAL behavior diff and is intentionally NOT normalized.
      if (el.tagName === "A" && el.getAttribute("target") === "_self") {
        el.removeAttribute("target");
      }
      const style = el.getAttribute("style");
      if (style !== null) el.setAttribute("style", style.trim().replace(/\s*;\s*$/, ""));
      for (const emptyAttr of ["aria-label", "rel", "class", "style"]) {
        if (el.getAttribute(emptyAttr) === "") el.removeAttribute(emptyAttr);
      }

      // 4. Editor-only data attributes everywhere.
      //      - data-block/data-type/data-title : useBlockProps wrapper id +
      //        block-type metadata
      //      - data-wp-block-* (prefix) : block-editor internals, including
      //        data-wp-block-attribute-key (RichText's mapping of the
      //        contenteditable area to a block attribute). Prefix-matching
      //        is intentional — the family expands across Gutenberg
      //        versions and none of these attrs ship to the frontend.
      //      - data-is-drop-zone : drop target markers
      //      - data-rich-text-* (prefix) + data-rich-text-placeholder :
      //        RichText editor state
      //      - data-empty : empty paragraph placeholder
      removeDataAttrs(
        el,
        (name) =>
          name === "data-block" ||
          name === "data-type" ||
          name === "data-title" ||
          name === "data-wp-block" ||
          name.startsWith("data-wp-block-") ||
          name === "data-is-drop-zone" ||
          name === "data-empty" ||
          name === "data-rich-text-placeholder" ||
          name.startsWith("data-rich-text-"),
      );

      // 5. role="document" is editor-canvas only.
      if (el.getAttribute("role") === "document") el.removeAttribute("role");

      // 6. Editor-state classes + block-editor-* prefix everywhere.
      //    Also strip the default classes for blocks that declared
      //    supports.className: false (see NormalizeOptions docstring),
      //    plus project-supplied class names.
      stripClasses(
        el,
        (c) =>
          EDITOR_STATE_CLASSES.has(c) ||
          c.startsWith("block-editor-") ||
          stripDefaultsSet.has(c) ||
          extraClassesSet.has(c),
      );

      // 6b. Project-supplied attribute strips (exact name + trailing-*
      //     prefix patterns).
      if (extraAttrExact.size > 0 || extraAttrPrefixes.length > 0) {
        removeDataAttrs(
          el,
          (name) =>
            extraAttrExact.has(name) ||
            extraAttrPrefixes.some((pre) => name.startsWith(pre)),
        );
      }

      // 6c. Project-supplied CSS custom property strips. Drop matching
      //     declarations from inline style; preserve everything else.
      if (extraCssVarPatterns.length > 0) {
        stripStyleDeclarations(el, extraCssVarPatterns);
      }

      // 7. Recurse into a snapshot — children may be removed mid-walk.
      for (const child of Array.from(el.children)) walk(child);
    };

    walk(root);

    // Final pass: collapse pure-whitespace text nodes between element
    // siblings, since editor and frontend can format their HTML differently
    // even after attribute strips. Don't touch mixed text+inline-element
    // content (e.g. "hello <span>world</span>!").
    const collapseWhitespace = (el: Element): void => {
      const children = Array.from(el.childNodes);
      const allElementSiblings = children.every(
        (n) =>
          n.nodeType === 1 ||
          (n.nodeType === 3 && /^\s*$/.test(n.textContent || "")),
      );
      if (allElementSiblings) {
        for (const n of children) {
          if (n.nodeType === 3) el.removeChild(n);
        }
      }
      for (const child of Array.from(el.children)) collapseWhitespace(child);
    };
    collapseWhitespace(root);

    // Final pass: remove editor-chrome carcasses left after class strips.
    // When the normalizer strips identifying classes/attrs from chrome
    // wrappers, the elements remain as content-free shells. A <span> or
    // <div> with no text, no remaining children, and no semantically
    // meaningful attributes (only an absolute-positioned style decoration
    // OR nothing) is editor scaffolding the frontend never produces.
    //
    // Bottom-up: clean each subtree first, so wrapper carcasses can
    // collapse once their leaf chrome children are gone.
    //
    // Conservative scope: only <span> and <div> (typical chrome wrappers).
    // Real content with empty paragraphs/headings/etc. is preserved.
    const isCarcass = (el: Element): boolean => {
      if (el.tagName !== "SPAN" && el.tagName !== "DIV") return false;
      if (el.textContent && el.textContent.trim()) return false;
      if (el.children.length > 0) return false;
      for (const a of Array.from(el.attributes)) {
        // Tolerate absolute-positioned style decoration (the editor
        // appender overlay signature).
        if (a.name === "style" && /position\s*:\s*absolute/i.test(a.value)) {
          continue;
        }
        return false;
      }
      return true;
    };

    const cleanupCarcasses = (el: Element): void => {
      for (const child of Array.from(el.children)) cleanupCarcasses(child);
      for (const child of Array.from(el.children)) {
        if (isCarcass(child)) child.remove();
      }
    };
    cleanupCarcasses(root);

    // Editor and frontend emit the same attributes in different orders.
    // Moving the Attr nodes keeps names setAttribute rejects (e.g. "@click").
    for (const el of [root, ...Array.from(root.querySelectorAll("*"))]) {
      const attrs = Array.from(el.attributes)
        .sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
      for (const a of attrs) el.removeAttributeNode(a);
      for (const a of attrs) el.setAttributeNode(a);
    }

    return root.outerHTML;
  }, {
    raw: rawHtml,
    stripDefaults: stripDefaultClasses,
    extraAttrs: stripAttributes,
    extraClasses: stripClasses,
    extraCssVars: stripCssVars,
    extraSubtrees: stripSubtrees,
  });
}

/**
 * Attribute that keeps each inner block's name through normalization, which
 * strips data-type. ignoreOtherNamespaces() reads and removes it.
 */
export const BLOCK_NAME_ATTR = "bmcp-block-name";

/** Copy data-type onto BLOCK_NAME_ATTR for every block under the root. */
export async function markEditorBlockNames(page: Page, rawEditorHtml: string): Promise<string> {
  return page.evaluate(({ raw, attr }) => {
    const tpl = document.createElement("template");
    tpl.innerHTML = raw;
    const root = tpl.content.firstElementChild;
    if (!root) return raw;
    for (const el of Array.from(root.querySelectorAll("[data-block][data-type]"))) {
      el.setAttribute(attr, el.getAttribute("data-type")!);
    }
    return root.outerHTML;
  }, { raw: rawEditorHtml, attr: BLOCK_NAME_ATTR });
}

/** A block name and how many outermost blocks with it were ignored. */
export interface IgnoredBlockCount {
  name: string;
  count: number;
}

/**
 * Take blocks outside `namespaces` out of a normalized editor/frontend pair.
 * The editor HTML must come from markEditorBlockNames(). Each such block
 * under the root becomes <ignored-block name="…"> on both sides, holding the
 * outermost blocks from `namespaces` that were inside it, which are compared
 * as usual. The frontend has no block markers, and a block can save no
 * wrapper or several elements, so each element's children are aligned with
 * their frontend counterparts' children, matching every node that isn't an
 * ignored block: a kept block by tag and default class wp-block-… (else
 * class list), any other element by tag, with shared classes and the same
 * text choosing between candidates, and text by the same text. The frontend
 * nodes between two matched
 * nodes are the output of the ignored blocks between them in the editor. A
 * kept inner block's counterpart is the matching element in that output,
 * counted in order per name. When that output is empty, only the editor gets
 * markers, so the missing blocks show as a difference.
 */
export async function ignoreOtherNamespaces(
  page: Page,
  editorHtml: string,
  frontendHtml: string | null,
  namespaces: string[],
): Promise<{ editor: string; frontend: string | null; ignored: IgnoredBlockCount[] }> {
  return page.evaluate(({ editorRaw, frontendRaw, owned, attr }) => {
    const parse = (html: string): Element | null => {
      const tpl = document.createElement("template");
      tpl.innerHTML = html;
      return tpl.content.firstElementChild;
    };
    const editorRoot = parse(editorRaw);
    if (!editorRoot) return { editor: editorRaw, frontend: frontendRaw, ignored: [] };
    const frontendRoot = frontendRaw === null ? null : parse(frontendRaw);

    const ownedNamespaces = new Set(owned);
    const counts = new Map<string, number>();
    const nameOf = (el: Element): string | null => el.getAttribute(attr);
    const isOwnedBlock = (el: Element): boolean => {
      const name = nameOf(el);
      return name !== null && ownedNamespaces.has(name.split("/")[0]);
    };
    const marker = (name: string): Element => {
      const m = document.createElement("ignored-block");
      m.setAttribute("name", name);
      return m;
    };
    // Keep only elements with no ancestor in the list below `within`.
    const outermost = (els: Element[], within: Element | null): Element[] =>
      els.filter((el) => {
        for (let a = el.parentElement; a && a !== within; a = a.parentElement) {
          if (els.includes(a)) return false;
        }
        return true;
      });
    // Gutenberg's getBlockDefaultClassName().
    const defaultClass = (name: string): string =>
      `wp-block-${name.replace(/^core\//, "").replace("/", "-")}`;
    const classSet = (el: Element): string =>
      Array.from(el.classList).sort().join(" ");
    const classOverlap = (e: Element, f: Element): number => {
      const union = new Set([...Array.from(e.classList), ...Array.from(f.classList)]);
      if (union.size === 0) return 1;
      return Array.from(e.classList).filter((c) => f.classList.contains(c)).length / union.size;
    };
    const isElement = (n: Node): n is Element => n.nodeType === Node.ELEMENT_NODE;
    const isBlank = (n: Node): boolean =>
      n.nodeType === Node.TEXT_NODE && !(n.textContent ?? "").trim();
    const isIgnoredBlock = (n: Node): n is Element =>
      isElement(n) && nameOf(n) !== null && !isOwnedBlock(n);

    // A kept block matches by its default class when it has one, else by its
    // class list.
    const sameKeptBlock = (e: Element, f: Element): boolean => {
      if (e.tagName !== f.tagName) return false;
      const cls = defaultClass(nameOf(e)!);
      return e.classList.contains(cls) ? f.classList.contains(cls) : classSet(e) === classSet(f);
    };

    // How well a frontend node fits as an editor node's counterpart, 0 when
    // it can't be one. A kept block needs sameKeptBlock(). Any other element
    // needs only the same tag, since its attributes are what the comparison
    // reports (a theme script may add a class on the frontend), and shared
    // classes and the same text pick between candidates. Text needs the same
    // text.
    const fit = (e: ChildNode, f: ChildNode): number => {
      if (!isElement(e)) {
        return e.nodeType === Node.TEXT_NODE && f.nodeType === Node.TEXT_NODE && e.textContent === f.textContent ? 3 : 0;
      }
      if (!isElement(f) || e.tagName !== f.tagName) return 0;
      const sameText = e.textContent === f.textContent ? 1 : 0;
      if (nameOf(e) !== null) return sameKeptBlock(e, f) ? 3 + sameText : 0;
      return 1 + classOverlap(e, f) + sameText;
    };

    // Maximum-weight alignment that keeps order, so a missing or extra node
    // on one side doesn't shift the pairing of the nodes after it.
    const align = (es: ChildNode[], fs: ChildNode[]): Map<ChildNode, ChildNode> => {
      const w = es.map((e) => fs.map((f) => fit(e, f)));
      const best = Array.from({ length: es.length + 1 }, () => new Array<number>(fs.length + 1).fill(0));
      for (let i = es.length - 1; i >= 0; i--) {
        for (let j = fs.length - 1; j >= 0; j--) {
          const take = w[i][j] > 0 ? w[i][j] + best[i + 1][j + 1] : 0;
          best[i][j] = Math.max(take, best[i + 1][j], best[i][j + 1]);
        }
      }
      const pairs = new Map<ChildNode, ChildNode>();
      for (let i = 0, j = 0; i < es.length && j < fs.length;) {
        if (w[i][j] > 0 && best[i][j] === w[i][j] + best[i + 1][j + 1]) pairs.set(es[i++], fs[j++]);
        else if (best[i + 1][j] >= best[i][j + 1]) i++;
        else j++;
      }
      return pairs;
    };

    const counterpartsIn = (roots: Element[], within: Element | null, kept: Element[]): (Element | null)[] => {
      const all = roots.flatMap((r) => [r, ...Array.from(r.querySelectorAll("*"))]);
      const nth = new Map<string, number>();
      return kept.map((k) => {
        const name = nameOf(k)!;
        const i = nth.get(name) ?? 0;
        nth.set(name, i + 1);
        return outermost(all.filter((c) => sameKeptBlock(k, c)), within)[i] ?? null;
      });
    };

    // A run of editor nodes between two paired nodes, and the frontend nodes
    // between their counterparts. The frontend has no block boundaries, and
    // a block may save no wrapper (core/freeform, core/html) or several
    // elements, so the frontend gap as a whole is the ignored blocks' output.
    const ignoreRun = (run: ChildNode[], gap: ChildNode[], f: Element | null): void => {
      const blocks = run.filter(isIgnoredBlock);
      if (blocks.length === 0) return;
      for (const n of [...run, ...gap]) if (isBlank(n)) n.remove();
      const gapNodes = gap.filter((n) => !isBlank(n));
      const fMarkers = gapNodes.length > 0 ? blocks.map((b) => marker(nameOf(b)!)) : null;
      if (fMarkers) gapNodes[0].before(...fMarkers);
      const kept = blocks.map((b) => outermost(Array.from(b.querySelectorAll(`[${attr}]`)).filter(isOwnedBlock), b));
      const keptFrontend = counterpartsIn(gapNodes.filter(isElement), f, kept.flat());
      // Before the kept counterparts move into the markers, since a block
      // with no wrapper can make one of them a gap node itself.
      for (const n of gapNodes) n.remove();
      let next = 0;
      blocks.forEach((b, bi) => {
        const name = nameOf(b)!;
        const eMarker = marker(name);
        for (const k of kept[bi]) {
          const fk = keptFrontend[next++];
          walk(k, fk);
          eMarker.append(k);
          if (fk && fMarkers) fMarkers[bi].append(fk);
        }
        b.replaceWith(eMarker);
        counts.set(name, (counts.get(name) ?? 0) + 1);
      });
    };

    const walk = (e: Element, f: Element | null): void => {
      const eNodes = Array.from(e.childNodes);
      const fNodes = f ? Array.from(f.childNodes) : [];
      const anchors = eNodes.filter((n) => !isIgnoredBlock(n) && !isBlank(n));
      const pairs = align(anchors, fNodes.filter((n) => !isBlank(n)));
      let run: ChildNode[] = [];
      let fFrom = 0;
      for (const n of eNodes) {
        const fn = pairs.get(n);
        if (fn) {
          const fTo = fNodes.indexOf(fn);
          ignoreRun(run, fNodes.slice(fFrom, fTo), f);
          run = [];
          fFrom = fTo + 1;
        } else {
          run.push(n);
        }
        if (isElement(n) && !isIgnoredBlock(n)) walk(n, fn && isElement(fn) ? fn : null);
      }
      ignoreRun(run, fNodes.slice(fFrom), f);
    };
    walk(editorRoot, frontendRoot?.tagName === editorRoot.tagName ? frontendRoot : null);

    for (const el of Array.from(editorRoot.querySelectorAll(`[${attr}]`))) el.removeAttribute(attr);
    return {
      editor: editorRoot.outerHTML,
      frontend: frontendRoot ? frontendRoot.outerHTML : null,
      ignored: Array.from(counts, ([n, count]) => ({ name: n, count })),
    };
  }, { editorRaw: editorHtml, frontendRaw: frontendHtml, owned: namespaces, attr: BLOCK_NAME_ATTR });
}

/** One block wrapper in the editor HTML, in document order. */
export interface EditorBlockId {
  /** The wrapper's editor id, Gutenberg's `block-{clientId}`. */
  id: string;
  /** The block's `anchor` attribute, or null when it has none. */
  anchor: string | null;
}

/**
 * Collect the wrapper id and anchor of every block in a raw editor
 * outerHTML (the root block and its inner blocks), in document order.
 * Runs on the editor page, where wp.data can read the block attributes.
 */
export async function collectEditorBlockIds(
  page: Page,
  rawEditorHtml: string,
): Promise<EditorBlockId[]> {
  return page.evaluate((raw) => {
    const wp = (window as any).wp;
    const store = wp?.data?.select?.("core/block-editor");
    const tpl = document.createElement("template");
    tpl.innerHTML = raw;
    const out: { id: string; anchor: string | null }[] = [];
    for (const el of Array.from(tpl.content.querySelectorAll("[data-block]"))) {
      if (!el.id) continue;
      const anchor = store?.getBlock(el.getAttribute("data-block"))?.attributes?.anchor;
      out.push({ id: el.id, anchor: typeof anchor === "string" && anchor ? anchor : null });
    }
    return out;
  }, rawEditorHtml);
}

/**
 * Give generated ids the same value on both sides of a normalized
 * editor/frontend pair.
 *
 * Gutenberg's useBlockProps always sets the editor wrapper id to
 * `block-{clientId}`, even when the block has an anchor. On the frontend
 * the same block has its anchor, an id the theme generates, or no id.
 * Block code often derives more ids from the wrapper id
 * (`{id}-heading`) and points ARIA attributes at them, so those differ
 * too. For each editor block wrapper:
 *   - With an anchor: the editor id becomes the anchor, so the frontend
 *     shows a difference only when it doesn't output the anchor.
 *   - Without an anchor: the frontend element at the same position in the
 *     normalized tree (same tag) is its counterpart. If that element has
 *     an id, the theme generated it, and both ids become
 *     `generated-id-{n}`. If it has none (or there's no counterpart), the
 *     editor id is removed.
 * Derived ids (`{id}-…`) and references to them in id-reference
 * attributes and `href="#…"` are rewritten with the id they derive from.
 * Pairing by position can't match blocks whose structure already differs
 * between the sides; those keep their own ids, inside a diff that shows
 * anyway.
 */
export async function reconcileGeneratedIds(
  page: Page,
  editorHtml: string,
  frontendHtml: string | null,
  editorBlocks: EditorBlockId[],
): Promise<{ editor: string; frontend: string | null }> {
  return page.evaluate(({ editorRaw, frontendRaw, blocks }) => {
    const parse = (html: string): Element | null => {
      const tpl = document.createElement("template");
      tpl.innerHTML = html;
      return tpl.content.firstElementChild;
    };
    const editorRoot = parse(editorRaw);
    if (!editorRoot) return { editor: editorRaw, frontend: frontendRaw };
    const frontendRoot = frontendRaw === null ? null : parse(frontendRaw);

    // Pair editor wrapper ids with the frontend id at the same position.
    const wrapperIds = new Set(blocks.map((b) => b.id));
    const frontendIdFor = new Map<string, string | null>();
    const pair = (e: Element, f: Element): void => {
      if (e.tagName !== f.tagName) return;
      if (e.id && wrapperIds.has(e.id)) frontendIdFor.set(e.id, f.id || null);
      const n = Math.min(e.children.length, f.children.length);
      for (let i = 0; i < n; i++) pair(e.children[i], f.children[i]);
    };
    if (frontendRoot) pair(editorRoot, frontendRoot);

    const editorMap = new Map<string, string>();
    const frontendMap = new Map<string, string>();
    const editorDrop = new Set<string>();
    blocks.forEach((b, n) => {
      if (b.anchor) {
        editorMap.set(b.id, b.anchor);
        return;
      }
      const f = frontendIdFor.get(b.id);
      if (f) {
        const placeholder = `generated-id-${n}`;
        editorMap.set(b.id, placeholder);
        frontendMap.set(f, placeholder);
      } else {
        editorDrop.add(b.id);
      }
    });

    const ID_REF_ATTRS = [
      "aria-activedescendant",
      "aria-controls",
      "aria-describedby",
      "aria-details",
      "aria-errormessage",
      "aria-flowto",
      "aria-labelledby",
      "aria-owns",
      "commandfor",
      "for",
      "form",
      "headers",
      "list",
      "popovertarget",
    ];

    const rewrite = (root: Element, map: Map<string, string>, drop: Set<string>): void => {
      // Longest first, so "a-b" wins over "a" for "a-b-heading".
      const entries = Array.from(map).sort((x, y) => y[0].length - x[0].length);
      const mapId = (v: string): string => {
        for (const [from, to] of entries) {
          if (v === from) return to;
          if (v.startsWith(`${from}-`)) return to + v.slice(from.length);
        }
        return v;
      };
      for (const el of [root, ...Array.from(root.querySelectorAll("*"))]) {
        const id = el.getAttribute("id");
        if (id !== null) {
          if (drop.has(id)) el.removeAttribute("id");
          else el.setAttribute("id", mapId(id));
        }
        for (const name of ID_REF_ATTRS) {
          const v = el.getAttribute(name);
          if (v) el.setAttribute(name, v.split(/\s+/).filter(Boolean).map(mapId).join(" "));
        }
        for (const name of ["href", "xlink:href"]) {
          const v = el.getAttribute(name);
          if (v && v.startsWith("#")) el.setAttribute(name, `#${mapId(v.slice(1))}`);
        }
      }
    };

    rewrite(editorRoot, editorMap, editorDrop);
    if (frontendRoot) rewrite(frontendRoot, frontendMap, new Set());
    return {
      editor: editorRoot.outerHTML,
      frontend: frontendRoot ? frontendRoot.outerHTML : null,
    };
  }, { editorRaw: editorHtml, frontendRaw: frontendHtml, blocks: editorBlocks });
}
