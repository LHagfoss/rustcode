/** Settings › Diagnostics › Memory: what RustCode itself uses, and what each harness it runs does. */

import {
  describeProcesses,
  type HarnessMemory,
  harnessOwner,
  memoryTotals,
  useMachineMemory,
} from "../state/machineMemory";
import { formatBytes } from "../state/machineStats";
import { selectThread, sessionById, statusOf, useApp } from "../state/store";
import { Group, Row } from "./settingsKit";

function Amount({ bytes, strong }: { bytes: number; strong?: boolean }) {
  return (
    <span className={strong ? "font-medium text-body tabular-nums" : "text-body text-fg-muted tabular-nums"}>
      {formatBytes(bytes)}
    </span>
  );
}

export function MemoryGroups() {
  const memory = useMachineMemory();

  const { engine, app, error } = memory;
  const totals = memoryTotals(memory);
  const harnesses = engine?.harnesses ?? [];
  return (
    <>
      <Group
        title="RustCode"
        hint="Activity Monitor can list harnesses and everything they start under RustCode. These rows are RustCode's own processes."
        action={totals.own > 0 && <Amount bytes={totals.own} strong />}
      >
        {app && (
          <Row title="App">
            <Amount bytes={app.appBytes} />
          </Row>
        )}
        {app?.webviewBytes != null && (
          <Row title="Window" subtitle="The web view that draws the app.">
            <Amount bytes={app.webviewBytes} />
          </Row>
        )}
        {engine && (
          <Row title="Server" subtitle="Runs every thread.">
            <Amount bytes={engine.engineBytes} />
          </Row>
        )}
      </Group>

      <Group
        title="Running harnesses"
        hint="Each harness with every process it started: tools, MCP servers and apps opened from the thread. Memory that processes share counts in each."
        footer={
          harnesses.length > 0 &&
          "RustCode can stop idle harnesses after 30 minutes by default, or sooner if over the process limit. The next message resumes the session."
        }
        action={totals.harnesses > 0 && <Amount bytes={totals.harnesses} strong />}
      >
        {error ? (
          <Row title="Harness memory could not be read" subtitle={error} />
        ) : harnesses.length ? (
          harnesses.map((harness) => <HarnessRow key={harness.pid} harness={harness} />)
        ) : (
          <Row title={engine ? "No harness is running" : "Reading memory…"} />
        )}
      </Group>

      {engine && engine.other.bytes > 0 && (
        <Group
          title="Other processes"
          hint="What the server started itself, such as MCP servers and terminals."
        >
          <Row title="Total" subtitle={describeProcesses(engine.other.processes)}>
            <Amount bytes={engine.other.bytes} />
          </Row>
        </Group>
      )}
    </>
  );
}

function HarnessRow({ harness }: { harness: HarnessMemory }) {
  const name = useApp(
    (s) => s.harnesses?.harnesses.find((h) => h.id === harness.harness)?.name ?? harness.harness,
  );
  const session = useApp((s) => sessionById(s, harness.thread ?? undefined));
  const live = useApp((s) => session && statusOf(s, session.id));
  const { id, title, label } = harnessOwner(harness, session, live);
  return (
    <Row
      title={
        id ? (
          <button
            type="button"
            className="max-w-full truncate text-left hover:underline"
            aria-label={`Open thread: ${title}`}
            onClick={() => selectThread(id)}
          >
            {title} ↗
          </button>
        ) : (
          name
        )
      }
      subtitle={[id && name, label, describeProcesses(harness.processes)].filter(Boolean).join(" · ")}
    >
      <Amount bytes={harness.bytes} />
    </Row>
  );
}
