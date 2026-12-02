/**
 * What the thread screen shows, derived from the attached thread.
 *
 * The reducer holds the protocol's state; this module turns it into rows a
 * flat list can draw, and keeps the small vocabularies (tool labels, status
 * labels, the finished turn a snapshot has not caught up with yet) in one
 * place so the components stay free of protocol detail.
 */
import type { ConnectionPhase } from '@/connection/store';
import type {
  MessageTool,
  ThreadCloseReason,
  ThreadInfo,
  ToolState,
  TranscriptMessage,
  TurnTiming,
} from '@/remote/protocol';
import type { AttachedThreadState } from '@/remote/reducer';

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

export interface ToolRow {
  /** The tool's own name, as this app shows it, for the accessible label. */
  name: string;
  /** What the call did: `Read`, `Ran`, `Edited`, or the tool's own words. */
  verb: string;
  /** What it did it to: the first useful line of what the call said, or ''. */
  target: string;
  /** The whole text of the call, for the expanded row. */
  detail: string;
  state: ToolState;
}

export type RowStatus = 'working' | 'failed' | 'cancelled' | 'closed';

export type TranscriptRow =
  | { kind: 'delegate'; key: string; title: string; text: string }
  | { kind: 'user'; key: string; text: string; meta: string }
  | { kind: 'assistant'; key: string; text: string; streaming: boolean }
  | {
      kind: 'reasoning';
      key: string;
      text: string;
      /** The block has no closing tag yet: its turn is still writing it. */
      streaming: boolean;
      /** How long the harness says it thought, when it says so. */
      durationMs?: number;
    }
  | { kind: 'tool'; key: string; tool: ToolRow }
  | { kind: 'notice'; key: string; text: string }
  | { kind: 'status'; key: string; status: RowStatus; text: string; startedAt?: string };

/**
 * A turn whose answer the app streamed but that no snapshot has delivered as a
 * transcript message yet. `text_delta` carries no message id and the transcript
 * only changes with a snapshot, so without this the answer would disappear the
 * moment the turn ends. It is dropped as soon as a snapshot replaces the state,
 * or the transcript shows the same answer.
 */
export interface HeldTurn {
  turnId: string;
  text: string;
  /** The snapshot the turn streamed into; a different one supersedes it. */
  snapshotId?: string;
}

/** Whether the transcript now carries the answer the app streamed. */
function transcriptHasAnswer(attached: AttachedThreadState, held: HeldTurn): boolean {
  return attached.transcript.some(
    (message) => message.role === 'assistant' && message.content.text === held.text,
  );
}

/**
 * Whether the answer the app streamed is still missing from the transcript.
 * The thread screen reads the tail again while this holds: that page carries
 * the durable message, and `nextHeldTurn` drops the held text once it arrives.
 */
export function heldTurnMissing(
  attached: AttachedThreadState,
  held: HeldTurn | null,
): boolean {
  if (!held || held.text.trim() === '') return false;
  // The turn is still streaming, or a snapshot superseded what it streamed.
  if (attached.live) return false;
  if (held.snapshotId !== undefined && held.snapshotId !== attached.snapshotId) return false;
  return !transcriptHasAnswer(attached, held);
}

/** The next value of the held turn, given the state that just arrived. */
export function nextHeldTurn(
  previous: HeldTurn | null,
  attached: AttachedThreadState,
): HeldTurn | null {
  const live = attached.live;
  if (live && live.text.trim() !== '') {
    return { turnId: live.turnId, text: live.text, snapshotId: attached.snapshotId };
  }
  if (!previous || previous.text.trim() === '') return null;
  // The transcript is authoritative: a snapshot was applied since the turn
  // streamed, and it either carries this answer already or never will.
  if (attached.snapshotId !== previous.snapshotId) return null;
  return transcriptHasAnswer(attached, previous) ? null : previous;
}

