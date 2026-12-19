import { evaluateScript } from "../../../utils/actions.js";
import { withTarget, type TargetParams } from "../../../utils/target.js";
import { ok, err } from "../../../utils/result.js";

export interface EvaluateScriptParams extends TargetParams {
  script: string;
}

export async function evaluateScriptTool(params: EvaluateScriptParams) {
  // Most scripts read the page, so a one-shot call doesn't add the note that its changes are gone.
  return withTarget(params, { tool: "evaluate_script" }, async ({ page }) => {
    let raw: unknown;
    try {
      raw = await evaluateScript(page, params.script);
    } catch (error) {
      return err(`Script error: ${(error as Error).message}`);
    }
    let text: string;
    try {
      // JSON.stringify returns undefined (not a string) for undefined,
      // functions and symbols; an undefined `text` fails MCP result validation.
      text = JSON.stringify(raw, null, 2) ?? String(raw);
    } catch {
      text = String(raw);
    }
    if (raw === undefined) text += " (the script returned no value; use `return` to yield one)";
    return ok(text);
  });
}
