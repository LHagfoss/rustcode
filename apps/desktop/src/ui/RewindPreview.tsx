import type { PatchFile } from "../acp/v2";
import { parsePatch } from "../state/diff";
import { Patch } from "./DiffView";
import { DiffCount } from "./Rows";

export function rewindPreview(files: PatchFile[]) {
  return (
    <div className="mt-3 max-h-[42vh] overflow-auto text-callout">
      <p className="mb-1 font-medium">{files.length ? "Files after rewind" : "No files will change."}</p>
      {files.map((file) => (
        <details key={file.path} className="border-border border-t py-2">
          <summary className="cursor-pointer">
            <span className={file.status === "deleted" ? "text-danger" : "text-fg-muted"}>
              {file.status === "deleted" ? "Delete" : file.status === "added" ? "Restore" : "Modify"}
            </span>{" "}
            <span className="break-all font-mono text-caption">{file.path}</span>{" "}
            <DiffCount added={file.insertions} removed={file.deletions} />
          </summary>
          {file.patch ? (
            <Patch lines={parsePatch(file.patch)} path={file.path} />
          ) : (
            <p>No patch available.</p>
          )}
          {file.truncated && <p>Patch truncated.</p>}
        </details>
      ))}
    </div>
  );
}
