import { Popover } from "radix-ui";
import { useState } from "react";
import { changeFolder } from "../state/threadFolders";
import { FolderPlus, Trash2 } from "./icons";
import { RowAction } from "./ProjectHeader";
import { cx, Tooltip } from "./primitives";
import { TOOL_BUTTON } from "./SidebarToolbar";
export function FolderControls({ label }: { label?: string }) {
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");
  if (label)
    return editing ? (
      <div className="p-2 text-body text-fg">
        Delete {label}? Threads stay in the list outside folders.
        <div className="flex gap-3">
          <button type="button" onClick={() => setEditing(false)}>
            Cancel
          </button>
          <button type="button" className="text-danger" onClick={() => changeFolder("delete", label)}>
            Delete folder
          </button>
        </div>
      </div>
    ) : (
      <RowAction label={`Delete folder ${label}`} onClick={() => setEditing(true)}>
        <Trash2 size={14} />
      </RowAction>
    );
  return (
    <Popover.Root
      open={editing}
      onOpenChange={(open) => {
        setEditing(open);
        setError("");
      }}
    >
      <Tooltip label="New folder">
        <Popover.Trigger asChild>
          <button type="button" aria-label="New folder" className={TOOL_BUTTON}>
            <FolderPlus size={16} />
          </button>
        </Popover.Trigger>
      </Tooltip>
      <Popover.Portal>
        <Popover.Content align="start" sideOffset={6} className="elevated z-[60] w-[240px] p-3">
          <form
            className="flex flex-col gap-2 text-body"
            onSubmit={(e) => {
              e.preventDefault();
              const result = changeFolder("create", String(new FormData(e.currentTarget).get("name")));
              if (result) setError(result);
              else {
                setEditing(false);
                setError("");
              }
            }}
          >
            <label className="flex flex-col gap-2 font-medium">
              New folder
              <input
                className="w-full rounded-inline border border-border p-1 font-normal"
                name="name"
                aria-label="Folder name"
                placeholder="Folder name"
                maxLength={80}
                required
              />
            </label>
            {error && (
              <span role="alert" className="text-danger">
                {error}
              </span>
            )}
            <div className="flex justify-end gap-3">
              <Popover.Close type="button" className="text-fg-muted">
                Cancel
              </Popover.Close>
              <button type="submit" className="font-medium text-accent">
                Create
              </button>
            </div>
          </form>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function LooseThreads({ divided, children }: { divided: boolean; children: React.ReactNode }) {
  return (
    <div
      data-project-id="unassigned"
      className={cx("min-h-8 data-[drop-into]:bg-accent/10", divided && "border-t border-border pt-2")}
    >
      {children}
    </div>
  );
}
