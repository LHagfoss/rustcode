import { arr, type JsonObject, num, str } from "./jsonrpc";
import type { Question } from "./types";

/** What a question's metadata says about its answer and its place in a set. */
export function questionShape(
  meta: JsonObject | undefined,
): Pick<Question, "attachments" | "ownAnswer" | "step" | "steps"> {
  const kinds = arr(meta?.answerKinds).map((k) => str(k));
  const step = num(meta?.step);
  const steps = num(meta?.steps);
  const numbered = step !== undefined && steps !== undefined && steps > 1 && step >= 1 && step <= steps;
  const ownAnswer = !kinds.length || kinds.includes("text");
  return {
    attachments: ownAnswer && kinds.includes("attachments"),
    ownAnswer,
    ...(numbered ? { step, steps } : {}),
  };
}
