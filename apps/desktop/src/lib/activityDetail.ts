/**
 * How much of an agent's work the chat shows (Settings › Chat › Activity detail).
 * Detailed keeps every step of every turn in view with what it ran, changed and printed;
 * Compact folds a finished turn into `Worked for …` and groups runs of calls; Hidden draws no
 * calls at all (approvals, errors and the threads a turn started still show).
 */
export type ActivityDetail = "detailed" | "compact" | "hidden";

export const ACTIVITY_DETAIL_DEFAULT: ActivityDetail = "detailed";

export const ACTIVITY_DETAIL_LABEL: Record<ActivityDetail, string> = {
  detailed: "Detailed",
  compact: "Compact",
  hidden: "Hidden",
};

/** The stored value, or undefined when it is missing or not one of the choices. */
export function parseActivityDetail(raw: string | null | undefined): ActivityDetail | undefined {
  return raw === "detailed" || raw === "compact" || raw === "hidden" ? raw : undefined;
}

/**
 * The choice on first load of this setting. Before it, the chat was what is now Compact, with a
 * `Show tool calls` switch: someone who turned that off keeps Hidden, and someone who already
 * used the app keeps Compact rather than having their chat change under them. A new install
 * starts Detailed.
 */
export function initialActivityDetail(
  raw: string | null,
  legacyShowToolCalls: string | null,
  returning: boolean,
): ActivityDetail {
  const parsed = parseActivityDetail(raw);
  if (parsed) return parsed;
  if (legacyShowToolCalls === "0") return "hidden";
  return returning || legacyShowToolCalls !== null ? "compact" : ACTIVITY_DETAIL_DEFAULT;
}
