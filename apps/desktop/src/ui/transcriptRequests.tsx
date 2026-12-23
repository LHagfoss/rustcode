import { type RefObject, useEffect, useState } from "react";
import type { PermissionRequest } from "../acp/types";
import { proposedPlan } from "../lib/approval";
import { answerOptions } from "../lib/questionAnswer";
import { setThreadStatus } from "../state/store";
import { subagentOf, type ThreadState } from "../state/thread";
import { orchestrationTool, runIdOf } from "../state/toolNames";
import { ApprovalNotice, ApprovalRow, AttentionCard } from "./AttentionCards";
import { CircleCheck, CircleDashed } from "./icons";
import { JobRunBar, useJobRun } from "./JobRunBar";
import { Pill } from "./primitives";
import { useThreadStatus } from "./Status";
import type { Row } from "./Transcript";

export function insertThreadStatus(rows: Row[]) {
  const targets = new Set<string>();
  const runs = new Set<string>();
  let anchor = -1;
  for (const [i, row] of rows.entries()) {
    if (row.threads) {
      for (const { link } of row.threads) if (link) targets.add(link.target);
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
  const live = rows.findIndex((row) => row.working || row.waiting);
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

export function insertRequests(
  rows: Row[],
  thread: Pick<ThreadState, "permissions" | "followUpQuestion">,
  dockQuestion = false,
) {
  const first = thread.permissions[0] ?? thread.followUpQuestion;
  hideQuestionEchoes(rows, first);
  const requests = thread.permissions.length ? thread.permissions : first ? [first] : [];
  let waiting = 0;
  for (const request of requests) {
    if (request.question && (dockQuestion || request !== first)) continue;
    const row: Row = {
      key: `request-${request.rpcId}`,
      approval: request,
      approvalNumber: request.question ? undefined : ++waiting,
    };
    const tool = rows.findIndex(({ item }) => item?.kind === "tool" && item.id === request.toolCallId);
    if (tool >= 0) rows.splice(tool + 1, 0, row);
    else if (request.asyncFollowUp && request.at !== undefined) {
      const at = request.at;
      const next = rows.findIndex(
        ({ item }) =>
          item && (("at" in item ? item.at : "startedAt" in item ? item.startedAt : undefined) ?? 0) > at,
      );
      rows.splice(next < 0 ? rows.length : next, 0, row);
    } else rows.push(row);
  }
}

export function TranscriptRequest({
  request,
  first,
  keys,
  detailed,
  pending,
  number,
  project,
}: {
  request: PermissionRequest;
  first: boolean;
  keys: boolean;
  detailed: boolean;
  pending: number;
  number?: number;
  project: string;
}) {
  if (!first || detailed) {
    if (request.question)
      return <div className="selectable text-body">{request.question.text || request.title}</div>;
    return <ApprovalRow {...{ request, pending, number, detailed, project }} />;
  }
  if (request.question || request.secret)
    return <AttentionCard request={request} keys={keys && !request.asyncFollowUp} project={project} />;
  const plan = proposedPlan(request) !== undefined;
  return (
    <div className="flex flex-col gap-2">
      {plan && <ApprovalRow {...{ request, pending, number, project }} />}
      <ApprovalNotice embedded={!plan} {...{ request, pending, number, project, keys }} />
    </div>
  );
}

export function useRequestVisibility(root: RefObject<HTMLDivElement | null>, top: number, bottom: number) {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!node || !root.current) return;
    const observer = new IntersectionObserver(
      ([entry]) => setVisible(!!entry && entry.intersectionRatio >= 0.1),
      {
        threshold: 0.1,
        root: root.current,
        rootMargin: `-${top}px 0px -${bottom}px 0px`,
      },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
      setVisible(false);
    };
  }, [node, root, top, bottom]);
  return { setNode, visible: !!node && visible };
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
