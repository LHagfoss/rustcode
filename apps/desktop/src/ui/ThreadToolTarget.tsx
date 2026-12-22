import type { Json } from "../acp/jsonrpc";
import { selectThread, useApp } from "../state/store";
import { sessionById } from "../state/threadStatus";
import { orchestrationTool } from "../state/toolNames";
import { AgentRow } from "./AgentViews";
import { HarnessIcon } from "./HarnessIcon";
import { Bot } from "./icons";

/** The calls that act on one or more other threads, drawn with those threads' marks as a delegate row is. */
const THREAD_CALLS = new Set([
  "message_session",
  "read_session",
  "wait_session",
  "interrupt_session",
  "compact_session",
  "configure_session",
  "transfer_session",
  "update_session",
  "organize_threads",
  "answer_request",
  "thread_status",
]);

const stringsOf = (value: Json | undefined): string[] =>
  typeof value === "string" && value.trim()
    ? [value.trim()]
    : Array.isArray(value)
      ? value.filter((v): v is string => typeof v === "string" && !!v.trim())
      : [];

/** The thread ids and link ids a thread call names in its arguments. */
export function threadCallTargets(
  title: string,
  input: Json | undefined,
): { threads: string[]; links: string[] } | undefined {
  const tool = orchestrationTool(title);
  if (!tool || !THREAD_CALLS.has(tool)) return undefined;
  const args = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const threads = [
    ...stringsOf(args.session_id),
    ...stringsOf(args.thread_id),
    ...stringsOf(args.session_ids),
    ...stringsOf(args.thread_ids),
  ];
  const links = stringsOf(args.link_ids);
  return threads.length || links.length ? { threads, links } : undefined;
}

export type ThreadTarget = { id: string; harness?: string; title: string };

/** Which threads a call acted on, as their harness and title, once the app knows them. */
export function useThreadTargets(title: string, input: Json | undefined): ThreadTarget[] {
  const key = useApp((s) => {
    const named = threadCallTargets(title, input);
    if (!named) return "";
    const ids = [
      ...named.threads,
      ...named.links.flatMap((id) => s.links.links.find((l) => l.id === id)?.target ?? []),
    ];
    const seen = new Set<string>();
    const out: ThreadTarget[] = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const session = sessionById(s, id);
      const link = s.links.links.find((l) => l.target === id);
      const name = session?.title || link?.targetTitle;
      if (name) out.push({ id, harness: session?.harness ?? link?.harness, title: name });
    }
    return JSON.stringify(out);
  });
  return key ? (JSON.parse(key) as ThreadTarget[]) : [];
}

/** The first target thread's harness mark, in a tool row's 18px icon slot, as a delegate row draws it. */
export function ThreadTargetMark({ target }: { target: ThreadTarget }) {
  return (
    <span aria-hidden className="flex size-[18px] shrink-0 items-center justify-center rounded-full bg-fill">
      {target.harness ? (
        <HarnessIcon id={target.harness} size={12} />
      ) : (
        <Bot size={12} className="text-fg-muted" />
      )}
    </span>
  );
}

/** `Fix the flaky login test`, or `Fix the flaky login test and 2 more`. */
export function targetSummary(targets: ThreadTarget[]): string | undefined {
  if (!targets.length) return undefined;
  const first = targets[0]!.title;
  return targets.length === 1 ? first : `${first} and ${targets.length - 1} more`;
}

/**
 * A message sent to another thread with no reply asked for (no link to follow): the same card a
 * started thread gets, saying who got it and what it said. Pressing it opens that thread.
 */
export function MessagedThreadCard({ target, message }: { target: ThreadTarget; message: string }) {
  const sent = message.split("\n").find((line) => line.trim()) ?? "";
  return (
    <div className="rounded-lg bg-surface p-1">
      <AgentRow
        harness={target.harness}
        state="done"
        title={target.title}
        status="Message sent"
        detail={sent.trim() || undefined}
        label={`Open ${target.title}`}
        onClick={() => selectThread(target.id)}
      />
    </div>
  );
}

/** The text a `message_session` call sent. */
export function messageOf(input: Json | undefined): string {
  const args = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  return typeof args.message === "string" ? args.message : "";
}
