// A wake row's summary, read from the wake message's own lines. The engine keeps
// the text a turn was started with, not the app's links (state/thread.ts
// `isWakeMessage`), so a reloaded thread shows the same row: a delegate's title,
// harness and time are parsed back out of the message. Old rows ("1 child
// finished") read too, with the title they carry and no harness or time.

import { failureSummary } from "./failureText";

/** One delegate a wake message names, as its own line writes it. */
export interface WakeDelegate {
  linkId?: string;
  wakeId?: string;
  target?: string;
  /** The link's state word: done, failed, needs_user, stalled. */
  state: string;
  title?: string;
  /** The harness's display name, as written (Pi, Codex, Claude Code). */
  harness?: string;
  /** How long it worked, already formatted (`3m 49s`). */
  worked?: string;
  /** Why a failed one failed, in a line. */
  reason?: string;
}

/** What a wake row says. */
export interface WakeNotice {
  incomplete?: boolean;
  /** "Delegate finished", "2 delegates · 1 failed", "Delegate asks", … */
  label: string;
  /** The delegate's title, or the titles of several, joined. */
  titles?: string;
  /** The harness name of one delegate, unless already named in the title. */
  harness?: string;
  /** One delegate's worked time, or the longest of several. */
  worked?: string;
  /** Why it failed, when the wake names one delegate. */
  reason?: string;
  /** A failed delegate is named as failed, never only tinted. */
  failed: boolean;
  needsUser: boolean;
  stalled?: string;
  stalls?: WakeDelegate[];
  /** The delegates that finished, in the message's order. */
  finished: WakeDelegate[];
  /** The delegates waiting on the user, in the message's order. */
  asking: WakeDelegate[];
}

const SEP = " · ";

/** How many milliseconds a formatted worked time is (`3m 49s`, `1h 2m`). */
function workedMs(worked: string): number {
  let ms = 0;
  for (const part of worked.matchAll(/(\d+)\s*([hms])/g)) {
    const unit = part[2] === "h" ? 3_600_000 : part[2] === "m" ? 60_000 : 1_000;
    ms += Number(part[1]) * unit;
  }
  return ms;
}

/** The longest worked time of several delegates. */
function longest(worked: string[]): string | undefined {
  let best: string | undefined;
  let bestMs = -1;
  for (const time of worked) {
    const ms = workedMs(time);
    if (ms > bestMs) {
      best = time;
      bestMs = ms;
    }
  }
  return best;
}

/** The harness and worked time from what follows a delegate line's title. */
function detailOf(rest: string) {
  let target: string | undefined;
  let harness: string | undefined;
  let worked: string | undefined;
  for (const bit of rest.split(SEP)) {
    if (bit.startsWith("session ") || bit.startsWith("worked ")) {
      if (bit.startsWith("worked ")) worked = bit.slice("worked ".length).trim() || undefined;
      else target = bit.slice("session ".length).trim() || undefined;
      continue;
    }
    if (
      !bit ||
      bit === "resumed after a restart" ||
      /^\d+ files? changed$/.test(bit) ||
      /^\d+s ago$/.test(bit)
    )
      continue;
    if (!harness) harness = bit;
  }
  return { harness, worked, target };
}

/**
 * A line of the message's body as the delegate it names. The title is quoted,
 * so the regex takes everything up to the last closing quote: a fan-out's
 * `Title · Harness · Account` is one title, never a harness.
 */
function delegateOf(line: string): WakeDelegate | undefined {
  const quoted = /^- link_id (\S+) · (\w+) · “(.*)”(?: · (.*))?$/.exec(line);
  if (quoted) {
    const [, linkId, state, title, rest] = quoted;
    return {
      linkId,
      state: state ?? "",
      ...(title?.trim() ? { title: title.trim() } : {}),
      ...detailOf(rest ?? ""),
    };
  }
  // A line written before titles were quoted, or a hand-written one: its state is all it carries.
  const bare = /^- link_id (\S+) · (\w+)(?: · (?!“)(.*))?$/.exec(line);
  if (!bare) return undefined;
  const [, linkId, state, rest] = bare;
  return { linkId, state: state ?? "", ...detailOf(rest ?? "") };
}

