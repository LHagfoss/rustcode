import { beforeEach, describe, expect, test } from "bun:test";
import { MockTransport } from "../acp/mock";
import { Method } from "../acp/types";
import { V2Method } from "../acp/v2";
import {
  connect,
  connection,
  handleInbound,
  openThread,
  refreshSessions,
  resetForTests,
  selectThread,
  setThreadStatus,
  settleThread,
  snoozeThread,
  statusOf,
  useApp,
} from "./store";

beforeEach(() => resetForTests());

function whenStatusReady(): Promise<void> {
  if (useApp.getState().engine.phase === "ready" && useApp.getState().features.status)
    return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = useApp.subscribe((state) => {
      if (state.engine.phase !== "ready" || !state.features.status) return;
      unsubscribe();
      resolve();
    });
  });
}

describe("sidebar reconciliation", () => {
  test("an engine status and its mark change in the same store update", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await whenStatusReady();
    const id = useApp.getState().sessions[0]!.id;
    useApp.setState((s) => ({ statusMarks: { ...s.statusMarks, [id]: "review" } }));
    const observations: string[] = [];
    const stop = useApp.subscribe((state) => {
      if (state.sessions.find((row) => row.id === id)?.status === "done")
        observations.push(statusOf(state, id));
    });
    await handleInbound({
      type: "notification",
      method: Method.sessionUpdate,
      params: {
        sessionId: id,
        update: {
          sessionUpdate: "session_info_update",
          _meta: { rustcode: { status: "done", statusRevision: 1, statusVersion: 4 } },
        },
      },
    });
    stop();
    expect(useApp.getState().sessions.find((row) => row.id === id)?.statusVersion).toBe(4);
    expect(observations.length).toBeGreaterThan(0);
    expect(observations.every((status) => status === "done")).toBe(true);
  });

  test("local opposing status writes stay ordered and a failed write restores the last success", async () => {
    const frames: { id: number; status: string }[] = [];
    let deliver: ((line: string) => void) | undefined;
    class HeldStatusTransport extends MockTransport {
      hold = false;
      override async start(onEvent: Parameters<MockTransport["start"]>[0]): Promise<void> {
        deliver = (line) => onEvent({ type: "line", line });
        await super.start(onEvent);
      }
      override send(line: string): void {
        const frame = JSON.parse(line) as { id: number; method?: string; params?: { status?: string } };
        if (this.hold && frame.method === V2Method.sessionStatus) {
          frames.push({ id: frame.id, status: frame.params?.status ?? "" });
          return;
        }
        super.send(line);
      }
    }
    const transport = new HeldStatusTransport({ delayMs: 0 });
    await connect(transport);
    await whenStatusReady();
    transport.hold = true;
    const id = useApp.getState().sessions[0]!.id;
    const first = setThreadStatus(id, "done");
    const second = setThreadStatus(id, "idle");
    expect(statusOf(useApp.getState(), id)).toBe("idle");
    await Promise.resolve();
    expect(frames.map((frame) => frame.status)).toEqual(["done"]);
    deliver!(JSON.stringify({ jsonrpc: "2.0", id: frames[0]!.id, result: {} }));
    expect(await first).toBe(0);
    await Promise.resolve();
    expect(frames.map((frame) => frame.status)).toEqual(["done", "idle"]);
    expect(statusOf(useApp.getState(), id)).toBe("idle");
    deliver!(
      JSON.stringify({ jsonrpc: "2.0", id: frames[1]!.id, error: { code: -32603, message: "failed" } }),
    );
    expect(await second).toBe(1);
    expect(statusOf(useApp.getState(), id)).toBe("done");
    expect(useApp.getState().statusMarks[id]).toBe("done");
    expect(useApp.getState().toasts.at(-1)?.text).toContain("Could not save the status");
  });

  test("a rejected local settle restores its previous status and notices", async () => {
    let deliver: ((line: string) => void) | undefined;
    let frameId = 0;
    class HeldStatusTransport extends MockTransport {
      hold = false;
      override async start(onEvent: Parameters<MockTransport["start"]>[0]): Promise<void> {
        deliver = (line) => onEvent({ type: "line", line });
        await super.start(onEvent);
      }
      override send(line: string): void {
        const frame = JSON.parse(line) as { id: number; method?: string };
        if (this.hold && frame.method === V2Method.sessionStatus) {
          frameId = frame.id;
          return;
        }
        super.send(line);
      }
    }
    const transport = new HeldStatusTransport({ delayMs: 0 });
    await connect(transport);
    await whenStatusReady();
    transport.hold = true;
    const id = useApp.getState().sessions[0]!.id;
    const before = statusOf(useApp.getState(), id);
    selectThread(id);
    await openThread(id);
    useApp.setState((s) => ({ failed: { ...s.failed, [id]: 42 } }));
    const saving = settleThread(id);
    expect(useApp.getState().statusMarks[id]).toBe("done");
    expect(useApp.getState().selectedId).toBeNull();
    await Promise.resolve();
    deliver!(JSON.stringify({ jsonrpc: "2.0", id: frameId, error: { code: -32603, message: "failed" } }));
    await saving;
    expect(statusOf(useApp.getState(), id)).toBe(before);
    expect(useApp.getState().statusMarks[id]).toBeUndefined();
    expect(useApp.getState().failed[id]).toBe(42);
    expect(useApp.getState().selectedId).toBe(id);
  });

  test("a rejected local snooze restores its row and selection after an immediate update", async () => {
    let deliver: ((line: string) => void) | undefined;
    let frameId = 0;
    class HeldSnooze extends MockTransport {
      hold = false;
      override async start(onEvent: Parameters<MockTransport["start"]>[0]): Promise<void> {
        deliver = (line) => onEvent({ type: "line", line });
        await super.start(onEvent);
      }
      override send(line: string): void {
        const frame = JSON.parse(line) as { id: number; method?: string };
        if (this.hold && frame.method === "_rustcode/session/snooze") {
          frameId = frame.id;
          return;
        }
        super.send(line);
      }
    }
    const transport = new HeldSnooze({ delayMs: 0 });
    await connect(transport);
    await whenStatusReady();
    const id = useApp.getState().sessions[0]!.id;
    selectThread(id);
    await openThread(id);
    useApp.setState((state) => ({ woke: { ...state.woke, [id]: 42 } }));
    transport.hold = true;
    const until = Date.now() + 60_000;
    const saving = snoozeThread(id, until);
    expect(useApp.getState().snoozed[id]).toBe(until);
    expect(useApp.getState().selectedId).toBeNull();
    await Promise.resolve();
    deliver!(JSON.stringify({ jsonrpc: "2.0", id: frameId, error: { code: -32603, message: "failed" } }));
    await saving;
    expect(useApp.getState().snoozed[id]).toBeUndefined();
    expect(useApp.getState().woke[id]).toBe(42);
    expect(useApp.getState().selectedId).toBe(id);
  });

  test("the eleventh page survives refresh and a looping cursor never replaces the list", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await whenStatusReady();
    const conn = connection!;
    const original = conn.request;
    let loop = false;
    let calls = 0;
    conn.request = async <T>(method: string, params = {}, timeout?: number) => {
      if (method !== Method.sessionList) return original.call(conn, method, params, timeout) as Promise<T>;
      calls++;
      const page = Number(("cursor" in params && params.cursor) || 0);
      return {
        sessions: [
          {
            sessionId: `example-${page}`,
            cwd: "/work",
            _meta: { rustcode: { status: "review", statusVersion: 9 } },
          },
        ],
        nextCursor: loop ? "1" : page < 10 ? String(page + 1) : undefined,
      } as T;
    };
    try {
      await refreshSessions({ quiet: true });
      const last = () => useApp.getState().sessions.find((row) => row.id === "example-10");
      expect(last()).toMatchObject({ status: "review", statusVersion: 9 });
      expect(calls).toBe(11);
      loop = true;
      await refreshSessions({ quiet: true });
      expect(calls).toBe(13);
      expect(last()?.status).toBe("review");
    } finally {
      conn.request = original;
    }
  });

  test("newer list reads win and an unordered event refreshes authoritative state", async () => {
    const requests: number[] = [];
    let deliver: ((line: string) => void) | undefined;
    class HeldLists extends MockTransport {
      hold = false;
      override async start(onEvent: Parameters<MockTransport["start"]>[0]): Promise<void> {
        deliver = (line) => onEvent({ type: "line", line });
        await super.start(onEvent);
      }
      override send(line: string): void {
        const frame = JSON.parse(line) as { id: number; method?: string };
        if (this.hold && frame.method === Method.sessionList) {
          requests.push(frame.id);
          return;
        }
        super.send(line);
      }
    }
    const transport = new HeldLists({ delayMs: 0 });
    await connect(transport);
    await whenStatusReady();
    const session = useApp.getState().sessions[0]!;
    transport.hold = true;
    const older = refreshSessions({ quiet: true });
    const newer = refreshSessions({ quiet: true });
    const respond = (index: number, status: string) =>
      deliver!(
        JSON.stringify({
          jsonrpc: "2.0",
          id: requests[index],
          result: {
            sessions: [{ sessionId: session.id, cwd: session.cwd, _meta: { rustcode: { status } } }],
          },
        }),
      );
    expect(requests).toHaveLength(2);
    respond(1, "review");
    await newer;
    respond(0, "done");
    await older;
    expect(statusOf(useApp.getState(), session.id)).toBe("review");

    await handleInbound({
      type: "notification",
      method: Method.sessionUpdate,
      params: {
        sessionId: session.id,
        update: { sessionUpdate: "session_info_update", _meta: { rustcode: { status: "idle" } } },
      },
    });
    await Promise.resolve();
    expect(statusOf(useApp.getState(), session.id)).toBe("review");
    expect(requests).toHaveLength(3);
    const refreshed = new Promise<void>((resolve) => {
      const unsubscribe = useApp.subscribe((state) => {
        if (statusOf(state, session.id) !== "done") return;
        unsubscribe();
        resolve();
      });
    });
    respond(2, "done");
    await refreshed;
    expect(statusOf(useApp.getState(), session.id)).toBe("done");
  });

  test("an older engine's self-settle takes effect only after a confirming list", async () => {
    const requests: number[] = [];
    let deliver: ((line: string) => void) | undefined;
    class HeldLists extends MockTransport {
      hold = false;
      override async start(onEvent: Parameters<MockTransport["start"]>[0]): Promise<void> {
        deliver = (line) => onEvent({ type: "line", line });
        await super.start(onEvent);
      }
      override send(line: string): void {
        const frame = JSON.parse(line) as { id: number; method?: string };
        if (this.hold && frame.method === Method.sessionList) {
          requests.push(frame.id);
          return;
        }
        super.send(line);
      }
    }
    const transport = new HeldLists({ delayMs: 0 });
    await connect(transport);
    await whenStatusReady();
    const session = useApp.getState().sessions[0]!;
    selectThread(session.id);
    await openThread(session.id);
    useApp.setState((s) => ({ failed: { ...s.failed, [session.id]: 42 } }));
    transport.hold = true;
    const event = () =>
      handleInbound({
        type: "notification",
        method: Method.sessionUpdate,
        params: {
          sessionId: session.id,
          update: {
            sessionUpdate: "session_info_update",
            _meta: { rustcode: { status: "done", selfSettled: true } },
          },
        },
      });
    const respond = async (index: number, status: string) => {
      const current = useApp.getState().sessions;
      const listed = new Promise<void>((resolve) => {
        const unsubscribe = useApp.subscribe((state) => {
          if (state.sessions === current) return;
          unsubscribe();
          resolve();
        });
      });
      deliver!(
        JSON.stringify({
          jsonrpc: "2.0",
          id: requests[index],
          result: {
            sessions: [{ sessionId: session.id, cwd: session.cwd, _meta: { rustcode: { status } } }],
          },
        }),
      );
      await listed;
    };

    await event();
    expect(useApp.getState().selectedId).toBe(session.id);
    await respond(0, "idle");
    expect(useApp.getState().selectedId).toBe(session.id);
    expect(useApp.getState().failed[session.id]).toBe(42);
    await event();
    await handleInbound({
      type: "notification",
      method: Method.sessionUpdate,
      params: {
        sessionId: session.id,
        update: {
          sessionUpdate: "session_info_update",
          _meta: { rustcode: { status: "idle", statusRevision: 1 } },
        },
      },
    });
    await respond(1, "done");
    expect(useApp.getState().selectedId).toBe(session.id);
    expect(statusOf(useApp.getState(), session.id)).toBe("idle");
    useApp.setState((s) => ({ engineRunning: { ...s.engineRunning, [session.id]: true } }));
    await event();
    await respond(2, "done");
    expect(useApp.getState().selectedId).toBeNull();
    expect(useApp.getState().failed[session.id]).toBeUndefined();
    expect(useApp.getState().engineRunning[session.id]).toBeUndefined();
  });
});
