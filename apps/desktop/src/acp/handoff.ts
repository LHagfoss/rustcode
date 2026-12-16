import { type JsonObject, str } from "./jsonrpc";

/** The model and effort on both sides of a handoff, when the engine knows them. */
export interface HandoffFields {
  model?: string;
  fromModel?: string;
  effort?: string;
  fromEffort?: string;
}

export function handoffFields(meta: JsonObject | undefined): HandoffFields {
  return {
    model: str(meta?.model),
    fromModel: str(meta?.from_model),
    effort: str(meta?.effort),
    fromEffort: str(meta?.from_effort),
  };
}
