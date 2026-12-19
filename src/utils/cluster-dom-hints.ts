import type { Page } from "playwright";
import type { DiffCluster, ClusterAnnotation } from "./diff-clusters.js";

export interface AnnotateClustersOptions {
  /** Page position (CSS px from the page's top-left) of the diff image's top-left pixel. */
  originX?: number;
  originY?: number;
  /** Max intersecting elements per cluster (default 10). */
  cap?: number;
  /**
   * Skip elements whose own area exceeds this multiple of the cluster area.
   * Filters out wrappers (body, section) that always intersect everything.
   * Default 2.
   */
  wrapperRatio?: number;
}

/**
 * For each cluster, return the elements stacked at its center
 * (`document.elementsFromPoint`) plus the elements whose bounding box
 * intersects the cluster bbox (filtered + ranked by impact). Both lists
 * are advisory — pixel diffs span multiple DOM nodes; trust the diff
 * preview as ground truth.
 *
 * Cluster coords are passed in diff-image space; `originX`/`originY` place
 * the image on the page. A cluster outside the window is scrolled into view
 * for elementsFromPoint, and the scroll position is put back at the end. All
 * returned bboxes are in diff-image space, like the input clusters.
 */
export async function annotateClusters(
  page: Page,
  clusters: DiffCluster[],
  opts: AnnotateClustersOptions = {},
): Promise<ClusterAnnotation[]> {
  if (clusters.length === 0) return [];

  const originX = opts.originX ?? 0;
  const originY = opts.originY ?? 0;
  const cap = opts.cap ?? 10;
  const wrapperRatio = opts.wrapperRatio ?? 2;

  const pageBoxes = clusters.map((c) => ({
    x: c.x + originX,
    y: c.y + originY,
    width: c.width,
    height: c.height,
  }));

  return await page.evaluate(
    ({ pageBoxes: boxesOnPage, cap, wrapperRatio, originX, originY }) => {
      const startX = window.scrollX;
      const startY = window.scrollY;
      const instant = "instant" as ScrollBehavior;
      // Set per cluster: the image's top-left in window px at the current scroll.
      let offsetX = 0;
      let offsetY = 0;
      const toWindow = (b: { x: number; y: number; width: number; height: number }) => {
        const cx = b.x + b.width / 2;
        const cy = b.y + b.height / 2;
        if (cx < window.scrollX || cx >= window.scrollX + innerWidth || cy < window.scrollY || cy >= window.scrollY + innerHeight) {
          window.scrollTo({ left: cx - innerWidth / 2, top: cy - innerHeight / 2, behavior: instant });
        }
        offsetX = originX - window.scrollX;
        offsetY = originY - window.scrollY;
        return { x: b.x - window.scrollX, y: b.y - window.scrollY, width: b.width, height: b.height };
      };
      try {
        return annotateAll();
      } finally {
        window.scrollTo({ left: startX, top: startY, behavior: instant });
      }

      function annotateAll() {
      function classListOf(el: Element): string[] {
        return el instanceof HTMLElement || el instanceof SVGElement
          ? Array.from(el.classList)
          : [];
      }

      function elemHint(el: Element) {
        const r = el.getBoundingClientRect();
        const cls = classListOf(el);
        const hint: {
          tag: string;
          id: string | null;
          classes: string[];
          bbox: { x: number; y: number; width: number; height: number };
          nearestNamedAncestor?: { tag: string; id: string | null; classes: string[] };
        } = {
          tag: el.tagName.toLowerCase(),
          id: el.id || null,
          classes: cls,
          bbox: {
            x: Math.round((r.left - offsetX) * 100) / 100,
            y: Math.round((r.top - offsetY) * 100) / 100,
            width: Math.round(r.width * 100) / 100,
            height: Math.round(r.height * 100) / 100,
          },
        };
        if (!el.id && cls.length === 0) {
          let ancestor: Element | null = el.parentElement;
          while (ancestor) {
            if (ancestor.id || classListOf(ancestor).length > 0) break;
            ancestor = ancestor.parentElement;
          }
          if (ancestor) {
            hint.nearestNamedAncestor = {
              tag: ancestor.tagName.toLowerCase(),
              id: ancestor.id || null,
              classes: classListOf(ancestor),
            };
          }
        }
        return hint;
      }

      const allElements = Array.from(document.body.getElementsByTagName("*"));

      return boxesOnPage.map((onPage) => {
        const cb = toWindow(onPage);
        const cx = cb.x + cb.width / 2;
        const cy = cb.y + cb.height / 2;

        let centerStack: ReturnType<typeof elemHint>[] = [];
        try {
          centerStack = document
            .elementsFromPoint(cx, cy)
            .slice(0, 5)
            .map(elemHint);
        } catch {
          // viewport-edge or off-screen clusters can throw — skip silently
        }

        const clusterArea = cb.width * cb.height;
        const candidates: Array<{
          el: Element;
          intersectionArea: number;
          intersectionRatio: number;
        }> = [];
        const containingCandidates: Array<{ el: Element; elementArea: number }> = [];

        for (const el of allElements) {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;

          const ix = Math.max(cb.x, r.left);
          const iy = Math.max(cb.y, r.top);
          const ix2 = Math.min(cb.x + cb.width, r.left + r.width);
          const iy2 = Math.min(cb.y + cb.height, r.top + r.height);
          if (ix2 <= ix || iy2 <= iy) continue;

          const intersectionArea = (ix2 - ix) * (iy2 - iy);
          if (intersectionArea < 1) continue;

          const elementArea = r.width * r.height;

          // Track every fully-containing element for the fallback hint.
          if (
            r.left <= cb.x &&
            r.top <= cb.y &&
            r.left + r.width >= cb.x + cb.width &&
            r.top + r.height >= cb.y + cb.height
          ) {
            containingCandidates.push({ el, elementArea });
          }

          if (elementArea > wrapperRatio * clusterArea) continue;

          candidates.push({
            el,
            intersectionArea,
            intersectionRatio: intersectionArea / elementArea,
          });
        }

        candidates.sort((a, b) => b.intersectionRatio - a.intersectionRatio);

        const intersecting = candidates
          .slice(0, cap)
          .map(({ el, intersectionArea, intersectionRatio }) => ({
            ...elemHint(el),
            intersectionArea: Math.round(intersectionArea),
            intersectionRatio: Math.round(intersectionRatio * 1000) / 1000,
          }));

        const annotation: ClusterAnnotation = {
          cluster: {
            x: Math.round((cb.x - offsetX) * 100) / 100,
            y: Math.round((cb.y - offsetY) * 100) / 100,
            width: cb.width,
            height: cb.height,
          },
          centerStack,
          intersecting,
        };

        // Fallback: both advisory lists empty → pick the smallest fully-
        // containing element so triage has somewhere to land.
        if (centerStack.length === 0 && intersecting.length === 0 && containingCandidates.length > 0) {
          containingCandidates.sort((a, b) => a.elementArea - b.elementArea);
          const chosen = containingCandidates[0];
          const chosenRect = chosen.el.getBoundingClientRect();
          const hint = elemHint(chosen.el);
          annotation.containerHint = {
            ...hint,
            offsetWithin: {
              x: Math.round((cb.x - chosenRect.left) * 100) / 100,
              y: Math.round((cb.y - chosenRect.top) * 100) / 100,
            },
          };
        }

        return annotation;
      });
      }
    },
    { pageBoxes, cap, wrapperRatio, originX, originY },
  );
}
