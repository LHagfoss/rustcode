import { useState } from "react";
import { changeFolder } from "../state/threadFolders";
import { Plus, Trash2 } from "./icons";
import { RowAction } from "./ProjectHeader";
export function FolderControls({ label }: { label?: string }) {
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");
  if (label)
    return editing ? (
      <div className="p-2 text-body text-fg">
        Delete {label}? Threads return to Unassigned.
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
  return editing ? (
    <form
      className="p-2 text-body"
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
      <input
        ref={(node) => {
          node?.focus();
        }}
        className="w-full rounded-inline border border-border p-1"
        name="name"
        aria-label="Folder name"
        placeholder="Folder name"
        maxLength={80}
        onKeyDown={(e) => {
          if (e.key === "Escape") setEditing(false);
        }}
      />
      {error}
      <div className="flex gap-3">
        <button type="submit">Create</button>
        <button type="button" onClick={() => setEditing(false)}>
          Cancel
        </button>
      </div>
    </form>
  ) : (
    <button
      type="button"
      className="flex items-center gap-2 p-2 text-body text-fg-muted hover:text-fg"
      onClick={() => setEditing(true)}
    >
      <Plus size={14} />
      New folder
    </button>
  );
}
