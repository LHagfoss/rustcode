import { failureSummary, failureText } from "./failureText";
import { type Link, matchesLink } from "./orchestration";
import type { ToolItem, TranscriptItem } from "./thread";
import { failureReason, linkIdOf, orchestrationTool, sessionIdOf } from "./toolNames";
import { recordedWake } from "./wakeNotice";

function argsOf({ input }: ToolItem) {
  return input && typeof input === "object" && !Array.isArray(input) ? input : {};
}

function messageTarget(item: ToolItem) {
  const input = argsOf(item);
  return (
    sessionIdOf(item.output) ??
    [input.thread_id, input.session_id].find((v): v is string => typeof v === "string")
  );
}

/**
 * The thread each `start_session` call started, by call id. A call that has not
 * answered yet is matched by the prompt it asked for: the link exists before
 * the answer does, so its row knows the thread while the thread still starts.
 * One link is one row: a start row takes the link that started that thread (a
 * follow-up message to it is not one), and never a link another call already shows.
 * A `message_session` call is the same card: the link its answer names, or while it still runs,
 * the only unclaimed link to that thread with the message it sent.
 */
export function startedLinks(items: readonly TranscriptItem[], links: readonly Link[]): Map<string, Link> {
  const out = new Map<string, Link>();
  const claimed = new Set<Link>();
  const pending: ToolItem[] = [];
  const messages: ToolItem[] = [];
  for (const item of items) {
    if (item.kind !== "tool" || item.status === "failed") continue;
    const tool = orchestrationTool(item.title);
    const message = tool === "message_session";
    if (!message && tool !== "start_session") continue;
    const target = message ? messageTarget(item) : sessionIdOf(item.output);
    const id = linkIdOf(item.output);
    if (!id && (message || !target)) {
      if (item.status === "pending" || item.status === "in_progress")
        (message ? messages : pending).push(item);
      else if (!message && item.status === "completed") pending.push(item);
      continue;
    }
    if (!target) continue;
    const link = links.find(
      (l) => (id ? matchesLink(l, id, target) : l.target === target && l.started) && !claimed.has(l),
    );
    if (!link) continue;
    out.set(item.id, link);
    claimed.add(link);
  }
  for (const item of pending) {
    const { prompt, title, harness } = argsOf(item);
    if (!prompt && !title) continue;
    const matchText = (l: Link) =>
      typeof prompt === "string" && l.message
        ? l.message === prompt
        : typeof title === "string" && l.targetTitle === title;
    const candidates = links.filter(
      (l) =>
        l.started &&
        !l.fanOut &&
        matchText(l) &&
        (!harness || !l.harness || l.harness === harness) &&
        !claimed.has(l),
    );
    if (
      candidates.length > 1 &&
      (harness ||
        candidates.some((l) => l.harness) ||
        pending.filter(
          (call) =>
            !out.has(call.id) &&
            ((prompt && argsOf(call).prompt === prompt) || (title && argsOf(call).title === title)),
        ).length !== candidates.length)
    )
      continue;
    const link = candidates.pop();
    if (!link) continue;
    out.set(item.id, link);
    claimed.add(link);
  }
  for (const item of messages) {
    const { message } = argsOf(item);
    const target = messageTarget(item);
    if (
      !message ||
      !target ||
      messages.some((m) => m !== item && messageTarget(m) === target && argsOf(m).message === message)
    )
      continue;
    const candidates = links.filter(
      (l) => !l.started && l.target === target && l.message === message && !claimed.has(l),
    );
    if (candidates.length === 1) out.set(item.id, candidates[0]!);
  }
  return out;
}

export type ThreadAction = {
  id: string;
  target?: string;
  check?: ToolItem;
  outcome?: "done" | "failed" | "interrupted" | "cancelled";
  launch?: "starting" | "failed" | "interrupted" | "started" | "unknown";
  machine?: string;
  link?: Link;
  title?: string;
  harness?: string;
  status?: string;
  detail?: string;
};

function launchResult(
  item: ToolItem,
  live: boolean,
): Pick<ThreadAction, "launch" | "status" | "target" | "detail"> {
  if (item.status === "failed") {
    const reason = item.denial ? `Denied by ${item.denial.by}` : failureReason(item.output);
    return { launch: "failed", status: "Launch failed", detail: reason || undefined };
  }
  if (item.status === "completed") {
    const target = sessionIdOf(item.output);
    return target
      ? { launch: "started", status: "Thread started", target }
      : { launch: "unknown", status: "No thread ID returned" };
  }
  return live
    ? { launch: "starting", status: "Starting" }
    : { launch: "interrupted", status: "Launch interrupted" };
}

