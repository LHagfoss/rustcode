import type { PanelKind } from "./PanelTabs";

export type Pane = { tabs: PanelKind[]; active: PanelKind };

export function openSurface(panes: Pane[], kind: PanelKind, index = 0): Pane[] {
  const found = panes.findIndex((p) => p.tabs.includes(kind));
  if (found !== -1) return panes.map((p, i) => (i === found ? { ...p, active: kind } : p));
  if (index >= panes.length) return [...panes, { tabs: [kind], active: kind }];
  return panes.map((p, i) => (i === index ? { tabs: [...p.tabs, kind], active: kind } : p));
}

export function closeSurface(panes: Pane[], kind: PanelKind): Pane[] {
  return panes.flatMap((p) => {
    const index = p.tabs.indexOf(kind);
    if (index < 0) return [p];
    const tabs = p.tabs.filter((t) => t !== kind);
    if (!tabs.length) return [];
    return [{ tabs, active: p.active === kind ? tabs[Math.min(index, tabs.length - 1)]! : p.active }];
  });
}

export function moveSurface(panes: Pane[], kind: PanelKind, target: PanelKind): Pane[] {
  if (kind === target) return panes;
  const next = closeSurface(panes, kind);
  if (!next.some((p) => p.tabs.includes(target))) return panes;
  return next.map((p) => {
    const i = p.tabs.indexOf(target);
    if (i < 0) return p;
    const tabs = p.tabs.slice();
    const old = panes.find((row) => row.tabs.includes(kind))?.tabs;
    const after = old?.includes(target) && old.indexOf(kind) < old.indexOf(target);
    tabs.splice(i + (after ? 1 : 0), 0, kind);
    return { tabs, active: kind };
  });
}
