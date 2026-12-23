import { describe, expect, test } from "bun:test";
import type { Machine, SshStep } from "../state/machines";
import {
  addFailure,
  addressSteps,
  codeSteps,
  filterSshConfigHosts,
  formatSshConfigDetail,
  knownMachine,
  machineChoices,
  machineIds,
  machineOutdated,
  machineRecovery,
  machineRoute,
  machineStatus,
  newMachine,
  recoveryLabel,
  sshDestinations,
  sshProgress,
  updatingStatus,
} from "./machineLabels";

const LAN = { kind: "lan", address: "192.168.1.31:17879", encrypted: false };
const TAILNET = { kind: "tailscale", address: "100.64.0.7:17879", encrypted: true };

function machine(patch: Partial<Machine> = {}): Machine {
  return {
    id: "gw-1",
    name: "Studio",
    platform: "macos",
    version: "1.32.0",
    routes: [LAN],
    route: LAN,
    state: "connected",
    detail: null,
    hint: null,
    retryInSecs: null,
    addedAt: "2026-11-02T09:00:00+00:00",
    lastConnectedAt: null,
    ...patch,
  };
}

describe("machine status", () => {
  test("names the four states people tell apart", () => {
    expect(machineStatus(machine())).toEqual({ kind: "online", label: "Online", tone: "ok" });
    expect(machineStatus(machine({ state: "connecting" })).kind).toBe("connecting");
    expect(machineStatus(machine({ state: "offline" }))).toEqual({
      kind: "offline",
      label: "Offline",
      tone: "warn",
    });
    expect(machineStatus(machine({ state: "needsPairing" })).kind).toBe("attention");
  });

  test("an offline one on its retry clock is connecting, not failed", () => {
    expect(machineStatus(machine({ state: "offline", retryInSecs: 8 }))).toEqual({
      kind: "connecting",
      label: "Reconnecting",
      tone: "idle",
    });
  });

  test("one away for long reads Offline, quietly, while the app keeps retrying", () => {
    const now = Date.parse("2026-12-04T12:00:00Z");
    const away = (lastConnectedAt: string) => machine({ state: "offline", retryInSecs: 30, lastConnectedAt });
    expect(machineStatus(away("2026-12-04T11:55:00Z"), now).label).toBe("Reconnecting");
    expect(machineStatus(away("2026-12-03T22:00:00Z"), now)).toEqual({
      kind: "offline",
      label: "Offline",
      tone: "idle",
    });
    expect(machineStatus(away("2026-12-03T22:00:00Z")).label).toBe("Reconnecting");
  });

  test("one an update from here is restarting says so", () => {
    expect(updatingStatus({ phase: "restarting" }, "offline")?.label).toBe("Restarting");
    expect(updatingStatus({ phase: "installing" }, "connecting")?.label).toBe("Updating");
    expect(updatingStatus({ phase: "restarting" }, "connected")).toBeNull();
    expect(updatingStatus({ phase: "app" }, "offline")).toBeNull();
    expect(updatingStatus(undefined, "offline")).toBeNull();
  });

  test("one that refused says why", () => {
    const status = machineStatus(machine({ state: "unavailable", reason: "version_mismatch" }));
    expect(status.kind).toBe("attention");
    expect(status.label).toBe("Version mismatch");
  });
});

describe("machine route", () => {
  test("the address leads, then the network and whether it is encrypted", () => {
    expect(machineRoute(machine())).toBe("192.168.1.31:17879 · LAN · Unencrypted");
    expect(machineRoute(machine({ route: TAILNET, routes: [TAILNET] }))).toBe(
      "100.64.0.7:17879 · Tailscale · Encrypted",
    );
  });
});

describe("recovery", () => {
  test("each state offers the one action that brings it back", () => {
    expect(machineRecovery(machine())).toBeNull();
    expect(machineRecovery(machine({ state: "connecting" }))).toBeNull();
    expect(machineRecovery(machine({ state: "stopped" }))).toBe("connect");
    expect(machineRecovery(machine({ state: "offline" }))).toBe("reconnect");
    expect(machineRecovery(machine({ state: "unavailable" }))).toBe("reconnect");
    expect(machineRecovery(machine({ state: "needsPairing" }))).toBe("pair");
    expect(recoveryLabel("pair")).toBe("Pair again");
    expect(recoveryLabel("reconnect")).toBe("Reconnect");
    expect(recoveryLabel("connect")).toBe("Connect");
  });
});

