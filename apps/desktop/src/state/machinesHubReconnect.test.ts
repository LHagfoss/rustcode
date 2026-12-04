import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { HubTransport } from "../acp/transport";
import { setShellTransport } from "../lib/shell";
import { type Machine, refreshMachines, resetMachinesForTests, useMachines } from "./machines";
import { resetForTests } from "./store";

// A hub-served app has no supervisor in the page, so a member socket that drops must be reopened by
// the app itself: `state/hubLinkRetry.ts`, started from `state/machines.ts`. The hub's HTTP answers
// and its socket are stand-ins for `orchestration/outside_http.rs`.

const STUDIO = "gw-8e1f4b7a5c2d4e6f";

function machine(id: string, name: string): Machine {
  return {
    id,
    name,
    platform: "linux",
    version: "1.28.0",
    routes: [],
    route: null,
    state: "connected",
    detail: null,
    hint: null,
    retryInSecs: null,
    addedAt: "2026-11-02T09:00:00+00:00",
    lastConnectedAt: "2026-11-08T09:00:00+00:00",
  };
}

/** One socket the app opened to a member: the test opens it, or drops it. */
class FakeSocket {
  readyState = 0;
  onmessage: ((message: { data: string }) => void) | null = null;
  onclose: ((event: { reason: string }) => void) | null = null;
  sent: string[] = [];

  constructor(readonly url: URL) {}

  send(line: string): void {
    this.sent.push(line);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({ reason: "" });
  }

  /** The member's ACP server answered: the socket carries lines from here on. */
  opens(): void {
    this.readyState = 1;
    this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", method: "acp_opened" }) });
  }

  drops(): void {
    this.readyState = 3;
    this.onclose?.({ reason: "the member went away" });
  }
}

const sockets: FakeSocket[] = [];
const realWebSocket = globalThis.WebSocket;
const realFetch = globalThis.fetch;

/** Answers the hub's two HTTP routes, and records a socket for every `/app/acp` the app opens. */
async function hubFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.pathname === "/app/machines") {
    return Response.json([machine(STUDIO, "Studio")]);
  }
  if (url.pathname === "/app/ticket" && init?.method === "POST") {
    return Response.json({ ticket: "t-1", session: "s-1" });
  }
  return new Response("not found", { status: 404 });
}

beforeAll(() => {
  (globalThis as { WebSocket: unknown }).WebSocket = class extends FakeSocket {
    constructor(url: URL | string) {
      super(new URL(String(url)));
      sockets.push(this);
    }
  };
  globalThis.fetch = hubFetch as typeof fetch;
  setShellTransport(new HubTransport("https://hub.test"));
});

afterAll(() => {
  resetForTests();
  resetMachinesForTests();
  setShellTransport(null);
  globalThis.fetch = realFetch;
  (globalThis as { WebSocket: unknown }).WebSocket = realWebSocket;
});

/** Resolves after `count` microtask turns, so the app reaches its next step. */
async function turns(count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

describe("a hub member's dropped socket", () => {
  test("is opened again by the app, and the thread list comes back with it", async () => {
    await refreshMachines();
    await turns(8);
    expect(sockets.length).toBe(1);
    sockets[0]?.opens();
    await turns(8);
    expect(useMachines.getState().machines[0]?.state).toBe("connected");

    sockets[0]?.drops();
    await turns(8);
    expect(useMachines.getState().machines[0]?.state).toBe("offline");

    // The first attempt is immediate; the backoff only starts after it fails.
    await turns(24);
    expect(sockets.length).toBe(2);
    sockets[1]?.opens();
    await turns(8);
    expect(useMachines.getState().machines[0]?.state).toBe("connected");
  });
});
