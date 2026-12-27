import type { PatchFile } from "../acp/v2";
import { parsePatch } from "../state/diff";
import { Patch } from "./DiffView";
import { ChevronDown } from "./icons";
import { DiffCount } from "./Rows";

export function rewindPreview(files: PatchFile[] | undefined) {
  if (!files)
    return <p className="mt-3 text-callout text-warning">This server cannot preview file changes.</p>;
  return (
    <div className="mt-3 max-h-[42vh] overflow-auto text-callout">
      <p className="mb-1 font-medium">{files.length ? "File changes" : "No files will change."}</p>
      {files.map((file) => (
        <details key={file.path} className="group border-border border-t py-1">
          <summary className="flex min-h-8 cursor-pointer list-none items-center gap-2 rounded-md px-1 py-1 hover:bg-fill [&::-webkit-details-marker]:hidden">
            <ChevronDown
              aria-hidden="true"
              size={14}
              className="shrink-0 -rotate-90 text-fg-muted motion-safe:transition-transform group-open:rotate-0"
            />
            <span
              className={`w-14 shrink-0 ${file.status === "deleted" ? "text-danger" : file.status === "added" ? "text-success" : "text-fg-muted"}`}
            >
              {file.status === "deleted" ? "Delete" : file.status === "added" ? "Restore" : "Modify"}
            </span>
            <span className="min-w-0 flex-1 break-all font-mono text-caption">{file.path}</span>
            <DiffCount added={file.insertions} removed={file.deletions} />
          </summary>
          {file.patch ? (
            <div className="mt-1.5 mb-1">
              <Patch lines={parsePatch(file.patch)} path={file.path} />
            </div>
          ) : (
            <p className="my-1 text-caption text-fg-muted">No patch available.</p>
          )}
          {file.truncated && <p className="my-1 text-caption text-warning">Patch truncated.</p>}
        </details>
      ))}
    </div>
  );
}
