import { useEffect, useMemo, useRef, useState } from "react";
import { displayPath, projectName } from "../acp/types";
import { registeredProjects } from "../state/projectBook";
import { projectsOn } from "../state/projects";
import { dockDetails, openSettings, showPanel, startNewThread, useApp } from "../state/store";
import { splitThreadKey } from "../state/threadKeys";
import { startNewThreadFromContext } from "../state/threadOpen";
import { dismissLauncher } from "../state/threadTabs";
import { CircleDot, GitPullRequest, Globe, Info, Plus, Search, Settings, Smartphone } from "./icons";
import { GitCompareArrows } from "./iconsExtra";
import { HEADER_HEIGHT } from "./MainHeader";
import { ProjectMark } from "./ProjectMark";

const actions = [
  ["changes", "Changes", GitCompareArrows],
  ["preview", "Browser", Globe],
  ["details", "Thread info", Info],
  ["pulls", "Pull requests", GitPullRequest],
  ["issues", "Issues", CircleDot],
  ["simulator", "Simulator", Smartphone],
] as const;

export default function NewTabLauncher() {
  const selected = useApp((s) => s.selectedId);
  const sessions = useApp((s) => s.sessions);
  const host = useApp((s) => (selected ? splitThreadKey(selected).host : s.newThreadHost));
  const pulls = useApp((s) => s.agent?.pullRequests);
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const projects = useMemo(() => {
    const list = projectsOn(sessions, host);
    if (!host)
      for (const { path } of registeredProjects())
        if (!list.some((p) => p.path === path)) list.push({ path, name: projectName(path) });
    return list;
  }, [sessions, host]);
  useEffect(() => {
    input.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !useApp.getState().settings &&
        !useApp.getState().switcherOpen
      ) {
        e.preventDefault();
        dismissLauncher();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const matches = (s: string) => s.toLowerCase().includes(query.trim().toLowerCase());
  const tools = actions.filter(
    ([kind, label]) => matches(label) && (pulls || !(kind === "issues" || kind === "pulls")),
  );
  const rows = projects.filter((p) => matches(p.path)).slice(0, query ? 50 : 5);
  return (
    <section
      aria-label="New tab"
      className="rc-launcher absolute inset-x-0 bottom-0 z-10 flex overflow-auto bg-main px-5 py-8"
      style={{ top: HEADER_HEIGHT }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          dismissLauncher();
          return;
        }
        const items = [...e.currentTarget.querySelectorAll<HTMLElement>("input,button")];
        const i = items.indexOf(e.target as HTMLElement);
        if (e.key === "Enter" && i === 0) {
          e.preventDefault();
          items[1]?.click();
        }
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
        }
      }}
    >
      <div className="m-auto flex w-full max-w-[440px] flex-col gap-0.5">
        <label className="mb-3 flex items-center gap-2 rounded-sm bg-fill-subtle px-3 py-2 text-fg-muted">
          <Search size={16} />
          <input
            ref={input}
            aria-label="Search projects and tools"
            placeholder="Search projects and tools"
            className="min-w-0 flex-1 bg-transparent text-body text-fg outline-none"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        {!!rows.length && <h2>Start a thread in</h2>}
        {rows.map((p) => (
          <button
            type="button"
            key={p.path}
            onClick={() => {
              dismissLauncher();
              startNewThread(p.path, host);
            }}
          >
            <ProjectMark name={p.name} />
            <span className="truncate">{p.name}</span>
            <span className="ml-auto truncate text-sub text-fg-muted">{displayPath(p.path)}</span>
          </button>
        ))}
        {matches("Start new thread") && (
          <button
            type="button"
            onClick={() => {
              dismissLauncher();
              startNewThreadFromContext();
            }}
          >
            <Plus size={16} />
            Start new thread
          </button>
        )}
        {selected && tools.length > 0 && (
          <>
            <h2 className="truncate">
              Open for {sessions.find((s) => s.id === selected)?.title || "this thread"}
            </h2>
            <div className="grid grid-cols-2 gap-1">
              {tools.map(([kind, label, Icon]) => (
                <button
                  type="button"
                  key={kind}
                  onClick={() => {
                    dismissLauncher();
                    if (kind === "details") dockDetails();
                    else showPanel(kind);
                  }}
                >
                  <Icon size={16} />
                  {label}
                </button>
              ))}
            </div>
          </>
        )}
        {matches("Settings") && (
          <button
            type="button"
            className="mt-3"
            onClick={() => {
              dismissLauncher();
              openSettings("general");
            }}
          >
            <Settings size={16} />
            Settings
          </button>
        )}
        {!rows.length &&
          !matches("Settings") &&
          !matches("Start new thread") &&
          (!selected || !tools.length) && (
            <span role="status" className="text-center text-callout text-fg-muted">
              No matches
            </span>
          )}
      </div>
    </section>
  );
}
