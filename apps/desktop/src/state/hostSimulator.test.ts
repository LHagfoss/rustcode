/**
 * Simulator tools across machines: a thread on a paired Linux machine names
 * this Mac, and the app runs the call on this Mac's engine.
 */

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { JsonObject } from "../acp/jsonrpc";
import { MockTransport } from "../acp/mock";
import type { Transport } from "../acp/transport";
import { answerOrchestration } from "./host";
import { SIMULATOR_CALL } from "./hostSimulator";
import { type Machine, resetMachinesForTests, useMachines } from "./machines";
import { parseCall } from "./orchestrationCalls";
import { connect, resetForTests, useApp, watchMachineConnection } from "./store";
import { threadKey } from "./threadKeys";

const VPS = "gw-vps-001122334455";
const REMOTE_SESSION = "vps-thread-1";

function vpsMachine(): Machine {
  return {
    id: VPS,
    name: "Ubuntu VPS",
    platform: "linux",
    routes: [{ kind: "overlay", address: "100.64.0.10:17879", encrypted: true }],
    route: { kind: "overlay", address: "100.64.0.10:17879", encrypted: true },
    state: "connected",
    detail: null,
    hint: null,
    version: "1.57.0",
    retryInSecs: null,
    addedAt: "2026-12-01T09:00:00+00:00",
    lastConnectedAt: "2026-12-01T09:00:00+00:00",
  };
}

class SimulatorEngine implements Transport {
  readonly name = "mock";
  private readonly mock = new MockTransport({ delayMs: 0 });
  private handlers: Parameters<Transport["start"]>[0] | null = null;
  readonly calls: JsonObject[] = [];
  answer: (params: JsonObject) => JsonObject = () => ({});

  async start(handlers: Parameters<Transport["start"]>[0]): Promise<void> {
    this.handlers = handlers;
    await this.mock.start(handlers);
  }

  send(line: string): void {
    const message = JSON.parse(line) as { id?: number | string; method?: string; params?: JsonObject };
    if (message.method === SIMULATOR_CALL && message.id !== undefined) {
      const params = message.params ?? {};
      this.calls.push(params);
      const result = this.answer(params);
      queueMicrotask(() => {
        this.handlers?.({ type: "line", line: JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) });
      });
      return;
    }
    this.mock.send(line);
  }

  async restart(): Promise<void> {
    await this.mock.restart();
  }

  async stop(): Promise<void> {
    await this.mock.stop();
  }
}

describe("simulator tools on another machine", () => {
  afterAll(() => {
    resetForTests();
    resetMachinesForTests();
  });

  beforeEach(() => {
    watchMachineConnection(VPS, null);
    resetForTests();
  });

  async function bootThisMac(answer: (params: JsonObject) => JsonObject): Promise<SimulatorEngine> {
    const engine = new SimulatorEngine();
    engine.answer = answer;
    await connect(engine);
    useMachines.setState({ machines: [vpsMachine()] });
    const remoteKey = threadKey(VPS, REMOTE_SESSION);
    useApp.setState((s) => ({
      sessions: [
        ...s.sessions,
        { id: remoteKey, title: "Test the login screen", cwd: "/srv/app", updatedAt: Date.now() },
      ],
    }));
    return engine;
  }

  test("parseCall keeps the simulator tool, its arguments and the machine", () => {
    expect(
      parseCall({
        tool: "simulator_control",
        args: { device: "iPhone 16", action: "tap", x: 10, y: 20, machine: "Main Mac" },
      }),
    ).toEqual({
      tool: "simulator",
      simulatorTool: "simulator_control",
      args: { device: "iPhone 16", action: "tap", x: 10, y: 20, machine: "Main Mac" },
      machine: "Main Mac",
    });
  });

  test("a thread on the VPS runs a screenshot on this Mac's engine", async () => {
    const engine = await bootThisMac(() => ({
      device: "UDID-1",
      width: 540,
      height: 1170,
      after: { data: "abc" },
    }));
    const answer = await answerOrchestration(
      {
        sessionId: REMOTE_SESSION,
        tool: "simulator_screenshot",
        args: { device: "UDID-1", machine: "local" },
      },
      VPS,
    );
    expect(answer.error).toBeUndefined();
    expect(answer.width).toBe(540);
    expect(answer.machine_id).toBe("local");
    expect(engine.calls).toEqual([{ tool: "simulator_screenshot", args: { device: "UDID-1" } }]);
  });

  test("the device's own error comes back as a failure", async () => {
    await bootThisMac(() => ({ error: "Boot this emulator first" }));
    const answer = await answerOrchestration(
      {
        sessionId: REMOTE_SESSION,
        tool: "simulator_describe",
        args: { device: "avd:Pixel", machine: "local" },
      },
      VPS,
    );
    expect(answer.error).toMatchObject({ code: "failed", message: "Boot this emulator first" });
  });

  test("an unknown machine is refused before anything runs", async () => {
    const engine = await bootThisMac(() => ({}));
    const answer = await answerOrchestration(
      { sessionId: REMOTE_SESSION, tool: "simulator_devices", args: { machine: "Nowhere" } },
      VPS,
    );
    expect(answer.error).toBeDefined();
    expect(engine.calls).toHaveLength(0);
  });
});
