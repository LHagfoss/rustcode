import { useEffect } from "react";
import { isTauri } from "../acp/isTauri";
import { hasMachines } from "../lib/shell";
import { refreshMachinesInBackground, useMachines } from "../state/machines";

const ACTIVE_REFRESH_MS = 3_000;
const BROWSER_REFRESH_MS = 5_000;
const REGISTRY_REFRESH_MS = 30_000;

export function useMachineListRefresh(): void {
  useEffect(() => {
    if (!hasMachines()) return;
    let stopped = false;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      if (running) return;
      clearTimeout(timer);
      running = true;
      await refreshMachinesInBackground();
      running = false;
      if (stopped) return;
      const { machines, error } = useMachines.getState();
      const active = error || machines.some((machine) => machine.state === "connecting");
      const interval = active ? ACTIVE_REFRESH_MS : isTauri() ? REGISTRY_REFRESH_MS : BROWSER_REFRESH_MS;
      timer = setTimeout(refresh, interval);
    };
    const focus = () => {
      if (!document.hidden) void refresh();
    };
    void refresh();
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", focus);
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", focus);
    };
  }, []);
}