/** The rows of one attached thread, oldest first. */
export function buildTranscriptRows(
  attached: AttachedThreadState,
  options: { heldTurn?: HeldTurn | null } = {},
): TranscriptRow[] {
  const rows: TranscriptRow[] = [];

  // A turn's timing repeats across the messages of that turn, so its ending is
  // drawn once, under the first message that carries it.
  const drawnTurns = new Set<string>();
  for (const message of attached.transcript) {
    rows.push(...rowsForMessage(message, drawnTurns));
  }

  const live = attached.live;
  if (live) {
    for (const tool of live.tools) {
      rows.push({
        kind: 'tool',
        key: `live-tool-${live.turnId}-${tool.id}`,
        tool: toolRow(tool.name, tool.detail, tool.state),
      });
    }
    if (live.text.trim() !== '') {
      rows.push(...replyRows(live.text, `live-${live.turnId}`, true));
    }
    rows.push({
      kind: 'status',
      key: `working-${live.turnId}`,
      status: 'working',
      text: 'Working…',
      startedAt: live.timing?.startedAt ?? live.startedAt,
    });
  } else {
    const held = options.heldTurn;
    // A held answer from an earlier snapshot is superseded: that snapshot has
    // already been applied, so the transcript below is the whole story.
    const stillValid =
      held !== undefined &&
      held !== null &&
      (held.snapshotId === undefined || held.snapshotId === attached.snapshotId);
    if (held && stillValid && held.text.trim() !== '') {
      rows.push(...replyRows(held.text, `held-${held.turnId}`, false));
    }
    const ending = turnEnding(attached.lastTurn);
    if (ending) {
      rows.push({
        kind: 'status',
        key: `last-turn-${attached.lastTurn?.turnId ?? 'unknown'}`,
        status: ending.status,
        text: ending.text,
      });
    }
  }

  if (attached.closed) {
    rows.push({
      kind: 'status',
      key: 'closed',
      status: 'closed',
      text: closeText(attached.closed),
    });
  }

  return rows;
}

/**
 * A message's time of day, `14:32`: the quiet meta line under a sent bubble.
 * The transcript's timestamp is RFC 3339; one this client cannot read leaves
 * the line out rather than inventing a time.
 */
