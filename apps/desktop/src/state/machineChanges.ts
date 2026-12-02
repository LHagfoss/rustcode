import { arr, bool, type Json, num, obj, str } from "../acp/jsonrpc";
import { type GitChanges, type GitFileChange, gitChangeSummary, gitChanges } from "../lib/native";
import { GitMethod } from "./gitActions";
import { requestOn } from "./hostMachines";

/** The engine's answer as the shell's `GitChanges`; files it cannot read are left out. */
export function parseMachineChanges(answer: Json | undefined): GitChanges {
  const value = obj(answer);
  const files = arr(value?.files).flatMap((entry): GitFileChange[] => {
    const file = obj(entry);
    const path = str(file?.path);
    if (!file || !path) return [];
    const oldPath = str(file.oldPath);
    return [
      {
        path,
        status: str(file.status) ?? "M",
        ...(oldPath ? { oldPath } : {}),
        added: num(file.added) ?? 0,
        removed: num(file.removed) ?? 0,
        binary: bool(file.binary) ?? false,
      },
    ];
  });
  const branch = str(value?.branch);
  return { ...(branch ? { branch } : {}), files, diff: str(value?.diff) ?? "" };
}

/**
 * `cwd`'s changes against HEAD on the machine `host` names (`""` for this one). With `summary`,
 * the branch and counts only. Null when this computer has no shell to run git in.
 */
export async function changesOn(
  host: string,
  cwd: string,
  options: { summary?: boolean } = {},
): Promise<GitChanges | null> {
  if (!host) return options.summary ? gitChangeSummary(cwd) : gitChanges(cwd);
  const answer = await requestOn(host, GitMethod.changes, { path: cwd, summary: !!options.summary }, 60_000);
  return parseMachineChanges(answer);
}
