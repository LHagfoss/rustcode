import { create } from "zustand";
import type { JsonObject } from "../acp/jsonrpc";
import { modelRef } from "../lib/modelRef";

export type ModelState = {
  source?: string;
  latest?: string;
  origin?: string;
  follow: boolean;
  inline: boolean;
  turn?: number;
  status?: "building" | "unavailable";
};
export const initialModel: ModelState = { follow: true, inline: false };
export const useModels = create<{ threads: Map<string, ModelState> }>(() => ({ threads: new Map() }));

export function changeModel(id: string, patch: Partial<ModelState>) {
  useModels.setState(({ threads }) => {
    const next = new Map(threads);
    next.delete(id);
    next.set(id, { ...(threads.get(id) ?? initialModel), ...patch });
    if (next.size > 100) next.delete(next.keys().next().value!);
    return { threads: next };
  });
}

export function modelEvent(
  params: JsonObject,
  selected: string | null,
  open: (mode: "panel" | "inline") => void,
  turn?: number,
) {
  const { sessionId: id, event, source } = params;
  if (typeof id !== "string" || !id) return;
  const ref = typeof source === "string" && modelRef(source) ? source : undefined;
  if (source != null && !ref) return;
  const current = useModels.getState().threads.get(id) ?? initialModel;
  if (event === "panel" || event === "inline") {
    changeModel(id, {
      source: ref ?? current.source,
      follow: true,
      inline: event === "inline",
      turn,
      latest: ref ?? current.latest,
      origin: undefined,
      status: undefined,
    });
    if (id === selected) open(event);
  } else if (event === "saved" && ref) {
    changeModel(id, { latest: ref, status: undefined, ...(current.follow ? { source: ref } : {}) });
  } else if (event === "unavailable" || event === "building") {
    changeModel(id, { status: event });
  }
}
