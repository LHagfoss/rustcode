import { describe, expect, test } from "bun:test";
import { setShellTransport } from "../lib/shell";
import {
  droppedLineAnswer,
  fetchHubMachines,
  HubTransport,
  hubSession,
  MachineTransport,
  type TransportEvent,
} from "./transport";

describe("a line the shell would not send", () => {
  test("a request is answered with the reason", () => {
    const line = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session/prompt", params: {} });
    expect(JSON.parse(droppedLineAnswer(line, "The line was dropped.") ?? "null")).toEqual({
      jsonrpc: "2.0",
      id: 7,
      error: { code: -32000, message: "The line was dropped." },
    });
  });

  test("a notification, an answer and a broken line have nobody waiting", () => {
    expect(droppedLineAnswer(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel" }), "x")).toBeNull();
    expect(droppedLineAnswer(JSON.stringify({ jsonrpc: "2.0", id: 3, result: null }), "x")).toBeNull();
    expect(droppedLineAnswer("{", "x")).toBeNull();
  });
});

describe("the hub's web app transport", () => {
  class FakeSocket {
    static last: FakeSocket | null = null;
    /** Hands the next socket to a test, so it can act on it as soon as it exists. */
    private static made: ((socket: FakeSocket) => void) | null = null;
    static next(): Promise<FakeSocket> {
      return new Promise((resolve) => {
        FakeSocket.made = resolve;
      });
    }
    static OPEN = 1;
    readyState = 1;
    sent: string[] = [];
    onmessage: ((message: { data: string }) => void) | null = null;
    onclose: ((event: { reason: string }) => void) | null = null;
    constructor(readonly url: URL) {
      FakeSocket.last = this;
      FakeSocket.made?.(this);
      FakeSocket.made = null;
    }
    send(line: string) {
      this.sent.push(line);
    }
    close() {
      this.readyState = 3;
    }
  }

  test("trades the cookie for a ticket, opens the socket and relays lines", async () => {
    const realFetch = globalThis.fetch;
    const realSocket = globalThis.WebSocket;
    const asked: string[] = [];
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      asked.push(`${init?.method} ${input} ${init?.credentials}`);
      return new Response(JSON.stringify({ ticket: "t+1", session: "w1" }), { status: 200 });
    }) as typeof fetch;
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    try {
      const events: TransportEvent[] = [];
      const transport = new HubTransport("https://rc.example.com");
      transport.send("early");
      const started = transport.start((event) => events.push(event));
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const socket = FakeSocket.last as FakeSocket;
      expect(socket.url.toString()).toBe("wss://rc.example.com/app/acp?ticket=t%2B1");
      expect(socket.sent).toEqual([]);
      socket.onmessage?.({ data: '{"type":"acp_opened"}' });
      await started;
      expect(socket.sent).toEqual(["early"]);
      socket.onmessage?.({ data: '{"jsonrpc":"2.0","id":1,"result":{}}' });
      expect(events).toEqual([
        { type: "open", engine: "rc.example.com" },
        { type: "line", line: '{"jsonrpc":"2.0","id":1,"result":{}}' },
      ]);
      expect(asked).toEqual(["POST https://rc.example.com/app/ticket same-origin"]);
      expect(hubSession()).toBe("w1");
      socket.onclose?.({ reason: "the connection was closed" });
      expect(events.at(-1)).toEqual({ type: "closed", reason: "the connection was closed" });
    } finally {
      globalThis.fetch = realFetch;
      globalThis.WebSocket = realSocket;
    }
  });

  test("a browser that is not signed in is refused", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
    try {
      await expect(new HubTransport("https://rc.example.com").start(() => {})).rejects.toThrow("passkey");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("lists fleet machines from /app/machines and opens per-machine ACP sockets", async () => {
    const realFetch = globalThis.fetch;
    const realSocket = globalThis.WebSocket;
    const requests: string[] = [];
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      requests.push(`${init?.method} ${input} ${init?.credentials}`);
      if (input.endsWith("/app/machines")) {
        return new Response(
          JSON.stringify([
            {
              id: "mac-studio",
              name: "Mac Studio",
              platform: "macos",
              version: null,
              routes: [],
              route: null,
              state: "connected",
              detail: null,
              hint: null,
              retryInSecs: null,
              addedAt: "2026-01-01T00:00:00Z",
              lastConnectedAt: "2026-01-01T00:00:00Z",
            },
          ]),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ticket: "m/1", session: "w1" }), { status: 200 });
    }) as typeof fetch;
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const hub = new HubTransport("https://rc.example.com");
    setShellTransport(hub);
    try {
      const machines = await fetchHubMachines();
      expect(machines).toHaveLength(1);
      expect(machines[0]?.id).toBe("mac-studio");

      const events: TransportEvent[] = [];
      const remote = new MachineTransport("mac-studio", "Mac Studio");
      const started = remote.start((event) => events.push(event));
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const socket = FakeSocket.last as FakeSocket;
      expect(socket.url.toString()).toBe("wss://rc.example.com/app/acp?ticket=m%2F1&machine=mac-studio");
      remote.send('{"jsonrpc":"2.0","id":1,"method":"session/list"}');
      expect(socket.sent).toEqual([]);
      socket.onmessage?.({ data: '{"type":"acp_opened"}' });
      await started;
      expect(socket.sent).toEqual(['{"jsonrpc":"2.0","id":1,"method":"session/list"}']);
      socket.onmessage?.({ data: '{"jsonrpc":"2.0","id":1,"result":{"sessions":[]}}' });
      expect(events).toEqual([
        { type: "open", engine: "Mac Studio" },
        { type: "line", line: '{"jsonrpc":"2.0","id":1,"result":{"sessions":[]}}' },
      ]);
      socket.onclose?.({ reason: "the machine disconnected" });
      expect(events.at(-1)).toEqual({ type: "closed", reason: "the machine disconnected" });
      remote.send('{"jsonrpc":"2.0","id":2,"method":"session/list"}');
      const dropped = events.at(-1);
      expect(dropped?.type).toBe("line");
      expect(dropped?.type === "line" && JSON.parse(dropped.line).error.message).toContain(
        "Mac Studio is not connected",
      );
      expect(requests).toEqual([
        "GET https://rc.example.com/app/machines same-origin",
        "POST https://rc.example.com/app/ticket same-origin",
      ]);
    } finally {
      setShellTransport(null);
      globalThis.fetch = realFetch;
      globalThis.WebSocket = realSocket;
    }
  });

  test("a stalled ticket expires and a stop cancels its replacement even if fetch ignores abort", async () => {
    const realFetch = globalThis.fetch;
    const realSocket = globalThis.WebSocket;
    const realTimer = globalThis.setTimeout;
    const signals: AbortSignal[] = [];
    let expire = () => {};
    let release = (_response: Response) => {};
    const ticket = new Promise<Response>((resolve) => {
      release = resolve;
    });
    globalThis.setTimeout = ((callback: () => void) => {
      expire = callback;
      return 1;
    }) as unknown as typeof setTimeout;
    globalThis.fetch = ((_input: unknown, init: RequestInit) => {
      if (init.signal) signals.push(init.signal);
      return ticket;
    }) as unknown as typeof fetch;
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    setShellTransport(new HubTransport("https://rc.example.com"));
    try {
      const previous = FakeSocket.last;
      const events: TransportEvent[] = [];
      const remote = new MachineTransport("studio", "Studio");
      const first = remote.start((event) => events.push(event));
      expire();
      await first;
      const second = remote.restart();
      await remote.stop();
      await second;
      expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
      release(Response.json({ ticket: "late" }));
      await ticket;
      await Promise.resolve();
      expect(FakeSocket.last).toBe(previous);
      expect(events).toEqual([{ type: "closed", reason: "Connecting to Studio timed out." }]);
    } finally {
      globalThis.setTimeout = realTimer;
      setShellTransport(null);
      globalThis.fetch = realFetch;
      globalThis.WebSocket = realSocket;
    }
  });

  test("a silent socket fails queued requests and cannot replay them on the next dial", async () => {
    const realFetch = globalThis.fetch;
    const realSocket = globalThis.WebSocket;
    const realTimer = globalThis.setTimeout;
    let expire = () => {};
    globalThis.setTimeout = ((callback: () => void) => {
      expire = callback;
      return 1;
    }) as unknown as typeof setTimeout;
    globalThis.fetch = (async () => Response.json({ ticket: "t" })) as unknown as typeof fetch;
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    setShellTransport(new HubTransport("https://rc.example.com"));
    try {
      const events: TransportEvent[] = [];
      const remote = new MachineTransport("studio", "Studio");
      const opening = FakeSocket.next();
      const first = remote.start((event) => events.push(event));
      const stale = await opening;
      remote.send('{"id":7,"method":"session/prompt"}');
      expire();
      await first;
      expect(stale.readyState).toBe(3);
      const answer = events.find((event) => event.type === "line");
      expect(JSON.parse(answer?.line ?? "null")).toMatchObject({ id: 7, error: { code: -32000 } });
      expect(events.at(-1)?.type).toBe("closed");
      events.length = 0;
      const next = FakeSocket.next();
      const restarted = remote.restart();
      const socket = await next;
      stale.onmessage?.({ data: "late" });
      stale.onclose?.({ reason: "late" });
      socket.onmessage?.({ data: '{"type":"acp_opened"}' });
      await restarted;
      expect(socket.sent).toEqual([]);
      expect(events).toEqual([{ type: "open", engine: "Studio" }]);
    } finally {
      globalThis.setTimeout = realTimer;
      setShellTransport(null);
      globalThis.fetch = realFetch;
      globalThis.WebSocket = realSocket;
    }
  });

  test("a restart that takes over a connecting start lets that start settle", async () => {
    const realFetch = globalThis.fetch;
    const realSocket = globalThis.WebSocket;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ticket: "m/1", session: "w1" }), {
        status: 200,
      })) as unknown as typeof fetch;
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    setShellTransport(new HubTransport("https://rc.example.com"));
    try {
      const events: TransportEvent[] = [];
      const remote = new MachineTransport("mac-studio", "Mac Studio");
      const opening = FakeSocket.next();
      const first = remote.start((event) => events.push(event));
      const connecting = await opening;
      expect(connecting.onmessage).not.toBeNull();
      const second = FakeSocket.next();
      const restarted = remote.restart();
      await first;
      const next = await second;
      expect(next).not.toBe(connecting);
      expect(connecting.readyState).toBe(3);
      next.onmessage?.({ data: '{"type":"acp_opened"}' });
      await restarted;
      expect(events).toEqual([{ type: "open", engine: "Mac Studio" }]);
    } finally {
      setShellTransport(null);
      globalThis.fetch = realFetch;
      globalThis.WebSocket = realSocket;
    }
  });
});
