/**
 * What's New as a floating card in the corner the toasts leave free: the version, the release's
 * first few notes, and a bar that runs down for 12 s before the card leaves on its own. The
 * pointer or focus on the card, the window in the background, or "See all" stops the clock;
 * "See all" opens every note in the card. Opened from Settings › About, the card starts open and
 * stays until it is closed.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { openExternal } from "../lib/native";
import { parseReleaseNotes, splitPullRefs } from "../lib/releaseNotes";
import { toastFromTop, useToastPosition } from "../state/toastPosition";
import { closeWhatsNew, useUpdates, type WhatsNew } from "../state/updates";
import { Sparkles, X } from "./icons";
import { Markdown } from "./Markdown";
import { cx, Pill } from "./primitives";
import { Notes, REPO, ReleaseBanner } from "./Updates";

/** How long the card stays when nothing holds it. */
export const WHATS_NEW_MS = 12_000;
/** How long the card takes to leave. */
const WHATS_NEW_EXIT_MS = 140;
/** How many notes the closed card shows. */
const PREVIEW_COUNT = 3;

/** The release's first notes in order, across categories, and how many more there are. */
export function previewNotes(raw: string | null, count = PREVIEW_COUNT): { items: string[]; more: number } {
  const all = raw ? parseReleaseNotes(raw, REPO).groups.flatMap((group) => group.items) : [];
  return { items: all.slice(0, count), more: Math.max(0, all.length - count) };
}

export function WhatsNewCard() {
  const whatsNew = useUpdates((s) => s.whatsNew);
  const [shown, setShown] = useState<WhatsNew | null>(whatsNew);
  const [leaving, setLeaving] = useState(false);
  if (whatsNew && whatsNew !== shown) {
    setShown(whatsNew);
    setLeaving(false);
  }
  if (!whatsNew && shown && !leaving) setLeaving(true);
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => {
      setShown(null);
      setLeaving(false);
    }, WHATS_NEW_EXIT_MS);
    return () => clearTimeout(timer);
  }, [leaving]);
  if (!shown) return null;
  return <Card key={shown.version} whatsNew={shown} leaving={leaving} />;
}

function Card({ whatsNew, leaving }: { whatsNew: WhatsNew; leaving: boolean }) {
  const [position] = useToastPosition();
  const atBottom = toastFromTop(position);
  const [expanded, setExpanded] = useState(!!whatsNew.requested);
  const [held, setHeld] = useState(false);
  const [focused, setFocused] = useState(false);
  const away = useWindowAway();
  const paused = expanded || held || focused || away || leaving;
  useCountdown(paused);
  const page = `https://github.com/${REPO}/releases/tag/v${whatsNew.version}`;
  const preview = useMemo(() => previewNotes(whatsNew.notes), [whatsNew.notes]);
  const titleId = `rc-whatsnew-${whatsNew.version}`;

  return (
    <section
      aria-labelledby={titleId}
      data-testid="whats-new"
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocus={() => setFocused(true)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setFocused(false)}
      onKeyDown={(e) => e.key === "Escape" && closeWhatsNew()}
      className={cx(
        "elevated fixed right-4 z-40 flex w-[min(380px,calc(100vw-32px))] flex-col overflow-hidden",
        atBottom ? "bottom-4" : "top-[52px]",
        leaving
          ? atBottom
            ? "rc-toast-out"
            : "rc-toast-out-top"
          : atBottom
            ? "rc-toast-in"
            : "rc-toast-in-top",
        expanded && "max-h-[min(560px,calc(100vh-104px))]",
      )}
    >
      <header className="relative flex shrink-0 items-start gap-3 overflow-hidden px-4 pt-4 pb-3">
        <ReleaseBanner />
        <span className="relative flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent/20 text-accent shadow-1">
          <Sparkles size={16} />
        </span>
        <span className="relative min-w-0 flex-1">
          <h2 id={titleId} className="font-semibold text-body">
            What's new in {whatsNew.version}
          </h2>
          <p className="text-caption text-fg-muted">RustCode updated.</p>
        </span>
        <button
          type="button"
          aria-label="Close What's New"
          onClick={closeWhatsNew}
          className="relative -mt-1 -mr-1 flex size-6 cursor-pointer items-center justify-center rounded-chip text-fg-muted hover:bg-fill hover:text-fg"
        >
          <X size={12} />
        </button>
      </header>
      <div
        aria-busy={whatsNew.state === "loading"}
        className={cx("selectable min-h-0 px-4 pb-3", expanded && "flex-1 overflow-y-auto")}
      >
        {expanded || !preview.items.length ? (
          <Notes whatsNew={whatsNew} page={page} />
        ) : (
          <ul className="rc-in flex flex-col gap-2">
            {preview.items.map((item, i) => (
              <PreviewNote key={i} item={item} />
            ))}
          </ul>
        )}
      </div>
      <div className="rule-t [--rc-rule-inset:1rem] flex items-center gap-2 px-4 py-3">
        <Pill size="sm" quiet onClick={() => openExternal(page)}>
          Release page
        </Pill>
        <span className="flex-1" />
        {!expanded && preview.items.length > 0 && (
          <Pill size="sm" prominent onClick={() => setExpanded(true)}>
            {preview.more ? `See all ${preview.items.length + preview.more}` : "See all"}
          </Pill>
        )}
      </div>
      {!expanded && (
        <span aria-hidden className="absolute inset-x-0 bottom-0 h-[2px] bg-fill">
          <span
            className="rc-whatsnew-timer block h-full origin-left bg-accent/60"
            style={{
              animationDuration: `${WHATS_NEW_MS}ms`,
              animationPlayState: paused ? "paused" : "running",
            }}
          />
        </span>
      )}
    </section>
  );
}

/** A note in the closed card: two lines at most, its pull request numbers left for "See all". */
function PreviewNote({ item }: { item: string }) {
  const text = useMemo(() => splitPullRefs(item, REPO).text, [item]);
  return (
    <li className="flex gap-2 text-sub leading-snug">
      <span aria-hidden className="mt-[0.5em] size-1 shrink-0 rounded-full bg-fg-faint" />
      <Markdown text={text} className="line-clamp-2 min-w-0 text-sub! leading-snug! [&_p]:inline" />
    </li>
  );
}

/** Closes the card after `WHATS_NEW_MS` of unpaused time. */
function useCountdown(paused: boolean) {
  const remaining = useRef(WHATS_NEW_MS);
  useEffect(() => {
    if (paused) return;
    const started = performance.now();
    const timer = setTimeout(closeWhatsNew, remaining.current);
    return () => {
      clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (performance.now() - started));
    };
  }, [paused]);
}

function windowAway(): boolean {
  return document.visibilityState !== "visible" || !document.hasFocus();
}

/** True while the window is hidden or in the background. */
function useWindowAway() {
  const [away, setAway] = useState(windowAway);
  useEffect(() => {
    const update = () => setAway(windowAway());
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return away;
}
