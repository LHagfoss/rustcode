// The Changes panel, after ChangesPanel.swift: the thread's working tree
// against HEAD, from git in the Tauri shell. Each file keeps its header in
// place while its diff scrolls under it, and can be folded away; the panel
// draws a unified diff. Review offers side by side.
// Reloads when a turn ends.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Json } from "../acp/jsonrpc";
import { resolveRef } from "../lib/fileRefs";
import { latest } from "../lib/latest";
import { type GitChanges, openInEditor } from "../lib/native";
import { hasShell } from "../lib/shell";
import { parsePatch } from "../state/diff";
import {
  GitMethod,
  gitErrorOf,
  parseGitState,
  partitionByStaging,
  type StageKind,
  stageKindOf,
} from "../state/gitActions";
import { changesOn } from "../state/machineChanges";
import { createPanelMemory, usePanelMemory } from "../state/panelMemory";
import { usePref } from "../state/sidebarPrefs";
import { errorText, request, setView, toast, useApp } from "../state/store";
import { isRunning } from "../state/thread";
import { splitThreadKey } from "../state/threadKeys";
import { CopyButton } from "./CopyButton";
import { Patch } from "./DiffView";
import { GitActionsButton, useGitState } from "./GitActions";
import { ChevronRight, CircleCheck, Code, Minus, Plus, RefreshCw } from "./icons";
import { Maximize2, Minimize2, TextWrap } from "./iconsExtra";
import { ClusterButton, cx, Spinner, Tooltip } from "./primitives";
import { QuoteSelection } from "./QuoteSelection";
import { DiffCount } from "./Rows";

const STATUS_TINT: Record<string, string> = {
  A: "text-success bg-success/15",
  U: "text-success bg-success/15",
  D: "text-danger bg-danger/15",
  R: "text-accent bg-accent/15",
  C: "text-accent bg-accent/15",
  M: "text-warning bg-warning/15",
};

/** The letter a file's change is marked with, in the colour it means. */
export function StatusMark({ status, size = 4 }: { status: string; size?: 4 | 5 }) {
  return (
    <span
      aria-hidden
      className={cx(
        "flex shrink-0 items-center justify-center rounded-xs font-bold font-mono text-[9px]",
        size === 5 ? "size-5" : "size-4",
        STATUS_TINT[status] ?? "bg-fill text-fg-muted",
      )}
    >
      {status.slice(0, 1)}
    </span>
  );
}

/** Splits `git diff` output into per-file chunks keyed by the new path. */
export function splitUnifiedDiff(diff: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  let current: string[] | null = null;
  for (const line of diff.split("\n")) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (header) {
      current = [];
      out[header[2]!] = current;
      continue;
    }
    if (!current || line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ")) continue;
    current.push(line);
  }
  return out;
}

/** What the panel may draw for `cwd`: the read made for that folder, never the last thread's. */
export function changesForFolder<T extends { folder: string }>(
  shown: T | null,
  cwd: string | undefined,
): T | null {
  return shown && shown.folder === cwd ? shown : null;
}

/**
 * Why the body has no changes to draw yet: a read is in flight, or the thread's
 * turn is, and changes are read when it ends.
 */
export function bodyWithoutChanges(o: { loading: boolean; running: boolean }): "loading" | "waiting" | null {
  if (o.loading) return "loading";
  return o.running ? "waiting" : null;
}

