// What the app says about a machine, without a window: the glyph a platform
// gets, the state and the line under a machine's name, the last error in words,
// and the version sentence when the two ends differ.

import { describe, expect, test } from "bun:test";
import { parseRemoteStatus } from "../acp/remote";
import { devicePlatform, deviceStatus, machineAccess, versionLine } from "./deviceRows";
import { DEV_APP_VERSION, pairBackNotice } from "./machines";

const LINUX = "gw-7c1d9e4f2a8b6d30";

describe("a device's glyph", () => {
  test("is named the way people say it", () => {
    expect(devicePlatform("macos")).toBe("Mac");
    expect(devicePlatform("windows")).toBe("Windows");
    expect(devicePlatform("linux")).toBe("Linux");
    expect(devicePlatform("beos")).toBe("Beos");
    expect(devicePlatform("unknown")).toBe("Unknown platform");
  });
});

describe("a device's chip", () => {
  test("says the state, and the tone follows it", () => {
    expect(deviceStatus({ state: "connected", retryInSecs: null })).toEqual({
      label: "Connected",
      tone: "ok",
    });
    expect(deviceStatus({ state: "connecting", retryInSecs: null })).toEqual({
      label: "Connecting",
      tone: "idle",
    });
    expect(deviceStatus({ state: "offline", retryInSecs: null })).toEqual({
      label: "Offline",
      tone: "warn",
    });
    // The shell retries it on its own: reconnecting, not a failure to act on.
    expect(deviceStatus({ state: "offline", retryInSecs: 4 })).toEqual({
      label: "Reconnecting…",
      tone: "idle",
    });
    // It answered and would not serve: the chip says what it said, as a warning to act on.
    expect(deviceStatus({ state: "unavailable", retryInSecs: 8, reason: "server_not_running" })).toEqual({
      label: "Server not running",
      tone: "warn",
    });
    expect(deviceStatus({ state: "unavailable", retryInSecs: 8, reason: "version_mismatch" }).label).toBe(
      "Version mismatch",
    );
    expect(deviceStatus({ state: "needsPairing", retryInSecs: null })).toEqual({
      label: "Needs pairing",
      tone: "bad",
    });
    expect(deviceStatus({ state: "stopped", retryInSecs: null })).toEqual({
      label: "Not connected",
      tone: "idle",
    });
  });
});

describe("two versions", () => {
  test("say which machine runs which", () => {
    expect(versionLine("Studio", "1.29.0", "1.29.1", "This Mac")).toBe("Studio runs 1.29.0, this Mac 1.29.1");
    expect(versionLine("Studio", "1.29.2", "1.29.1", "This PC")).toBe("Studio runs 1.29.2, this PC 1.29.1");
  });

  test("are quiet when they agree, are unknown, or the app is a dev build", () => {
    expect(versionLine("Studio", "1.29.1", "1.29.1", "This Mac")).toBeNull();
    expect(versionLine("Studio", null, "1.29.1", "This Mac")).toBeNull();
    expect(versionLine("Studio", "1.29.0", null, "This Mac")).toBeNull();
    expect(versionLine("Studio", "1.29.0", DEV_APP_VERSION, "This Mac")).toBeNull();
  });
});

describe("access between this computer and a machine", () => {
  const machine = { id: LINUX, name: "Arch", displayName: null, state: "connected" as const };
  const device = (hostId: string | undefined) => ({
    id: "dev-1",
    name: "Arch",
    kind: "desktop" as const,
    platform: "linux",
    hostId,
  });

  test("a machine this computer reaches and nothing reaches back is one way", () => {
    const access = machineAccess(machine, []);
    expect(access.label).toBe("One way");
    expect(access.outbound).toBe(true);
    expect(access.inbound).toBeNull();
    expect(access.inboundText).toContain("cannot reach this computer");
  });

  test("a paired device with the machine's host id makes it both ways, and only that one", () => {
    expect(machineAccess(machine, [device("gw-other")]).inbound).toBeNull();
    const both = machineAccess(machine, [device("gw-other"), device(LINUX)]);
    expect(both.label).toBe("Both ways");
    expect(both.inbound?.id).toBe("dev-1");
    expect(both.inboundText).toContain("Revoke");
  });

  test("each direction is judged alone: an ended pairing here leaves the one there", () => {
    const ended = machineAccess({ ...machine, state: "needsPairing" }, [device(LINUX)]);
    expect(ended.label).toBe("One way");
    expect(ended.outbound).toBe(false);
    expect(ended.outboundText).toContain("Pair it again");
    expect(machineAccess({ ...machine, state: "needsPairing" }, []).label).toBe("No access");
  });

  test("a failed pair back says the pairing is one way and why", () => {
    const notice = pairBackNotice("Arch", " Arch could not reach this computer. ");
    expect(notice).toContain("one way");
    expect(notice).toEndWith("Arch could not reach this computer.");
  });
});

test("a paired computer's access level reads in its Access row", () => {
  const machine = { id: "studio", name: "Studio", state: "connected" as const };
  const device = (access?: "read" | "threads" | "full") => ({
    id: "d1",
    name: "Studio",
    kind: "desktop" as const,
    platform: "macos",
    hostId: "studio",
    ...(access ? { access } : {}),
  });
  expect(machineAccess(machine, [device("read")]).inboundText).toContain("can read threads on this computer");
  expect(machineAccess(machine, [device("threads")]).inboundText).toContain("not change its settings");
  expect(machineAccess(machine, [device()]).inboundText).toContain("can see and run all threads");
  expect(parseRemoteStatus({ devices: [{ id: "d1", access: "threads" }] }).devices[0]?.access).toBe(
    "threads",
  );
});
