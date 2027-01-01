import { DropdownMenu } from "radix-ui";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import type { Json } from "../acp/jsonrpc";
import type { PermissionOption, PermissionRequest } from "../acp/types";
import {
  approvalFullText,
  approvalPaths,
  approvalPreview,
  approvalPrompt,
  assessApproval,
  bulkApprovalOption,
  commandOf,
  grantAllowed,
  optionScope,
  type PreviewRow,
  planTitle,
  proposedPlan,
  type RiskAssessment,
  showsRawInput,
} from "../lib/approval";
import { displayCommand } from "../lib/command";
import { composerField } from "../lib/composerField";
import { isImeEvent } from "../lib/ime";
import { clipboardImage, onFileDrop, pickFiles } from "../lib/native";
import { pastedImages } from "../lib/paste";
import { answerOptions, takesFiles } from "../lib/questionAnswer";
import type { Attachment } from "../state/compose";
import { type QuestionDraft, questionDraft, saveQuestionDraft } from "../state/questionDrafts";
import {
  answerPermission,
  answerQuestion,
  approveAll,
  type ResolvedApproval,
  selectThread,
  threadIsRemote,
  toast,
  useApp,
  useMachineOfThread,
} from "../state/store";
import { localId } from "../state/thread";
import { AttachmentStrip, attachmentsFromFiles, attachmentsFromPaths } from "./Attachments";
import { overQuestionDrop, QUESTION_DROP_ATTR } from "./folderDropTarget";
import {
  ArrowUpRight,
  CircleCheck,
  Clock,
  CornerDownRight,
  Ellipsis,
  Hand,
  MessageSquare,
  Paperclip,
  X,
} from "./icons";
import { CheckCheck, CircleArrowUp, Expand, Shrink } from "./iconsExtra";
import { CopyButton, Markdown } from "./Markdown";
import {
  ChromeButton,
  cx,
  MenuContent,
  menuItem,
  menuLabel,
  menuSeparator,
  noTextHelpers,
  Pill,
  Tooltip,
} from "./primitives";
import { DiffView } from "./Rows";
import { SecretCard } from "./SecretCard";
import { StopTurnButton } from "./StopTurnButton";
import { RequestHeading, RowChevron, requestCard, requestFooter } from "./TranscriptParts";

export function orderedOptions(options: PermissionOption[]): PermissionOption[] {
  const rank = (o: PermissionOption) =>
    o.kind === "reject_once" || o.kind === "reject_always" ? 0 : o.kind === "allow_once" ? 2 : 1;
  return [...options].sort((a, b) => rank(a) - rank(b));
}

function field(input: Json | undefined, key: string): string | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const v = input[key];
  return typeof v === "string" ? v : undefined;
}

