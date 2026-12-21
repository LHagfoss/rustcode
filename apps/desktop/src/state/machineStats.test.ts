import { expect, test } from "bun:test";
import { RpcError } from "../acp/jsonrpc";
import {
  engineHealth,
  formatBytePair,
  formatBytes,
  formatUptime,
  machineWarningSeverity,
  nextStats,
  parseMachineSample,
  statsErrorText,
} from "./machineStats";

const answer = (at: number, rx: number, tx: number) => ({
  hostName: "my-env",
  uptimeSecs: 209_000,
  load: [0.02, 0.09, 0.07],
  cores: 2,
  cpuPercent: 1,
  memoryUsedBytes: 2 * 1024 ** 3,
  memoryTotalBytes: 8 * 1024 ** 3,
  diskUsedBytes: 9 * 1024 ** 3,
  diskTotalBytes: 24 * 1024 ** 3,
  networkReceivedBytes: rx,
  networkSentBytes: tx,
  sampledAtMs: at,
});

test("two answers make a network rate, and a counter that went back reads as no traffic", () => {
  const first = nextStats(null, parseMachineSample(answer(1000, 10_000, 5000))!);
  expect(first.memory).toEqual([25]);
  expect(first.down).toEqual([]);
  const second = nextStats(first, parseMachineSample(answer(3000, 30_000, 5000))!);
  expect(second.down).toEqual([10_000]);
  expect(second.up).toEqual([0]);
  const reset = nextStats(second, parseMachineSample(answer(5000, 100, 100))!);
  expect(reset.down.at(-1)).toBe(0);
  expect(reset.cpu).toHaveLength(3);
});

test("the engine's own memory and runtime lag, and an older engine without them", () => {
  const sample = parseMachineSample({
    ...answer(0, 0, 0),
    engineMemoryBytes: 84 * 1024 ** 2,
    engineLagMs: 0.4,
  })!;
  expect(sample.engineMemoryBytes).toBe(84 * 1024 ** 2);
  expect(sample.engineLagMs).toBe(0.4);
  const older = parseMachineSample(answer(0, 0, 0))!;
  expect(older.engineMemoryBytes).toBe(0);
  expect(older.engineLagMs).toBeNull();
  expect(engineHealth(sample)).toBe("Engine 84.0 MiB · 0.4 ms lag");
  expect(engineHealth({ ...sample, engineLagMs: 1234 })).toBe("Engine 84.0 MiB · 1.2 s lag");
  expect(engineHealth(older)).toBeNull();
});

test("history keeps only the newest samples", () => {
  let stats = nextStats(null, parseMachineSample(answer(0, 0, 0))!, 3);
  for (let i = 1; i <= 5; i++) stats = nextStats(stats, parseMachineSample(answer(i * 1000, i, i))!, 3);
  expect(stats.cpu).toHaveLength(3);
  expect(stats.down).toHaveLength(3);
});

test("a broken answer is no sample and wild numbers are bounded", () => {
  expect(parseMachineSample({ error: "nope" })).toBeNull();
  const wild = parseMachineSample({ sampledAtMs: 1, cpuPercent: 900, cores: -3, load: "x" })!;
  expect(wild.cpuPercent).toBe(100);
  expect(wild.cores).toBe(1);
  expect(wild.load).toEqual([0, 0, 0]);
});

test("bytes and uptime read as the card shows them", () => {
  expect(formatBytes(906)).toBe("906 B");
  expect(formatBytes(8.4 * 1024)).toBe("8.4 KiB");
  expect(formatBytes(24.5 * 1024 ** 3)).toBe("24.5 GiB");
  expect(formatUptime(2 * 86_400 + 10 * 3600 + 59)).toBe("2d 10h");
  expect(formatUptime(3 * 3600 + 12 * 60)).toBe("3h 12m");
  expect(formatUptime(300)).toBe("5m");
});

test("an engine without machine stats says it is too old, not the method's name", () => {
  const notFound = new RpcError(-32601, "Method not found", "_rustcode/machine/stats");
  expect(statsErrorText(notFound)).toBe(
    "This machine's RustCode is too old for live stats. Update it to see them.",
  );
  expect(statsErrorText(new Error("the engine is not connected"))).toBe("the engine is not connected");
});

test("engine-supplied pressure and warnings are preserved verbatim", () => {
  const sample = parseMachineSample({
    ...answer(1000, 0, 0),
    pressure: "high",
    warnings: [
      {
        kind: "memory",
        severity: "high",
        summary: "Memory nearly full",
        detail: "96% used (320.0 MiB free)",
      },
    ],
  })!;
  expect(sample.pressure).toBe("high");
  expect(sample.warnings).toEqual([
    {
      kind: "memory",
      severity: "high",
      summary: "Memory nearly full",
      detail: "96% used (320.0 MiB free)",
    },
  ]);
});

test("older engines without pressure fields fall back to client-side assessment", () => {
  const quiet = parseMachineSample(answer(1000, 0, 0))!;
  expect(quiet.pressure).toBe("ok");
  expect(quiet.warnings).toEqual([]);

  const elevated = parseMachineSample({
    ...answer(2000, 0, 0),
    cpuPercent: 92,
    load: [3.2, 2.5, 1.8],
    memoryUsedBytes: 7 * 1024 ** 3,
    memoryTotalBytes: 8 * 1024 ** 3,
    diskUsedBytes: 90 * 1024 ** 3,
    diskTotalBytes: 100 * 1024 ** 3,
    engineLagMs: 180,
  })!;
  expect(elevated.pressure).toBe("warn");
  expect(elevated.warnings.map((w) => w.kind)).toEqual(["memory", "disk", "cpu", "engine_lag"]);

  const severe = parseMachineSample({
    ...answer(3000, 0, 0),
    cpuPercent: 98,
    load: [5.5, 4.0, 3.0],
    memoryUsedBytes: 7.7 * 1024 ** 3,
    memoryTotalBytes: 8 * 1024 ** 3,
    diskUsedBytes: 97 * 1024 ** 3,
    diskTotalBytes: 100 * 1024 ** 3,
    engineLagMs: 620,
  })!;
  expect(severe.pressure).toBe("high");
  expect(severe.warnings.every((w) => w.severity === "high")).toBe(true);
});

test("compact byte pairs share the total's unit and round large numbers", () => {
  expect(formatBytePair(2.2 * 1024 ** 3, 7.7 * 1024 ** 3)).toBe("2.2 / 7.7 GiB");
  expect(formatBytePair(420 * 1024 ** 3, 500 * 1024 ** 3)).toBe("420 / 500 GiB");
  expect(formatBytePair(512, 1024)).toBe("0.5 / 1.0 KiB");
});

test("warning severity picks the highest alert for one resource kind", () => {
  const warnings = [
    { kind: "disk" as const, severity: "warn" as const, summary: "Low disk", detail: "" },
    { kind: "disk" as const, severity: "high" as const, summary: "Disk full", detail: "" },
    { kind: "memory" as const, severity: "warn" as const, summary: "Pressure", detail: "" },
  ];
  expect(machineWarningSeverity(warnings, "disk")).toBe("high");
  expect(machineWarningSeverity(warnings, "memory")).toBe("warn");
  expect(machineWarningSeverity(warnings, "cpu")).toBeNull();
});
