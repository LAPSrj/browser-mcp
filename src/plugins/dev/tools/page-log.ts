import path from "node:path";
import type { ConsoleMessage, Request, Response } from "playwright";
import { runActions, formatActionStop, formatAssertions } from "../../../utils/actions.js";
import { navigateTo } from "../../../utils/navigate.js";
import { resolveCallUrl } from "../../../utils/url.js";
import { saveFile, generateFilename } from "../../../utils/file.js";
import { isInternalConsoleMessage } from "../../../utils/internal-console.js";
import { withTarget, type TargetParams } from "../../../utils/target.js";
import { json, err, withNotes } from "../../../utils/result.js";

export interface PageLogParams extends TargetParams {
  console?: boolean;
  network?: boolean;
  filter_url?: string;
  to_file?: boolean;
  output_dir?: string;
  summary_only?: boolean;
}

interface NetworkEntry {
  url: string;
  method: string;
  status: number | null;
  content_type: string | null;
  duration_ms: number | null;
  /** Set when no response arrived, e.g. "net::ERR_HTTP2_PROTOCOL_ERROR". */
  failure?: string;
}

/**
 * Record console messages, page errors and network requests while the call
 * loads url and runs its actions. Listeners attach before the navigation,
 * so a url captures the whole load; without one, only what happens during
 * the call is recorded.
 */
