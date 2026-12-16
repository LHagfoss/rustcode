// Transcript rows, after TranscriptRows.swift: user bubbles on the right,
// replies full width without a bubble, quiet thought disclosures, one-line
// tool rows that open to their diff or output, and a turn footer.

import { Fragment, memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { effortLabel, type HarnessDenial, modelName } from "../acp/types";
import { type AnsiLine, ansiClass } from "../lib/ansi";
import { displayCommand } from "../lib/command";
import { openExternal, openPath } from "../lib/native";
import { observeSize } from "../lib/resize";
import { type ArgRow, type ToolBody, toolBody } from "../lib/toolBody";
import { turnFlavor } from "../lib/workingMotion";
import { messageCollapses, splitImageMarkers, splitSlashCommand } from "../state/compose";
import { foldLabel, inferToolKind, type ToolGroup, type TurnFold } from "../state/fold";
import { stateOf } from "../state/host";
import { mentionLinks } from "../state/mentionLinks";
import { resolveGitHubRefUrl, splitGitHubRefs, summarizeNotice } from "../state/noticeSummary";
import { LINK_LABEL, parseDelivered } from "../state/orchestration";
import { harnessDenialText } from "../state/permissions";
import { type PullRequestEvent, pullRequestEvent } from "../state/pullRequestEvent";
import {
  editMessage,
  forkThread,
  openSettings,
  openSideChat,
  retryMessage,
  selectThread,
  sendSideChatToParent,
  setView,
  useApp,
} from "../state/store";
import {
  diffCounts,
  formatDuration,
  isRunning,
  messageTime,
  noticeLine,
  stripMarks,
  type TranscriptItem,
  type TurnCompletion,
  thoughtPreview,
  toolInFlight,
  wakeLine,
} from "../state/thread";
import { isRemoteThread } from "../state/threadKeys";
import {
  failureReason,
  fanOutIdOf,
  orchestrationTool,
  printedExitCode,
  runIdOf,
  sessionIdOf,
} from "../state/toolNames";
import { formatToolRow } from "../state/toolRowFormat";
import { showPanel } from "../state/viewActions";
import { type Waiting, waitingLabel, waitingNext, waitingTitle } from "../state/waiting";
import { harnessId, wakeNotice } from "../state/wakeNotice";
import { CompletionCard, CompletionChip, CompletionFiles } from "./CompletionCard";
import { DiffView } from "./DiffView";
import { Fold } from "./Fold";
import { HarnessIcon } from "./HarnessIcon";
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleCheck,
  CircleX,
  CornerDownRight,
  ExternalLink,
  FileText,
  GitFork,
  GitMerge,
  Globe,
  Layers,
  ListChecks,
  MessageCircleQuestion,
  MessageSquare,
  MessageSquareQuote,
  Paperclip,
  Pencil,
  RefreshCw,
  Rows3,
  Search,
  Shield,
  Trash2,
  Wrench,
} from "./icons";
import {
  ArrowRight,
  Book,
  Brain,
  Hourglass,
  Image as ImageIcon,
  MessagesSquare,
  MoveRight,
  SlidersHorizontal,
  SquareStop,
  Terminal,
  Users,
} from "./iconsExtra";
import { LinkStateIcon } from "./Links";
import { COMMAND_MARK, CopyButton, Markdown } from "./Markdown";
import { McpAppSlot } from "./McpAppView";
import { McpServerMark, McpServerName } from "./McpServerMark";
import { ImageUnavailable, MessageGallery, useStoredImages } from "./MessageGallery";
import { NoticeShell } from "./NoticeShell";
import { PasteChip } from "./PasteChip";
import { Callout, cx, Pill, Spinner, Tooltip } from "./primitives";
import { ReplySegments } from "./ReplySegments";
import { turnActions, turnFooterHidden } from "./replyActions";
import {
  MessagedThreadCard,
  messageOf,
  ThreadTargetMark,
  targetSummary,
  useThreadTargets,
} from "./ThreadToolTarget";
import { WorkflowCard } from "./WorkflowRuns";
import { DotMatrix, WaveText, WaveWord } from "./WorkingIndicator";

type Item<K extends TranscriptItem["kind"]> = Extract<TranscriptItem, { kind: K }>;

/** What a sent message reads as in Markdown: a leading command becomes the chip Markdown draws for it. */
function messageMarkdown(text: string): string {
  const slash = splitSlashCommand(text);
  return slash ? `\`${COMMAND_MARK}${slash.command}\` ${mentionLinks(slash.rest)}` : mentionLinks(text);
}

/** An image a message recorded whose file is not on the thread's computer (any more). */
/**
 * A message's Edit and Retry: shown on hover with Copy, and dimmed rather than removed while a
 * turn runs (`aria-disabled` keeps the tooltip that says why).
 */
const MESSAGE_ACTION =
  "inline-flex size-6 items-center justify-center rounded-full text-fg-muted hover:bg-fill hover:text-fg aria-disabled:cursor-default aria-disabled:text-fg-faint aria-disabled:hover:bg-transparent aria-disabled:hover:text-fg-faint";

