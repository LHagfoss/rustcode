import { fileThreads, readFolders, saveFolders, withUnassigned } from "./threadFolders";

export function changeFolder(action: string, name: string, ids: string[] = [], position = 1) {
  const folders = withUnassigned(readFolders());
  const label = name.trim();
  const folder = folders.find((f) => f.label.toLowerCase() === label.toLowerCase());
  let next = folders.filter((f) => f !== folder);
  if (action === "create") {
    if (!label || label.length > 80 || folder) return "Choose a unique folder name of 1–80 characters.";
    const key = `folder-${crypto.randomUUID()}`;
    next.splice(position - 1, 0, { key, label, ids: [] });
    next = fileThreads(next, key, ids);
  } else {
    if (!folder) return "Custom sidebar folder not found. List or create a folder first.";
    if (action === "move") {
      next = fileThreads(folders, folder.key, ids, position - 1);
    } else if (action === "reorder") next.splice(position - 1, 0, folder);
    else if (action !== "delete" || folder.key === "unassigned") return "Cannot delete Unassigned.";
  }
  saveFolders(next);
}
