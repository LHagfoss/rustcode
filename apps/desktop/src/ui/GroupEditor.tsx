import { Dialog } from "radix-ui";
import { useState } from "react";
import { pickFolder } from "../lib/native";
import { changeFolder } from "../state/changeFolder";
import { readFolders, saveFolders } from "../state/threadFolders";
import type { GroupRequest } from "./FolderControls";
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
  const { group, ids } = request;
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
              {group ? "Rename folder" : "New folder"}
            </Dialog.Title>
            <Dialog.Description className="text-callout text-fg-muted">
              {ids.length
                ? `Group ${ids.length} ${ids.length === 1 ? "thread" : "threads"} without changing where they run.`
                : "Group threads from any project or machine."}
            </Dialog.Description>
            <form
              className="flex flex-col gap-3 text-body text-fg"
              onSubmit={(e) => {
                e.preventDefault();
                const name = String(new FormData(e.currentTarget).get("name"));
                const result = group ? renameGroup(group.key, name) : changeFolder("create", name, ids);
                if (result) setError(result);
                else {
                  if (!group && cwd)
                    saveFolders(
                      readFolders().map((f) => (f.label === name.trim() ? { ...f, defaultCwd: cwd } : f)),
                    );
                  request.onCreated?.();
                  close();
                }
              }}
            >
              <input
                className="w-full rounded-inline border border-border p-2"
                name="name"
                aria-label="Folder name"
                placeholder="Folder name"
                defaultValue={group?.label}
                maxLength={80}
                required
              />
              {!group && (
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
                <Pill type="submit">{group ? "Rename" : "Create"}</Pill>
              </div>
            </form>
          </Dialog.Content>
        </div>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
