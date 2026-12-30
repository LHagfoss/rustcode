import { Dialog } from "radix-ui";
import { useState } from "react";
import { pickFolder } from "../lib/native";
import { changeFolder } from "../state/changeFolder";
import { writePref } from "../state/sidebarPrefs";
import { useApp } from "../state/store";
import { readFolders, saveFolders, uniqueLabel, useInlineGroups } from "../state/threadFolders";
import { splitThreadKey } from "../state/threadKeys";
import { startFromLatest } from "../state/threadOpen";
import type { GroupRequest } from "./FolderControls";
import { IconPicker, iconKey, useGroupIcon } from "./GroupIcon";
import { Pill } from "./primitives";

function renameGroup(key: string, name: string) {
  const folders = readFolders();
  const label = name.trim();
  if (
    !label ||
    label.length > 80 ||
    folders.some((f) => f.key !== key && f.label.toLowerCase() === label.toLowerCase())
  )
    return "Choose a unique folder name of 1–80 characters.";
  saveFolders(folders.map((f) => (f.key === key ? { ...f, label } : f)));
}

export default function GroupEditor({ request, onClose }: { request: GroupRequest; onClose: () => void }) {
  const [cwd, setCwd] = useState<string>();
  const [error, setError] = useState("");
  const { group, ids, destinations } = request;
  const inline = useInlineGroups();
  const [mark, setMark] = useState(useGroupIcon(group?.key ?? ""));
  const [suggestion] = useState(() => {
    if (group || !inline || ids.length < 2) return;
    const target = useApp.getState().sessions.find((t) => t.id === ids[0]);
    return uniqueLabel(readFolders(), target?.title || "Thread group");
  });
  const field = inline ? "Group name" : "Folder name";
  const close = () => {
    setError("");
    onClose();
  };
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="rc-overlay fixed inset-0 z-50 bg-bg/60" />
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center">
          <Dialog.Content className="elevated pointer-events-auto flex w-[min(460px,calc(100vw-48px))] flex-col gap-4 p-5">
            <Dialog.Title className="font-semibold text-title3 text-fg">
              {destinations
                ? `New thread in ${group?.label}`
                : inline
                  ? group
                    ? "Edit group"
                    : "New group"
                  : group
                    ? "Rename folder"
                    : "New folder"}
            </Dialog.Title>
            <Dialog.Description className="text-callout text-fg-muted">
              {destinations
                ? "Choose the project for this thread."
                : ids.length
                  ? `Group ${ids.length} ${ids.length === 1 ? "thread" : "threads"} without changing where they run.`
                  : "Group threads from any project or machine."}
            </Dialog.Description>
            {destinations && group ? (
              <div className="flex max-h-64 flex-col gap-1 overflow-y-auto">
                {destinations.map((items) => {
                  const t = items[0]!;
                  const host = splitThreadKey(t.id).host;
                  return (
                    <button
                      type="button"
                      className="flex flex-col rounded-md p-2 text-left text-body hover:bg-fill"
                      key={t.id}
                      onClick={() => {
                        close();
                        startFromLatest(items, undefined, group.key);
                      }}
                    >
                      <span className="max-w-full truncate">{t.worktree?.repo || t.cwd}</span>
                      <span className="text-fg-muted text-sub">
                        {host ? useApp.getState().machineNames[host] || host : "This computer"}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <form
                className="flex flex-col gap-3 text-body text-fg"
                onSubmit={(e) => {
                  e.preventDefault();
                  const name = String(new FormData(e.currentTarget).get("name"));
                  const result = group ? renameGroup(group.key, name) : changeFolder("create", name, ids);
                  if (result) setError(inline ? result.replace("folder", "group") : result);
                  else {
                    if (!group && cwd)
                      saveFolders(
                        readFolders().map((f) => (f.label === name.trim() ? { ...f, defaultCwd: cwd } : f)),
                      );
                    if (inline) {
                      const saved = readFolders().find((f) => f.label === name.trim());
                      if (saved) writePref(iconKey(saved.key), mark);
                    }
                    request.onCreated?.();
                    close();
                  }
                }}
              >
                <input
                  className="w-full rounded-inline border border-border p-2"
                  name="name"
                  aria-label={field}
                  placeholder={field}
                  defaultValue={group?.label ?? suggestion}
                  onFocus={(e) => e.currentTarget.select()}
                  maxLength={80}
                  required
                />
                {inline && <IconPicker mark={mark} change={setMark} />}
                {!group && !inline && (
                  <div className="flex min-w-0 items-center gap-2">
                    <Pill
                      type="button"
                      quiet
                      onClick={async () => {
                        const path = await pickFolder(cwd);
                        if (path) setCwd(path);
                      }}
                    >
                      {cwd ? "Change project…" : "Set default project…"}
                    </Pill>
                    {cwd && (
                      <>
                        <span className="min-w-0 flex-1 truncate text-fg-muted" title={cwd}>
                          {cwd}
                        </span>
                        <Pill type="button" quiet onClick={() => setCwd(undefined)}>
                          Clear
                        </Pill>
                      </>
                    )}
                  </div>
                )}
                {error && (
                  <span role="alert" className="text-danger">
                    {error}
                  </span>
                )}
                <div className="flex justify-end gap-3">
                  <Pill type="button" quiet onClick={close}>
                    Cancel
                  </Pill>
                  <Pill type="submit">
                    {group ? (inline ? "Save" : "Rename") : inline ? "Create group" : "Create"}
                  </Pill>
                </div>
              </form>
            )}
          </Dialog.Content>
        </div>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
