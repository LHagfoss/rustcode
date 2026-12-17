import { type JsonObject, num } from "./jsonrpc";

export interface UsageCounters {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  promptTotalTokens?: number;
  promptThoughtTokens?: number;
  sessionTotalTokens?: number;
  sessionReasoningTokens?: number;
}

export function usageCounters(meta: JsonObject | undefined): UsageCounters {
  return {
    inputTokens: num(meta?.inputTokens),
    outputTokens: num(meta?.outputTokens),
    cachedTokens: num(meta?.cachedTokens),
    promptTotalTokens: num(meta?.promptTotalTokens),
    promptThoughtTokens: num(meta?.promptThoughtTokens),
    sessionTotalTokens: num(meta?.sessionTotalTokens),
    sessionReasoningTokens: num(meta?.sessionReasoningTokens),
  };
}