export function messageTime(iso?: string): string {
  if (!iso) return '';
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return '';
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/**
 * The rows of one reply: its prose, with each reasoning block cut out of the
 * text as a `Thinking` row where it happened.
 */
function replyRows(
  text: string,
  base: string,
  streaming: boolean,
  durationMs?: number,
  carrier?: object,
): TranscriptRow[] {
  // A stream stops wherever the host's chunk boundary fell, which can be in
  // the middle of a tag: hold the half-written one back rather than flash it
  // as prose for a frame. The message's own text is whole, so it is not cut.
  const segments = splitReply(streaming ? withoutUnfinishedTag(text) : text, carrier);
  const only = segments[0];
  if (segments.length === 1 && only !== undefined && only.kind === 'text') {
    // One run of prose keeps the message's own key: a delta that opens no
    // block does not move the row it is appended to.
    return [{ kind: 'assistant', key: base, text: only.text, streaming }];
  }
  return segments.map((segment, index) =>
    segment.kind === 'text'
      ? { kind: 'assistant', key: `${base}-${index}`, text: segment.text, streaming }
      : {
          kind: 'reasoning',
          key: `${base}-${index}`,
          text: segment.text,
          streaming: streaming && segment.open,
          durationMs,
        },
  );
}

function rowsForMessage(
  message: TranscriptMessage,
  drawnTurns: Set<string>,
): TranscriptRow[] {
  const rows: TranscriptRow[] = [];
  const text = message.content.text;

  switch (message.role) {
    case 'user':
      if (text.trim() !== '') {
        // Match desktop state/thread.ts: persisted wakes retain their text marker.
        // RemoteMessage has no origin/sender metadata for unmarked deliveries.
        if (text.includes('<!-- rustcode:wake -->')) {
          const body = text.replaceAll('<!-- rustcode:wake -->', '').trim();
          rows.push({ kind: 'delegate', key: message.messageId,
            title: body.split('\n')[0]?.trim() || 'Delegate notification', text: body });
        } else {
          rows.push({ kind: 'user', key: message.messageId, text, meta: messageTime(message.timestamp) });
        }
      }
      break;
    case 'assistant':
      if (text.trim() !== '') {
        rows.push(...replyRows(text, message.messageId, false, message.thoughtTimeMs, message.content));
      }
      break;
    case 'tool': {
      const tool = message.tool;
      rows.push({
        kind: 'tool',
        key: message.messageId,
        tool: toolRow(
          tool?.name ?? 'Tool',
          tool?.detail ?? text,
          tool ? toolStateOf(tool) : 'unknown',
        ),
      });
      break;
    }
    case 'system':
      if (text.trim() !== '') rows.push({ kind: 'notice', key: message.messageId, text });
      break;
    default:
      // A role this client does not know: the text still belongs in the thread.
      if (text.trim() !== '') rows.push({ kind: 'notice', key: message.messageId, text });
  }

  const turn = message.turn;
  const ending = turn && !drawnTurns.has(turn.turnId) ? turnEnding(turn) : null;
  if (turn && ending) {
    drawnTurns.add(turn.turnId);
    rows.push({
      kind: 'status',
      key: `${turn.turnId}-ending`,
      status: ending.status,
      text: ending.text,
    });
  }
  return rows;
}

/** A turn that did not simply finish, and the line that says so. */
function turnEnding(timing: TurnTiming | undefined): { status: RowStatus; text: string } | null {
  if (!timing) return null;
  const seconds = elapsedSeconds(timing);
  switch (timing.outcome) {
    case 'failed':
      return { status: 'failed', text: seconds ? `The turn failed after ${seconds}s` : 'The turn failed' };
    case 'cancelled':
      return {
        status: 'cancelled',
        text: seconds ? `The turn was stopped after ${seconds}s` : 'The turn was stopped',
      };
    default:
      return null;
  }
}

function elapsedSeconds(timing: TurnTiming): number | null {
  if (typeof timing.elapsedWorkMs === 'number' && timing.elapsedWorkMs > 0) {
    return Math.max(1, Math.round(timing.elapsedWorkMs / 1000));
  }
  if (timing.startedAt && timing.endedAt) {
    const started = Date.parse(timing.startedAt);
    const ended = Date.parse(timing.endedAt);
    if (Number.isFinite(started) && Number.isFinite(ended) && ended > started) {
      return Math.max(1, Math.round((ended - started) / 1000));
    }
  }
  return null;
}

function closeText(reason: ThreadCloseReason): string {
  switch (reason) {
    case 'sharing_disabled':
      return 'The Mac stopped sharing this thread.';
    case 'owner_exited':
      return 'The terminal that hosted this thread exited.';
    case 'device_revoked':
      return 'This phone no longer has access to the Mac.';
    case 'thread_changed':
      return 'The thread was shared again; open it once more.';
    default:
      return 'The attached thread closed.';
  }
}

// ---------------------------------------------------------------------------
// Reasoning
// ---------------------------------------------------------------------------

/**
 * One piece of a reply: prose, or the reasoning a provider wrapped in
 * `<think>…</think>` inside it. Some harnesses report reasoning as a separate
 * item, but the v1 wire carries none: it reaches the phone as tags in the
 * assistant text (`rustcode/engine/src/remote/projection.rs`), so the answer is
 * split here, the way the desktop splits it.
 */
export type ReplySegment =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string; open: boolean };

/** `<think>` and `<thinking>`; providers use both. */
const THINK_OPEN = /<think(?:ing)?>/i;
const THINK_CLOSE = /<\/think(?:ing)?>/i;
/**
 * Every half-written tag a streamed chunk can end on: `<`, `<thi`, `</think`.
 * A chunk that stops just before the `>` loses only the tag, not the words in
 * front of it, because an unfinished tag has to reach the end of the text.
 */
