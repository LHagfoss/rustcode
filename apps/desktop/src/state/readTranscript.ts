import type { JsonObject } from "../acp/jsonrpc";
import { fetchReplay, threadFromReplay } from "./mirrorBackfill";
import {
  failure,
  failureJson,
  isFailure,
  pageOf,
  projectOf,
  type RuleThread,
  renderRead,
} from "./orchestration";
import { connectionForThread, openThread, useApp } from "./store";
import { isLoaded, isLoading, type TranscriptItem, turnCompletion } from "./thread";
import { splitThreadKey } from "./threadKeys";
import { sessionById } from "./threadStatus";

export async function readTranscript(
  target: RuleThread,
  lastTurns: number,
  offset: number,
): Promise<JsonObject> {
  const state = useApp.getState();
  const current = state.threads[target.id];
  const summary = sessionById(state, target.id);
  const conn = connectionForThread(target.id);
  let items: TranscriptItem[] | undefined;
  if (
    conn &&
    summary &&
    !isLoaded(current) &&
    !isLoading(current) &&
    !target.running &&
    target.status !== "running" &&
    target.status !== "needs_input"
  ) {
    const { id } = splitThreadKey(target.id);
    const replay = await fetchReplay(conn, id).catch(() => null);
    if (replay?.sessionId === id) items = threadFromReplay(target.id, replay, summary)?.items;
  }
  if (!items) {
    const openError = await openThread(target.id);
    if (openError) return failureJson(failure("target_unavailable", openError));
    items = useApp.getState().threads[target.id]?.items ?? [];
  }
  const turns = turnsOf(items).slice(-lastTurns);
  const rendered = renderRead({
    session_id: target.id,
    title: target.title,
    status: target.status ?? "idle",
    project: projectOf(target),
    turns: turns.map((t) => ({
      user: String(t.user ?? ""),
      assistant: String(t.assistant ?? ""),
      files_changed: Number(t.files_changed ?? 0),
    })),
  });
  const page = pageOf(rendered, offset);
  if (isFailure(page)) return failureJson(page);
  return {
    session_id: target.id,
    title: target.title,
    status: target.status ?? "idle",
    project: projectOf(target),
    offset: page.offset,
    text: page.text,
    ...(page.nextOffset === null ? { complete: true } : { next_offset: page.nextOffset }),
  };
}

/** A thread's turns as `read_session` gives them: the message, the last reply and how many files changed. */
function turnsOf(items: TranscriptItem[]): JsonObject[] {
  const out: JsonObject[] = [];
  let current: { user: string; assistant: string; start: number } | null = null;
  const close = (end: number) => {
    if (!current) return;
    const files = turnCompletion(items, end)?.files.length ?? 0;
    out.push({ user: current.user, assistant: current.assistant, files_changed: files });
  };
  items.forEach((item, i) => {
    if (item.kind === "user") {
      close(i);
      current = { user: item.text, assistant: "", start: i };
    } else if (item.kind === "assistant" && current) {
      current.assistant = item.text;
    }
  });
  close(items.length);
  return out;
}
