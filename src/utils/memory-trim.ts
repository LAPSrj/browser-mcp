import { createRequire } from "node:module";

// glibc keeps freed screenshot/CDP buffers in its heap (~100 MB after large captures); native/trim.c returns them.

const require = createRequire(import.meta.url);
const IDLE_MS = 15_000;

type TrimAddon = { trim(): boolean; available: boolean };

let addon: TrimAddon | null | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

function load(): TrimAddon | null {
  if (addon !== undefined) return addon;
  addon = null;
  try {
    const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header;
    if (process.platform === "linux" && header?.glibcVersionRuntime) {
      const mod = require("../trim.node") as TrimAddon;
      if (mod.available) addon = mod;
    }
  } catch {
    // Not built on this machine: memory is still freed when the process exits.
  }
  return addon;
}

/** Trim once no tool call or session close has happened for IDLE_MS. */
export function trimMemoryWhenIdle(): void {
  const a = load();
  if (!a) return;
  clearTimeout(timer);
  timer = setTimeout(() => a.trim(), IDLE_MS);
  timer.unref();
}