const UNFINISHED_TAG = new RegExp(
  `(?:${[
    ...new Set(
      ['</thinking>', '</think>', '<thinking>', '<think>'].flatMap((tag) =>
        Array.from({ length: tag.length - 1 }, (_, index) => tag.slice(0, index + 1)),
      ),
    ),
  ].join('|')})$`,
  'i',
);

/** `text` without the tag it ends on half-way through writing. */
function withoutUnfinishedTag(text: string): string {
  return text.replace(UNFINISHED_TAG, '');
}

/** A fence opens or closes a whole line; an inline span sits inside one. */
const FENCE_OPEN = /^\s{0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^\s{0,3}(`{3,}|~{3,})\s*$/;
const INLINE_CODE = /`[^`\n]+`/g;

/**
 * An assistant reply as the rows draw it: the prose in order, and each
 * `<think>…</think>` block cut out of it. A block with no closing tag is open:
 * the harness is still writing it (a live turn) or was cut off. Tags inside a
 * fenced code block or an inline code span are text, not reasoning, and a
 * closing tag with nothing open is dropped rather than drawn.
 */
export function splitReasoning(text: string): ReplySegment[] {
  const segments: ReplySegment[] = [];
  const code = codeRanges(text);

  // Prose as it was written between the blocks, so taking a tag out does not
  // move a space or a line break next to it.
  let prose = '';
  const flush = () => {
    const trimmed = prose.trim();
    prose = '';
    if (trimmed !== '') segments.push({ kind: 'text', text: trimmed });
  };

  let cursor = 0;
  for (;;) {
    const open = nextTag(THINK_OPEN, text, cursor, code);
    const stray = nextTag(THINK_CLOSE, text, cursor, code);
    if (stray !== null && (open === null || stray.index < open.index)) {
      // A closing tag with nothing open: a reply the host cut mid-thought, or a
      // harness that spilled one. The words around it stay where they were.
      prose += text.slice(cursor, stray.index);
      cursor = stray.index + stray.length;
      continue;
    }
    if (open === null) break;
    prose += text.slice(cursor, open.index);

    const bodyStart = open.index + open.length;
    // The body is reasoning whatever it contains, so no code mask applies.
    const close = nextTag(THINK_CLOSE, text, bodyStart, null);
    const bodyEnd = close === null ? text.length : close.index;
    const body = text.slice(bodyStart, bodyEnd).trim();
    if (body !== '') {
      flush();
      segments.push({ kind: 'reasoning', text: body, open: close === null });
    } else {
      // An empty block says nothing, and the host drops it too. A soft break
      // keeps the prose on either side of it apart.
      prose += '\n';
    }
    cursor = close === null ? text.length : close.index + close.length;
  }
  prose += text.slice(cursor);
  flush();
  return segments;
}

/**
 * A reply's split, held beside the message that carries it: a streaming delta
 * rebuilds every row of the thread, and cutting the reasoning out of the whole
 * transcript again on each one is what would make a live reply feel slow. The
 * message objects of a transcript keep their identity until a snapshot replaces
 * them, so this answers for every message but the one still being written.
 */
const pastSplits = new WeakMap<object, { text: string; segments: readonly ReplySegment[] }>();

function splitReply(text: string, carrier?: object): readonly ReplySegment[] {
  if (carrier !== undefined) {
    const past = pastSplits.get(carrier);
    if (past !== undefined && past.text === text) return past.segments;
  }
  const segments = splitReasoning(text);
  if (carrier !== undefined) pastSplits.set(carrier, { text, segments });
  return segments;
}

/** A half-open `[start, end)` range of a reply that is code, not prose. */
type CodeRange = [number, number];

/**
 * Where `text` is code: its fenced blocks and inline spans. A `<think>` tag
 * inside one is text the answer is talking about, not reasoning.
 */
function codeRanges(text: string): CodeRange[] {
  const ranges: CodeRange[] = [];
  let offset = 0;
  let fence: { marker: string; start: number } | null = null;

  for (const line of text.split('\n')) {
    const end = offset + line.length;
    if (fence !== null) {
      const close = FENCE_CLOSE.exec(line);
      if (close !== null && close[1] !== undefined && closesFence(close[1], fence.marker)) {
        ranges.push([fence.start, end]);
        fence = null;
      }
    } else {
      const open = FENCE_OPEN.exec(line);
      if (open !== null && open[1] !== undefined) {
        fence = { marker: open[1], start: offset };
      } else {
        for (const span of line.matchAll(INLINE_CODE)) {
          ranges.push([offset + span.index, offset + span.index + span[0].length]);
        }
      }
    }
    offset = end + 1;
  }
  // A fence still open at the end runs to the end of the text, as it does in
  // the markdown renderer.
  if (fence !== null) ranges.push([fence.start, text.length]);
  return ranges;
}

/** Whether a closing fence line ends the fence that was opened with `marker`. */
function closesFence(line: string, marker: string): boolean {
  return line[0] === marker[0] && line.length >= marker.length;
}

/** The next tag of `pattern` at or after `from`, skipping matches inside code. */
function nextTag(
  pattern: RegExp,
  text: string,
  from: number,
  code: CodeRange[] | null,
): { index: number; length: number } | null {
  const scan = new RegExp(pattern.source, 'gi');
  scan.lastIndex = from;
  for (let match = scan.exec(text); match !== null; match = scan.exec(text)) {
    if (code === null || !isCode(code, match.index)) {
      return { index: match.index, length: match[0].length };
    }
  }
  return null;
}

function isCode(ranges: CodeRange[], index: number): boolean {
  return ranges.some(([start, end]) => index >= start && index < end);
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const TARGET_LIMIT = 160;

export function toolRow(name: string, detail: string | undefined, state: ToolState): ToolRow {
  return {
    name: toolDisplayName(name),
    verb: toolVerb(name),
    target: toolTarget(detail),
    detail: detail ?? '',
    state,
  };
}

/** The label a row shows for a tool name; MCP calls keep their server. */
export function toolDisplayName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === '') return 'Tool';
  if (trimmed.startsWith('mcp__')) {
    const parts = trimmed
      .slice('mcp__'.length)
      .split('__')
      .filter((part) => part.length > 0);
    if (parts.length >= 2) {
      const server = parts[0] as string;
      const rest = parts.slice(1).join(' ').replace(/_/g, ' ');
      return `${server} · ${rest}`;
    }
  }
  return trimmed;
}

/** The words a tool's own name becomes when this app knows it. */
const TOOL_VERBS: Record<string, string> = {
  bash: 'Ran',
  shell: 'Ran',
  exec: 'Ran',
  execute: 'Ran',
  run: 'Ran',
  command: 'Ran',
  terminal: 'Ran',
  read: 'Read',
  read_file: 'Read',
  cat: 'Read',
  view: 'Read',
  write: 'Wrote',
  write_file: 'Wrote',
  create: 'Wrote',
  create_file: 'Wrote',
  edit: 'Edited',
  edit_file: 'Edited',
  replace: 'Edited',
  patch: 'Edited',
  apply_patch: 'Edited',
  str_replace: 'Edited',
  multiedit: 'Edited',
  grep: 'Searched',
  rg: 'Searched',
  search: 'Searched',
  web_search: 'Searched',
  search_web: 'Searched',
  find: 'Found',
  glob: 'Found',
  ls: 'Listed',
  list: 'Listed',
  list_dir: 'Listed',
  webfetch: 'Fetched',
  web_fetch: 'Fetched',
  fetch: 'Fetched',
  curl: 'Fetched',
  todo: 'Planned',
  todowrite: 'Planned',
  plan: 'Planned',
  task: 'Delegated',
  agent: 'Delegated',
  subagent: 'Delegated',
  delegate: 'Delegated',
  spawn: 'Delegated',
};

/**
 * What a tool row says it did, in one verb: `Ran` for a shell call, `Read` for
 * a file, and the tool's own words for one this app does not know. An MCP call
 * speaks its own tool name (`threads list`) without the server, which the
 * accessible label keeps.
 */
export function toolVerb(name: string): string {
  const base = baseToolName(name);
  const known = TOOL_VERBS[base.toLowerCase()];
  if (known) return known;
  return base.replace(/^./, (letter) => letter.toUpperCase());
}

/** The tool's own part of a name: `mcp__server__tool` → `tool`, `server · tool` → `tool`. */
function baseToolName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === '') return 'Tool';
  if (trimmed.startsWith('mcp__')) {
    const parts = trimmed
      .slice('mcp__'.length)
      .split('__')
      .filter((part) => part.length > 0);
    return (parts[parts.length - 1] ?? trimmed).replace(/_/g, ' ');
  }
  const at = trimmed.lastIndexOf(' · ');
  return at >= 0 ? trimmed.slice(at + 3) : trimmed;
}

