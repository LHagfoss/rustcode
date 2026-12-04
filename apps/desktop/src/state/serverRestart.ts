// Restarting this computer's RustCode server from the app, the warning's own
// `rc server restart` run for the user instead of copied to a terminal. It
// waits for running turns (`--when-idle`), so pressing it never cuts one off.

import { create } from "zustand";
import { shellCall } from "../lib/shell";
import { type ServerService, useMachines } from "./machines";
import { errorText, toast } from "./store";

export const useServerRestart = create<{ running: boolean }>(() => ({ running: false }));

/** Whether a warning's fix is a server restart the app can run itself. */
export function restartFixes(command: string | null): boolean {
  return !!command && /^(rc|rustcode) server restart\b/.test(command);
}

/** Restart the server once no turn runs; answers whether a server answers after it. */
export async function restartServer(): Promise<boolean> {
  if (useServerRestart.getState().running) return false;
  useServerRestart.setState({ running: true });
  toast("Restarting the RustCode server once no turn is running…", "info");
  try {
    const server = await shellCall<ServerService>("server_service_restart");
    useMachines.setState({ server });
    toast(
      server.running
        ? `The RustCode server restarted${server.version ? ` on ${server.version}` : ""}.`
        : "The RustCode server restarted but is not answering yet.",
      server.running ? "success" : "error",
    );
    return server.running;
  } catch (error) {
    toast(`Could not restart the RustCode server: ${errorText(error)}`, "error");
    return false;
  } finally {
    useServerRestart.setState({ running: false });
  }
}
