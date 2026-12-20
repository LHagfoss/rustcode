import { create } from "zustand";
import { dockDetails, isDockedPanel, selectThread, setView, useApp } from "./store";

export const useTabs = create<{ open: string[]; closed: string[]; launcher: boolean; split: number }>(() => ({
  open: [],
  closed: [],
  launcher: false,
  split: 0,
}));

export function installThreadTabs() {
  function sync() {
    const { sessions, selectedId: selected, sessionsCapped, threads } = useApp.getState();
    const { open, closed } = useTabs.getState();
    const known = new Set(sessions.map((s) => s.id));
    const valid = (id: string) => sessionsCapped || known.has(id) || !!threads[id] || id === selected;
    const next = open.filter(valid);
    if (selected && !next.includes(selected)) next.push(selected);
    const recent = closed.filter((id) => valid(id) && id !== selected);
    if (
      next.length !== open.length ||
      recent.length !== closed.length ||
      next.some((id, i) => id !== open[i])
    )
      useTabs.setState({ open: next, closed: recent });
  }
  sync();
  return useApp.subscribe((state, prev) => {
    if (state.selectedId !== prev.selectedId || state.view !== prev.view) dismissLauncher();
    if (
      state.selectedId !== prev.selectedId ||
      state.sessions !== prev.sessions ||
      state.sessionsCapped !== prev.sessionsCapped
    )
      sync();
  });
}

export function restoreTab() {
  const id = useTabs.getState().closed[0];
  if (id) selectThread(id);
}

export function closeTab(id: string) {
  const { open, closed } = useTabs.getState();
  const selected = useApp.getState().selectedId;
  if (!open.includes(id)) return;
  const rest = open.filter((tab) => tab !== id);
  useTabs.setState({ open: rest, closed: [id, ...closed].slice(0, 20) });
  if (selected === id) selectThread(rest[Math.max(0, open.indexOf(id) - 1)] ?? null);
}
export function moveTab(id: string, target: string) {
  const { open } = useTabs.getState();
  const from = open.indexOf(id),
    to = open.indexOf(target);
  if (from < 0 || to < 0 || from === to) return;
  const next = open.slice();
  next.splice(from, 1);
  next.splice(to, 0, id);
  useTabs.setState({ open: next });
}

export function dismissLauncher() {
  if (useTabs.getState().launcher) useTabs.setState({ launcher: false });
}
export function launchTab() {
  setView({ kind: "chat" });
  useTabs.setState({ launcher: true });
}
export function splitPane() {
  dismissLauncher();
  const s = useApp.getState();
  if (s.view.kind !== "chat") setView({ kind: "chat" });
  if (!isDockedPanel(s.panel, s.detailsDocked, false)) dockDetails();
  else useTabs.setState((t) => ({ split: t.split + 1 }));
}
