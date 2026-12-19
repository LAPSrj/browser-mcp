import path from "node:path";
import type { ConsoleMessage } from "playwright";
import { acquireTarget, type TargetParams, type Viewport } from "../utils/target.js";
import { captureArea, type CaptureArea } from "../utils/capture.js";
import { saveFile, generateFilename } from "../utils/file.js";
import { createPreviewBuffer } from "../utils/resize.js";
import { withNotes, type ToolResult, type ToolContentPart } from "../utils/result.js";
import type { BrowserName } from "../utils/browser.js";

export interface ScreenshotParams extends TargetParams, CaptureArea {
  browsers?: BrowserName[];
  viewports?: Array<Viewport & { label?: string }>;
  output_dir?: string;
  output_path?: string;
  inline_image?: boolean;
  capture_console?: boolean;
  console_to_file?: boolean;
}

interface Combo {
  browser?: BrowserName;
  viewport?: Viewport;
  label?: string;
}

interface Shot {
  entry: Record<string, unknown>;
  png?: Buffer;
  console: Array<{ type: string; text: string }>;
  notes: string[];
  error?: string;
}

/**
 * Capture a page (window, full page, clip or one element) in a one-shot
 * browser or a session tab. browsers[] and viewports[] run every combination,
 * each in its own one-shot browser.
 */
export async function screenshotTool(p: ScreenshotParams): Promise<ToolResult> {
  const inSession = p.session_id !== undefined || p.tab_id !== undefined;
  const multi = p.browsers !== undefined || p.viewports !== undefined;
  if (multi && inSession) {
    return err("browsers and viewports open a one-shot browser per combination, so they don't apply with session_id or tab_id. Use viewport to resize the tab.");
  }
  if (p.browsers !== undefined && p.browser !== undefined) return err("Pass browser or browsers, not both.");
  if (p.viewports !== undefined && p.viewport !== undefined) return err("Pass viewport or viewports, not both.");
  if (p.browsers?.length === 0 || p.viewports?.length === 0) return err("browsers and viewports can't be empty.");

  const combos: Combo[] = [];
  for (const browser of p.browsers ?? [p.browser]) {
    for (const vp of p.viewports ?? [p.viewport]) {
      combos.push({
        browser,
        viewport: vp ? { width: vp.width, height: vp.height } : undefined,
        label: (vp as { label?: string } | undefined)?.label,
      });
    }
  }
  if (combos.length > 1 && p.keep_session) return err("keep_session keeps one browser, so it can't be combined with several browsers or viewports.");
  if (combos.length > 1 && p.output_path) return err("output_path names one file, so it can't be combined with several browsers or viewports. Use output_dir.");

  const outputDir = p.output_dir ?? ".browser";
  const shots = await Promise.all(combos.map((c) => takeShot(p, c, outputDir, combos.length > 1)));

  const failed = shots.filter((s) => s.error);
  if (failed.length === shots.length) {
    return { content: failed.map((s) => ({ type: "text", text: s.error! })), isError: true };
  }

  const consoleAll = shots.flatMap((s) => s.console);
  let consoleFile: string | undefined;
  if (p.console_to_file && consoleAll.length > 0) {
    consoleFile = await saveFile(
      path.join(outputDir, generateFilename({ prefix: "console", extension: "log" })),
      consoleAll.map((l) => `[${l.type}] ${l.text}`).join("\n"),
    );
  }

  const body =
    shots.length === 1 && !shots[0].error
      ? { ...shots[0].entry, ...(consoleFile ? { console_file: consoleFile } : {}) }
      : { screenshots: shots.map((s) => (s.error ? { ...s.entry, error: s.error } : s.entry)), ...(consoleFile ? { console_file: consoleFile } : {}) };
  const content: ToolContentPart[] = [{ type: "text", text: JSON.stringify(body, null, 2) }];
  if (p.inline_image ?? shots.length === 1) {
    for (const s of shots) if (s.png) content.push({ type: "image", data: s.png.toString("base64"), mimeType: "image/png" });
  }
  return withNotes({ content }, shots.flatMap((s) => s.notes));
}

const err = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

async function takeShot(p: ScreenshotParams, c: Combo, outputDir: string, several: boolean): Promise<Shot> {
  const vpLabel = c.label ?? (c.viewport ? `${c.viewport.width}x${c.viewport.height}` : undefined);
  const prefix = several ? `${c.browser ?? "chromium"} ${vpLabel ?? "default"}: ` : "";
  const consoleLog: Array<{ type: string; text: string }> = [];
  const entryBase: Record<string, unknown> = several ? { browser: c.browser ?? "chromium", viewport: vpLabel } : {};
  const onConsole = (m: ConsoleMessage) => consoleLog.push({ type: m.type(), text: m.text() });

  let target;
  try {
    target = await acquireTarget(
      { ...p, browser: c.browser, viewport: c.viewport },
      {
        tool: "screenshot",
        before_navigation: p.capture_console || p.console_to_file ? (page) => void page.on("console", onConsole) : undefined,
      },
    );
  } catch (e) {
    return { entry: entryBase, console: consoleLog, notes: [], error: prefix + (e as Error).message };
  }
  let ok = false;
  try {
    const cap = await captureArea(target.page, p);
    const file = p.output_path
      ? path.isAbsolute(p.output_path)
        ? p.output_path
        : path.join(outputDir, p.output_path)
      : path.join(
          outputDir,
          generateFilename({ prefix: p.selector ? "element" : "screenshot", browser: c.browser, viewport: vpLabel, extension: "png" }),
        );
    const savedPath = await saveFile(file, cap.png);
    const preview = several
      ? await saveFile(
          path.join(outputDir, generateFilename({ prefix: "screenshot-preview", browser: c.browser, viewport: vpLabel, extension: "png" })),
          createPreviewBuffer(cap.png),
        )
      : undefined;
    const entry: Record<string, unknown> = {
      ...entryBase,
      path: savedPath,
      ...(preview ? { preview } : {}),
      width: cap.width,
      height: cap.height,
      area: cap.kind,
      page_x: cap.origin.x,
      page_y: cap.origin.y,
      ...(cap.match_count !== undefined ? { match_count: cap.match_count } : {}),
      ...(cap.frame_selector ? { resolved_selector: cap.frame_selector } : {}),
      url: target.page.url(),
      title: await target.page.title().catch(() => ""),
      ...(target.one_shot ? {} : { session_id: target.session_id, tab_id: target.tab_id }),
      ...(p.capture_console ? { console: consoleLog } : {}),
    };
    const notes = [...target.notes];
    if (cap.settle_warning) notes.push(cap.settle_warning);
    ok = true;
    const finishNotes = await target.finish(true);
    return { entry, png: cap.png, console: consoleLog, notes: [...notes, ...finishNotes].map((n) => prefix + n) };
  } catch (e) {
    return { entry: entryBase, console: consoleLog, notes: target.notes.map((n) => prefix + n), error: prefix + (e as Error).message };
  } finally {
    target.page.off("console", onConsole);
    if (!ok) await target.finish(false);
  }
}
