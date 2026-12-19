// The result shapes every tool returns. The main result comes first in
// `content`; warnings and notes about what the call did follow it, one text
// part each, so any MCP client shows them.

export interface ToolContentPart {
  type: string;
  [key: string]: unknown;
}

export interface ToolResult {
  content: ToolContentPart[];
  isError?: boolean;
  /** One-line summary for result_path (utils/result-file.ts); never sent. */
  _summary?: string;
}

export const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });

export const json = (obj: unknown): ToolResult => ok(JSON.stringify(obj, null, 2));

export const err = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** Append notes after the main result, one text part each; empty notes are skipped. */
export function withNotes<T extends ToolResult>(result: T, notes: Array<string | undefined>): T {
  const parts = notes.filter((n): n is string => !!n).map((text) => ({ type: "text", text }));
  if (parts.length === 0) return result;
  return { ...result, content: [...result.content, ...parts] };
}
