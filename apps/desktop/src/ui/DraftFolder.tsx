import { useApp } from "../state/store";
import { automaticFolder, useFolders, useInlineGroups } from "../state/threadFolders";
import { Select } from "./Select";

export default function DraftFolder() {
  const inline = useInlineGroups();
  const folders = useFolders().filter((f) => f.key !== "unassigned");
  const key = useApp((s) => s.newThreadFolderKey);
  const match = useApp((s) => automaticFolder(folders, s)?.label);
  const current = folders.find((f) => f.key === key);
  return (
    <div
      data-menu-static
      className="flex items-center justify-between gap-2 px-3 py-1 text-callout text-fg-muted"
    >
      <span className="shrink-0">{inline ? "Thread group" : "Sidebar folder"}</span>
      <Select
        label={inline ? "Thread group" : "Sidebar folder"}
        size="sm"
        value={current?.key ?? (inline ? "unassigned" : key === "unassigned" ? key : "")}
        options={[
          ...(inline
            ? []
            : [
                {
                  value: "",
                  label: "Automatic",
                  detail: match,
                  triggerLabel: match ? `Auto · ${match}` : undefined,
                },
              ]),
          { value: "unassigned", label: inline ? "No group" : "Keep loose" },
          ...folders.map((f) => ({
            value: f.key,
            label: f.label,
            detail: f.shelf ? "Reopens on send" : undefined,
          })),
        ]}
        onChange={(value) => {
          const folder = folders.find((f) => f.key === value);
          useApp.setState((s) => ({
            newThreadFolderKey: value || undefined,
            ...(!inline && !s.newThreadHost && folder?.defaultCwd ? { projectCwd: folder.defaultCwd } : {}),
          }));
        }}
      />
    </div>
  );
}