type Completion = {
  index: number;
  at?: number;
  outcome?: ThreadAction["outcome"];
  reason?: string;
};

const completions = new WeakMap<readonly TranscriptItem[], Map<string, Completion>>();

function completedDelegates(items: readonly TranscriptItem[]) {
  const cached = completions.get(items);
  if (cached) return cached;
  const results = new Map<string, Completion>();
  for (const [index, item] of items.entries()) {
    if (item.kind !== "user" || !item.wake) continue;
    const wake = recordedWake(item);
    if (!wake) continue;
    for (const { linkId, state, target, reason } of [...wake.finished, ...wake.asking]) {
      if (!linkId || !target) continue;
      const key = JSON.stringify([linkId, target]);
      const outcome =
        state === "done" || state === "failed" || state === "interrupted" || state === "cancelled"
          ? state
          : undefined;
      results.set(key, { index, at: item.at, outcome, reason });
    }
  }
  completions.set(items, results);
  return results;
}

function latestWake(results: Map<string, Completion>, target: string, id: string, legacyId?: string) {
  const lookup = (key: string) => results.get(JSON.stringify([key, target]));
  const current = lookup(id);
  const legacy = legacyId && lookup(legacyId);
  return legacy && (!current || legacy.index > current.index) ? legacy : current;
}

function currentWake(link: Link, items: readonly TranscriptItem[]) {
  const wake = latestWake(completedDelegates(items), link.target, link.id, link.legacyId);
  if (!wake?.outcome) return;
  const latest = Math.max(link.createdAt, link.startedAt ?? 0, link.resumedAt ?? 0, link.settledAt ?? 0);
  if (wake.at === undefined || latest <= wake.at) return wake;
}

export function deliveredDone(link: Link, items: readonly TranscriptItem[] | undefined) {
  if (!items || (link.state !== "failed" && link.state !== "interrupted")) return;
  const wake = currentWake(link, items);
  if (wake?.outcome === "done") return wake;
}

export function linkFailure(link: Link) {
  return failureText(link) ?? failureSummary(link.answer);
}

export function threadActions(items: readonly TranscriptItem[], links: readonly Link[], running = false) {
  const linked = startedLinks(items, links);
  const completed = completedDelegates(items);
  const actions = new Map<string, ThreadAction>();
  const lastEnd = items.findLastIndex((item) => item.kind === "turnEnd");
  for (const [index, item] of items.entries()) {
    if (item.kind !== "tool") continue;
    const link = linked.get(item.id);
    const tool = orchestrationTool(item.title);
    if (!link && tool !== "start_session" && tool !== "message_session") continue;
    const args = argsOf(item);
    const field = (key: string) => (typeof args[key] === "string" ? args[key].trim() : undefined);
    const machine = field("machine");
    const target = tool === "message_session" ? messageTarget(item) : sessionIdOf(item.output);
    if (item.status === "completed" && completed.size) {
      const id = linkIdOf(item.output);
      const wake =
        target &&
        id &&
        (link
          ? deliveredDone(link, items)
          : latestWake(completed, target, `${id}~${encodeURIComponent(target)}`, id));
      if (wake && wake.index > index && wake.outcome) {
        actions.set(item.id, {
          id: item.id,
          target,
          machine,
          launch: tool === "start_session" ? "started" : undefined,
          title: field("title") || link?.targetTitle,
          harness: field("harness") || link?.harness,
          outcome: wake.outcome,
          detail: wake.reason,
        });
        continue;
      }
    }
    if (link && item.status !== "failed") {
      const wake = currentWake(link, items);
      const reason = link.state === "failed" && linkFailure(link);
      const reported =
        wake && wake.index > index && wake.outcome === link.state && (!reason || reason === wake.reason);
      actions.set(item.id, {
        id: item.id,
        target: link.target,
        link,
        machine,
        outcome: reported ? wake.outcome : undefined,
      });
      continue;
    }
    if (tool === "start_session") {
      const result = launchResult(item, running && index > lastEnd);
      actions.set(item.id, {
        id: item.id,
        ...result,
        title: field("title") || field("prompt")?.split("\n")[0],
        harness: field("harness"),
        machine,
        check: result.target ? undefined : item,
      });
      continue;
    }
    if (item.status !== "completed" || !target) continue;
    const detail = field("message")?.split("\n")[0];
    actions.set(item.id, {
      id: item.id,
      target,
      detail,
      status: "Message sent",
    });
  }
  return actions;
}
