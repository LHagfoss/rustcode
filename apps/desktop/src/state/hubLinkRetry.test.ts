import { describe, expect, test } from "bun:test";
import { HUB_LINK_WAITS_MS, startHubLinkRetry } from "./hubLinkRetry";

const repeating = HUB_LINK_WAITS_MS.concat(HUB_LINK_WAITS_MS.slice(-1));

/** Resolves after `count` microtask turns, so the retry loop can reach its next step. */
async function turns(count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

describe("startHubLinkRetry", () => {
  test("keeps trying on a backoff until the link opens again", async () => {
    const waits: number[] = [];
    let attempts = 0;
    let closed = true;
    startHubLinkRetry({
      restart: async () => {
        attempts += 1;
        if (attempts === 3) closed = false;
      },
      stillWanted: () => closed,
      wait: async (ms) => {
        waits.push(ms);
      },
    });
    await turns(10);
    expect(attempts).toBe(3);
    expect(waits).toEqual(HUB_LINK_WAITS_MS.slice(0, 2));
  });

  test("a start that throws still backs off and tries again", async () => {
    const waits: number[] = [];
    let attempts = 0;
    startHubLinkRetry({
      restart: async () => {
        attempts += 1;
        if (attempts > 2) throw new Error("the hub is not reachable");
      },
      stillWanted: () => attempts < 4,
      wait: async (ms) => {
        waits.push(ms);
      },
    });
    await turns(12);
    expect(attempts).toBe(4);
    expect(waits).toEqual(HUB_LINK_WAITS_MS.slice(0, 3));
  });

  test("the last wait repeats for a link that stays down", async () => {
    const waits: number[] = [];
    startHubLinkRetry({
      restart: async () => undefined,
      stillWanted: () => waits.length < HUB_LINK_WAITS_MS.length + 1,
      wait: async (ms) => {
        waits.push(ms);
      },
    });
    await turns(20);
    expect(waits).toEqual(repeating);
  });

  test("an ended loop says so, so the caller keeps nothing for it", async () => {
    let attempts = 0;
    let done = 0;
    startHubLinkRetry({
      restart: async () => {
        attempts += 1;
      },
      stillWanted: () => attempts < 2,
      wait: async () => undefined,
      onDone: () => {
        done += 1;
      },
    });
    await turns(10);
    expect(attempts).toBe(2);
    expect(done).toBe(1);
  });

  test("stopping ends it before the next attempt", async () => {
    let attempts = 0;
    let release = () => {};
    const stop = startHubLinkRetry({
      restart: async () => {
        attempts += 1;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      stillWanted: () => true,
      wait: async () => undefined,
    });
    await turns(4);
    expect(attempts).toBe(1);
    stop();
    release();
    await turns(6);
    expect(attempts).toBe(1);
  });
});
