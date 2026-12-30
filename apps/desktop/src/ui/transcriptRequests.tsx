import type { PermissionRequest } from "../acp/types";
import { answerOptions } from "../lib/questionAnswer";
import { setThreadStatus } from "../state/store";
import { subagentOf, type ThreadState, type TranscriptItem } from "../state/thread";
import { orchestrationTool, runIdOf } from "../state/toolNames";
import { recordedWake } from "../state/wakeNotice";
import { CircleCheck, CircleDashed } from "./icons";
import { JobRunBar, useJobRun } from "./JobRunBar";
import { Pill } from "./primitives";
import { useThreadStatus } from "./Status";
import type { Row } from "./Transcript";

export function insertThreadStatus(rows: Row[], items?: readonly TranscriptItem[]) {
  let from = 0;
  const targets = new Set<string>();
  const runs = new Set<string>();
  let anchor = -1;
  for (const [i, row] of rows.entries()) {
    if (row.threads) {
      for (const { link } of row.threads) if (link) targets.add(link.target);
      const action = row.threads.length === 1 ? row.threads[0] : undefined;
      const next = rows[i + 1];
      const item = next?.item;
      if (
        items &&
        action?.link?.started &&
        action.link.state !== "failed" &&
        item?.kind === "user" &&
        item.wake &&
        !next?.statusGroup &&
        next?.inFold === row.inFold
      ) {
        const wake = recordedWake(item);
        const ask = wake?.asking[0];
        const index = items.indexOf(item, from);
        from = index + 1;
        const launch = items[index - 1];
        if (
          launch?.kind === "tool" &&
          launch.id === action.id &&
          orchestrationTool(launch.title) === "start_session" &&
          wake?.label === "Delegate asks" &&
          wake.asking.length === 1 &&
          !wake.stalls &&
          ask?.linkId === action.link.id &&
          ask.target === action.link.target
        ) {
          row.item = item;
          rows.splice(i + 1, 1);
        }
      }
    }
    const tool = row.item?.kind === "tool" ? row.item : undefined;
    const name = tool && orchestrationTool(tool.title);
    if (name === "run_workflow") {
      const id = runIdOf(tool?.output);
      if (id) runs.add(id);
    }
    if (
      row.threads ||
      row.agents ||
      (tool && subagentOf(tool)) ||
      name === "fan_out" ||
      name === "run_workflow"
    )
      anchor = i;
  }
  const live = rows.findIndex((row) => (row.working && row.working.tools === undefined) || row.waiting);
  rows.splice(anchor >= 0 ? anchor + 1 : live >= 0 ? live : rows.length, 0, {
    key: "linked",
    linked: { shownTargets: targets, shownRuns: runs },
  });
  rows.push({ key: "settled", settled: true });
}

function hideQuestionEchoes(rows: Row[], pending?: PermissionRequest) {
  let assistant = -1;
  let write = 0;
  function match(text: string, options: string[] = []) {
    const item = rows[assistant]?.item;
    if (item?.kind !== "assistant") return;
    const message = item.text.trim();
    const prompt = text.trim();
    if (!prompt || !message.startsWith(prompt)) return;
    if (message !== prompt) {
      const choices = options.map((name) => `- ${name}`).join("\n");
      if (!choices || (message !== `${prompt}\n${choices}` && message !== `${prompt}\n\n${choices}`)) return;
    }
    rows.copyWithin(assistant, assistant + 1, write);
    write--;
  }
  for (const row of rows) {
    const item = row.item;
    if (item?.kind === "question") match(item.text, item.options);
    if (item?.kind === "assistant") assistant = write;
    if (
      item?.kind === "user" ||
      item?.kind === "question" ||
      (item?.kind === "notice" && item.turnStart === "woken")
    )
      assistant = -1;
    if (rows[write] !== row) rows[write] = row;
    write++;
  }
  if (pending?.question)
    match(
      pending.question.text || pending.title,
      answerOptions(pending).map((option) => option.name),
    );
  rows.length = write;
}

export function prepareRequestHistory(
  rows: Row[],
  thread: Pick<ThreadState, "permissions" | "followUpQuestion">,
) {
  hideQuestionEchoes(rows, thread.permissions[0] ?? thread.followUpQuestion);
  for (const request of thread.permissions) {
    const index = rows.findIndex(({ item }) => item?.kind === "tool" && item.id === request.toolCallId);
    if (index >= 0) rows[index] = { ...rows[index]!, approval: request };
  }
}

export function SettledBar({ threadId }: { threadId: string }) {
  const status = useThreadStatus(threadId);
  const jobRun = useJobRun(threadId);
  if (jobRun) return <JobRunBar threadId={threadId} />;
  if (status !== "done") return null;
  return (
    <div
      role="status"
      className="rc-glass-overlay relative mx-auto flex h-[32px] w-fit max-w-[calc(100%-24px)] items-center gap-2 rounded-full pr-1.5 pl-3 text-callout rc-in"
    >
      <CircleCheck size={12} className="shrink-0 text-success" />
      <span className="truncate font-medium text-fg-muted">Settled</span>
      <Pill size="sm" quiet onClick={() => void setThreadStatus(threadId, "idle")}>
        <CircleDashed size={12} /> Unsettle
      </Pill>
    </div>
  );
}