export async function pageLogTool(params: PageLogParams) {
  const {
    console: wantConsole = true,
    network: wantNetwork = true,
    filter_url,
    to_file = false,
    output_dir = ".browser",
    summary_only = false,
  } = params;

  if (!wantConsole && !wantNetwork) return err("page_log: console and network are both false, so there's nothing to record.");
  let urlFilter: RegExp | null = null;
  if (filter_url) {
    try {
      urlFilter = new RegExp(filter_url);
    } catch (e) {
      return err(`filter_url isn't a valid regex: ${(e as Error).message}`);
    }
  }

  // The tool navigates and runs the actions itself, after its listeners are on the page.
  return withTarget(
    { ...params, delay: undefined },
    { tool: "page_log", skip_navigation: true, skip_actions: true },
    async (t) => {
      const page = t.page;
      const notes: string[] = [];
      const consoleLogs: Array<{ type: string; text: string }> = [];
      const pageErrors: string[] = [];
      const entries: NetworkEntry[] = [];
      const started = new Map<string, number>();

      const onConsole = (msg: ConsoleMessage) => {
        if (isInternalConsoleMessage(msg)) return;
        consoleLogs.push({ type: msg.type(), text: msg.text() });
      };
      const onPageError = (error: Error) => pageErrors.push(error.message);
      const onRequest = (request: Request) => started.set(request.url(), Date.now());
      const durationOf = (u: string) => {
        const s = started.get(u);
        return s ? Date.now() - s : null;
      };
      const onResponse = (response: Response) => {
        const u = response.url();
        if (urlFilter && !urlFilter.test(u)) return;
        entries.push({
          url: u,
          method: response.request().method(),
          status: response.status(),
          content_type: response.headers()["content-type"] || null,
          duration_ms: durationOf(u),
        });
      };
      const onRequestFailed = (request: Request) => {
        const u = request.url();
        if (urlFilter && !urlFilter.test(u)) return;
        entries.push({
          url: u,
          method: request.method(),
          status: null,
          content_type: null,
          duration_ms: durationOf(u),
          failure: request.failure()?.errorText ?? "failed",
        });
      };

      if (wantConsole) {
        page.on("console", onConsole);
        page.on("pageerror", onPageError);
      }
      if (wantNetwork) {
        page.on("request", onRequest);
        page.on("response", onResponse);
        page.on("requestfailed", onRequestFailed);
      }

      try {
        let navigation_error: string | undefined;
        if (params.url) {
          const before = page.url();
          const nav = await navigateTo(page, resolveCallUrl(params.url), params.wait_for_network_idle ?? true);
          // A page that fails to load is still worth its log, so the call doesn't fail.
          if (nav.diagnostic) navigation_error = nav.diagnostic.message;
          if (!t.one_shot) notes.push(`Navigated tab ${t.tab_id} of session ${t.session_id} from ${before} to ${nav.url}.`);
        }
        if (params.actions?.length) {
          const { stoppedAt, assertions } = await runActions(page, params.actions);
          if (stoppedAt) notes.push(formatActionStop(stoppedAt));
          const a = formatAssertions(assertions);
          if (a) notes.push(a);
        }
        // Late messages and requests the load or the actions started.
        await page.waitForTimeout(params.actions?.length ? 1000 : 500);
        if (params.delay && params.delay > 0) await page.waitForTimeout(params.delay);

        const result: Record<string, unknown> = { url: page.url() };
        if (navigation_error) result.navigation_error = navigation_error;
        if (wantConsole) {
          const by_type: Record<string, number> = {};
          for (const l of consoleLogs) by_type[l.type] = (by_type[l.type] ?? 0) + 1;
          result.console = summary_only
            ? {
                total: consoleLogs.length,
                by_type,
                error_previews: consoleLogs
                  .filter((l) => l.type === "error" || l.type === "warning")
                  .slice(0, 5)
                  .map((l) => ({ type: l.type, text: l.text.slice(0, 200) })),
              }
            : { total: consoleLogs.length, by_type, entries: consoleLogs };
          result.page_errors = summary_only
            ? { total: pageErrors.length, previews: pageErrors.slice(0, 5).map((e) => e.slice(0, 200)) }
            : pageErrors;
          if (to_file && consoleLogs.length > 0) {
            const text = consoleLogs.map((l) => `[${l.type}] ${l.text}`).join("\n");
            result.console_file = await saveFile(path.join(output_dir, generateFilename({ prefix: "console", extension: "log" })), text);
          }
        }
        if (wantNetwork) {
          const isError = (e: NetworkEntry) => e.failure !== undefined || (e.status !== null && e.status >= 400);
          if (summary_only) {
            const by_status: Record<string, number> = {};
            const by_content_type: Record<string, number> = {};
            let total = 0;
            let samples = 0;
            for (const e of entries) {
              const key = e.failure !== undefined ? "failed" : e.status === null ? "pending" : String(e.status);
              by_status[key] = (by_status[key] ?? 0) + 1;
              const ct = (e.content_type ?? "unknown").split(";")[0];
              by_content_type[ct] = (by_content_type[ct] ?? 0) + 1;
              if (e.duration_ms !== null) {
                total += e.duration_ms;
                samples++;
              }
            }
            result.network = {
              total: entries.length,
              error_count: entries.filter(isError).length,
              by_status,
              by_content_type,
              avg_duration_ms: samples > 0 ? Math.round(total / samples) : null,
              slowest: entries
                .filter((e) => e.duration_ms !== null)
                .sort((a, b) => (b.duration_ms ?? 0) - (a.duration_ms ?? 0))
                .slice(0, 5)
                .map((e) => ({ url: e.url, status: e.status, duration_ms: e.duration_ms })),
              errors: entries.filter(isError).slice(0, 5).map((e) => ({ url: e.url, status: e.status, ...(e.failure ? { failure: e.failure } : {}) })),
            };
          } else {
            result.network = { total: entries.length, error_count: entries.filter(isError).length, entries };
          }
        }
        const counts = [
          wantConsole ? `${consoleLogs.length} console messages, ${pageErrors.length} page errors` : "",
          wantNetwork ? `${entries.length} requests` : "",
        ].filter(Boolean);
        return { ...withNotes(json(result), notes), _summary: counts.join(", ") + "." };
      } finally {
        page.off("console", onConsole);
        page.off("pageerror", onPageError);
        page.off("request", onRequest);
        page.off("response", onResponse);
        page.off("requestfailed", onRequestFailed);
      }
    },
  );
}
