import { useState } from "react";
import { parseWorktreeList, V2Method, type Worktree } from "../../acp/v2";
import { requestOn } from "../../state/hostMachines";
import { ChevronDown, ChevronRight } from "../icons";

export function WorktreeReview({ host, repo, cwd }: { host: string; repo: string; cwd: string }) {
  const [rows, setRows] = useState<Worktree[]>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const open = rows !== undefined;
  async function toggle() {
    if (open) {
      setRows(undefined);
      return;
    }
    setPending(true);
    setFailed(false);
    try {
      const result = await requestOn(host, V2Method.worktreeList, { repo }, 30000);
      setRows(parseWorktreeList(result));
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }
  const Arrow = open ? ChevronDown : ChevronRight;
  return (
    <div className="mx-3 text-callout">
      <button
        type="button"
        className="flex w-full items-center gap-1 rounded-md px-2 py-1.5 text-fg-muted hover:bg-fill hover:text-fg"
        aria-expanded={open}
        disabled={pending}
        onClick={toggle}
      >
        <Arrow size={14} />
        {pending ? "Checking worktrees…" : "Project worktrees"}
      </button>
      {failed && <p className="px-2 text-fg-muted">Couldn’t read this machine’s worktrees. Try again.</p>}
      {rows && (
        <div className="rounded-lg bg-fill-subtle px-3 py-2">
          {rows.map((row) => (
            <div key={row.path} className="py-1">
              <div className="break-all font-mono text-caption">{row.branch || row.path}</div>
              <div className="text-fg-muted">
                {[
                  row.path === cwd && "This thread",
                  row.retention,
                  row.dirty && row.retention !== "local changes" && "local changes",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
              {row.overlap && row.overlap.length > 0 && (
                <div className="break-all text-caption">
                  Also changed elsewhere · {row.overlap.join(", ")}
                </div>
              )}
            </div>
          ))}
          <p className="text-caption text-fg-muted">
            {rows.length
              ? "Shared files are a snapshot. Cleanup checks again before removing anything."
              : "No managed worktrees found."}
          </p>
        </div>
      )}
    </div>
  );
}