export const UserRow = memo(function UserRow({
  item,
  threadId,
  busy,
  rewind,
  before,
  after,
  newDay,
}: {
  item: Item<"user">;
  threadId?: string;
  /**
   * A turn runs: Edit and Retry keep their place but are off until it ends, so the message's
   * actions are the same three whether the thread runs or not.
   */
  busy?: boolean;
  /** Edit and Retry take the thread back to this message (`_rustcode/rewind`). */
  rewind?: boolean;
  /** The message after this one is the sender's too. */
  before?: boolean;
  /** The message before this one is the sender's too. */
  after?: boolean;
  /** The first message of its day (`newDayMessages`): its time stays in view, with the day. */
  newDay?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { text, paths, lost } = useMemo(() => splitImageMarkers(stripMarks(item.text)), [item.text]);
  // A message another thread sent with its id: the heading becomes a link to that thread, and the
  // ids under it are not shown. One from before the ids reads as it was written.
  const sender = useMemo(() => {
    const parsed = parseDelivered(text);
    return parsed?.session ? { ...parsed, session: parsed.session } : null;
  }, [text]);
  const markdown = useMemo(() => messageMarkdown(sender ? sender.body : text), [sender, text]);
  const body = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  useEffect(() => {
    const el = body.current;
    if (!el) return;
    return observeSize(el, () => setLong(messageCollapses(el.scrollHeight)));
  }, []);
  const attachments = item.attachments ?? [];
  // A message sent from here shows the pictures it carried; a replayed one reads its files back
  // from the computer the thread runs on, and an image whose file is gone says so.
  const sentHere = attachments.some((a) => a.kind === "image");
  const stored = sentHere ? [] : paths;
  const gone = sentHere ? 0 : lost;
  const sentPictures = useMemo(
    () =>
      (item.attachments ?? []).flatMap((a) =>
        a.kind === "image" && a.preview ? [{ src: a.preview, name: a.name }] : [],
      ),
    [item.attachments],
  );
  const storedPictures = useStoredImages(threadId ?? "", stored);
  // A turn the app woke the thread for (a delegate finished, or asks): a
  // divider row like a compaction, never a message that reads as the user's.
  if (item.wake) return <WakeRow text={item.text} flat />;
  // The app carrying the thread on after it compacted it: the same kind of divider.
  if (item.continued) {
    return <NoticeRow item={{ kind: "notice", id: item.id, text: noticeLine(item.text), tone: "info" }} />;
  }
  return (
    <div className="group ml-auto flex w-fit max-w-[80%] flex-col items-end">
      {(attachments.length > 0 || stored.length > 0 || gone > 0) && (
        <div className="mb-1.5 flex max-w-full flex-wrap justify-end gap-1.5">
          {attachments.map((a, i) =>
            // A message sent before a paste went into the text keeps the chip it was written as: the
            // panel opens the text itself. New messages carry the paste as their own text.
            a.kind === "text" ? (
              <PasteChip key={i} text={a.text ?? ""} />
            ) : a.kind === "image" && a.preview ? null : (
              <span
                key={i}
                className="flex h-[26px] items-center gap-1.5 self-center rounded-full bg-fill-subtle px-2 text-callout"
              >
                {a.kind === "image" ? (
                  <ImageIcon size={12} />
                ) : (
                  <FileText size={12} className="text-fg-muted" />
                )}
                <span className="max-w-[200px] truncate">{a.name}</span>
              </span>
            ),
          )}
          <MessageGallery pictures={sentHere ? sentPictures : storedPictures} />
          {Array.from({ length: gone }, (_, i) => (
            <ImageUnavailable key={`g${i}`} />
          ))}
        </div>
      )}
      <div
        className={cx(
          // A card a step off the pane, not a fill that moves with the text colour. Messages sent
          // one after another soften the corners they share, so they read as one run.
          "relative max-w-full selectable rounded-block bg-message px-4 py-3 leading-chat",
          // A message after another softens its top-right corner; one before another softens its bottom-right.
          after && "rounded-tr-md",
          before && "rounded-br-md",
          !text && "hidden",
        )}
      >
        {sender && (
          <div className="mb-1 text-callout text-fg-muted">
            From thread{" "}
            <Tooltip label="Open thread">
              <button
                type="button"
                onClick={() => selectThread(sender.session)}
                className="rounded-sm text-fg underline decoration-fg-faint underline-offset-2 hover:decoration-fg"
              >
                {sender.title || "untitled"}
              </button>
            </Tooltip>{" "}
            (agent)
          </div>
        )}
        <div
          ref={body}
          className={cx(
            long &&
              !open &&
              "max-h-[176px] overflow-hidden [mask-image:linear-gradient(to_bottom,black_calc(100%-28px),transparent)]",
          )}
        >
          <Markdown
            text={markdown}
            links="plain"
            className="text-fg [&>:is(h1,h2,h3,h4):first-child]:mt-0 [&_li]:whitespace-pre-wrap [&_p]:whitespace-pre-wrap"
          />
        </div>
        {long && (
          <Pill quiet className="mt-1.5 -mr-1 ml-auto" onClick={() => setOpen(!open)}>
            {open ? "Show less" : "Show full message"}
            {open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </Pill>
        )}
      </div>
      <div className="rc-meta-reveal mt-0.5 flex h-6 max-w-full min-w-0 select-none items-center gap-1.5 pr-1 whitespace-nowrap text-sub text-fg-muted tabular">
        <div className="pointer-events-none inline-flex shrink-0 gap-0.5 opacity-0 transition-opacity focus-within:pointer-events-auto focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100">
          <CopyButton text={item.text} iconOnly size="sm" label="Copy message" />
          {threadId && (
            <>
              <Tooltip
                label={
                  busy
                    ? "Stop the turn to edit"
                    : rewind
                      ? "Edit and resend: the thread goes back to this message"
                      : "Edit in the composer"
                }
              >
                <button
                  type="button"
                  aria-label="Edit message"
                  aria-disabled={busy || undefined}
                  onClick={() => !busy && editMessage(threadId, item.id)}
                  className={MESSAGE_ACTION}
                >
                  <Pencil size={13} />
                </button>
              </Tooltip>
              <Tooltip
                label={
                  busy
                    ? "Stop the turn to retry"
                    : rewind
                      ? "Retry: send it again from here"
                      : "Send it again"
                }
              >
                <button
                  type="button"
                  aria-label="Retry message"
                  aria-disabled={busy || undefined}
                  onClick={() => !busy && retryMessage(threadId, item.id)}
                  className={MESSAGE_ACTION}
                >
                  <RefreshCw size={13} />
                </button>
              </Tooltip>
            </>
          )}
        </div>
        {item.steered && (
          <span className={cx("rc-keep truncate", !item.steering && "text-accent")}>
            {item.steering ? "Steering…" : "Steered"}
          </span>
        )}
        {item.fromView && <span className="rc-keep truncate text-accent">From view</span>}
        {(item.steered || item.fromView) && item.at !== undefined && (
          <span aria-hidden className="rc-keep text-fg-faint">
            ·
          </span>
        )}
        <Tooltip label={item.at ? new Date(item.at).toLocaleString() : undefined}>
          <span className={cx("truncate tabular", newDay && "rc-keep")}>
            {/* `messageTime` names the day from yesterday on; a day that starts today says so too. */}
            {newDay && item.at && new Date(item.at).toDateString() === new Date().toDateString()
              ? `today at ${messageTime(item.at)}`
              : messageTime(item.at)}
          </span>
        </Tooltip>
      </div>
    </div>
  );
});

/**
 * A question the harness asked, and the answer given: kept in the transcript after it resolves,
 * so the thread says what was decided where the work went on. The engine's history has no
 * permission events, so this row is the app's own record (`state/thread.ts` `questionItem`).
 */
export const QuestionRow = memo(function QuestionRow({
  item,
}: {
  item: Extract<TranscriptItem, { kind: "question" }>;
}) {
  return (
    <div className="flex flex-col gap-1 rounded-lg bg-fill-subtle px-3 py-2">
      <div className="flex min-w-0 items-center gap-1.5 text-callout text-fg-muted">
        <MessageCircleQuestion size={13} className="shrink-0 text-accent" />
        <span className="min-w-0 truncate font-medium">{item.header || "Question"}</span>
      </div>
      <div className="selectable line-clamp-3 text-body text-fg-muted">{item.text}</div>
      <div className="flex min-w-0 items-start gap-1.5 text-body text-fg">
        <CornerDownRight size={13} className="mt-[3px] shrink-0 text-success" />
        <span className="selectable min-w-0 break-words">
          {item.answer || (item.files?.length ? "Sent files" : "")}
        </span>
      </div>
      {item.files && item.files.length > 0 && (
        <ul aria-label="Attached files" className="m-0 ml-[19px] flex list-none flex-wrap gap-1 p-0">
          {item.files.map((name, i) => (
            <li
              key={`${i}:${name}`}
              className="flex h-[22px] max-w-[240px] items-center gap-1 rounded-full bg-fill px-2 text-caption text-fg-muted"
            >
              <Paperclip size={12} className="shrink-0" aria-hidden />
              <span className="selectable truncate">{name}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});

/** The fork action of a finished turn's one action row. */
function ReplyForkButton({ threadId, upToUserTurn }: { threadId: string; upToUserTurn?: number }) {
  return (
    <Tooltip label="Fork the chat: a new thread gets this conversation">
      <button
        type="button"
        aria-label="Fork chat"
        onClick={() => void forkThread(threadId, upToUserTurn)}
        className="inline-flex size-6 items-center justify-center rounded-full text-fg-faint hover:bg-fill hover:text-fg"
      >
        <GitFork size={12} />
      </button>
    </Tooltip>
  );
}

/** "Ask in a side chat" on a finished turn: a thread beside this one, seeded with the reply. */
function ReplySideChatButton({ threadId, reply }: { threadId: string; reply: string }) {
  // Only an engine that records the relationship can open one (`AgentInfo.lineage`).
  const supported = useApp((s) => !!s.agent?.lineage);
  if (!supported) return null;
  return (
    <Tooltip label="Ask in a side chat: a thread beside this one, with this reply quoted">
      <button
        type="button"
        aria-label="Ask in a side chat"
        onClick={() => void openSideChat(threadId, reply)}
        className="inline-flex size-6 items-center justify-center rounded-full text-fg-faint hover:bg-fill hover:text-fg"
      >
        <MessageSquareQuote size={12} />
      </button>
    </Tooltip>
  );
}

const INTERIM_NOTE = "text-callout! leading-chat-sub! text-fg-muted!";

export const AssistantRow = memo(function AssistantRow({
  item,
  streaming = false,
  threadId,
  interim = false,
}: {
  item: Item<"assistant">;
  streaming?: boolean;
  threadId?: string;
  /** A note written between steps of the work, not the answer: it reads one step quieter. */
  interim?: boolean;
}) {
  const reveal = useApp((s) => s.animateStreaming);
  // A reply draws no actions of its own: a finished turn keeps one row for the
  // turn, at the foot of its last reply (`TurnEndRow`), and nothing else has any.
  return (
    <div className="selectable" data-quote-source>
      <ReplySegments
        text={item.text}
        streaming={streaming}
        threadId={threadId}
        reveal={reveal}
        revealKey={item.id}
        // `.rc-stream` fades each block in. With the per-word reveal on, that would fade a block
        // again as it stops being the last one, so the reveal covers it instead.
        className={cx(streaming && !reveal && "rc-stream", interim && INTERIM_NOTE) || undefined}
      />
    </div>
  );
});

export const ThoughtRow = memo(function ThoughtRow({ item, live }: { item: Item<"thought">; live: boolean }) {
  const [open, setOpen] = useState(false);
  const label = live
    ? "Thinking…"
    : item.durationMs !== undefined && item.durationMs >= 1000
      ? `Thought for ${formatDuration(item.durationMs)}`
      : item.summary
        ? "Reasoning summary"
        : "Thinking";
  const preview = thoughtPreview(item.text);
  return (
    <div className="text-body">
      <div className={cx("group flex max-w-full items-center gap-1", open && "rc-sticky-head")}>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="-mx-1.5 flex min-h-6 min-w-0 flex-1 items-center gap-1.5 rounded-chip px-1.5 text-left leading-chat text-fg-muted hover:bg-fill-subtle hover:text-fg"
        >
          <span className="flex w-6 shrink-0 justify-center">
            <Brain size={16} className={live ? "rc-icon-pulse text-accent" : "text-fg-muted"} />
          </span>
          {live ? <WaveWord word="Thinking" /> : <span className="shrink-0">{label}</span>}
          {!open && preview && (
            <>
              <span aria-hidden className="size-0.5 shrink-0 rounded-full bg-fg-faint" />
              <span className="min-w-0 truncate text-callout leading-chat-sub text-fg-faint">{preview}</span>
            </>
          )}
          <ChevronRight
            size={12}
            className={cx(
              "ml-auto shrink-0 text-fg-faint opacity-70 transition-transform duration-200 ease-snappy",
              open && "rotate-90",
            )}
          />
        </button>
        {open && item.text.trim() && <CopyButton text={item.text} iconOnly label="Copy thinking" />}
      </div>
      <Fold open={open}>
        <div className="mt-1.5 mb-1 ml-3 border-border border-l pl-4 text-fg-muted">
          <Markdown text={item.text} streaming={live} className="gap-1.5 text-callout" />
        </div>
      </Fold>
    </div>
  );
});

// ---------------------------------------------------------------- tools

export const KIND_ICON: Record<string, typeof Wrench> = {
  read: FileText,
  edit: Pencil,
  delete: Trash2,
  move: MoveRight,
  search: Search,
  execute: Terminal,
  think: Brain,
  fetch: Globe,
  agent: Users,
  skill: Book,
  // RustCode's orchestration calls: threads started, messaged, read or listed, and waited on.
  start: MessagesSquare,
  message: MessagesSquare,
  read_thread: MessagesSquare,
  list_thread: MessagesSquare,
  find_thread: Search,
  manage_thread: SlidersHorizontal,
  lookup: ListChecks,
  wait: Hourglass,
  other: Wrench,
};

import { DiffCount } from "./DiffCount";

export { DiffCount };

function TextBox({
  text,
  label,
  shown: display,
  styled,
}: {
  text: string;
  label: string;
  shown?: string;
  /** The text's lines with their terminal colours (lib/ansi.ts), drawn instead of `text`. */
  styled?: AnsiLine[];
}) {
  const [all, setAll] = useState(false);
  // `text` is what Copy copies; `display` is how it reads, where the two differ (a command's `~`).
  const lines = styled ?? (display ?? text).replace(/\n$/, "").split("\n");
  // Folds only when that hides a few lines, not one.
  const folds = lines.length > 17;
  const shown = all || !folds ? lines : lines.slice(0, 14);
  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="font-semibold text-caption text-fg-muted">{label}</span>
        {text.trim() && <CopyButton text={text} iconOnly label={`Copy ${label.toLowerCase()}`} />}
      </div>
      <pre className="selectable m-0 max-h-[420px] overflow-auto rounded-lg border border-border bg-code-bg px-4 py-3 font-mono text-caption leading-[18px] whitespace-pre-wrap break-all">
        {styled ? <StyledLines lines={shown as AnsiLine[]} /> : (shown as string[]).join("\n")}
      </pre>
      {folds && (
        <button
          type="button"
          onClick={() => setAll(!all)}
          className="mt-1 text-caption text-accent hover:underline"
        >
          {all ? "Show less" : `Show all ${lines.length} lines`}
        </button>
      )}
    </div>
  );
}

/** Output lines in their terminal colours, as theme tokens. */
function StyledLines({ lines }: { lines: AnsiLine[] }) {
  return lines.map((line, i) => (
    <Fragment key={i}>
      {i > 0 && "\n"}
      {line.map((span, j) => {
        const className = ansiClass(span.style);
        return className ? (
          <span key={j} className={className}>
            {span.text}
          </span>
        ) : (
          <Fragment key={j}>{span.text}</Fragment>
        );
      })}
    </Fragment>
  ));
}

/** A call's arguments as key/value rows: scalars beside their key, long text and objects under it. */
function ArgRows({ rows }: { rows: ArgRow[] }) {
  if (!rows.length) return null;
  return (
    <div>
      <span className="mb-1 block font-semibold text-caption text-fg-muted">Arguments</span>
      <dl className="m-0 flex flex-col gap-1 rounded-lg border border-border bg-code-bg px-4 py-3 text-caption">
        {rows.map((row) => (
          <div
            key={row.key}
            className={cx(
              "group/arg flex min-w-0 gap-x-2",
              row.shape === "inline" ? "items-baseline" : "flex-col",
            )}
          >
            <div className="flex min-w-0 shrink-0 items-center gap-1">
              <dt className="font-mono text-fg-muted">{row.key}</dt>
              {row.shape !== "inline" && (
                <span className="opacity-0 group-hover/arg:opacity-100 group-focus-within/arg:opacity-100">
                  <CopyButton text={row.value} iconOnly label={`Copy ${row.key}`} />
                </span>
              )}
            </div>
            <dd
              className={cx(
                "selectable m-0 min-w-0 font-mono text-fg leading-[15px] break-words",
                row.shape === "json" && "max-h-[240px] overflow-auto whitespace-pre pl-2",
                row.shape === "text" && "max-h-[240px] overflow-auto whitespace-pre-wrap",
              )}
              dir="auto"
            >
              {row.value}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** A shell call: the command line, what it printed, and how it exited. */
function CommandBody({ body }: { body: Extract<ToolBody, { kind: "command" }> }) {
  return (
    <>
      {body.command && <TextBox label="Command" text={body.command} shown={displayCommand(body.command)} />}
      <ArgRows rows={body.args} />
      {body.output && <TextBox label="Output" text={body.output} styled={body.styled} />}
      {body.exitCode !== undefined && (
        <span className={cx("font-mono text-caption", body.exitCode === 0 ? "text-fg-muted" : "text-danger")}>
          Exit code {body.exitCode}
        </span>
      )}
      {!body.command && !body.output && body.exitCode === undefined && (
        <span className="text-caption text-fg-muted">No output</span>
      )}
    </>
  );
}

/**
 * A tool call's detail, by what the call did (lib/toolBody.ts): its diffs, a
 * command with its output and exit code, a search or read with what it found,
 * or any other call's arguments as key/value rows. Shared by the tool row's
 * expander and a turn's Trace, so both format a call the same way and both
 * offer Copy.
 */
export function ToolDetail({
  item,
  className,
  hideSingleDiffHeader = false,
}: {
  item: Item<"tool">;
  /** Padding around the detail, for a host that draws its own indent. */
  className?: string;
  hideSingleDiffHeader?: boolean;
}) {
  const body = useMemo(() => toolBody(item, inferToolKind(item)), [item]);
  const showDiffHeader = !hideSingleDiffHeader || item.diffs.length > 1;
  return (
    <div className={cx("flex flex-col gap-2", className)}>
      {body.kind === "diff" ? (
        item.diffs.map((diff, i) => <DiffView key={i} diff={diff} header={showDiffHeader} />)
      ) : body.kind === "command" ? (
        <CommandBody body={body} />
      ) : (
        <>
          <ArgRows rows={body.args} />
          {body.output && (
            <TextBox label={body.kind === "lookup" ? body.outputLabel : "Output"} text={body.output} />
          )}
          {!body.args.length && !body.output && <span className="text-caption text-fg-muted">No output</span>}
        </>
      )}
      {item.fullOutput && <FullOutput path={item.fullOutput} />}
    </div>
  );
}

/** The harness showed a preview and saved the whole output to a file (Antigravity). */
function FullOutput({ path }: { path: string }) {
  // A paired machine's file is not on this computer to open or reveal.
  const remote = useApp((s) => !!s.selectedId && isRemoteThread(s.selectedId));
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-fg-muted">
      <span>Preview only; full output saved to</span>
      <span className="selectable min-w-0 break-all font-mono">{path}</span>
      {!remote && (
        <Pill quiet size="sm" onClick={() => openPath(path)}>
          Open
        </Pill>
      )}
    </span>
  );
}

export const ToolRow = memo(function ToolRow({
  item,
  cwd,
  threadId,
}: {
  item: Item<"tool">;
  cwd: string;
  /** The thread the call is in: where an MCP App reaches its server. */
  threadId?: string;
}) {
  const kind = inferToolKind(item);
  const [open, setOpen] = useState(kind === "edit" && item.diffs.length > 0 && item.diffs.length <= 2);
  const Icon = KIND_ICON[kind] ?? Wrench;
  // Only a turn that runs has a call in flight: a row its turn left open does not spin.
  const turnRunning = useApp((s) => (threadId ? isRunning(s.threads[threadId]) : true));
  const running = toolInFlight(item.status, turnRunning);
  const failed = item.status === "failed";
  // MCP calls come named `mcp__server__tool`: the row says what they did instead.
  const targets = useThreadTargets(item.title, item.input);
  const formatted = formatToolRow(item, kind, cwd);
  const row =
    targets.length && !formatted.summary ? { ...formatted, summary: targetSummary(targets) } : formatted;
  const startedId = orchestrationTool(item.title) === "start_session" ? sessionIdOf(item.output) : undefined;
  const answeredFanOut = orchestrationTool(item.title) === "fan_out" ? fanOutIdOf(item.output) : undefined;
  const fanOutId = useApp((s) => s.links.fanOuts.find((f) => f.id === answeredFanOut)?.id);
  const startedRun = orchestrationTool(item.title) === "run_workflow" ? runIdOf(item.output) : undefined;
  const link = useApp((s) => (startedId ? s.links.links.find((l) => l.target === startedId) : undefined));
  const linkState = useApp((s) => (link ? stateOf(s, link) : undefined));
  const opensThread = !!startedId && !!link;
  // Why it failed, on the row itself: the first line of what it printed, when no exit code says it.
  const exitCode = item.exitCode ?? (failed ? printedExitCode(item.output) : undefined);
  const reason =
    failed && item.denial
      ? `Denied by ${item.denial.by}`
      : failed && exitCode === undefined
        ? failureReason(item.output)
        : "";
  const counts = useMemo(() => diffCounts(item.diffs), [item.diffs]);
  const sentTo =
    orchestrationTool(item.title) === "message_session" && item.status === "completed" && targets[0];
  if (sentTo) return <MessagedThreadCard target={sentTo} message={messageOf(item.input)} />;
  return (
    <div>
      <div className={cx("group flex items-center gap-0.5", open && "rc-sticky-head")}>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="-mx-1.5 flex min-h-6 min-w-0 flex-1 items-center gap-1.5 rounded-chip px-1.5 text-left leading-chat hover:bg-fill-subtle"
        >
          <span className="flex w-6 shrink-0 justify-center">
            {running ? (
              row.server && !targets[0] ? (
                <McpServerMark server={row.server} className="rc-icon-pulse" />
              ) : (
                <Icon size={16} className="rc-icon-pulse text-accent" />
              )
            ) : failed && exitCode === undefined ? (
              <CircleX size={16} className="text-danger" />
            ) : targets[0] ? (
              <ThreadTargetMark target={targets[0]} />
            ) : row.server ? (
              <McpServerMark server={row.server} />
            ) : (
              <Icon size={16} className="text-fg-muted" />
            )}
          </span>
          {row.server && <McpServerName server={row.server} />}
          <span
            className={cx(
              "min-w-0 truncate text-body",
              running || row.server ? "text-fg" : "text-fg-muted group-hover:text-fg",
              row.pathFile
                ? "shrink-0"
                : row.titleMono
                  ? "max-w-full shrink font-mono"
                  : row.summary || row.detail
                    ? "max-w-[40ch] shrink-0"
                    : "max-w-full shrink",
            )}
            title={item.title}
          >
            {row.title}
          </span>
          {row.pathFile && (
            <span className="flex min-w-0 shrink items-baseline truncate font-mono text-callout" dir="auto">
              {row.pathDir && <span className="min-w-0 truncate text-fg-faint">{row.pathDir}</span>}
              <span className="shrink-0 text-fg-muted">{row.pathFile}</span>
            </span>
          )}
          {row.lineRange && (
            <span className="shrink-0 font-mono text-caption text-fg-muted tabular">{row.lineRange}</span>
          )}
          {row.summary && (
            <>
              <span aria-hidden className="size-0.5 shrink-0 rounded-full bg-fg-faint" />
              <span
                className={cx(
                  "min-w-0 shrink truncate text-callout leading-chat-sub",
                  row.server ? "text-fg-faint" : "text-fg-muted",
                )}
              >
                {row.summary}
              </span>
            </>
          )}
          {row.detail && (
            <span
              className={cx(
                "min-w-0 shrink truncate text-caption text-fg-muted",
                row.detailMono && "font-mono",
              )}
              dir="auto"
            >
              {row.detail}
            </span>
          )}
          {item.background === "command" && (
            <span className="shrink-0 text-caption text-fg-muted">Started in background</span>
          )}
          {failed && exitCode === undefined && (
            <span
              className="min-w-0 max-w-[48ch] shrink truncate text-callout leading-chat-sub text-danger"
              title={reason || undefined}
            >
              {reason || "Failed"}
            </span>
          )}
          <DiffCount {...counts} />
          {exitCode !== undefined && exitCode !== 0 && (
            <span className="flex h-[18px] shrink-0 items-center gap-1 rounded-full bg-fill px-1.5 font-mono text-caption text-fg-muted tabular">
              <span aria-hidden className="size-1.5 rounded-full bg-danger" />
              <span className="sr-only">Exit code </span>
              {exitCode}
            </span>
          )}
          {item.autoAllowed && (
            <Tooltip label={`Allowed by ${item.autoAllowed}`}>
              <span className="flex shrink-0 items-center text-fg-faint">
                <Shield size={12} />
              </span>
            </Tooltip>
          )}
          {linkState && (
            <Tooltip label={`“${link?.targetTitle}” · ${LINK_LABEL[linkState]}`}>
              <span className="flex shrink-0 items-center">
                <LinkStateIcon state={linkState} size={12} />
              </span>
            </Tooltip>
          )}
          <ChevronRight
            size={12}
            className={cx(
              "ml-auto shrink-0 text-fg-faint opacity-70 transition-transform duration-200 ease-snappy",
              open && "rotate-90",
            )}
          />
        </button>
        {startedId && opensThread && (
          <Tooltip label="Open thread">
            <button
              type="button"
              aria-label="Open thread"
              onClick={() => selectThread(startedId)}
              className="flex size-5 shrink-0 items-center justify-center rounded-full text-fg-faint hover:bg-fill hover:text-fg"
            >
              <ExternalLink size={12} />
            </button>
          </Tooltip>
        )}
        {fanOutId && (
          <Tooltip label="Compare results">
            <button
              type="button"
              aria-label="Compare results"
              onClick={() => setView({ kind: "compare", fanOut: fanOutId })}
              className="flex size-5 shrink-0 items-center justify-center rounded-full text-fg-faint hover:bg-fill hover:text-fg"
            >
              <Rows3 size={12} />
            </button>
          </Tooltip>
        )}
      </div>
      {failed && item.denial && <HarnessDenialLine denial={item.denial} />}
      <McpAppSlot item={item} threadId={threadId} />
      {startedRun && threadId && <WorkflowCard threadId={threadId} runId={startedRun} />}
      <Fold open={open}>
        <div className="mt-1.5 mb-1.5 ml-7">
          <ToolDetail item={item} hideSingleDiffHeader={Boolean(row.pathFile)} />
        </div>
      </Fold>
    </div>
  );
});

/**
 * A refusal by the harness's own permission layer, under its row: who said no and why, that
 * RustCode's access level does not control it, and where it is changed (`docs/permissions.md`).
 */
function HarnessDenialLine({ denial }: { denial: HarnessDenial }) {
  return (
    <p className="mt-0.5 ml-[26px] max-w-[72ch] text-caption text-fg-muted" role="note">
      {harnessDenialText(denial)}
    </p>
  );
}

/** Where the thread's model or effort changed: a quiet divider, `gpt-6-luna → gpt-6 · Low → High`. */
export function SwitchRow({ item }: { item: Item<"switch"> }) {
  const { modelFrom, modelTo, effortFrom, effortTo } = item.change;
  const models = modelFrom !== modelTo && modelTo;
  const efforts = effortFrom !== effortTo && effortTo;
  return (
    <div className="flex min-w-0 items-center gap-3 py-1 text-caption text-fg-muted" role="separator">
      <span aria-hidden className="h-px min-w-4 flex-1 bg-border" />
      <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
        {models && (
          <>
            {modelFrom && (
              <>
                <span className="min-w-0 truncate">{modelName(modelFrom)}</span>
                <ArrowRight size={12} className="shrink-0 text-fg-faint" />
              </>
            )}
            <span className="min-w-0 truncate text-fg">{modelName(modelTo)}</span>
          </>
        )}
        {models && efforts && (
          <span aria-hidden className="shrink-0 text-fg-faint">
            ·
          </span>
        )}
        {efforts && (
          <>
            {effortFrom && (
              <>
                <span className="shrink-0">{effortLabel(effortFrom)}</span>
                <ArrowRight size={12} className="shrink-0 text-fg-faint" />
              </>
            )}
            <span className="shrink-0 text-fg">{effortLabel(effortTo)}</span>
          </>
        )}
      </span>
      <span aria-hidden className="h-px min-w-4 flex-1 bg-border" />
    </div>
  );
}

/** A run of adjacent status dividers, folded into one bar that opens to show each line. */
export function StatusGroupRow({
  group,
  onToggle,
}: {
  group: { count: number; open: boolean };
  onToggle: () => void;
}) {
  return (
    <div className="flex min-w-0 items-center gap-3 py-1 text-caption text-fg-muted">
      <span aria-hidden className="h-px min-w-4 flex-1 bg-border" />
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={group.open}
        className="flex min-w-0 items-center gap-1 rounded-xs hover:text-fg"
      >
        {group.open ? (
          <ChevronDown size={12} className="shrink-0 text-fg-faint" aria-hidden />
        ) : (
          <ChevronRight size={12} className="shrink-0 text-fg-faint" aria-hidden />
        )}
        <span className="truncate">{group.count} status updates</span>
      </button>
      <span aria-hidden className="h-px min-w-4 flex-1 bg-border" />
    </div>
  );
}

export { HandoffRow } from "./HandoffRow";

/**
 * A turn the app woke the thread for: a delegate finished (or a few did), which
 * ones, on which harness and for how long. The same flat divider as a notice, one
 * line that never wraps: the title gives way, the harness and the time stay.
 * The whole wake message is the hover title, so the rest of it is a tip away.
 * Its words come from the text alone (`state/wakeNotice.ts`), so a thread
 * reloaded from history shows the row it showed live.
 */
const WAKE_TIP_LIMIT = 5;

export { CompletionCard };

function WakeTip({ notice }: { notice: NonNullable<ReturnType<typeof wakeNotice>> }) {
  const entries = [...notice.finished, ...notice.asking];
  const shown = entries.slice(0, WAKE_TIP_LIMIT);
  const hidden = entries.length - shown.length;
  return (
    <div className="flex flex-col gap-1">
      <span className="font-medium">{notice.label}</span>
      {shown.length > 0 ? (
        shown.map((d, i) => (
          <span key={d.linkId ?? i} className="flex min-w-0 items-center gap-1.5 text-fg-muted">
            <span className={cx("shrink-0", d.state === "failed" && "text-danger")}>
              {d.state === "needs_user" ? "Needs you" : d.state === "failed" ? "Failed" : "Done"}
            </span>
            {d.title && (
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                {d.title}
                {d.reason && <span className="block text-fg-muted">{d.reason}</span>}
              </span>
            )}
            {d.worked && <span className="ml-auto shrink-0 text-fg-muted tabular">{d.worked}</span>}
          </span>
        ))
      ) : notice.titles ? (
        <span className="text-fg-muted [overflow-wrap:anywhere]">{notice.titles}</span>
      ) : null}
      {hidden > 0 && <span className="text-caption text-fg-muted">+{hidden} more</span>}
    </div>
  );
}

export function WakeRow({ text, flat, cwd }: { text: string; flat?: boolean; cwd?: string }) {
  const notice = useMemo(() => wakeNotice(text), [text]);
  if (!notice) {
    const line = wakeLine(text);
    return (
      <NoticeRow
        flat={flat}
        cwd={cwd}
        sourceText={text}
        event={pullRequestEvent(line)}
        item={{ kind: "notice", id: "wake", text: line, tone: "info" }}
      />
    );
  }
  const marks = notice.finished.filter((d) => d.harness).slice(0, 3);
  const askingMarks = notice.asking.filter((d) => d.harness).slice(0, 3);
  const icons = marks.length ? marks : askingMarks;
  return (
    <Tooltip label={<WakeTip notice={notice} />}>
      <NoticeShell label={notice.label} flat={flat} tabIndex={0}>
        <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
          {icons.length ? (
            icons.map((d, i) => (
              <HarnessIcon key={d.linkId ?? i} id={harnessId(d.harness ?? "")} name={d.harness} size={13} />
            ))
          ) : notice.asking.length && !notice.finished.length ? (
            <MessageCircleQuestion size={12} className="shrink-0 text-fg-faint" aria-hidden />
          ) : (
            <Layers size={12} className="shrink-0 text-fg-faint" aria-hidden />
          )}
          {notice.failed && <CircleX size={12} className="shrink-0 text-danger" aria-hidden />}
          <span className="shrink-0">{notice.label}</span>
          {notice.titles && (
            <>
              <span aria-hidden className="text-fg-faint">
                ·
              </span>
              <span className="min-w-0 truncate">{notice.titles}</span>
            </>
          )}
          {notice.reason && (
            <>
              <span aria-hidden className="text-fg-faint">
                ·
              </span>
              <span className="min-w-0 truncate">{notice.reason}</span>
            </>
          )}
          {notice.harness && !notice.reason && (
            <>
              <span aria-hidden className="text-fg-faint">
                ·
              </span>
              <span className="shrink-0">{notice.harness}</span>
            </>
          )}
          {notice.worked && (
            <>
              <span aria-hidden className="text-fg-faint">
                ·
              </span>
              <span className="shrink-0 tabular">{notice.worked}</span>
            </>
          )}
        </span>
      </NoticeShell>
    </Tooltip>
  );
}

export function NoticeRow({
  item,
  action,
  flat,
  event,
  cwd,
  sourceText,
}: {
  item: Item<"notice">;
  action?: ReactNode;
  /** A wake divider sits in the transcript's own rhythm, without the padding a card needs. */
  flat?: boolean;
  /** What a pull request did, so a merge and a failure do not look alike. */
  event?: PullRequestEvent;
  cwd?: string;
  sourceText?: string;
}) {
  const activeCwd = useApp((s) => (s.selectedId ? s.threads[s.selectedId]?.cwd : undefined));
  const effectiveCwd = cwd ?? activeCwd;
  // Something that happened to the thread (it compacted), not a problem: a divider, like a switch.
  // Said many times in a row it is still one line, with the count on its end.
  const times = (item.count ?? 1) > 1 && (
    <span className="shrink-0 tabular text-fg-faint">×{item.count}</span>
  );
  if (item.tone === "info") {
    const resolvedEvent = event ?? pullRequestEvent(item.text);
    const summary = summarizeNotice(item.text);
    const defaultKind = /^(?:Pull request|PR)\s+#\d+/i.test(item.text) ? "pull" : "issue";
    const segments = splitGitHubRefs(summary, defaultKind);
    return (
      <NoticeShell flat={flat} strong={resolvedEvent === "failed"}>
        <Tooltip label={item.text}>
          <span className="flex min-w-0 max-w-[48ch] items-center gap-1.5">
            {item.progress ? <Spinner size={12} /> : <NoticeIcon event={resolvedEvent} />}
            <span className="min-w-0 truncate">
              {segments.map((seg, i) =>
                seg.kind === "text" ? (
                  <Fragment key={i}>{seg.text}</Fragment>
                ) : (
                  <button
                    key={i}
                    type="button"
                    onClick={() => {
                      const url = resolveGitHubRefUrl(
                        effectiveCwd,
                        seg.refKind,
                        seg.number,
                        sourceText ?? item.text,
                      );
                      if (url) openExternal(url);
                      else showPanel(seg.refKind === "issue" ? "issues" : "pulls");
                    }}
                    className="rounded-xs font-medium text-fg underline-offset-2 hover:text-accent hover:underline"
                  >
                    {seg.label}
                  </button>
                ),
              )}
            </span>
            {times}
          </span>
        </Tooltip>
        {item.setting === "auto-compact" && (
          <>
            <span aria-hidden className="shrink-0 text-fg-faint">
              ·
            </span>
            <button
              type="button"
              onClick={() => openSettings("general")}
              className="shrink-0 rounded-sm text-fg-faint underline-offset-2 hover:text-fg hover:underline"
            >
              Auto-compact
            </button>
          </>
        )}
      </NoticeShell>
    );
  }
  return (
    <Callout tone="warning" action={action}>
      {item.text} {times}
    </Callout>
  );
}

function NoticeIcon({ event }: { event?: PullRequestEvent }) {
  if (event === "merged") return <GitMerge size={12} className="shrink-0 text-success" />;
  if (event === "failed") return <CircleX size={12} className="shrink-0 text-danger" />;
  if (event === "comment") return <MessageSquare size={12} className="shrink-0 text-fg-faint" />;
  return <Layers size={12} className="shrink-0 text-fg-faint" />;
}

/**
 * A finished turn's work, folded (state/fold.ts):
 * `Worked for 1m 3s ›` over a hairline, and the steps as they streamed under
 * it when opened. The final answer, errors and the footer stay outside it.
 * A turn that wrote no answer takes the time here (`Worked for 4s · 09:55 PM`)
 * and keeps no footer: there is nothing under it to copy or fork.
 */
export const TurnFoldRow = memo(function TurnFoldRow({
  fold,
  onToggle,
  rule = true,
}: {
  fold: TurnFold;
  onToggle: (key: string) => void;
  /** The hairline under it: dropped when the row above is already a divider. */
  rule?: boolean;
}) {
  // A turn that only replied has nothing to open: the time alone, over its answer.
  if (!fold.steps)
    return (
      <div
        className={cx(
          "flex w-full items-center gap-1.5 pt-1 text-callout leading-chat-sub text-fg-muted",
          rule && "border-border border-b pb-2",
        )}
      >
        {fold.stopped && <SquareStop size={12} className="shrink-0" aria-hidden />}
        <span className="truncate font-medium tabular">{foldLabel(fold, formatDuration)}</span>
        {!fold.answered && fold.time !== undefined && (
          <span className="shrink-0 text-caption text-fg-muted tabular">· {messageTime(fold.time)}</span>
        )}
        {fold.failedTurn && (
          <CircleX size={12} className="shrink-0 text-danger" aria-label="The turn failed" />
        )}
      </div>
    );
  return (
    <button
      type="button"
      aria-expanded={fold.open}
      onClick={() => onToggle(fold.key)}
      className={cx(
        "group flex w-full items-center gap-1.5 pt-1 text-left text-callout leading-chat-sub text-fg-muted hover:text-fg",
        rule && "border-border border-b pb-2",
      )}
    >
      {fold.stopped && <SquareStop size={12} className="shrink-0" aria-hidden />}
      <span className="shrink-0 font-medium tabular">{foldLabel(fold, formatDuration)}</span>
      {fold.summary && <span className="min-w-0 truncate text-fg-muted">· {fold.summary}</span>}
      {!fold.answered && fold.time !== undefined && (
        <span className="shrink-0 text-caption text-fg-muted tabular">· {messageTime(fold.time)}</span>
      )}
      {fold.failedTurn && <CircleX size={12} className="shrink-0 text-danger" aria-label="The turn failed" />}
      <ChevronRight
        size={12}
        className={cx(
          "shrink-0 text-fg-muted transition-transform duration-200 ease-snappy",
          fold.open && "rotate-90",
        )}
      />
    </button>
  );
});

/**
 * A run of finished tool calls as one line, in a tool row's own grammar (an
 * icon in the 18px column, then the words): `Read 4 files · Ran 2 commands`.
 * Opening it lists the calls under it.
 */
export const ToolGroupRow = memo(function ToolGroupRow({
  group,
  onToggle,
}: {
  group: ToolGroup;
  onToggle: (key: string) => void;
}) {
  return (
    // Two or more finished calls read as one step of the turn, and stay quieter than the prose
    // around it: no hairline, a smaller and fainter line of it, and the words and icon only come
    // up to the text colour on hover. Its own air is the row gap's alone: the transcript sets the
    // spacing between items, so a row adds none above or below it.
    <div>
      <button
        type="button"
        aria-expanded={group.open}
        onClick={() => onToggle(group.key)}
        data-kind={group.kind}
        className="group -mx-1.5 flex min-h-6 w-[calc(100%+0.75rem)] items-center gap-1.5 rounded-chip px-1.5 text-left leading-chat hover:bg-fill-subtle"
      >
        <span className="flex w-6 shrink-0 justify-center">
          {(() => {
            const Icon = (group.kind && KIND_ICON[group.kind]) || Layers;
            return <Icon size={16} className="text-fg-muted group-hover:text-fg" />;
          })()}
        </span>
        <span className="min-w-0 truncate text-body text-fg-muted group-hover:text-fg">{group.label}</span>
        {group.failed > 0 && (
          <span className="flex shrink-0 items-center gap-0.5 text-caption text-danger">
            <CircleX size={12} aria-hidden />
            {group.failed} failed
          </span>
        )}
        <ChevronRight
          size={12}
          className={cx(
            "ml-auto shrink-0 text-fg-muted transition-transform duration-200 ease-snappy",
            group.open && "rotate-90",
          )}
        />
      </button>
    </div>
  );
});

export function TurnEndRow({
  item,
  reply,
  completion,
  changes,
  folded,
  timeInFold,
  threadId,
  userTurnIndex,
  latest,
}: {
  item: Item<"turnEnd">;
  /** The turn's work is folded into a summary row that already says how long it took. */
  folded?: boolean;
  /** The summary row above carries the time too: the turn wrote no answer. */
  timeInFold?: boolean;
  /** The turn's last reply, whose copy and fork show here rather than under the reply. */
  reply?: string;
  /** The turn's own change line: its completion card, when the harness reported one. */
  completion?: TurnCompletion | null;
  /** The turn's checkpoint chip (Changes), when the harness reported no completion. */
  changes?: ReactNode;
  /** The thread, so the footer's fork can copy its conversation. */
  threadId?: string;
  /** 0-based user turn index for forking up to this reply. */
  userTurnIndex?: number;
  latest?: boolean;
}) {
  // The turn's only action row: outcome and time, the changes chip, then copy and fork. The newest
  // answer keeps its actions in view; an older turn's fade in under the pointer or focus, in room
  // the row always keeps (docs/design.md › Type).
  const [filesOpen, setFilesOpen] = useState(false);
  const row = turnActions({ text: reply, at: item.at, threadId });
  const sideChat = useApp(
    (s) => s.sessions.find((session) => session.id === threadId)?.parent?.relationship === "side_chat",
  );
  // An empty turn that folded its work: its header already says the time, and there is no reply
  // to copy or fork, so a footer row of icons would sit over nothing.
  if (
    turnFooterHidden({
      folded,
      reply,
      completion: !!completion,
      changes: !!changes,
      outcome: item.outcome,
    })
  )
    return null;
  // The outcome, in words, and the time. How long the turn took is the fold header's to say.
  const parts = [
    item.outcome === "cancelled"
      ? `Stopped by you${item.elapsedMs ? ` · after ${formatDuration(item.elapsedMs)}` : ""}`
      : item.outcome === "failed"
        ? "The turn failed"
        : undefined,
    ...(timeInFold ? [] : [messageTime(item.at)]),
  ].filter(Boolean);
  return (
    <div>
      <div className="group/foot flex h-6 items-center gap-2 text-caption text-fg-muted">
        {item.outcome === "cancelled" && !folded && <SquareStop size={12} />}
        {completion && (
          <CompletionChip
            completion={completion}
            open={filesOpen}
            onToggle={() => setFilesOpen(!filesOpen)}
          />
        )}
        {changes}
        {(row.copy || row.fork || row.sideChat) && (
          <span
            className={cx(
              "flex items-center gap-0.5 [&>button]:size-6 [&>button]:rounded-chip [&>button]:text-fg-muted",
              !latest && FADE_UNTIL_HOVER,
            )}
          >
            {row.copy && <CopyButton text={row.copy} iconOnly label="Copy reply" />}
            {sideChat && row.copy && (
              <Tooltip label="Send to main thread">
                <button
                  type="button"
                  aria-label="Send to main thread"
                  className="inline-flex size-6 items-center justify-center rounded-full text-fg-muted hover:bg-fill hover:text-fg"
                  onClick={() => sendSideChatToParent(threadId!, row.copy!)}
                >
                  <ArrowRight size={12} />
                </button>
              </Tooltip>
            )}
            {row.fork && <ReplyForkButton threadId={threadId!} upToUserTurn={userTurnIndex} />}
            {row.sideChat && row.copy && <ReplySideChatButton threadId={threadId!} reply={row.copy} />}
          </span>
        )}
        {parts.length > 0 && (
          <span
            className={cx(
              "tabular",
              !latest && item.outcome !== "cancelled" && item.outcome !== "failed" && FADE_UNTIL_HOVER,
            )}
          >
            {parts.join(" · ")}
          </span>
        )}
      </div>
      {completion && <CompletionFiles completion={completion} open={filesOpen} />}
    </div>
  );
}

/** An older turn's quiet parts: drawn only under the pointer or focus, in room the row keeps. */
const FADE_UNTIL_HOVER =
  "opacity-0 transition-opacity duration-150 ease-snappy focus-within:opacity-100 group-hover/foot:opacity-100 pointer-coarse:opacity-100";

/** The live line under a running turn: what it does now and for how long, with a shimmer. */
/**
 * The foot of a quiet thread that waits on background work: the threads it
 * started or messaged that still run, or the commands its last turn parked on.
 * Not a turn (the composer stays idle), and it goes when they finish.
 */
export function WaitingRow({ wait }: { wait: Waiting }) {
  const title = waitingTitle(wait);
  const next = waitingNext(wait);
  return (
    <Tooltip label={title ? `${title} · ${next}` : next}>
      <div
        className="flex h-7 items-center gap-2 text-caption text-fg-muted"
        role="status"
        aria-live="polite"
      >
        <span className="relative flex size-2 items-center justify-center">
          <span className="absolute size-2 rounded-full bg-accent/40 rc-breathe" />
          <span className="size-1.5 rounded-full bg-accent" />
        </span>
        <span className="truncate">{waitingLabel(wait)}</span>
      </div>
    </Tooltip>
  );
}

/**
 * The running turn's header, right under the message that started it:
 */
export function WorkingRow({
  startedAt,
  now,
  done,
  elapsedMs,
  awaitingApproval,
}: {
  startedAt?: number;
  now: number;
  /** The turn finished: the line settles on a check for a moment instead of vanishing. */
  done?: boolean;
  /** The finished turn's own duration, once `turnStartedAt` is gone. */
  elapsedMs?: number;
  awaitingApproval?: boolean;
}) {
  const elapsed = elapsedMs ?? (startedAt ? Math.max(0, now - startedAt) : undefined);
  const time = elapsed !== undefined ? formatDuration(Math.floor(elapsed / 1000) * 1000) : undefined;
  const flavor = turnFlavor(startedAt);
  return (
    <div className="flex h-[32px] min-w-0 items-center gap-2 border-border border-b pt-1 pb-2 text-callout font-medium text-fg-muted tabular">
      {done ? (
        <>
          <CircleCheck size={14} className="shrink-0 text-success rc-dot-in" aria-hidden />
          <span>{time ? `Worked for ${time}` : "Worked"}</span>
        </>
      ) : (
        <span className="flex shrink-0 items-center gap-2" role="status">
          {!awaitingApproval && (
            <DotMatrix pattern={flavor.pattern} size={14} cycle tone="spectrum" className="opacity-70" />
          )}
          {awaitingApproval ? (
            "Waiting for approval"
          ) : (
            <WaveText
              text={time ? `Working for ${time}` : "Working"}
              className="rc-wave-quiet rc-wave-line"
            />
          )}
        </span>
      )}
    </div>
  );
}

// The diff row lives in its own file now (ui/DiffView.tsx); this keeps its importers.
export { DiffView };
