import type { Locator, Page } from "playwright";
import { locate } from "../../../utils/frames.js";

export interface FirstMatch {
  /** The first matching element. */
  locator: Locator;
  /** How many elements matched. */
  match_count: number;
  /** The selector used: the caller's, or an iframe-prefixed one when locate() found it inside an iframe. */
  selector: string;
}

/**
 * The first element a selector matches, in any selector syntax (iframes
 * included), with the number of matches. null when nothing matches.
 */
export async function firstMatch(page: Page, selector: string): Promise<FirstMatch | null> {
  const found = await locate(page, selector);
  const match_count = await found.locator.count();
  if (match_count === 0) return null;
  return { locator: found.locator.first(), match_count, selector: found.selector };
}

/** The fields to add to a result about how a selector matched. */
export function matchFields(selector: string, m: FirstMatch): Record<string, unknown> {
  return {
    match_count: m.match_count,
    ...(m.selector !== selector ? { frame_selector: m.selector } : {}),
  };
}
