/** `_rustcode/machine/memory` in the mock: a few harnesses, the last one between threads. */

import type { JsonObject } from "./jsonrpc";

const MIB = 1024 ** 2;

function tree(processes: [name: string, count: number, mib: number][]): JsonObject {
  return {
    bytes: processes.reduce((sum, [, , mib]) => sum + mib * MIB, 0),
    processes: processes.map(([name, count, mib]) => ({ name, count, bytes: mib * MIB })),
  };
}

export function mockMachineMemory(threads: string[]): JsonObject {
  return {
    engineBytes: 84 * MIB,
    harnesses: [
      {
        pid: 4100,
        harness: "claude-code",
        thread: threads[0] ?? null,
        ...tree([
          ["tdash-viewer", 1, 433],
          ["claude", 1, 249],
          ["node", 3, 62],
          ["npm", 3, 29],
        ]),
      },
      {
        pid: 4200,
        harness: "codex",
        thread: threads[1] ?? null,
        ...tree([
          ["codex", 1, 118],
          ["node", 2, 41],
        ]),
      },
      { pid: 4300, harness: "opencode", thread: null, ...tree([["opencode", 1, 96]]) },
    ],
    other: tree([["node", 2, 38]]),
  };
}
