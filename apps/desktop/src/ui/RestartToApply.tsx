// The row a Settings card shows while a saved setting waits for a server restart. One component,
// so the wording, the icon and the "not while a thread runs" rule are the same on every page.
import { restartEngine, useApp } from "../state/store";
import { isRunning } from "../state/thread";
import { Action, Row } from "./settingsKit";

export function RestartToApply({ plural, onRestart }: { plural?: boolean; onRestart?: () => void }) {
  const anyRunning = useApp((s) => Object.values(s.threads).some((t) => isRunning(t)));
  return (
    <Row
      title={plural ? "Changes pending" : "Change pending"}
      subtitle={
        anyRunning
          ? "Wait for running threads to finish before restarting the server."
          : "Restart the server to apply saved changes."
      }
    >
      <Action
        disabled={anyRunning}
        onClick={() => {
          onRestart?.();
          void restartEngine();
        }}
      >
        Restart server
      </Action>
    </Row>
  );
}
