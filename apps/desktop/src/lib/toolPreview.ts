import type { Json } from "../acp/jsonrpc";
import { toolBody } from "./toolBody";

/** Lines shown before `+N lines`. */
export const PREVIEW_LINES = 4;
const LINE_CHARS = 240;

export interface ToolPreview {
  lines: string[];
  /** Lines left out after the shown ones. */
  more: number;
  failed: boolean;
}

/**
 * The few lines a finished call shows under its row in Settings › Chat › Activity detail ›
 * Detailed, so the chat reads like a terminal session without opening each call: what a command
 * printed, what a search or tool returned. A read's file content and a call with diffs (its diff
 * shows open instead) have no preview; the row's chevron still opens the whole detail.
 */
export function toolPreview(
  item: {
    status: string;
    input?: Json;
    output?: string;
    detail?: string;
    exitCode?: number;
    diffs: readonly unknown[];
  },
  kind: string,
): ToolPreview | undefined {
  if (item.status !== "completed" && item.status !== "failed") return undefined;
  if (kind === "read") return undefined;
  const body = toolBody(item, kind);
  if (body.kind === "diff" || !body.output) return undefined;
  const all = body.output.replace(/\s+$/, "").split("\n");
  const lines = all
    .slice(0, PREVIEW_LINES)
    .map((line) => (line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS)}…` : line));
  const failed = item.status === "failed" || (item.exitCode !== undefined && item.exitCode !== 0);
  return { lines, more: all.length - lines.length, failed };
}
