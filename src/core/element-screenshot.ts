import path from "node:path";
import type { AnyAction } from "../utils/actions.js";
import { runActions, formatActionStop, formatAssertions } from "../utils/actions.js";
import { launchSession, closeSession, pickBrowserStack, type BrowserStackTarget, type BrowserName } from "../utils/browser.js";
import { navigateTo } from "../utils/navigate.js";
import { formatDiagnostic } from "../utils/page-diagnostics.js";
import { saveFile, generateFilename } from "../utils/file.js";
import { settleElementForCapture, formatSettleWarning } from "../utils/settle-element.js";
import { captureElement } from "../utils/element-capture.js";

export interface ElementScreenshotParams extends BrowserStackTarget {
  url: string;
  selector: string;
  browser?: string;
  viewport?: { width: number; height: number };
  actions?: AnyAction[];
  outputDir?: string;
  useBrowserStack?: boolean;
  inline_image?: boolean;
}

export async function elementScreenshotTool(params: ElementScreenshotParams) {
  const {
    url,
    selector,
    browser = "chromium",
    viewport = { width: 1280, height: 720 },
    actions = [],
    outputDir = ".browser",
    useBrowserStack = false,
    inline_image = true,
  } = params;

  const session = await launchSession({
    browser: browser as BrowserName,
    viewport,
    useBrowserStack,
    ...pickBrowserStack(params),
  });

  try {
    const nav = await navigateTo(session.page, url);

    if (nav.diagnostic && nav.diagnostic.type === "browser-error") {
      return {
        content: [{ type: "text" as const, text: formatDiagnostic(nav.diagnostic) }],
        isError: true,
      };
    }

    let actionStopMsg: string | undefined;
    let assertionsMsg: string | undefined;
    if (actions.length > 0) {
      const { stoppedAt, assertions } = await runActions(session.page, actions);
      if (stoppedAt) actionStopMsg = formatActionStop(stoppedAt);
      assertionsMsg = formatAssertions(assertions);
    }

    const element = session.page.locator(selector);
    await element.waitFor({ state: "visible", timeout: 10000 });

    const settle = await settleElementForCapture(element);
    const { png: screenshotBuffer } = await captureElement(element);

    const filename = generateFilename({
      prefix: "element",
      browser,
      extension: "png",
    });
    const filePath = await saveFile(path.join(outputDir, filename), screenshotBuffer);

    const content: Array<{ type: string; [key: string]: unknown }> = [];
    if (actionStopMsg) {
      content.push({ type: "text", text: actionStopMsg });
    }
    if (assertionsMsg) {
      content.push({ type: "text", text: assertionsMsg });
    }
    if (!settle.settled) {
      content.push({ type: "text", text: formatSettleWarning(settle) });
    }
    if (inline_image) {
      content.push({
        type: "image",
        data: screenshotBuffer.toString("base64"),
        mimeType: "image/png",
      });
    }
    content.push({
      type: "text",
      text: `Element: ${selector} | Browser: ${browser} | Saved: ${filePath}`,
    });

    return { content };
  } finally {
    await closeSession(session);
  }
}
