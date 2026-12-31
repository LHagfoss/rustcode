import { projectName, type SessionSummary } from "../acp/types";
import { matchProject, projectAt, projectsOn, remoteRepository } from "./projects";
import { folderKeyOf } from "./sidebarHidden";
import { isShownHere, type Visibility } from "./threadVisibility";

export function includeSelection(visible: ReadonlySet<string>, selected: string | null): ReadonlySet<string> {
  return selected === null || visible.has(selected) ? visible : new Set(visible).add(selected);
}

export function sidebarScope(
  sessions: SessionSummary[],
  visible: ReadonlySet<string>,
  project: string | null,
  visibility: Visibility,
  hosts: string[],
) {
  const all = { ...visibility, hiddenMachines: [] };
  const excluded = new Set<string>();
  const paths = new Map<string, string>();
  if (project) {
    paths.set("", project);
    const current = projectAt(sessions, project) ?? { path: project, name: projectName(project) };
    const remote = remoteRepository(current.remote);
    for (const host of hosts) {
      const candidates = projectsOn(sessions, host).filter(
        (p) => !remote || !remoteRepository(p.remote) || remoteRepository(p.remote) === remote,
      );
      const match = matchProject(current, candidates);
      if (match) paths.set(host, match.path);
    }
  }
  let otherProjects = false;
  const filtered = sessions.filter((row) => {
    const listed = visible.has(row.id);
    if (!listed && (!row.host || !isShownHere(row, all, folderKeyOf))) return false;
    const path = paths.get(row.host ?? "");
    if (project && (!path || (row.cwd !== path && (row.worktree?.repo || row.repo) !== path))) {
      otherProjects = true;
      return false;
    }
    if (!listed && row.host) excluded.add(row.host);
    return listed;
  });
  return { filtered, excluded, otherProjects };
}
