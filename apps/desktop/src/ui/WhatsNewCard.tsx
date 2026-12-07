/**
 * What's New as a floating card at the configured toast position, toast-sized: the version, how
 * many changes the release has, and a bar that runs down for 12 s before the card leaves on its
 * own. "Show" opens every note in the card. The pointer or focus on the card, the window in the
 * background, or an open card stops the clock. Opened from Settings › About, the card stays until
 * it is closed.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { openExternal } from "../lib/native";
import { parseReleaseNotes } from "../lib/releaseNotes";
import { toastFromTop, useToastPosition } from "../state/toastPosition";
import { closeWhatsNew, useUpdates, type WhatsNew } from "../state/updates";
import { ChevronDown, Sparkles, X } from "./icons";
import { cx, Pill } from "./primitives";
import { toastAnchorStyle } from "./Toaster";
import { Notes, REPO, ReleaseBanner } from "./Updates";

/** How long the card stays when nothing holds it. */
export const WHATS_NEW_MS = 12_000;
/** How long the card takes to leave. */
const WHATS_NEW_EXIT_MS = 140;
/** How many notes the release has, across categories. */
export function changeCount(raw: string | null): number {
  return raw ? parseReleaseNotes(raw, REPO).groups.reduce((sum, group) => sum + group.items.length, 0) : 0;
}

export function changeSummary(count: number): string {
  if (!count) return "RustCode updated.";
  return `RustCode updated · ${count} ${count === 1 ? "change" : "changes"}`;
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
  const edge = toastFromTop(position) ? "-top" : "";
  const [expanded, setExpanded] = useState(false);
  const [held, setHeld] = useState(false);
  const [focused, setFocused] = useState(false);
  const away = useWindowAway();
  const paused = !!whatsNew.requested || expanded || held || focused || away || leaving;
  useCountdown(paused);
  const page = `https://github.com/${REPO}/releases/tag/v${whatsNew.version}`;
  const count = useMemo(() => changeCount(whatsNew.notes), [whatsNew.notes]);
  const titleId = `rc-whatsnew-${whatsNew.version}`;
  const notesId = `${titleId}-notes`;

  return (
    <section
      aria-labelledby={titleId}
      data-testid="whats-new"
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocus={() => setFocused(true)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setFocused(false)}
      onKeyDown={(e) => e.key === "Escape" && closeWhatsNew()}
      style={toastAnchorStyle(position)}
      className={cx(
        "elevated fixed z-40 flex w-[min(380px,calc(100vw-32px))] flex-col overflow-hidden",
        leaving ? `rc-toast-out${edge}` : `rc-toast-in${edge}`,
        expanded && "max-h-[min(560px,calc(100vh-104px))]",
      )}
    >
      <header className="relative flex shrink-0 items-center gap-3 overflow-hidden px-3 py-2">
        <ReleaseBanner />
        <span className="relative flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent/20 text-accent shadow-1">
          <Sparkles size={16} />
        </span>
        <span className="relative min-w-0 flex-1">
          <h2 id={titleId} className="font-semibold text-body">
            What's new in {whatsNew.version}
          </h2>
          <p className="text-caption text-fg-muted">{changeSummary(count)}</p>
        </span>
        <Pill
          size="sm"
          quiet={expanded}
          prominent={!expanded}
          aria-expanded={expanded}
          aria-controls={expanded ? notesId : undefined}
          onClick={() => setExpanded((open) => !open)}
          className="relative"
        >
          {expanded ? "Hide" : "Show"}
          <ChevronDown size={12} className={cx("transition-transform", expanded && "rotate-180")} />
        </Pill>
        <button
          type="button"
          aria-label="Close What's New"
          onClick={closeWhatsNew}
          className="relative -mr-1 flex size-6 cursor-pointer items-center justify-center rounded-chip text-fg-muted hover:bg-fill hover:text-fg"
        >
          <X size={12} />
        </button>
      </header>
      {expanded && (
        <>
          <div
            id={notesId}
            aria-busy={whatsNew.state === "loading"}
            className="selectable rc-in min-h-0 flex-1 overflow-y-auto px-4 pt-1 pb-3"
          >
            <Notes whatsNew={whatsNew} page={page} />
          </div>
          <div className="rule-t [--rc-rule-inset:1rem] flex items-center gap-2 px-4 py-3">
            <Pill size="sm" quiet onClick={() => openExternal(page)}>
              Release page
            </Pill>
          </div>
        </>
      )}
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
