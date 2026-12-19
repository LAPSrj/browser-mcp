import { createHash } from "node:crypto";
import path from "node:path";
import { saveFile } from "./file.js";

/**
 * Apply a tool's `result_path` param to its result.
 *
 * Without a path, the result is returned inline as usual (minus the internal
 * `_summary` field). With a path, every text part of the result is written to
 * that file, joined by newlines, so the file holds exactly the text the tool
 * would have returned inline. The text parts are then replaced by one line:
 *
 *   Result written to <absolute path> (<bytes> bytes, sha256 <hex>). <summary> The file has <n> notes after the result.
 *
 * `<summary>` is the tool's optional `_summary` string, and the notes sentence
 * appears only when the result has notes. Image parts stay
 * inline. Error results stay inline and write no file, so the caller sees the
 * error directly.
 */
export async function applyResultPath(result: any, resultPath: string | undefined): Promise<any> {
  if (!result || !Array.isArray(result.content)) return result;
  const { _summary: summary, ...rest } = result;
  if (!resultPath || rest.isError) return rest;

  const texts = rest.content.filter((c: { type: string }) => c.type === "text");
  if (texts.length === 0) {
    return {
      ...rest,
      content: [
        ...rest.content,
        { type: "text", text: `result_path ignored: this result has no text to write.` },
      ],
    };
  }

  const body = texts.map((c: { text: string }) => c.text).join("\n");
  // Relative to the working directory, like output_dir / outputDir.
  const absPath = await saveFile(path.resolve(resultPath), body);
  const bytes = Buffer.byteLength(body);
  const sha256 = createHash("sha256").update(body).digest("hex");
  // The main result is the first text part; every later one is a note.
  const notes = texts.length - 1;
  const line =
    `Result written to ${absPath} (${bytes} bytes, sha256 ${sha256}).` +
    (typeof summary === "string" && summary ? ` ${summary}` : "") +
    (notes > 0 ? ` The file has ${notes} note${notes === 1 ? "" : "s"} after the result.` : "");

  return {
    ...rest,
    content: [
      { type: "text", text: line },
      ...rest.content.filter((c: { type: string }) => c.type !== "text"),
    ],
  };
}
