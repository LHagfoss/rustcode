import type { PullRequest } from "../acp/rustcode";

export function countOpenPulls(pulls: readonly (Pick<PullRequest, "state" | "number"> | undefined)[]) {
  const numbers = new Set<number>();
  for (const pull of pulls) if (pull?.state === "open") numbers.add(pull.number);
  return numbers.size;
}
