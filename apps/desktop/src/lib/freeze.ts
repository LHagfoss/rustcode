import { track } from "./freezeActions";

type Action = "send" | "queue" | "steer" | "navigate" | "load" | "prompt" | "steerRequest";
type Mark = { action: Action; at: number; frameMs?: number; roundTripMs?: number };
type Beat = { at: number; wall: number; running: boolean; streaming: boolean };
type Frame = { startTime: number; duration: number; renderStart: number; styleAndLayoutStart: number };
const now = () => Math.round(performance.now());

export class FreezeHistory {
  marks: Mark[] = [];
  previous?: Beat;
  frame?: Frame;

  mark(action: Action, at: number) {
    const mark: Mark = { action, at };
    this.marks.push(mark);
    if (this.marks.length > 12) this.marks.shift();
    return mark;
  }

  beat(current: Beat) {
    const prior = this.previous;
    this.previous = current;
    if (!prior) return;
    const gapMs = current.at - prior.at;
    if (Math.abs(current.wall - prior.wall - gapMs) > 100) {
      this.marks = [];
      this.frame = undefined;
      return;
    }
    if (gapMs <= 250) return;
    const frame = this.frame;
    const end = frame && frame.startTime + frame.duration;
    return {
      recovered: current.wall,
      gapMs,
      runningBefore: prior.running,
      streamingBefore: prior.streaming,
      streamingAfter: current.streaming,
      runningAfter: current.running,
      actions: this.marks
        .filter((m) => current.at - m.at <= gapMs + 5000)
        .map(({ at, ...rest }) => ({ ...rest, ageMs: current.at - at })),
      renderMs: frame?.renderStart && end && end >= prior.at ? Math.round(end - frame.renderStart) : null,
      layoutMs:
        frame?.styleAndLayoutStart && end && end >= prior.at
          ? Math.round(end - frame.styleAndLayoutStart)
          : null,
    };
  }
}

export function watchFreezes(
  read: () => Pick<Beat, "running" | "streaming">,
  report: (incident: NonNullable<ReturnType<FreezeHistory["beat"]>>) => void,
) {
  let active: FreezeHistory | undefined;
  let timer: number | undefined;
  const tick = () => {
    if (!active || document.hidden || !document.hasFocus()) return;
    const incident = active.beat({ at: now(), wall: Date.now(), ...read() });
    if (incident) report(incident);
  };
  const reset = () => {
    window.clearInterval(timer);
    active = undefined;
    track();
    if (document.hidden || !document.hasFocus()) return;
    active = new FreezeHistory();
    track(active);
    tick();
    timer = window.setInterval(tick, 100);
  };
  if (
    typeof PerformanceObserver !== "undefined" &&
    PerformanceObserver.supportedEntryTypes?.includes("long-animation-frame")
  ) {
    new PerformanceObserver((list) => {
      const last = list.getEntries().at(-1);
      if (active && last) active.frame = last as PerformanceEntry & Frame;
    }).observe({ type: "long-animation-frame" });
  }
  document.addEventListener("visibilitychange", reset);
  window.addEventListener("focus", reset);
  window.addEventListener("blur", reset);
  reset();
}