describe("the new-thread selector's choices", () => {
  const nameOf = (entry: Machine) => entry.displayName ?? entry.name;

  test("this computer first, then each machine", () => {
    const choices = machineChoices(
      [machine(), machine({ id: "gw-2", name: "Box" })],
      { name: "My Mac" },
      nameOf,
    );
    expect(choices.map((choice) => choice.name)).toEqual(["My Mac", "Studio", "Box"]);
    expect(choices[0]).toMatchObject({ id: "", available: true, detail: "This computer" });
    expect(choices[1]).toMatchObject({ id: "gw-1", available: true });
    expect(choices[1]?.detail).toBe("192.168.1.31:17879 · LAN · Unencrypted");
  });

  test("one that is away is listed with why, and cannot be chosen", () => {
    const [, away, paused] = machineChoices(
      [machine({ state: "offline" }), machine({ id: "gw-2", paused: true })],
      { name: "My Mac" },
      nameOf,
    );
    expect(away).toMatchObject({ available: false, detail: "Offline" });
    expect(paused).toMatchObject({ available: false, detail: "Paused for new threads" });
  });

  test("uses the name the user gave it", () => {
    const [, named] = machineChoices([machine({ displayName: "Office Mac" })], { name: "My Mac" }, nameOf);
    expect(named?.name).toBe("Office Mac");
  });

  test("appends live route latency when available", () => {
    const probed = machine({
      route: {
        ...LAN,
        probe: { outcome: "reachable", latencyMs: 7, detail: null, at: "2026-12-04T10:00:00Z" },
      },
    });
    const [, studio] = machineChoices([probed], { name: "My Mac" }, nameOf);
    expect(studio?.detail).toBe("192.168.1.31:17879 · LAN · Unencrypted · 7 ms");
  });
});

describe("add machine progress", () => {
  test("a connect code runs, then fails on its first step", () => {
    expect(codeSteps(true, false)[0]?.state).toBe("running");
    expect(codeSteps(false, true)[0]?.state).toBe("failed");
    expect(codeSteps(false, false).every((step) => step.state === "todo")).toBe(true);
  });

  test("an address moves through ask, accept, code and pair", () => {
    const states = (stage: "waiting" | "code" | "pairing" | null, failed = false) =>
      addressSteps(stage, failed, "Studio").map((step) => step.state);
    expect(states(null)).toEqual(["todo", "todo", "todo", "todo"]);
    expect(states("waiting")).toEqual(["done", "running", "todo", "todo"]);
    expect(states("code")).toEqual(["done", "done", "running", "todo"]);
    expect(states("pairing")).toEqual(["done", "done", "done", "running"]);
    expect(states("pairing", true)).toEqual(["done", "done", "done", "failed"]);
    expect(states(null, true)).toEqual(["failed", "todo", "todo", "todo"]);
    expect(addressSteps("waiting", false, "Studio")[1]?.label).toBe("Accept the request on Studio");
  });

  test("ssh lists every step while it runs and stops at the one that failed", () => {
    const steps: SshStep[] = [
      { step: "sign_in", state: "done", label: "Signed in" },
      { step: "check", state: "failed", label: "RustCode is missing", detail: "not found" },
    ];
    const running = sshProgress([steps[0]!], true);
    expect(running.map((step) => step.key)).toEqual(["sign_in", "check", "install", "start", "pair"]);
    expect(running[1]?.state).toBe("todo");
    const failed = sshProgress(steps, false);
    expect(failed.map((step) => step.state)).toEqual(["done", "failed"]);
    expect(failed[1]?.detail).toBeNull();
    expect(sshProgress([], false)).toEqual([]);
  });

  test("ssh lists the pair back step only for mutual access, or once it has run", () => {
    const first: SshStep[] = [{ step: "sign_in", state: "done", label: "Signed in" }];
    expect(sshProgress(first, true).map((step) => step.key)).not.toContain("pair_back");
    const mutual = sshProgress(first, true, true).map((step) => step.key);
    expect(mutual.at(-1)).toBe("pair_back");
    const ran: SshStep[] = [
      { step: "pair", state: "done", label: "Paired" },
      { step: "pair_back", state: "failed", label: "Letting box reach this computer", detail: "no route" },
    ];
    const failed = sshProgress(ran, false);
    expect(failed.map((step) => [step.key, step.state])).toEqual([
      ["pair", "done"],
      ["pair_back", "failed"],
    ]);
  });
});

