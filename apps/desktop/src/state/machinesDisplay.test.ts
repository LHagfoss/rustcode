import { describe, expect, test } from "bun:test";
import { mockMachineStats } from "../acp/mockMachineStats";
import { type MachineStats, nextStats, parseMachineSample } from "./machineStats";
import { MACHINE_LAYOUTS, meterLevel, pickOption, shownMetrics, sortMachines } from "./machinesDisplay";

function stats(extra: Record<string, number>): MachineStats {
  const sample = parseMachineSample({ ...mockMachineStats(), ...extra });
  if (!sample) throw new Error("not a sample");
  return nextStats(null, sample);
}

const FLEET = [
  { local: false, online: false, name: "Arch", stats: stats({ cpuPercent: 99 }) },
  { local: false, online: true, name: "Busy", stats: stats({ cpuPercent: 80, diskUsedBytes: 1 }) },
  { local: true, online: true, name: "Mac", stats: stats({ cpuPercent: 10, diskUsedBytes: 900 }) },
  { local: false, online: true, name: "Alpha", stats: null },
];
const order = (sort: Parameters<typeof sortMachines>[1]) => sortMachines(FLEET, sort).map((m) => m.name);

describe("how the Machines page lists machines", () => {
  test("a machine that is away is last, however busy it was", () => {
    expect(order("default")).toEqual(["Mac", "Alpha", "Busy", "Arch"]);
    expect(order("name")).toEqual(["Alpha", "Busy", "Mac", "Arch"]);
    expect(order("cpu")).toEqual(["Busy", "Mac", "Alpha", "Arch"]);
    expect(order("disk")).toEqual(["Mac", "Busy", "Alpha", "Arch"]);
  });

  test("a stored choice this build does not know falls back to the default", () => {
    expect(pickOption("carousel", MACHINE_LAYOUTS)).toBe("list");
    expect(pickOption("grid", MACHINE_LAYOUTS)).toBe("grid");
    expect(pickOption("list", MACHINE_LAYOUTS)).toBe("list");
    expect(shownMetrics(null).size).toBe(0);
    expect([...shownMetrics(["cpu", "gone"])]).not.toContain("cpu");
    expect(shownMetrics([]).has("engine")).toBe(true);
  });

  test("a meter takes the machine's own warning over its share", () => {
    const { latest } = stats({});
    expect(meterLevel(40, latest, "disk")).toBe("ok");
    expect(meterLevel(80, latest, "disk")).toBe("warn");
    expect(meterLevel(95, latest, "disk")).toBe("high");
    const warned = {
      ...latest,
      warnings: [{ kind: "cpu" as const, severity: "high" as const, summary: "Heavy", detail: "" }],
    };
    expect(meterLevel(40, warned, "cpu")).toBe("high");
    expect(meterLevel(40, warned, "disk")).toBe("ok");
  });
});