/**
 * The details a wake message carries: who finished (or failed), what each was
 * called, on which harness, and for how long. It reads only the text, so a
 * thread reloaded from history shows the row it showed live; a wake written by
 * an older build says "1 child finished" and keeps what its lines carry.
 *
 * Null for a message that is not a wake.
 */
function parseWake(text: string) {
  const lines = text.split("\n");
  const first = (lines[0] ?? "").trim();
  if (!first) return null;
  const stall = /(?:^| · )(Delegate stalled: (.+)|\d+ delegates stalled)$/.exec(first);
  const stalled = stall?.[1];
  const head = stall ? first.slice(0, stall.index) : first;

  const finished: WakeDelegate[] = [];
  const asking: WakeDelegate[] = [];
  const stalls: WakeDelegate[] = [];
  for (const line of lines.slice(1)) {
    const delegate = delegateOf(line);
    if (!delegate) {
      const title = stalled && /^- Delegate “(.+?)” has made no progress for /.exec(line)?.[1];
      if (title) stalls.push({ state: "stalled", title });
      const last = finished.at(-1);
      const said = /^ {2}answer: (?!\(nothing it said came back\))(.+)$/.exec(line)?.[1];
      if (last?.state === "failed" && said && !last.reason) last.reason = failureSummary(said);
      continue;
    }
    if (delegate.state === "stalled") stalls.push(delegate);
    else (delegate.state === "needs_user" ? asking : finished).push(delegate);
  }
  if (!stalls.length && stall?.[2]) stalls.push({ state: "stalled", title: stall[2] });

  // An asking part is the head's second segment ("… · Delegate asks: Title", "… · 2 delegates need you");
  // old rows append their own ("1 child finished · 1 needs you").
  const asksAt = head.lastIndexOf(`${SEP}Delegate asks: `);
  const manyAsks = /^(.*) · (\d+) delegates need you$/.exec(head);
  const settledHead = asksAt >= 0 ? head.slice(0, asksAt) : (manyAsks?.[1] ?? head);
  const asksTitle = asksAt >= 0 ? head.slice(asksAt + `${SEP}Delegate asks: `.length).trim() : undefined;
  // An older build's first line ("1 child finished · 1 needs you"), whose count is all it says.
  const oldFinished = /^(\d+) child(?:ren)? finished/.exec(settledHead);
  // Only an old row's own segment says this. A quoted or fan-out title can contain the words, so the
  // match needs a segment boundary and the head must be the old shape: otherwise "Fix the 3 needs you
  // bug" would read as three delegates.
  const oldAsking = oldFinished ? /(?:^| · )(\d+) needs? you(?: · |$)/.exec(head) : null;
  // A newer line names one delegate in full; several only by count (their titles are on the lines).
  const one = /^Delegate (finished|failed)(?: after a restart)?: (.+)$/.exec(settledHead);
  const oneAsks = /^Delegate asks: (.+)$/.exec(settledHead);
  const counted = /^(\d+) delegates (finished|failed)/.exec(settledHead);
  const manyOnly = /^(\d+) delegates need you$/.exec(settledHead);
  const failedCount = counted || oldFinished ? / · (\d+) failed(?: · |$)/.exec(settledHead) : null;
  if (
    !finished.length &&
    !asking.length &&
    !oldFinished &&
    !one &&
    !oneAsks &&
    !counted &&
    !manyOnly &&
    !stalled
  )
    return null;

  const count = finished.length || Number(oldFinished?.[1] ?? counted?.[1] ?? (one ? 1 : 0));
  const asks =
    asking.length ||
    Number(oldAsking?.[1] ?? manyAsks?.[2] ?? manyOnly?.[1] ?? (oneAsks || asksTitle ? 1 : 0));
  const askingTitle = asksTitle || oneAsks?.[1]?.trim();
  const fails = finished.filter((d) => d.state === "failed").length;
  const failures =
    fails ||
    Number(failedCount?.[1] ?? 0) ||
    (one?.[1] === "failed" || counted?.[2] === "failed" ? count : 0);
  if (one) {
    if (!finished.length) finished.push({ state: failures ? "failed" : "done" });
    finished[0]!.title ??= one[2]?.trim();
  }
  if (askingTitle) {
    if (!asking.length) asking.push({ state: "needs_user" });
    asking[0]!.title ??= askingTitle;
  }
  return { finished, asking, count, asks, failures, stalled, stalls };
}