/** One file's section: its header stays put, its diff folds away under it. */
function FileSection({
  file,
  chunk,
  editorRoot,
  wrap,
  collapsed,
  onToggle,
  stageKind,
  stagingBusy,
  onStage,
  onUnstage,
}: {
  file: GitChanges["files"][number];
  chunk: string[] | undefined;
  editorRoot?: string;
  wrap: boolean;
  collapsed: boolean;
  onToggle: () => void;
  stageKind?: StageKind;
  stagingBusy?: boolean;
  onStage?: (path: string) => void;
  onUnstage?: (path: string) => void;
}) {
  const lines = useMemo(() => (!collapsed && chunk ? parsePatch(chunk) : []), [chunk, collapsed]);
  const slash = file.path.lastIndexOf("/");
  const canStage = !!onStage && (stageKind === "unstaged" || stageKind === "partial");
  const canUnstage = !!onUnstage && (stageKind === "staged" || stageKind === "partial");
  return (
    <section className="mb-1.5">
      <div className="group/file sticky top-0 z-10 flex min-h-9 items-center gap-2 rounded-md bg-main px-2">
        <Tooltip label={file.path}>
          <button
            type="button"
            aria-expanded={!collapsed}
            onClick={onToggle}
            aria-label={file.path}
            className="flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md py-1.5 text-left hover:bg-fill-subtle"
          >
            <ChevronRight
              size={12}
              strokeWidth={2.5}
              className={cx(
                "shrink-0 text-fg-faint transition-transform duration-150",
                !collapsed && "rotate-90",
              )}
            />
            <StatusMark status={file.status} />
            <span className="flex min-w-0 flex-1 items-baseline gap-2">
              <span className="min-w-0 truncate text-callout">{file.path.slice(slash + 1)}</span>
              {slash >= 0 && (
                <span className="min-w-0 flex-1 truncate text-caption text-fg-muted">
                  {file.path.slice(0, slash)}
                </span>
              )}
            </span>
            {stageKind === "partial" && (
              <span className="shrink-0 rounded-sm bg-warning/15 px-1.5 py-0.5 text-caption text-warning">
                partial
              </span>
            )}
            {file.binary ? (
              <span className="text-caption text-fg-faint">binary</span>
            ) : (
              <DiffCount added={file.added} removed={file.removed} />
            )}
          </button>
        </Tooltip>
        <div className="flex shrink-0 items-center opacity-0 transition-opacity duration-150 group-focus-within/file:opacity-100 group-hover/file:opacity-100 pointer-coarse:opacity-100">
          {editorRoot && file.status !== "D" && (
            <ClusterButton
              label="Open in editor"
              tooltip="Open in editor"
              onClick={() =>
                void openInEditor(resolveRef({ path: file.path }, editorRoot)).catch((e) =>
                  toast(String(e), "error"),
                )
              }
            >
              <Code size={14} />
            </ClusterButton>
          )}
          <CopyButton text={file.path} label="Copy file path" iconOnly />
        </div>
        {(canStage || canUnstage) && (
          <div className="ml-2 flex shrink-0 items-center gap-1 border-border border-l pl-2">
            {canStage && (
              <Tooltip label={stageKind === "partial" ? "Stage remaining changes" : "Stage file"}>
                <button
                  type="button"
                  aria-label={`Stage ${file.path}`}
                  disabled={stagingBusy}
                  onClick={() => onStage(file.path)}
                  className="flex size-6 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-fill-strong hover:text-fg disabled:opacity-40"
                >
                  <Plus size={12} />
                </button>
              </Tooltip>
            )}
            {canUnstage && (
              <Tooltip label="Unstage file">
                <button
                  type="button"
                  aria-label={`Unstage ${file.path}`}
                  disabled={stagingBusy}
                  onClick={() => onUnstage(file.path)}
                  className="flex size-6 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-fill-strong hover:text-fg disabled:opacity-40"
                >
                  <Minus size={12} />
                </button>
              </Tooltip>
            )}
          </div>
        )}
      </div>
      {!collapsed &&
        (lines.length ? (
          <div className="mt-1 mb-3">
            <Patch lines={lines} path={file.path} wrap={wrap} />
          </div>
        ) : (
          <p className="mb-2 px-2 py-1 text-caption text-fg-faint">
            {file.binary ? "A binary file: no lines to show." : "No text diff to show."}
          </p>
        ))}
    </section>
  );
}

const emptyExpanded: ReadonlySet<string> = new Set();
const expandedFiles = createPanelMemory<ReadonlySet<string>>();

