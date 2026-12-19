import { withTarget, type TargetParams } from "../../../utils/target.js";
import { json, ok } from "../../../utils/result.js";

export interface PerformanceMetricsParams extends TargetParams {
  summary_only?: boolean;
}

export async function performanceMetricsTool(params: PerformanceMetricsParams) {
  const summaryOnly = params.summary_only ?? false;

  return withTarget(params, { tool: "performance_metrics" }, async ({ page, context }) => {
    const metrics = await page.evaluate(() => {
      const perf = performance;
      const navigation = perf.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      const paint = perf.getEntriesByType("paint");

      const firstPaint = paint.find((e) => e.name === "first-paint")?.startTime ?? null;
      const firstContentfulPaint = paint.find((e) => e.name === "first-contentful-paint")?.startTime ?? null;

      let largestContentfulPaint: number | null = null;
      let cumulativeLayoutShift: number | null = null;
      const lcpEntries = perf.getEntriesByType("largest-contentful-paint");
      if (lcpEntries.length > 0) largestContentfulPaint = lcpEntries[lcpEntries.length - 1].startTime;
      const layoutShiftEntries = perf.getEntriesByType("layout-shift") as Array<
        PerformanceEntry & { value: number; hadRecentInput: boolean }
      >;
      if (layoutShiftEntries.length > 0) {
        cumulativeLayoutShift = layoutShiftEntries.filter((e) => !e.hadRecentInput).reduce((sum, e) => sum + e.value, 0);
      }

      return {
        load_time_ms: navigation ? navigation.loadEventEnd - navigation.fetchStart : null,
        dom_content_loaded_ms: navigation ? navigation.domContentLoadedEventEnd - navigation.fetchStart : null,
        first_paint_ms: firstPaint,
        first_contentful_paint_ms: firstContentfulPaint,
        largest_contentful_paint_ms: largestContentfulPaint,
        cumulative_layout_shift: cumulativeLayoutShift,
        total_blocking_time_ms: null as number | null,
        dom_interactive_ms: navigation ? navigation.domInteractive - navigation.fetchStart : null,
        time_to_first_byte_ms: navigation ? navigation.responseStart - navigation.fetchStart : null,
        transfer_size_bytes: navigation ? navigation.transferSize : null,
      };
    });

    // Total blocking time comes from CDP, so only Chromium reports it.
    if (context.browser()?.browserType().name() === "chromium") {
      try {
        const cdp = await context.newCDPSession(page);
        try {
          await cdp.send("Performance.enable");
          const cdpMetrics = await cdp.send("Performance.getMetrics");
          const tbt = cdpMetrics.metrics.find((m: { name: string; value: number }) => m.name === "TotalBlockingTime");
          if (tbt) metrics.total_blocking_time_ms = tbt.value;
        } finally {
          await cdp.detach().catch(() => {});
        }
      } catch {
        // No CDP here (e.g. BrowserStack), so TBT stays null.
      }
    }

    if (summaryOnly) {
      const fmt = (v: number | null) => (v === null ? "?" : `${Math.round(v)}ms`);
      return ok(
        [
          `LCP=${fmt(metrics.largest_contentful_paint_ms)}`,
          `FCP=${fmt(metrics.first_contentful_paint_ms)}`,
          `TTFB=${fmt(metrics.time_to_first_byte_ms)}`,
          `DCL=${fmt(metrics.dom_content_loaded_ms)}`,
          `Load=${fmt(metrics.load_time_ms)}`,
          `CLS=${metrics.cumulative_layout_shift === null ? "?" : metrics.cumulative_layout_shift.toFixed(3)}`,
          `TBT=${fmt(metrics.total_blocking_time_ms)}`,
          `transfer=${metrics.transfer_size_bytes === null ? "?" : `${metrics.transfer_size_bytes}B`}`,
        ].join(" | "),
      );
    }
    return json(metrics);
  });
}
