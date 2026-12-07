/**
 * A turn's transcript rows as the Trace reads them (`lib/trace.ts`): the tool
 * calls with their spans, and the text that arrived when, so a model call can be
 * named by what it streamed. Both the Trace panel under a turn
 * (`ui/TurnTrace.tsx`) and the thread's rates (`ui/threadRates.ts`) read a
 * transcript this way, so a call is recognised the same in both.
 */

import type { TraceCall, TraceText } from "../lib/trace";
import { subagentOf, type TranscriptItem } from "../state/thread";
import { displayTool, orchestrationTool, usefulSummary } from "../state/toolNames";

type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;

/** Calls that reach another thread, or start a subagent: one folded row in the Trace. */
export function isDelegate(item: ToolItem): boolean {
  if (subagentOf(item)) return true;
  const called = orchestrationTool(item.title);
  return called === "start_session" || called === "fan_out";
}

/** A tool call as the trace reads it, in the tool row's own words. */
export function traceCall(item: ToolItem): TraceCall {
  const agent = subagentOf(item);
  const shown = displayTool(item.title, item.input, item.status);
  return {
    id: item.id,
    label: agent?.name ?? shown.title,
    detail: agent?.task ?? shown.summary ?? usefulSummary(item.summary) ?? item.detail,
    status: item.status === "failed" ? "failed" : item.status === "completed" ? "completed" : "running",
    startedAt: item.startedAt ?? 0,
    endedAt: item.endedAt,
    delegate: isDelegate(item),
    waits: item.waits,
  };
}

/** The turn's own tool calls, in the order the transcript holds them. */
export function traceCalls(items: readonly TranscriptItem[]): TraceCall[] {
  const calls: TraceCall[] = [];
  for (const item of items) {
    if (item.kind === "tool" && !item.parent && item.startedAt !== undefined) calls.push(traceCall(item));
  }
  return calls;
}

/** The text a turn streamed when, for naming the model call it arrived in. */
export function traceText(items: readonly TranscriptItem[]): TraceText[] {
  const text: TraceText[] = [];
  for (const item of items) {
    if (item.kind === "assistant" && item.at !== undefined) {
      text.push({ at: item.at, kind: "reply", text: item.text });
    } else if (item.kind === "thought") {
      text.push({ at: item.startedAt, kind: "thought", text: item.text });
    }
  }
  return text;
}