export const changesReviewFile = createPanelMemory<string | null>();

export function ChangesPanel({ onReview }: { onReview?: (threadId: string) => void } = {}) {
  const cwd = useApp((s) => (s.selectedId ? s.threads[s.selectedId]?.cwd : undefined) ?? s.projectCwd);
  const running = useApp((s) => (s.selectedId ? isRunning(s.threads[s.selectedId]) : false));
  const thread = useApp((s) => (s.selectedId ? s.threads[s.selectedId] : undefined));
  // Git runs in this computer's folder: a thread on a paired machine gets no git button.
  const host = useApp((s) => (s.selectedId ? splitThreadKey(s.selectedId).host : ""));
  const local = !host;
  const [, setReviewFile] = usePanelMemory(changesReviewFile, thread?.id ?? "", null);
  const place = cwd ? `${host}\u0000${cwd}` : undefined;
  const [gitRead, refreshGit, applyGitState] = useGitState(local ? cwd : undefined, running);
  const [stagingBusy, setStagingBusy] = useState(false);
  const [wrap, setWrap] = usePref("rustcode.changes.wrap", true);
  const [expanded, setExpanded] = usePanelMemory(expandedFiles, place ?? "", emptyExpanded);
  // What was read, and for which folder: an answer for another thread's folder
  // is not drawn with this thread's name, even for the frame before it is
  // dropped.
  const [shown, setShown] = useState<{ folder: string; changes: GitChanges; at: number } | null>(null);
  const [failure, setFailure] = useState<{ folder: string; text: string } | null>(null);
  const [loading, setLoading] = useState(false);
  // Each read takes a ticket; only the newest one may set what the panel shows
  // (`lib/latest.ts`), so a slow answer for the last folder cannot land on this one.
  const asks = useRef(latest());
  const folder = useRef(place);
  const here = changesForFolder(shown, place);
  const data = here?.changes ?? null;
  const error = place && failure?.folder === place ? failure.text : null;
  const loadedAt = here?.at;
  const body = bodyWithoutChanges({ loading, running });
  // Split is measured on this pane's own column, not the window: a wide window
  // with a narrow panel still has no room for two columns.
  const bodyRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    if (!cwd || !place) return;
    const ticket = asks.current.take();
    setLoading(true);
    try {
      const result = await changesOn(host, cwd);
      if (!asks.current.current(ticket)) return;
      if (!result)
        setFailure({ folder: place, text: "Changes need the desktop app: git runs in its native shell." });
      else {
        setShown({ folder: place, changes: result, at: Date.now() });
        setFailure(null);
      }
    } catch (e) {
      if (!asks.current.current(ticket)) return;
      setFailure({ folder: place, text: errorText(e) });
    } finally {
      if (asks.current.current(ticket)) setLoading(false);
    }
  }, [host, cwd, place]);

  const runStage = useCallback(
    async (action: "stage" | "unstage", files: string[]) => {
      if (!cwd) return;
      setStagingBusy(true);
      try {
        const answer = (await request(GitMethod.run, { path: cwd, action, files }, 60_000)) as {
          state?: Json;
        };
        const nextState = parseGitState(answer?.state);
        if (nextState) applyGitState(nextState);
        else await refreshGit();
      } catch (e) {
        toast(gitErrorOf(e).message, "error");
      } finally {
        setStagingBusy(false);
      }
    },
    [applyGitState, cwd, refreshGit],
  );

  // Another thread's folder drops what is in flight for the last one, and its
  // spinner with it; what it showed stays keyed to its own folder above.
  useEffect(() => {
    if (folder.current === place) return;
    folder.current = place;
    asks.current.drop();
    setLoading(false);
  }, [place]);

  // Reload on open, on a folder change, and when a turn ends.
  // Runs again when `running` flips, so a finished turn reloads.
  useEffect(() => {
    if (!running) void load();
  }, [load, running]);

  const chunks = useMemo(() => splitUnifiedDiff(data?.diff ?? ""), [data]);
  const totals = useMemo(
    () =>
      (data?.files ?? []).reduce((t, f) => ({ added: t.added + f.added, removed: t.removed + f.removed }), {
        added: 0,
        removed: 0,
      }),
    [data],
  );
  const gitState = gitRead.state;
  const gitFilesByPath = useMemo(() => new Map((gitState?.files ?? []).map((f) => [f.path, f])), [gitState]);
  const canStage = local && !!gitState && !gitRead.error;
  const groups = useMemo(
    () => partitionByStaging(data?.files ?? [], canStage ? gitState?.files : undefined),
    [canStage, data, gitState],
  );
  const stagedCount = groups.staged.length;

  const readAt = loadedAt
    ? new Date(loadedAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : undefined;

  const handleStage = useCallback((path: string) => void runStage("stage", [path]), [runStage]);
  const handleUnstage = useCallback((path: string) => void runStage("unstage", [path]), [runStage]);
  const toggleFile = useCallback(
    (key: string, path: string) => {
      if (onReview && !expanded.has(key)) setReviewFile(path);
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    },
    [expanded, onReview, setExpanded, setReviewFile],
  );
  const allFileKeys = useMemo(
    () => [
      ...(canStage ? groups.staged.map((f) => `staged:${f.path}`) : []),
      ...groups.unstaged.map((f) => `unstaged:${f.path}`),
    ],
    [canStage, groups],
  );
  const allExpanded = allFileKeys.length > 0 && allFileKeys.every((key) => expanded.has(key));
  const toggleAllFiles = useCallback(() => {
    setExpanded(allExpanded ? new Set() : new Set(allFileKeys));
  }, [allExpanded, allFileKeys, setExpanded]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* One bar: what changed, Review, git's actions
          (commit, push, open a pull request) and a reload. The panel's tab already says "Changes",
          and the branch is on the Details card. */}
      <div className="flex min-h-12 flex-wrap shrink-0 items-center gap-2 px-4 text-callout tabular">
        {data && !error ? (
          <>
            <span className="font-semibold">
              {data.files.length} file{data.files.length === 1 ? "" : "s"}
            </span>
            {stagedCount > 0 && (
              <span className="rounded-sm bg-success/15 px-1.5 py-0.5 text-caption text-success">
                {stagedCount} staged
              </span>
            )}
            <span className="text-success">+{totals.added}</span>
            <span className="text-danger">−{totals.removed}</span>
          </>
        ) : null}
        <span className="flex-1" />
        {thread && (
          <button
            type="button"
            className="min-h-7 rounded-full px-2 hover:bg-fill"
            onClick={() => {
              if (onReview) onReview(thread.id);
              else setView({ kind: "review", threadId: thread.id });
            }}
          >
            Review
          </button>
        )}
        {local && thread && (
          <GitActionsButton
            thread={thread}
            gitRead={gitRead}
            onRefresh={refreshGit}
            onMutated={() => void load()}
          />
        )}
        {allFileKeys.length > 0 && (
          <ClusterButton
            label="Wrap long lines"
            tooltip={wrap ? "Disable line wrap" : "Wrap lines"}
            on={wrap}
            onClick={() => setWrap(!wrap)}
          >
            <TextWrap size={14} />
          </ClusterButton>
        )}
        {allFileKeys.length > 0 && (
          <ClusterButton
            label={allExpanded ? "Collapse all files" : "Expand all files"}
            tooltip={allExpanded ? "Collapse all files" : "Expand all files"}
            onClick={toggleAllFiles}
          >
            {allExpanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </ClusterButton>
        )}
        <ClusterButton
          label="Reload"
          tooltip={readAt ? `Reload (read at ${readAt})` : "Reload"}
          onClick={() => {
            void load();
            if (local) void refreshGit();
          }}
        >
          {loading ? <Spinner size={12} /> : <RefreshCw size={13} />}
        </ClusterButton>
      </div>
      <div ref={bodyRef} className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
        {error && <p className="text-callout text-fg-muted">{error}</p>}
        {!error && data && (
          <>
            {!data.files.length && (
              <div className="flex flex-col items-center gap-2 py-10 text-callout text-fg-muted">
                <CircleCheck size={18} />
                No uncommitted changes
              </div>
            )}
            {canStage && groups.staged.length > 0 && (
              <>
                <div className="mt-2 mb-1.5 flex items-center justify-between px-2 py-1 text-caption text-fg-muted">
                  <span className="flex items-center gap-1.5 font-medium">
                    <span className="size-1.5 rounded-full bg-success" aria-hidden />
                    Staged ({groups.staged.length})
                  </span>
                  <div className="flex items-center gap-1">
                    {groups.unstaged.length === 0 && groups.hasPartial && (
                      <button
                        type="button"
                        disabled={stagingBusy}
                        onClick={() => void runStage("stage", [])}
                        className="min-h-6 rounded-full px-2 py-0.5 text-caption text-fg-muted hover:bg-fill-subtle hover:text-fg disabled:opacity-40"
                      >
                        Stage all
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={stagingBusy}
                      onClick={() => void runStage("unstage", [])}
                      className="min-h-6 rounded-full px-2 py-0.5 text-caption text-fg-muted hover:bg-fill-subtle hover:text-fg disabled:opacity-40"
                    >
                      Unstage all
                    </button>
                  </div>
                </div>
                {groups.staged.map((file) => {
                  const key = `staged:${file.path}`;
                  return (
                    <FileSection
                      key={`${place}:${key}`}
                      file={file}
                      chunk={chunks[file.path]}
                      editorRoot={local && hasShell() ? cwd : undefined}
                      wrap={wrap}
                      collapsed={!expanded.has(key)}
                      onToggle={() => toggleFile(key, file.path)}
                      stageKind={stageKindOf(gitFilesByPath.get(file.path))}
                      stagingBusy={stagingBusy}
                      onStage={handleStage}
                      onUnstage={handleUnstage}
                    />
                  );
                })}
              </>
            )}
            {groups.unstaged.length > 0 && (
              <>
                {canStage && (
                  <div className="mt-2 mb-1.5 flex items-center justify-between px-2 py-1 text-caption text-fg-muted">
                    <span className="flex items-center gap-1.5 font-medium">
                      <span className="size-1.5 rounded-full bg-fg-faint" aria-hidden />
                      {groups.staged.length > 0 ? "Unstaged" : "Changes"} ({groups.unstaged.length})
                    </span>
                    <button
                      type="button"
                      disabled={stagingBusy}
                      onClick={() => void runStage("stage", [])}
                      className="min-h-6 rounded-full px-2 py-0.5 text-caption text-fg-muted hover:bg-fill-subtle hover:text-fg disabled:opacity-40"
                    >
                      Stage all
                    </button>
                  </div>
                )}
                {groups.unstaged.map((file) => {
                  const key = `unstaged:${file.path}`;
                  return (
                    <FileSection
                      key={`${place}:${key}`}
                      file={file}
                      chunk={chunks[file.path]}
                      editorRoot={local && hasShell() ? cwd : undefined}
                      wrap={wrap}
                      collapsed={!expanded.has(key)}
                      onToggle={() => toggleFile(key, file.path)}
                      stageKind={canStage ? "unstaged" : undefined}
                      stagingBusy={stagingBusy}
                      onStage={canStage ? handleStage : undefined}
                      onUnstage={canStage ? handleUnstage : undefined}
                    />
                  );
                })}
              </>
            )}
          </>
        )}
        {!error && !data && body === "loading" && (
          <div className="flex items-center gap-2 text-callout text-fg-muted">
            <Spinner /> Reading changes…
          </div>
        )}
        {!error && !data && body === "waiting" && (
          <p className="text-callout text-fg-muted">
            Waiting for this turn to end before reading the changes.
          </p>
        )}
      </div>
      <QuoteSelection container={bodyRef} />
    </div>
  );
}
