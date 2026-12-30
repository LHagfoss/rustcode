import type { FreezeHistory } from "./freeze";

let active: FreezeHistory | undefined;
export function track(history?: FreezeHistory) {
  active = history;
}
const now = () => Math.round(performance.now());
export function noteAction(action: "send" | "queue" | "steer" | "navigate") {
  if (!active) return;
  const mark = active.mark(action, now());
  requestAnimationFrame(() => {
    mark.frameMs = now() - mark.at;
  });
}

export function timeRequest(method: string) {
  if (!active) return;
  const action =
    method === "session/load"
      ? "load"
      : method === "session/prompt"
        ? "prompt"
        : method === "_rustcode/steer"
          ? "steerRequest"
          : null;
  if (!action) return;
  const mark = active.mark(action, now());
  return () => {
    mark.roundTripMs = now() - mark.at;
  };
}
