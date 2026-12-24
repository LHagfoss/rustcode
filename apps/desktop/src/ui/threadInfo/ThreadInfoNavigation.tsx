import { createContext, type ReactNode, useContext, useState } from "react";
import type { AppState } from "../../state/appState";
import { useApp } from "../../state/store";
import { infoCollapsed, isDockedPanel } from "../../state/viewActions";
import { useCardOverHeader } from "../PanelToggle";
import type { SubScreen } from "./subScreens";

type Target = { id: string; screen: SubScreen } | null;
const Navigation = createContext<[Target, (target: Target) => void]>([null, () => undefined]);

export function activeScreen(
  target: Target,
  state: Pick<AppState, "selectedId" | "panel" | "detailsDocked" | "infoFits" | "infoOverlay">,
  sheet: boolean,
): Target {
  return target &&
    target.id === state.selectedId &&
    state.panel === "details" &&
    isDockedPanel(state.panel, state.detailsDocked, sheet) &&
    !infoCollapsed(state, sheet)
    ? target
    : null;
}

export function ThreadInfoNavigation({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<Target>(null);
  const wide = useCardOverHeader();
  const active = useApp((s) => activeScreen(target, s, !wide));
  if (active !== target) setTarget(active);
  return <Navigation.Provider value={[active, setTarget]}>{children}</Navigation.Provider>;
}

export function useInfoNavigation() {
  return useContext(Navigation);
}
