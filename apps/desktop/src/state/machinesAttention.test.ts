import { describe, expect, test } from "bun:test";
import { hasUnseenAttention, nextSeenAttention } from "./machinesAttention";

const offline = { id: "a", state: "offline" as const };
const connected = { id: "b", state: "connected" as const };
const stopped = { id: "c", state: "stopped" as const };

describe("machines attention", () => {
  test("an offline machine warns until the Machines page is viewed", () => {
    expect(hasUnseenAttention([offline, connected], [])).toBe(true);
    const seen = nextSeenAttention([offline, connected], [], true);
    expect(seen).toEqual(["a"]);
    expect(hasUnseenAttention([offline, connected], seen)).toBe(false);
  });

  test("a stopped machine never warns", () => {
    expect(hasUnseenAttention([stopped], [])).toBe(false);
    expect(nextSeenAttention([stopped], [], true)).toEqual([]);
  });

  test("a machine that reconnects warns again on its next drop", () => {
    const seen = nextSeenAttention([{ id: "a", state: "connected" }], ["a"], false);
    expect(seen).toEqual([]);
    expect(hasUnseenAttention([offline], seen)).toBe(true);
  });

  test("an empty list at launch keeps what was seen", () => {
    expect(nextSeenAttention([], ["a"], false)).toEqual(["a"]);
  });

  test("another machine dropping warns even when one was seen", () => {
    const second = { id: "d", state: "offline" as const };
    expect(hasUnseenAttention([offline, second], ["a"])).toBe(true);
  });
});