export function wakeNotice(text: string | readonly string[], wakeId?: string): WakeNotice | null {
  const messages = typeof text === "string" ? [text] : text;
  if (!messages.length) return null;
  const finished: WakeDelegate[] = [];
  const asking: WakeDelegate[] = [];
  const stalls: WakeDelegate[] = [];
  let count = 0;
  let asks = 0;
  let failures = 0;
  const stallLabels: string[] = [];
  let incomplete = false;
  for (const message of messages) {
    const wake = parseWake(message);
    if (!wake) return null;
    if (
      wake.count !== wake.finished.length ||
      wake.asks !== wake.asking.length ||
      (wake.stalled && !wake.stalls.length) ||
      (wake.failures && !wake.finished.some((d) => d.state === "failed"))
    )
      incomplete = true;
    finished.push(...wake.finished);
    if (wakeId) for (const ask of wake.asking) ask.wakeId = wakeId;
    asking.push(...wake.asking);
    count += wake.count;
    asks += wake.asks;
    failures += wake.failures;
    stalls.push(...wake.stalls);
    if (wake.stalled) stallLabels.push(wake.stalled);
  }
  const failed = failures > 0;
  const titles =
    [...finished, ...asking]
      .map((d) => d.title)
      .filter(Boolean)
      .join(", ") || undefined;

  let label: string;
  if (count === 1) label = failed ? "Delegate failed" : "Delegate finished";
  else if (count > 1) {
    const outcome = failures === count ? " failed" : failures ? `${SEP}${failures} failed` : " finished";
    label = `${count} delegates${outcome}`;
  } else {
    label = asks === 0 ? "" : asks === 1 ? "Delegate asks" : `${asks} delegates need you`;
  }
  if (count > 0 && asks > 0) {
    label += `${SEP}${asks === 1 ? "1 delegate asks" : `${asks} delegates need you`}`;
  }

  const stalled = stallLabels.join(SEP) || undefined;
  if (stalled) label = label ? `${label}${SEP}${stalled}` : stalled;
  const named = count + asks === 1 ? (finished[0] ?? asking[0])?.harness : undefined;
  // A fan-out title already names its harness ("Review · Codex", "Review · Codex · Work"):
  // do not say it twice.
  const harness = named && !titles?.split(SEP).includes(named) ? named : undefined;
  const worked = longest([...finished, ...asking].flatMap((d) => (d.worked ? [d.worked] : [])));

  const reason = count === 1 ? finished[0]?.reason : undefined;

  return {
    ...(incomplete && { incomplete }),
    label,
    titles,
    harness,
    worked,
    ...(reason ? { reason } : {}),
    failed,
    needsUser: asks > 0,
    finished,
    asking,
    stalled,
    ...(stalls.length ? { stalls } : {}),
  };
}

/** The id `HarnessIcon` needs from a harness name the message wrote: `Pi` → `pi`, `Claude Code` → `claude-code`. */
export function harnessId(name: string): string {
  return name.toLowerCase().replace(/\s+/g, "-");
}

const parsedWakes = new WeakMap<{ text: string }, WakeNotice | null>();

export function recordedWake(item: { text: string }): WakeNotice | null {
  const cached = parsedWakes.get(item);
  if (cached !== undefined) return cached;
  const notice = wakeNotice(item.text);
  parsedWakes.set(item, notice);
  return notice;
}
