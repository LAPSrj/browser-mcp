import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext } from "playwright";
import { isWsl, toLocalPath, winToWslPath } from "./wsl.js";

let cached: { root: string | null } | undefined;

/** BROWSER_MCP_FILE_ROOT as an absolute path with symlinks resolved, or null when it isn't set. */
export function fileRoot(): string | null {
  if (!cached) {
    const raw = process.env.BROWSER_MCP_FILE_ROOT;
    cached = { root: raw ? realPath(toLocalPath(raw)) : null };
  }
  return cached.root;
}

/** Resolve symlinks in the longest part of the path that exists, so a missing file under a symlinked folder still resolves to where it would be read from. */
function realPath(p: string): string {
  const missing: string[] = [];
  let cur = path.resolve(p);
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...missing.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      missing.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** The local path a file: URL reads, or null when it can't be mapped to one. A Windows browser on WSL sends file:///C:/… and file://wsl.localhost/<distro>/… */
function localPathOf(url: string): string | null {
  try {
    const u = new URL(url);
    if (isWsl() && ((u.host && u.host !== "localhost") || /^\/[A-Za-z]:/.test(u.pathname))) {
      return winToWslPath(fileURLToPath(u, { windows: true }));
    }
    return fileURLToPath(u);
  } catch {
    return null;
  }
}

export function isFileUrlInside(url: string, root: string): boolean {
  const p = localPathOf(url);
  if (p === null) return false;
  const rel = path.relative(root, realPath(p));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isWebUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return ["http:", "https:", "data:", "blob:"].includes(u.protocol) || u.href === "about:blank";
  } catch {
    return false;
  }
}

/**
 * Stop the browser from loading file: URLs outside BROWSER_MCP_FILE_ROOT,
 * however the URL was reached. The request fails with net::ERR_ACCESS_DENIED
 * before the file is read.
 *
 * Chromium and WebKit: a route checks every file: request against the root.
 * Firefox never passes file: requests to routes, but it already refuses
 * file: URLs that pages ask for (scripts, frames, links, redirects), so only
 * browser-mcp's own navigations can open one. Playwright checks every
 * goto() with the context's private _checkUrlAllowed, which here refuses
 * anything but web URLs, so Firefox never opens a file: page at all.
 */
export async function blockFileUrlsOutsideRoot(context: BrowserContext, browserName: string): Promise<void> {
  const root = fileRoot();
  if (!root) return;
  if (browserName !== "firefox") {
    await context.route(/^file:/i, (route) =>
      isFileUrlInside(route.request().url(), root) ? route.fallback() : route.abort("accessdenied"),
    );
    return;
  }
  const ctx = context as BrowserContext & { _checkUrlAllowed?: (url: string) => void };
  const playwrightCheck = ctx._checkUrlAllowed;
  if (typeof playwrightCheck !== "function") {
    throw new Error(
      "This Playwright version has no BrowserContext._checkUrlAllowed, so browser-mcp can't stop Firefox from " +
        "opening file:// URLs while BROWSER_MCP_FILE_ROOT is set. Use chromium or webkit.",
    );
  }
  ctx._checkUrlAllowed = (url: string) => {
    if (!isWebUrl(url)) {
      throw new Error(
        `net::ERR_ACCESS_DENIED at ${url}: while BROWSER_MCP_FILE_ROOT is set, Firefox only opens http(s), data:, blob: and about:blank URLs.`,
      );
    }
    playwrightCheck.call(ctx, url);
  };
}