/**
 * What a call did it to: the first thing it said, flattened, so a multi-line
 * command output does not make the row grow. A call that said nothing has no
 * target, and the row is its verb and its mark alone.
 */
export function toolTarget(detail: string | undefined): string {
  const line = (detail ?? '')
    .split('\n')
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  return line ? clip(line.replace(/\s+/g, ' '), TARGET_LIMIT) : '';
}

export function toolStateOf(tool: MessageTool): ToolState {
  if (tool.pending) return 'running';
  return tool.success ? 'succeeded' : 'failed';
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1).trimEnd()}…`;
}

// ---------------------------------------------------------------------------
// Header and project
// ---------------------------------------------------------------------------

export type HeaderTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'bad';

export interface HeaderStatus {
  label: string;
  tone: HeaderTone;
}

export interface HeaderInput {
  phase: ConnectionPhase;
  closed: ThreadCloseReason | null;
  live: boolean;
  attention: { approval: boolean; question: boolean };
  attachError?: { message: string };
  thread?: ThreadInfo;
  /** The turn that ended last, when the snapshot carries one. */
  lastTurn?: TurnTiming;
}

/**
 * The one line that says what the thread is doing right now, in the desktop
 * sidebar's words and colours: what needs the user first, then a running turn,
 * then how the last one ended, then what the shared row says.
 */
export function headerStatus(input: HeaderInput): HeaderStatus {
  if (input.closed) return { label: 'Closed', tone: 'warn' };
  if (input.phase !== 'ready') {
    switch (input.phase) {
      case 'failed':
        return { label: 'Connection failed', tone: 'bad' };
      case 'reconnecting':
        return { label: 'Reconnecting', tone: 'warn' };
      case 'connecting':
      case 'authenticating':
        return { label: 'Connecting', tone: 'neutral' };
      case 'idle':
        return { label: 'Not connected', tone: 'neutral' };
      default:
        return { label: input.phase, tone: 'neutral' };
    }
  }
  if (input.attention.approval || input.attention.question) {
    return { label: 'Needs you', tone: 'warn' };
  }
  if (input.live) return { label: 'Working', tone: 'accent' };
  if (input.attachError) return { label: 'Failed', tone: 'bad' };
  switch (input.thread?.activity) {
    case 'running':
      return { label: 'Working', tone: 'accent' };
    case 'awaiting_approval':
    case 'awaiting_question':
      return { label: 'Needs you', tone: 'warn' };
    case 'idle':
      break;
    default:
      return { label: 'Unknown', tone: 'neutral' };
  }
  // The turn ended while the row still reads idle: say how it ended, the way
  // the transcript's last line does.
  switch (input.lastTurn?.outcome) {
    case 'failed':
      return { label: 'Failed', tone: 'bad' };
    case 'cancelled':
      return { label: 'Stopped', tone: 'warn' };
    case 'completed':
      return { label: 'Done', tone: 'ok' };
    default:
      return { label: 'Waiting', tone: 'neutral' };
  }
}

/** The last segment of a workspace path, for the header's subtitle. */
export function projectLabel(workspace: string | undefined): string {
  const trimmed = (workspace ?? '').trim().replace(/[\\/]+$/, '');
  if (trimmed === '') return '';
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] ?? trimmed;
}
