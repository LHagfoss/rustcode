import type { JsonObject } from "../acp/jsonrpc";
import { MockTransport } from "../acp/mock";
import type { Transport, TransportEvent } from "../acp/transport";
import { Method } from "../acp/types";
import { emptyBook, type Link } from "./orchestration";
import { hydrateLocalServerSettings } from "./settingsScope";
import {
  answerPermission,
  connect,
  resumeQueue,
  selectThread,
  setOrchestration,
  updateThread,
  useApp,
} from "./store";
import { isLoaded } from "./thread";

export const until = async (check: () => boolean, ms = 2000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 2));
  }
};

export class HeldSessionLoadTransport extends MockTransport {
  readonly requests: JsonObject[] = [];
  target: string | undefined;
  heldLoad: string | undefined;

  override send(line: string): void {
    const request = JSON.parse(line) as JsonObject;
    this.requests.push(request);
    const params = request.params as JsonObject | undefined;
    if (
      request.method === Method.sessionLoad &&
      params?.sessionId === this.target &&
      this.heldLoad === undefined
    ) {
      this.heldLoad = line;
      return;
    }
    super.send(line);
  }

  releaseLoad(): void {
    const line = this.heldLoad;
    this.heldLoad = undefined;
    if (line) super.send(line);
  }
}

/**
 * The app's storage in a test (there is no window): a map `store()` writes into, seeded with an
 * entry an earlier build left. `done()` takes it away again, so the next test starts empty.
 */
export function testStorage(seed: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(seed));
  const scope = globalThis as unknown as Record<string, unknown>;
  scope.localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    removeItem: (key: string) => void data.delete(key),
    setItem: (key: string, value: string) => void data.set(key, value),
  } as unknown as Storage;
  return { data, done: () => delete scope.localStorage };
}

/** Holds one machine-status response so a test can deliver it after a newer answer. */
export class DelayedRemoteStatusTransport implements Transport {
  readonly name = "mock" as const;
  private readonly mock = new MockTransport({ delayMs: 0, remote: "connect" });
  private onEvent: ((event: TransportEvent) => void) | null = null;
  private readonly methods = new Map<number, string>();
  holdNextStatus = false;
  heldResponse: string | null = null;

  async start(onEvent: (event: TransportEvent) => void): Promise<void> {
    this.onEvent = onEvent;
    await this.mock.start((event) => {
      if (event.type === "line") {
        const response = JSON.parse(event.line) as { id?: number };
        if (
          this.holdNextStatus &&
          response.id !== undefined &&
          this.methods.get(response.id) === "_rustcode/remote"
        ) {
          this.holdNextStatus = false;
          this.heldResponse = event.line;
          return;
        }
      }
      onEvent(event);
    });
  }

  send(line: string): void {
    const message = JSON.parse(line) as { id?: number; method?: string };
    if (message.id !== undefined && message.method) this.methods.set(message.id, message.method);
    this.mock.send(line);
  }

  releaseStatus(): void {
    if (!this.heldResponse) throw new Error("no remote status response is being held");
    const line = this.heldResponse;
    this.heldResponse = null;
    this.onEvent?.({ type: "line", line });
  }

  async restart(): Promise<void> {
    await this.mock.restart();
  }

  async stop(): Promise<void> {
    await this.mock.stop();
  }
}

/** A running thread whose own record still reads no steering: the harness learned it after the thread started. */
export const setStaleSteer = (id: string) =>
  updateThread(id, (t) => ({
    ...t,
    harness: t.harness
      ? {
          ...t.harness,
          capabilities: {
            ...t.harness.capabilities,
            steer: "none" as const,
            steering: { ...t.harness.capabilities.steering, live: false, attachments: false },
          },
        }
      : t.harness,
  }));

export const selected = () => {
  const s = useApp.getState();
  return s.selectedId ? s.threads[s.selectedId] : undefined;
};

/**
 * Waits for the mock server's settings, which the first connect in a process applies once and
 * late, then puts back the 0 s wake batch `resetForTests` chose: otherwise whichever test runs
 * first gets the 60 s default and waits a minute for its wake.
 */
export async function settleServerSettings(): Promise<void> {
  await hydrateLocalServerSettings();
  useApp.setState({ wakeBatchSeconds: 0 });
}

/**
 * A thread with one live link to another, staged in the book: these tests drive
 * the link's turn and the engine's word on the call by hand, so no mock turn
 * race decides what they check.
 */
export const stagedWait = async () => {
  setOrchestration(true);
  await connect(new MockTransport({ delayMs: 0 }));
  await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1);
  await settleServerSettings();
  const [parent, target] = useApp.getState().sessions.map((x) => x.id) as [string, string];
  selectThread(parent);
  await until(() => isLoaded(selected()) === true);
  // The turn that asks: it runs, so the wait belongs to one.
  updateThread(parent, (t) => ({ ...t, turn: { kind: "user" as const, startedAt: Date.now() } }));
  const link: Link = {
    id: `${parent}/1`,
    orchestrator: parent,
    target,
    orchestratorTitle: "Parent",
    targetTitle: "Child",
    message: "do it",
    state: "working",
    createdAt: Date.now(),
  };
  useApp.setState({
    links: { ...emptyBook(), links: [link], counters: { [parent]: 1 } },
  });
  const linkOf = () => useApp.getState().links.links.find((l) => l.id === link.id);
  return { parent, target, link, linkOf };
};

/** The wakes the app queued or wrote for a thread: one message per batch of children. */
export const wakes = (thread: string) =>
  useApp.getState().threads[thread]?.queue.filter((q) => q.wake).length ?? 0;

export const wakeText = (thread: string) =>
  (useApp.getState().threads[thread]?.queue ?? [])
    .filter((q) => q.wake)
    .map((q) => q.text)
    .join("\n");

/** The links the queued wake rows already report: delivered when their turn starts, not before. */
export const wakeLinks = (thread: string) =>
  (useApp.getState().threads[thread]?.queue ?? []).flatMap((q) => q.wakeLinks ?? []);

/** What each wake turn this thread ran was told: the app's own words, never a user message. */
export const wakeTurns = (thread: string) =>
  (useApp.getState().threads[thread]?.items ?? [])
    .filter((i) => i.kind === "user" && !!i.wake)
    .map((i) => (i as { text: string }).text);

/**
 * Runs the wake row waiting at the head of `thread`'s queue. The mock asks before it edits, and a
 * wake that reports one thing can start another one after it, so every approval is answered.
 */
export const runQueuedWake = async (thread: string) => {
  updateThread(thread, (t) => ({ ...t, turn: undefined }));
  let done = false;
  const run = resumeQueue(thread).then(() => {
    done = true;
  });
  for (let i = 0; i < 250 && !done; i++) {
    const request = useApp.getState().threads[thread]?.permissions[0];
    if (request) answerPermission(request, request.options[0]!);
    await new Promise((r) => setTimeout(r, 20));
  }
  if (!done) throw new Error("the queued wake never finished");
  await run;
};