function useDigitKeys(count: number, pick: (index: number) => void) {
  useEffect(() => {
    if (!count) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, [contenteditable]") || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isImeEvent(e) || document.querySelector('[role="menu"], [role="dialog"], [role="listbox"]')) return;
      const n = Number.parseInt(e.key, 10);
      if (n >= 1 && n <= count) {
        e.preventDefault();
        pick(n - 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [count, pick]);
}

/** ⏎ approves and Esc declines, unless something else has the keyboard: a field, a menu or a dialog. */
function useApprovalKeys(decline?: () => void, approve?: () => void) {
  useEffect(() => {
    if (!decline && !approve) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || e.defaultPrevented) return;
      if (e.key !== "Escape" && e.key !== "Enter") return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.isComposing) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, button, a, [contenteditable]")) return;
      if (document.querySelector('[role="menu"], [role="dialog"], [role="listbox"]')) return;
      const run = e.key === "Enter" ? approve : decline;
      if (!run) return;
      e.preventDefault();
      run();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [decline, approve]);
}

/**
 * The answers to one approval, ordered for the digit keys: the three that get a button of their
 * own (reject, approve once, and the grant menu for an hour or always), and whatever else the
 * engine offered (always-reject, "Allow all"). The active thread and its children share this order.
 *
 * A destructive call offers no grant at all, whatever the engine listed: the answers are Approve
 * once and Decline.
 */
function useApproval(request: PermissionRequest, risk: RiskAssessment) {
  const options = useMemo(() => orderedOptions(request.options), [request.options]);
  const drafting = useApp((s) => !!s.drafts[request.sessionId]?.trim());
  const grants = grantAllowed(risk);
  const isGrant = (option: PermissionOption) =>
    optionScope(option) === "hour" || optionScope(option) === "always";
  const pick = (i: number) => {
    const option = options[i];
    if (!option || (!grants && isGrant(option))) return;
    answerPermission(request, option);
  };
  const byScope = (scope: ReturnType<typeof optionScope>) => options.find((o) => optionScope(o) === scope);
  const decline = byScope("decline");
  // Plan mode's answers are ways to start building (auto-accept edits, ask for each), not grants
  // for a call: they go in the menu under the engine's own names, never as "Always allow".
  const plan = proposedPlan(request) !== undefined;
  const hour = grants && !plan ? byScope("hour") : undefined;
  const always = grants && !plan ? byScope("always") : undefined;
  // Approve answers this call once; an engine that only offers a standing answer gets that.
  const allow = byScope("once") ?? always;
  const other = options.filter(
    (o) => o !== decline && o !== hour && o !== always && o !== allow && (grants || !isGrant(o)),
  );
  return { options, pick, decline, hour, always, allow, other, plan, grants, drafting };
}

/**
 * The buttons for the current approval: Decline, Approve (once), and a
 * Grant menu that says how long an approval lasts — For 1 hour, Always — with the engine's other
 * answers and Allow all when the turn waits on a batch.
 */
function ApprovalActions({
  request,
  pending = 1,
  answers,
  onFeedback,
  writingFeedback,
  keys = true,
}: {
  request: PermissionRequest;
  pending?: number;
  answers: ReturnType<typeof useApproval>;
  onFeedback?: () => void;
  writingFeedback?: boolean;
  /** Whether these buttons answer the keys: a later approval's buttons are answered by click only. */
  keys?: boolean;
}) {
  const { options, pick, decline, allow, hour, always, other, plan } = answers;
  const focusFeedback = useRef(false);
  const digitKeys = keys && answers.grants;
  const eligible = useApp((s) => {
    const thread = s.threads[request.sessionId];
    return pending > 1 && thread
      ? thread.permissions.filter((p) => bulkApprovalOption(p, thread.cwd)).length
      : 0;
  });
  const menuAlways = always === allow ? undefined : always;
  const grants = !!hour || !!menuAlways;
  const menu = grants || other.length > 0 || eligible > 0;
  const feedbackLabel = writingFeedback ? "Cancel feedback" : plan ? "Give feedback" : "Deny with feedback";
  const secondary = "-ml-1.5 mr-auto pointer-coarse:size-9";
  const digit = (o: PermissionOption) => options.indexOf(o) + 1;
  return (
    <>
      {!menu && onFeedback && (
        <ChromeButton
          label={feedbackLabel}
          className={secondary}
          onClick={() => {
            onFeedback();
            if (!writingFeedback) requestAnimationFrame(focusComposerField);
          }}
        >
          {writingFeedback ? <X size={16} /> : <MessageSquare size={16} />}
        </ChromeButton>
      )}
      {menu && (
        <DropdownMenu.Root modal={false}>
          <DropdownMenu.Trigger asChild>
            <ChromeButton
              className={secondary}
              label={
                onFeedback
                  ? "More options"
                  : plan
                    ? "More ways to build"
                    : grants
                      ? "Allow for longer"
                      : "More options"
              }
            >
              <Ellipsis size={16} />
            </ChromeButton>
          </DropdownMenu.Trigger>
          <MenuContent
            side="top"
            align="start"
            className="min-w-[220px]"
            onCloseAutoFocus={(event) => {
              if (!focusFeedback.current) return;
              focusFeedback.current = false;
              event.preventDefault();
              focusComposerField();
            }}
          >
            {onFeedback && (
              <DropdownMenu.Item
                className={menuItem}
                onSelect={() => {
                  focusFeedback.current = !writingFeedback;
                  onFeedback();
                }}
              >
                {feedbackLabel}
              </DropdownMenu.Item>
            )}
            {grants && <DropdownMenu.Label className={menuLabel}>Allow for</DropdownMenu.Label>}
            {hour && (
              <DropdownMenu.Item onSelect={() => pick(options.indexOf(hour))} className={menuItem}>
                <Clock size={13} className="shrink-0 text-fg-muted" />
                <span className="min-w-0 flex-1">1 hour</span>
              </DropdownMenu.Item>
            )}
            {menuAlways && (
              <DropdownMenu.Item onSelect={() => pick(options.indexOf(menuAlways))} className={menuItem}>
                <CheckCheck size={13} className="shrink-0 text-fg-muted" />
                <span className="min-w-0 flex-1">Always allow</span>
              </DropdownMenu.Item>
            )}
            {grants && (other.length > 0 || eligible > 0) && (
              <DropdownMenu.Separator className={menuSeparator} />
            )}
            {other.map((o) => (
              <DropdownMenu.Item key={o.id} onSelect={() => pick(options.indexOf(o))} className={menuItem}>
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{o.name}</span>
              </DropdownMenu.Item>
            ))}
            {eligible > 0 && (
              <DropdownMenu.Item onSelect={() => approveAll(request.sessionId)} className={menuItem}>
                <CheckCheck size={13} />
                {eligible === pending
                  ? `Allow all ${eligible} waiting`
                  : `Allow ${eligible} of ${pending} waiting`}
              </DropdownMenu.Item>
            )}
          </MenuContent>
        </DropdownMenu.Root>
      )}
      {decline && (
        <Tooltip label={digitKeys ? `${decline.name} (${digit(decline)})` : decline.name}>
          <Pill
            quiet
            size="lg"
            className="pointer-coarse:min-h-9"
            aria-keyshortcuts={keys ? "Escape" : undefined}
            onClick={() => pick(options.indexOf(decline))}
          >
            {plan ? "Keep planning" : "Deny"}
          </Pill>
        </Tooltip>
      )}
      {allow && (
        <Tooltip label={digitKeys ? `${allow.name} (${digit(allow)})` : allow.name}>
          <Pill
            size="lg"
            prominent
            className="pointer-coarse:min-h-9"
            aria-keyshortcuts={digitKeys && !answers.drafting ? "Enter" : undefined}
            onClick={() => pick(options.indexOf(allow))}
          >
            {plan ? "Build" : allow === always ? "Always allow" : "Allow once"}
          </Pill>
        </Tooltip>
      )}
    </>
  );
}

/** The tint a risk level gives the heading and compact badge. */
const RISK_TONE: Record<RiskAssessment["level"], { heading: string; badge: string }> = {
  safe: { heading: "text-success", badge: "bg-success/12 text-success" },
  risky: { heading: "text-warning", badge: "bg-warning/12 text-warning" },
  destructive: { heading: "text-danger", badge: "bg-danger/12 text-danger" },
};

export function RiskBadge({ risk }: { risk: RiskAssessment }) {
  return (
    <span
      className={cx("shrink-0 rounded-full px-2 font-medium text-caption", RISK_TONE[risk.level].badge)}
      title={risk.why}
    >
      {risk.label}
    </span>
  );
}

/** The key–value facts of a request: command, folder, paths and an edit's size. */
function Preview({ rows }: { rows: PreviewRow[] }) {
  return (
    <div className="flex flex-col gap-1.5">
      {rows.map((row) => (
        <div key={`${row.label}:${row.value}`} className="flex gap-2">
          <span className="w-[72px] shrink-0 text-callout text-fg-muted">{row.label}</span>
          <span
            className={cx(
              "selectable min-w-0 flex-1 text-callout",
              row.mono && "font-mono",
              row.wrap ? "whitespace-pre-wrap break-words" : "truncate",
            )}
          >
            {row.value}
          </span>
        </div>
      ))}
    </div>
  );
}

/** How tall a proposed plan reads before it folds: most plans fit, a long one is a click away. */
const PLAN_SHOWN = 360;

/**
 * Plan mode's proposal, as the plan it is: its Markdown rendered, Copy, and the whole of it a click
 * away when it runs past the fold. It replaces the raw `{"plan": …}` an unknown tool would show.
 */
function PlanProposal({ plan, position }: { plan: string; position?: ReactNode }) {
  const heading = /^#{1,6}[ \t]+[^\r\n]+(?:\r?\n|$)/.exec(plan)?.[0];
  const body = heading ? plan.slice(heading.length).replace(/^(?:[ \t]*\r?\n)+/, "") : plan;
  const [open, setOpen] = useState(false);
  const long = body.split("\n").length > 18 || body.length > 1400;
  const id = useId();
  return (
    <div
      className="flex min-w-0 flex-col gap-2"
      role="group"
      aria-label="Plan ready"
      data-testid="proposed-plan"
    >
      <RequestHeading title={heading ? planTitle(heading) : "Plan ready"}>
        {position}
        {long && (
          <ChromeButton
            label={open ? "Collapse" : "Show the whole plan"}
            className="shrink-0 pointer-coarse:size-9"
            aria-expanded={open}
            aria-controls={id}
            onClick={() => setOpen(!open)}
          >
            {open ? <Shrink size={16} /> : <Expand size={16} />}
          </ChromeButton>
        )}
        <CopyButton text={plan} iconOnly size="md" label="Copy plan" />
      </RequestHeading>
      {body && (
        <div
          id={id}
          className={cx("selectable min-w-0 [overflow-wrap:anywhere]", !open && long && "overflow-hidden")}
          style={open || !long ? undefined : { maxHeight: PLAN_SHOWN }}
        >
          <Markdown text={body} className="rc-plan-body" />
        </div>
      )}
    </div>
  );
}

function ApprovalDetail({ request, activeProject }: { request: PermissionRequest; activeProject?: string }) {
  const preview = approvalPreview(request);
  const showRaw = preview.length === 0 && showsRawInput(request);
  let rows = preview;
  if (activeProject !== undefined && preview.length) {
    rows = preview.slice(1);
    if (!rows.length) {
      rows = activeProject ? [{ label: "Project", value: activeProject, mono: true, wrap: true }] : preview;
    }
  } else if (!preview.length && !showRaw && !request.diffs.length) {
    const paths = approvalPaths(request);
    rows = [
      {
        label: paths.length ? "Path" : "Request",
        value: paths.length ? paths.join("\n") : displayCommand(request.title),
        mono: true,
        wrap: true,
      },
    ];
  }
  const note = field(request.input, "reason");
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {note && <span className="break-words text-callout text-fg-muted">{note}</span>}
      {rows.length > 0 && <Preview rows={rows} />}
      {showRaw && (
        <pre className="selectable m-0 overflow-x-auto rounded-row bg-code-bg px-3 py-2 font-mono text-callout">
          {JSON.stringify(request.input, null, 2)}
        </pre>
      )}
      {request.diffs.map((diff, i) => (
        <DiffView key={i} diff={diff} />
      ))}
    </div>
  );
}

function Consequence({ risk }: { risk: RiskAssessment }) {
  return risk.why ? (
    <span
      className={cx(
        "block break-words text-callout first-letter:uppercase",
        risk.level === "destructive" ? "text-danger" : "text-fg-muted",
      )}
    >
      {risk.why}
    </span>
  ) : null;
}

export function ApprovalRow({
  request,
  pending = 1,
  number = 1,
  detailed = false,
  project = "",
}: {
  request: PermissionRequest;
  pending?: number;
  /** Which of the waiting approvals this is, from 1. */
  number?: number;
  /** Show the full request on first render. */
  detailed?: boolean;
  /** The thread's folder: a path outside it is called out as destructive. */
  project?: string;
}) {
  const [chosen, setChosen] = useState<boolean>();
  const detailId = useId();
  const risk = assessApproval(request, project);

  const plan = proposedPlan(request);
  const position = pending > 1 ? `${number} of ${pending}` : undefined;
  if (request.secret) {
    return (
      <div className={requestCard} role="group" aria-label="Secret requested">
        <RequestHeading title="Waiting for a secret">
          <span className="text-caption text-fg-muted tabular">{position}</span>
        </RequestHeading>
        <span className="break-words font-mono text-callout">{request.secret.name}</span>
        <span className="break-words text-callout text-fg-muted">{request.secret.reason}</span>
      </div>
    );
  }
  const open = chosen ?? detailed;
  return (
    <div className="flex min-w-0 flex-col gap-2 px-3 py-1 rc-in" role="group" aria-label="Approval needed">
      <Tooltip label={approvalFullText(request)}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? detailId : undefined}
          onClick={() => setChosen(!open)}
          className="group flex min-h-9 w-full items-center gap-2 rounded-chip text-left text-callout text-fg-muted hover:text-fg"
        >
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="shrink-0">Waiting for approval</span>
            {!(open && plan) && (
              <span className="min-w-0 truncate font-medium text-fg">{approvalPrompt(request)}</span>
            )}
          </span>
          {position && <span className="shrink-0 text-caption tabular">{position}</span>}
          <RowChevron open={open} />
        </button>
      </Tooltip>
      {open && (
        <div id={detailId} className="flex min-w-0 flex-col gap-2 pb-1">
          {plan ? (
            <PlanProposal plan={plan} />
          ) : (
            <>
              <ApprovalDetail request={request} />
              <Consequence risk={risk} />
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function ApprovalNotice({
  onFeedback,
  writingFeedback,
  request,
  queue,
  pending = 1,
  number = 1,
  keys = true,
  project = "",
}: CardProps) {
  const risk = assessApproval(request, project);
  const answers = useApproval(request, risk);
  const { options, pick, decline, allow } = answers;
  const plan = proposedPlan(request);
  const command = commandOf(request);
  const position =
    queue ??
    (pending > 1 ? (
      <span className="shrink-0 text-caption text-fg-muted tabular">
        {number} of {pending}
      </span>
    ) : undefined);
  const [expanded, setExpanded] = useState(false);
  const detailId = useId();
  const allowShortcut = keys && answers.grants;
  useDigitKeys(allowShortcut ? options.length : 0, pick);
  useApprovalKeys(
    keys && decline ? () => pick(options.indexOf(decline)) : undefined,
    allowShortcut && !answers.drafting && allow ? () => pick(options.indexOf(allow)) : undefined,
  );
  return (
    <section aria-label="Approval needed" data-permission-review="" className={requestCard}>
      {plan !== undefined ? (
        <PlanProposal plan={plan} position={position} />
      ) : (
        <>
          <RequestHeading
            title={
              <span className={risk.level === "safe" ? undefined : RISK_TONE[risk.level].heading}>
                {command && (risk.level === "destructive" || risk.label === "Risky")
                  ? `${risk.label} command`
                  : risk.label}
              </span>
            }
            detail={
              risk.why &&
              !(command && risk.why === "runs a command") && (
                <span className="block first-letter:uppercase">{risk.why}</span>
              )
            }
          >
            {position}
          </RequestHeading>
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={expanded ? detailId : undefined}
            onClick={() => setExpanded(!expanded)}
            aria-label={command ? `Run ${command}` : undefined}
            className="group -mx-1.5 flex min-h-6 min-w-0 items-center gap-3 rounded-chip px-1.5 text-left text-callout hover:bg-fill-subtle pointer-coarse:min-h-9"
          >
            <span
              className={cx(
                "selectable min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]",
                command && "font-mono text-sub leading-normal",
              )}
            >
              {command || (showsRawInput(request) ? displayCommand(request.title) : approvalPrompt(request))}
            </span>
            <RowChevron open={expanded} />
          </button>
          {expanded && (
            <div id={detailId} className="min-w-0">
              <ApprovalDetail request={request} activeProject={project} />
            </div>
          )}
        </>
      )}
      <div
        data-approval-actions
        className={cx(requestFooter, plan !== undefined && "sticky -bottom-0.5 -my-3 bg-surface py-3")}
      >
        <ApprovalActions
          onFeedback={onFeedback}
          writingFeedback={writingFeedback}
          request={request}
          pending={pending}
          answers={answers}
          keys={keys}
        />
      </div>
    </section>
  );
}

/**
 * What an answered approval leaves in chat: one line, tinted by
 * whether it was allowed or declined, held for a moment (state/store.ts
 * `RESOLVED_APPROVAL_MS`) so the answer has a visible result, then faded out
 * over `RESOLVED_EXIT_MS` before it goes.
 */
export function ResolvedApprovalBar({ approval }: { approval: ResolvedApproval }) {
  return (
    <section
      aria-label="Answer sent"
      className={cx(
        "elevated mx-auto flex h-8 w-fit max-w-[calc(100%-24px)] items-center gap-2 rounded-full px-3",
        approval.leaving ? "rc-resolve-out" : "rc-resolve",
      )}
    >
      <span className="flex w-[14px] shrink-0 justify-center">
        {approval.allowed ? (
          <span key="allowed" className="rc-icon-pop">
            <CircleCheck size={13} className="text-success" />
          </span>
        ) : (
          <span key="declined" className="rc-icon-pop">
            <Hand size={13} className="text-fg-muted" />
          </span>
        )}
      </span>
      <span className="min-w-0 flex-1 truncate text-caption text-fg-muted">{approval.text}</span>
    </section>
  );
}

/** How tall a question's own text reads before it scrolls, so a long one leaves its answers in view. */
const QUESTION_TEXT_MAX = 168;

/** The composer's field, where focus goes back once a question is answered from its form. */
function focusComposerField() {
  composerField()?.focus();
}

/**
 * A blocking question takes the composer’s place while its draft stays mounted. Background
 * questions leave the composer available. The card says which
 * of a set it is, the question (scrolling past `QUESTION_TEXT_MAX`), its answers with
 * their descriptions, and a field for the user's own answer. ↑/↓ move between answers, 1–9 pick
 * one, esc declines when no field has focus.
 *
 * A question that takes the user's own answer also takes files (issue 3756): Attach files, or a
 * paste or drop on the form, under the composer's own limits (`ui/Attachments.tsx`). A file goes
 * alone, beside the answer picked, or beside the words written; each question keeps its own
 * (`state/questionDrafts.ts`), and a send that fails keeps them.
 */
function QuestionCard({
  request,
  keys,
  child,
}: {
  request: PermissionRequest;
  keys: boolean;
  child?: boolean;
}) {
  const q = request.question!;
  const answers = answerOptions(request);
  const quick =
    !q.multiple && answers.length <= 4 && answers.every((o, i) => o.name.length <= 32 && !q.descriptions[i]);
  const reject = request.options.find((o) => o.kind === "reject_once" || o.kind === "reject_always");
  const [draft, setDraft] = useState<QuestionDraft>(() => questionDraft(request));
  const { ticked, text, attachments } = draft;
  const update = (change: (d: QuestionDraft) => QuestionDraft) =>
    setDraft((d) => {
      const next = change(d);
      saveQuestionDraft(request, next);
      return next;
    });
  const attach = (more: Attachment[]) => {
    if (more.length) update((d) => ({ ...d, attachments: [...d.attachments, ...more] }));
  };
  const remote = threadIsRemote(request.sessionId);
  const machine = useMachineOfThread(request.sessionId);
  const cwd = useApp((s) => s.threads[request.sessionId]?.cwd);
  const waiting = useApp(
    (s) => s.threads[request.sessionId]?.permissions.filter((p) => p.question).length ?? 1,
  );
  const files = takesFiles(request);
  // A question that takes only its own choices has no field, and so no files either.
  const ownAnswer = q.ownAnswer !== false;
  // A file picked here is sent by its path, which a thread on another computer cannot open: there
  // only what the form reads (an image, a small file) goes.
  const reachable = (more: Attachment[]) =>
    more.filter((a) => {
      if (!remote || a.kind !== "file" || !a.path) return true;
      toast(`${a.name} is on this computer; ${machine ?? "the thread's computer"} cannot open it`, "info");
      return false;
    });
  const fromFiles = (list: File[]) => {
    if (!files) return;
    void attachmentsFromFiles(list, true, "").then(attach);
  };
  const fromPaths = (paths: string[]) => {
    if (!files) return;
    void attachmentsFromPaths(paths, true, "").then((more) => attach(reachable(more)));
  };
  const fileInput = useRef<HTMLInputElement>(null);
  const card = useRef<HTMLElement>(null);
  const textId = useId();
  const headId = useId();
  const [dropping, setDropping] = useState(false);

  const send = (options: PermissionOption[], words = "") => {
    const within = card.current?.contains(document.activeElement);
    if (!answerQuestion(request, { options, text: words, attachments })) return;
    if (within) requestAnimationFrame(focusComposerField);
  };
  useDigitKeys(keys && !q.multiple ? answers.length : 0, (i) => {
    const option = answers[i];
    if (option) send([option]);
  });
  useApprovalKeys(keys && reject ? () => answerPermission(request, reject) : undefined);

  // Files dropped on the window arrive as paths from the shell; those over this form are its own.
  const dropped = useRef(fromPaths);
  dropped.current = fromPaths;
  useEffect(() => {
    if (!files) return;
    let stop: (() => void) | undefined;
    let live = true;
    void onFileDrop((event) => {
      const over = overQuestionDrop(event.position, card.current);
      setDropping(event.type === "over" && over);
      if (event.type === "drop" && over && event.paths.length) dropped.current(event.paths);
    }).then((unlisten) => {
      if (live) stop = unlisten;
      else unlisten();
    });
    return () => {
      live = false;
      stop?.();
    };
  }, [files]);

  // The form takes the keyboard when it appears, unless the user is typing somewhere already.
  useEffect(() => {
    if (!keys) return;
    const active = document.activeElement;
    if (active && active !== document.body && active.closest("input, textarea, [contenteditable]")) return;
    // The panel itself, not its first answer: ⏎ or space then cannot send an answer nobody chose.
    card.current?.focus({ preventScroll: true });
  }, [keys]);

  /** ↑/↓ between the answers (from the panel, into the first), Home and End to the ends. */
  const onAnswersKey = (e: React.KeyboardEvent<HTMLElement>) => {
    const target = e.target as HTMLElement;
    if (target !== e.currentTarget && !target.hasAttribute("data-question-answer")) return;
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-question-answer]")];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key === "ArrowDown"
        ? at + 1
        : e.key === "ArrowUp"
          ? at - 1
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? items.length - 1
              : null;
    if (next === null || !items.length) return;
    e.preventDefault();
    items[Math.max(0, Math.min(items.length - 1, next))]?.focus();
  };

  const progress =
    q.step && q.steps ? `${q.step} of ${q.steps}` : waiting > 1 ? `${waiting} waiting` : undefined;
  const chooseFiles = () => {
    void pickFiles(cwd).then((paths) => {
      if (paths === null) fileInput.current?.click();
      else fromPaths(paths);
    });
  };
  return (
    <section
      ref={card}
      tabIndex={-1}
      onKeyDown={onAnswersKey}
      aria-labelledby={headId}
      aria-describedby={textId}
      {...(files ? { [QUESTION_DROP_ATTR]: "" } : {})}
      className={cx(
        requestCard,
        "outline-none",
        dropping && "outline-2 outline-accent/60 outline-dashed -outline-offset-4",
      )}
      onDragOver={(e) => {
        if (files && e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDropping(true);
        }
      }}
      onDragLeave={() => setDropping(false)}
      onDrop={(e) => {
        if (!files || !e.dataTransfer.files.length) return;
        e.preventDefault();
        setDropping(false);
        fromFiles([...e.dataTransfer.files]);
      }}
    >
      <RequestHeading id={headId} title={q.header || "RustCode has a question"}>
        {request.asyncFollowUp && <span className="shrink-0 text-caption text-fg-muted">Answer anytime</span>}
        {progress && <span className="shrink-0 text-caption text-fg-muted tabular">{progress}</span>}
        {!child && !request.asyncFollowUp && <StopTurnButton threadId={request.sessionId} />}
      </RequestHeading>
      <div
        id={textId}
        className="selectable shrink-0 overflow-y-auto whitespace-pre-wrap break-words text-body font-medium"
        style={{ maxHeight: QUESTION_TEXT_MAX }}
      >
        {q.text}
      </div>
      {answers.length > 0 && (
        <div
          role="group"
          aria-label="Answers"
          className={quick ? "flex flex-wrap gap-2" : cx("flex flex-col", q.multiple ? "gap-1.5" : "gap-1")}
        >
          {answers.map((o, i) =>
            q.multiple ? (
              <label
                key={o.id}
                className={cx(
                  "flex cursor-pointer items-start gap-2 rounded-lg px-3 py-2 hover:bg-fill",
                  ticked.includes(o.id) ? "bg-accent/10" : "bg-fill-subtle",
                )}
              >
                <input
                  type="checkbox"
                  data-question-answer=""
                  className="mt-0.5 size-4 shrink-0 accent-[var(--rc-accent)]"
                  checked={ticked.includes(o.id)}
                  onChange={(e) =>
                    update((d) => ({
                      ...d,
                      ticked: e.target.checked ? [...d.ticked, o.id] : d.ticked.filter((x) => x !== o.id),
                    }))
                  }
                />
                <span className="min-w-0">
                  <span className="block break-words text-body">{o.name}</span>
                  {q.descriptions[i] && (
                    <span className="block break-words text-caption text-fg-muted">{q.descriptions[i]}</span>
                  )}
                </span>
              </label>
            ) : (
              <button
                key={o.id}
                type="button"
                data-question-answer=""
                onClick={() => send([o])}
                aria-keyshortcuts={keys && i < 9 ? String(i + 1) : undefined}
                aria-description={
                  attachments.length
                    ? `Sends ${attachments.length === 1 ? "the file" : "the files"} with it`
                    : undefined
                }
                className={cx(
                  "group flex min-w-0 items-center gap-2 bg-fill-subtle px-3 text-left hover:bg-accent/14 focus-visible:bg-accent/14",
                  quick ? "rounded-full py-2" : "w-full rounded-lg py-[9px]",
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-body">{o.name}</span>
                  {q.descriptions[i] && (
                    <span className="block break-words text-caption text-fg-muted">{q.descriptions[i]}</span>
                  )}
                </span>
                {!quick && (
                  <CircleArrowUp
                    size={16}
                    aria-hidden
                    className="shrink-0 text-accent opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
                  />
                )}
              </button>
            ),
          )}
        </div>
      )}
      {q.multiple && (
        <div className="flex justify-end">
          <Pill
            prominent
            className="min-h-9"
            disabled={!ticked.length}
            onClick={() => send(answers.filter((o) => ticked.includes(o.id)))}
          >
            Submit choices
          </Pill>
        </div>
      )}
      {attachments.length > 0 && (
        <AttachmentStrip
          attachments={attachments}
          className="-my-1 py-1"
          onRemove={(id) => update((d) => ({ ...d, attachments: d.attachments.filter((a) => a.id !== id) }))}
        />
      )}
      {ownAnswer ? (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            send([], text);
          }}
        >
          <input
            value={text}
            onChange={(e) => update((d) => ({ ...d, text: e.target.value }))}
            onPaste={(e) => {
              if (!files) return;
              const data = e.clipboardData;
              const pasted = data.files.length ? [...data.files] : pastedImages(data);
              if (pasted.length) {
                e.preventDefault();
                fromFiles(pasted);
              } else if (!data.types.includes("text/plain")) {
                e.preventDefault();
                void clipboardImage()
                  .then((image) => {
                    if (image && card.current) attach([{ id: localId("image"), kind: "image", ...image }]);
                  })
                  .catch((error) => toast(`Could not paste the image: ${String(error)}`, "error"));
              }
            }}
            onKeyDown={(e) => {
              // Esc leaves the field rather than dismissing the question from inside it.
              if (e.key === "Escape") e.currentTarget.blur();
            }}
            placeholder={answers.length ? "Your own answer…" : "Write your answer…"}
            aria-label="Your own answer"
            data-rc-answer=""
            {...noTextHelpers}
            className="h-9 min-w-[160px] flex-1 rounded-full bg-fill-subtle px-3 text-body outline-none placeholder:text-fg-muted hover:bg-fill focus:bg-fill"
          />
          <span className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
            {files ? (
              <Tooltip label="Attach files or images">
                <button
                  type="button"
                  aria-label="Attach files"
                  onClick={chooseFiles}
                  className="inline-flex size-9 rc-icon-button"
                >
                  <Paperclip size={14} />
                </button>
              </Tooltip>
            ) : (
              remote && (
                <Tooltip
                  label={`Update RustCode on ${machine ?? "that computer"} to attach files to an answer`}
                >
                  <span
                    role="img"
                    aria-label="Attaching files needs a newer RustCode there"
                    className="inline-flex size-9 items-center justify-center text-fg-faint"
                  >
                    <Paperclip size={14} />
                  </span>
                </Tooltip>
              )
            )}
            <Pill prominent className="min-h-9" type="submit" disabled={!text.trim() && !attachments.length}>
              Send
            </Pill>
            {reject && (
              <Tooltip label={keys ? "Decline the question (esc)" : "Decline the question"}>
                <Pill className="min-h-9" onClick={() => answerPermission(request, reject)}>
                  {reject.name}
                </Pill>
              </Tooltip>
            )}
          </span>
          {files && (
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                const list = [...(e.target.files ?? [])];
                e.target.value = "";
                fromFiles(list);
              }}
            />
          )}
        </form>
      ) : (
        reject && (
          <div className="flex justify-end">
            <Pill className="min-h-9" onClick={() => answerPermission(request, reject)}>
              {reject.name}
            </Pill>
          </div>
        )
      )}
    </section>
  );
}

interface CardProps {
  queue?: ReactNode;
  onFeedback?: () => void;
  writingFeedback?: boolean;
  request: PermissionRequest;
  pending?: number;
  number?: number;
  keys?: boolean;
  project?: string;
}

export function AttentionCard({ child, ...props }: CardProps & { child?: boolean }) {
  const { request, keys = true } = props;
  if (request.secret) return <SecretCard key={request.toolCallId} request={request} queue={props.queue} />;
  if (request.question) return <QuestionCard request={request} keys={keys} child={child} />;
  return <ApprovalNotice {...props} />;
}

export function ChildRequestCard({
  from,
  continuation,
  keys = false,
  ...props
}: CardProps & { from: string; continuation?: boolean }) {
  const { request } = props;
  return (
    <div role="group" aria-label={`${request.question ? "Question" : "Approval"} from ${from}`}>
      {!continuation && (
        <div className="px-3 pt-2">
          <button
            type="button"
            onClick={() => selectThread(request.sessionId)}
            aria-label={`Open ${from}`}
            className="group flex min-h-6 max-w-full min-w-0 items-center gap-2 rounded-sm text-left text-callout text-fg-muted hover:text-fg"
          >
            <CornerDownRight size={14} className="shrink-0" />
            <span className="min-w-0 truncate font-medium">{from}</span>
            <ArrowUpRight
              size={12}
              className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
            />
          </button>
        </div>
      )}
      {(props.number ?? 1) > 1 ? <ApprovalRow {...props} /> : <AttentionCard {...props} child keys={keys} />}
    </div>
  );
}