describe("failures", () => {
  test("keeps secure address advice and removes only the trailing transport issue", () => {
    const advice = "Dial a LAN, Tailscale or VPN address, or the machine's `wss://` public address, instead";
    expect(addFailure("address", `${advice} (#2651)`).detail).toBe(advice);
    expect(addFailure("address", `${advice} (#2652)`).detail).toBe(`${advice} (#2652)`);
    expect(addFailure("address", `(#2651) ${advice}`).detail).toBe(`(#2651) ${advice}`);
  });

  test("say what failed, the plain error and the next thing to try, per method", () => {
    const code = addFailure("code", "The code was refused.\n  Ask for a new one.");
    expect(code.title).toBe("Could not connect with that code");
    expect(code.detail).toBe("The code was refused. Ask for a new one.");
    expect(addFailure("ssh", "x").hint).toContain("ssh-add");
    expect(addFailure("address", "x").title).toBe("Could not reach that address");
  });
});

describe("SSH config discovery helpers", () => {
  const HOSTS = [
    { alias: "prod-vps", hostname: "100.64.0.10", user: "lucas", port: null },
    { alias: "gpu-box", hostname: "gpu.ts.net", user: "root", port: 2222 },
    { alias: "staging-vps", hostname: "10.0.1.40", user: "deploy", port: 22 },
  ];

  test("formats user, host, and non-default port", () => {
    expect(formatSshConfigDetail(HOSTS[0]!)).toBe("lucas@100.64.0.10");
    expect(formatSshConfigDetail(HOSTS[1]!)).toBe("root@gpu.ts.net:2222");
    expect(formatSshConfigDetail(HOSTS[2]!)).toBe("deploy@10.0.1.40");
  });

  test("filters already-saved SSH destinations and ranks prefix matches before substrings", () => {
    const saved = [
      machine({
        routes: [{ kind: "ssh", address: "prod-vps", encrypted: true, sshDestination: "prod-vps" }],
        route: null,
      }),
    ];
    const taken = sshDestinations(saved);
    expect(taken).toEqual(["prod-vps"]);
    expect(filterSshConfigHosts(HOSTS, taken, "").map((h) => h.alias)).toEqual(["gpu-box", "staging-vps"]);
    expect(filterSshConfigHosts(HOSTS, [], "vps").map((h) => h.alias)).toEqual(["prod-vps", "staging-vps"]);
    expect(filterSshConfigHosts(HOSTS, [], "st").map((h) => h.alias)).toEqual(["staging-vps"]);
    expect(filterSshConfigHosts(HOSTS, [], "root@gpu").map((h) => h.alias)).toEqual([]);
    expect(filterSshConfigHosts(HOSTS, [], "root").map((h) => h.alias)).toEqual(["gpu-box"]);
  });
});

describe("a new machine", () => {
  test("is the one that was not there when the dialog opened", () => {
    const before = machineIds([machine()]);
    expect(newMachine([machine()], before)).toBeNull();
    const fresh = machine({ id: "gw-2", name: "Box" });
    expect(newMachine([machine(), fresh], before)?.id).toBe("gw-2");
  });

  test("is none when several appeared at once", () => {
    const before = machineIds([]);
    expect(newMachine([machine(), machine({ id: "gw-2" })], before)).toBeNull();
  });
});

describe("an outdated machine", () => {
  test("is older than this app; a newer, equal, unknown or development version is not", () => {
    expect(machineOutdated("1.32.0", "1.33.0")).toBe(true);
    expect(machineOutdated("1.33.0", "1.33.0")).toBe(false);
    expect(machineOutdated("1.34.0", "1.33.0")).toBe(false);
    expect(machineOutdated(null, "1.33.0")).toBe(false);
    expect(machineOutdated("1.32.0", null)).toBe(false);
    // A `tauri dev` build reports 0.1.0, which would make every machine look old.
    expect(machineOutdated("1.32.0", "0.1.0")).toBe(false);
  });
});

describe("a machine known through another", () => {
  test("shows what is known of it and who told us, and is outdated by the same rule", () => {
    const now = Date.parse("2026-11-13T13:00:00Z");
    const row = knownMachine(
      {
        hostId: "gw-pi",
        name: "Raspberry Pi",
        nameUpdatedAt: null,
        platform: "linux",
        version: "1.26.0",
        lastSeenAt: "2026-11-13T10:00:00Z",
        via: "gw-studio",
      },
      "Studio",
      "1.33.0",
      now,
    );
    expect(row.name).toBe("Raspberry Pi");
    expect(row.facts).toEqual(["Linux", "RustCode 1.26.0", "Last seen 3 hours ago"]);
    expect(row.via).toBe("Studio");
    expect(row.outdated).toBe(true);
  });

  test("says nothing it does not know", () => {
    const row = knownMachine(
      {
        hostId: "gw-x",
        name: "Box",
        nameUpdatedAt: null,
        platform: "unknown",
        version: null,
        lastSeenAt: null,
        via: null,
      },
      null,
      "1.33.0",
      Date.now(),
    );
    expect(row.facts).toEqual([]);
    expect(row.outdated).toBe(false);
  });
});
