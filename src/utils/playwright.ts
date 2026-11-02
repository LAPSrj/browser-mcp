import { createRequire } from "node:module";
import type * as Playwright from "playwright";

const require = createRequire(import.meta.url);
let loaded: typeof Playwright | undefined;

/** Loaded on first use: importing Playwright costs about 60 MB that an idle server doesn't need. */
export function playwright(): typeof Playwright {
  return (loaded ??= require("playwright") as typeof Playwright);
}
