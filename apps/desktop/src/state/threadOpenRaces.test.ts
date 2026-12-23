import { beforeEach, describe, expect, test } from "bun:test";
import { MockTransport } from "../acp/mock";
import { Method } from "../acp/types";
import { reloadThread } from "./lostTurns";
import { connect, openThread, resetForTests, selectThread, useApp } from "./store";
import { isLoaded, isLoading, openError } from "./thread";

beforeEach(() => resetForTests());

function whenReady(): Promise<void> {
  if (useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1)
    return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = useApp.subscribe((state) => {
      if (state.engine.phase !== "ready" || state.sessions.length < 2) return;
      unsubscribe();
      resolve();
    });
  });
}

class HeldLoadTransport extends MockTransport {
  hold = false;
  loads: { id: number; sessionId: string }[] = [];
  deliver: ((line: string) => void) | undefined;

  override async start(onEvent: Parameters<MockTransport["start"]>[0]): Promise<void> {
    this.deliver = (line) => onEvent({ type: "line", line });
    await super.start(onEvent);
  }

  override send(line: string): void {
    const frame = JSON.parse(line) as { id: number; method?: string; params?: { sessionId?: string } };
    if (this.hold && frame.method === Method.sessionLoad) {
      this.loads.push({ id: frame.id, sessionId: frame.params?.sessionId ?? "" });
      return;
    }
    super.send(line);
  }

  resolveLoad(index: number, result: Record<string, unknown> = {}): void {
    const frame = this.loads[index]!;
    this.deliver!(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
  }

  rejectLoad(index: number, message = "transient read error"): void {
    const frame = this.loads[index]!;
    this.deliver!(JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: { code: -32603, message } }));
  }
}

describe("thread open races", () => {
  test("switching before a previous load finishes keeps the newer selection intact", async () => {
    const transport = new HeldLoadTransport({ delayMs: 0 });
    await connect(transport);
    await whenReady();
    const [first, second] = useApp.getState().sessions;
    transport.hold = true;

    selectThread(first!.id);
    const firstOpen = openThread(first!.id);
    expect(useApp.getState().selectedId).toBe(first!.id);
    expect(isLoading(useApp.getState().threads[first!.id])).toBe(true);

    selectThread(second!.id);
    const secondOpen = openThread(second!.id);
    expect(useApp.getState().selectedId).toBe(second!.id);
    expect(isLoading(useApp.getState().threads[second!.id])).toBe(true);
    await Promise.resolve();
    expect(transport.loads.map((load) => load.sessionId)).toEqual([first!.id, second!.id]);

    transport.resolveLoad(1);
    expect(await secondOpen).toBeNull();
    expect(useApp.getState().selectedId).toBe(second!.id);
    expect(isLoaded(useApp.getState().threads[second!.id])).toBe(true);

    transport.rejectLoad(0, "late failure");
    expect(await firstOpen).toContain("late failure");
    expect(useApp.getState().selectedId).toBe(second!.id);
    expect(isLoaded(useApp.getState().threads[second!.id])).toBe(true);
    expect(openError(useApp.getState().threads[second!.id])).toBeUndefined();
    expect(openError(useApp.getState().threads[first!.id])).toContain("late failure");
  });

  test("a late response or failure from a superseded reload does not overwrite a newer load", async () => {
    const transport = new HeldLoadTransport({ delayMs: 0 });
    await connect(transport);
    await whenReady();
    const target = useApp.getState().sessions[0]!.id;
    transport.hold = true;

    const firstOpen = openThread(target);
    await Promise.resolve();
    expect(transport.loads).toHaveLength(1);

    const reloaded = reloadThread(target);
    await Promise.resolve();
    expect(transport.loads).toHaveLength(2);

    transport.resolveLoad(1);
    expect(await reloaded).toBe(true);
    expect(isLoaded(useApp.getState().threads[target])).toBe(true);

    transport.rejectLoad(0, "stale timeout");
    expect(await firstOpen).toBeNull();
    expect(isLoaded(useApp.getState().threads[target])).toBe(true);
    expect(openError(useApp.getState().threads[target])).toBeUndefined();
  });

  test("a stale load from a previous connection cannot fail a reopened thread after reconnect", async () => {
    const firstTransport = new HeldLoadTransport({ delayMs: 0 });
    await connect(firstTransport);
    await whenReady();
    const target = useApp.getState().sessions[0]!.id;
    firstTransport.hold = true;

    const staleOpen = openThread(target);
    await Promise.resolve();
    expect(firstTransport.loads).toHaveLength(1);

    const secondTransport = new HeldLoadTransport({ delayMs: 0 });
    await connect(secondTransport);
    await whenReady();
    expect(await openThread(target)).toBeNull();
    expect(isLoaded(useApp.getState().threads[target])).toBe(true);

    firstTransport.rejectLoad(0, "old connection closed");
    expect(await staleOpen).toBeNull();
    expect(isLoaded(useApp.getState().threads[target])).toBe(true);
    expect(openError(useApp.getState().threads[target])).toBeUndefined();
  });

  test("a failed open exposes the error and retries cleanly on the next openThread call", async () => {
    const transport = new HeldLoadTransport({ delayMs: 0 });
    await connect(transport);
    await whenReady();
    const target = useApp.getState().sessions[0]!.id;
    transport.hold = true;

    const firstAttempt = openThread(target);
    await Promise.resolve();
    expect(isLoading(useApp.getState().threads[target])).toBe(true);
    transport.rejectLoad(0, "disk busy");
    const error = await firstAttempt;
    expect(error).toContain("Could not open this thread: disk busy");
    expect(openError(useApp.getState().threads[target])).toContain("disk busy");

    const retryAttempt = openThread(target);
    expect(isLoading(useApp.getState().threads[target])).toBe(true);
    expect(openError(useApp.getState().threads[target])).toBeUndefined();
    await Promise.resolve();
    transport.resolveLoad(1);
    expect(await retryAttempt).toBeNull();
    expect(isLoaded(useApp.getState().threads[target])).toBe(true);
    expect(openError(useApp.getState().threads[target])).toBeUndefined();
  });
});
