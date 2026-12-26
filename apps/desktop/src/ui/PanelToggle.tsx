import { useSyncExternalStore } from "react";
import { toggleRightPanel, useApp, useShortcutHint } from "../state/store";
import { infoCollapsed, isDockedPanel, PANEL_SHEET_AT } from "../state/viewActions";
import { PanelRight } from "./icons";
import { Tooltip } from "./primitives";

/** What the toggle says, wherever it stands. */
export const PANEL_TOGGLE_LABEL = "Thread info";

function subscribe(onChange: () => void) {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

/**
 * Whether the open card starts at the window's top: a docked card does, on every platform, and a
 * sheet (a narrow window) does not. On Windows the window's own controls then stand over the
 * card's tab row, which leaves them their room (ui/RightPanel.tsx).
 */
export function useCardOverHeader(): boolean {
  return useSyncExternalStore(subscribe, () => window.innerWidth > PANEL_SHEET_AT);
}

export function PanelToggle({ dismiss = false }: { dismiss?: boolean }) {
  const wide = useCardOverHeader();
  const open = useApp((s) => !infoCollapsed(s, !wide) && isDockedPanel(s.panel, s.detailsDocked, !wide));
  const key = useShortcutHint("toggle-panel");
  return (
    <Tooltip label={open ? `Close panel (${key})` : `Open thread info (${key})`} side="bottom">
      <button
        type="button"
        aria-label={dismiss ? "Close panel" : PANEL_TOGGLE_LABEL}
        aria-pressed={dismiss ? undefined : open}
        data-panel-toggle
        onClick={toggleRightPanel}
        className="inline-flex size-7 shrink-0 rc-icon-button"
      >
        <PanelRight size={16} />
      </button>
    </Tooltip>
  );
}
