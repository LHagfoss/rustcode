import type { JsonObject } from "../acp/jsonrpc";
import { changeFolder } from "./changeFolder";
import { permitted } from "./host";
import { manageTarget } from "./hostManage";
import { failure, failureJson, isFailure, type parseCall, type RuleThread } from "./orchestration";
import { awaitingTitle, fileThreads, readFolders, readLayout, saveFolders } from "./threadFolders";

function words(text: string) {
  return ` ${
    text
      .normalize("NFC")
      .toLowerCase()
      .match(/[\p{L}\p{M}\p{N}+#]+/gu)
      ?.join(" ") ?? ""
  } `;
}

export function fileOnFirstTitle(id: string, title?: string) {
  const preview = awaitingTitle.get(id);
  awaitingTitle.delete(id);
  if (!title || preview === undefined) return;
  const folders = readLayout(false);
  if (folders.some((f) => f.ids.includes(id))) return;
  const texts = [words(preview), words(title)];
  const matches = folders.filter((f) => {
    const phrase = words(f.label);
    return f.key !== "unassigned" && phrase.trim() && texts.some((text) => text.includes(phrase));
  });
  if (matches.length === 1) saveFolders(fileThreads(folders, matches[0]!.key, [id]), false);
}

type OrganizeCall = Extract<ReturnType<typeof parseCall>, { tool: "organize_threads" }>;
export async function organizeFolders(
  caller: RuleThread,
  call: OrganizeCall,
  folder: NonNullable<OrganizeCall["folder"]>,
): Promise<JsonObject> {
  const { action, name, position } = folder;
  const names: string[] = [];
  for (const id of call.targets) {
    const target = manageTarget(caller, id, true, true);
    if (isFailure(target)) return failureJson(target);
    names.push(target.title);
  }
  if (action !== "list") {
    const detail = `Shared sidebar folders: ${action} “${name}”${names.length ? ` (${names.join(", ")})` : ""}${action === "delete" ? ". Threads stay in the list outside folders." : ` at position ${position}.`}`;
    const no = await permitted(caller, JSON.stringify([folder, call.targets]), {
      kind: "organize",
      caller: caller.id,
      callerTitle: caller.title,
      target: name,
      detail,
    });
    if (no) return failureJson(no);
    const error = changeFolder(action, name, call.targets, position);
    if (error) return failureJson(failure("invalid", error));
  }
  return {
    folders: readFolders().map(
      (f): JsonObject =>
        f.key === "unassigned"
          ? { name: f.label, clears_membership: true }
          : { name: f.label, count: f.ids.length, ...(action === "list" ? { session_ids: f.ids } : {}) },
    ),
    ...(action === "move" ? { moved: call.targets.length, session_ids: call.targets } : {}),
  };
}
