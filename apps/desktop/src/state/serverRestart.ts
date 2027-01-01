import { create } from "zustand";
import { shellCall } from "../lib/shell";
import { type ServerService, useMachines } from "./machines";
import { errorText, toast } from "./store";

export const useServerRestart = create<{ running: boolean }>(() => ({ running: false }));

const RESTART_TOAST = "server-restart";

/** Whether a warning's fix is a server restart the app can run itself. */
export function restartFixes(command: string | null): boolean {
  return !!command && /^(rc|rustcode) server restart\b/.test(command);
}

/**
 * Restart this computer's server once no turn runs (`rc server restart --when-idle`), the warning's
 * own command run for the user; answers whether a server answers after it.
 */
export async function restartServer(): Promise<boolean> {
  if (useServerRestart.getState().running) return false;
  useServerRestart.setState({ running: true });
  toast("Restarting the RustCode server once no turn is running…", "info", { id: RESTART_TOAST });
  try {
    const server = await shellCall<ServerService>("server_service_restart");
    useMachines.setState({ server });
    toast(
      server.running
        ? `The RustCode server restarted${server.version ? ` on ${server.version}` : ""}.`
        : "The RustCode server restarted but is not answering yet.",
      server.running ? "success" : "error",
      { id: RESTART_TOAST },
    );
    return server.running;
  } catch (error) {
    toast(`Could not restart the RustCode server: ${errorText(error)}`, "error", { id: RESTART_TOAST });
    return false;
  } finally {
    useServerRestart.setState({ running: false });
  }
}
