/** `_rustcode/machine/stats` in the mock: a quiet server with the odd burst of traffic. */

import type { JsonObject } from "./jsonrpc";

const GIB = 1024 ** 3;
let received = 4 * GIB;
let sent = 1.2 * GIB;
let cpu = 2;

export function mockMachineStats(): JsonObject {
  const burst = Math.random() < 0.15;
  received += (burst ? 400_000 : 12_000) * Math.random();
  sent += (burst ? 120_000 : 2000) * Math.random();
  cpu = Math.min(100, Math.max(0.5, cpu + (Math.random() - 0.5) * (burst ? 30 : 3)));
  return {
    hostName: "my-env",
    uptimeSecs: 209_000 + Math.floor(performance.now() / 1000),
    load: [0.02, 0.09, 0.07],
    cores: 2,
    cpuPercent: cpu,
    memoryUsedBytes: 2.2 * GIB + Math.random() * 0.05 * GIB,
    memoryTotalBytes: 7.7 * GIB,
    diskUsedBytes: 9 * GIB,
    diskTotalBytes: 24.5 * GIB,
    networkReceivedBytes: Math.round(received),
    networkSentBytes: Math.round(sent),
    sampledAtMs: Date.now(),
  };
}
