import { describe, expect, test } from "bun:test";
import { Method } from "../acp/types";
import {
  DEFAULT_EVERY,
  type LiveAnswer,
  LiveFeed,
  type LiveRequest,
  liveEvery,
  liveRequest,
  MAX_WATCHES,
} from "./live";
import { buildPage, pageTheme } from "./page";

async function settle() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

function feed(allowed: () => string | null = () => null) {
  const asked: LiveRequest[] = [];
  const answers: LiveAnswer[] = [];
  const live = new LiveFeed(
    async (request) => {
      asked.push(request);
      return { rows: [{ n: asked.length }] };
    },
    (answer) => answers.push(answer),
    allowed,
  );
  return { live, asked, answers };
}

const watch = (id: string, every = 1000) => ({
  type: "live-watch",
  id,
  source: "query",
  params: { sql: "select 1" },
  every,
});

describe("live sources", () => {
  test("a query becomes one read-only data query with a bounded limit", () => {
    expect(liveRequest("query", { sql: " select 1 ", limit: 9999 })).toEqual({
      method: Method.dataQuery,
      params: { sql: "select 1", limit: 500 },
    });
    expect(liveRequest("usage", { groupBy: "model" })).toEqual({
      method: Method.dataUsage,
      params: { groupBy: "model" },
    });
  });

  test("an unknown source or a query without SQL is refused with a reason", () => {
    expect(liveRequest("shell", {})).toContain("unknown live source");
    expect(liveRequest("toString", {})).toContain("unknown live source");
    expect(liveRequest("query", {})).toBe("query needs { sql }");
  });

  test("an interval is never under a second", () => {
    expect(liveEvery(10)).toBe(1000);
    expect(liveEvery(undefined)).toBe(DEFAULT_EVERY);
    expect(liveEvery(2500)).toBe(2500);
  });
});

describe("LiveFeed", () => {
  test("nothing is asked while the view is out of sight", async () => {
    const { live, asked } = feed();
    live.receive(watch("w1"), 0);
    live.receive({ type: "live-read", id: "r1", source: "query", params: { sql: "select 1" } }, 0);
    live.tick(10_000);
    await settle();
    expect(asked).toHaveLength(0);
  });

  test("an active view is answered at once, then once per interval", async () => {
    const { live, asked, answers } = feed();
    live.setActive(true, 0);
    live.receive(watch("w1", 1000), 0);
    await settle();
    expect(answers).toEqual([{ type: "live-data", id: "w1", value: { rows: [{ n: 1 }] } }]);
    live.tick(500);
    await settle();
    expect(asked).toHaveLength(1);
    live.tick(1000);
    await settle();
    expect(asked).toHaveLength(2);
  });

  test("leaving pauses polling and coming back refreshes at once", async () => {
    const { live, asked } = feed();
    live.setActive(true, 0);
    live.receive(watch("w1", 5000), 0);
    await settle();
    live.setActive(false, 100);
    live.tick(60_000);
    await settle();
    expect(asked).toHaveLength(1);
    live.setActive(true, 60_100);
    await settle();
    expect(asked).toHaveLength(2);
  });

  test("a read waiting out of sight is answered when the view comes into sight", async () => {
    const { live, answers } = feed();
    live.receive({ type: "live-read", id: "r1", source: "usage", params: {} }, 0);
    await settle();
    expect(answers).toHaveLength(0);
    live.setActive(true, 1);
    await settle();
    expect(answers.map((a) => a.id)).toEqual(["r1"]);
  });

  test("a stopped watch is not asked again", async () => {
    const { live, asked } = feed();
    live.setActive(true, 0);
    live.receive(watch("w1"), 0);
    live.receive({ type: "live-stop", id: "w1" }, 0);
    live.tick(5000);
    await settle();
    expect(asked).toHaveLength(1);
    expect(live.watching).toBe(0);
  });

  test("a page keeps a bounded number of watches", () => {
    const { live, answers } = feed();
    for (let i = 0; i <= MAX_WATCHES; i++) live.receive(watch(`w${i}`), 0);
    expect(live.watching).toBe(MAX_WATCHES);
    expect(answers.at(-1)?.error).toContain("at most");
  });

  test("without the cross-project setting the page is told why and nothing is read", async () => {
    const { live, asked, answers } = feed(() => "needs the setting");
    live.setActive(true, 0);
    live.receive(watch("w1"), 0);
    await settle();
    expect(asked).toHaveLength(0);
    expect(answers).toEqual([{ type: "live-data", id: "w1", error: "needs the setting" }]);
  });

  test("answers arriving after the page closed are dropped", async () => {
    const { live, answers } = feed();
    live.setActive(true, 0);
    live.receive(watch("w1"), 0);
    live.close();
    await settle();
    expect(answers).toHaveLength(0);
  });
});

describe("page runtime", () => {
  test("the page exposes rustcode.live and rustcode.read", () => {
    const html = buildPage(
      "<p>hi</p>",
      "tok",
      pageTheme("light", () => "#000"),
    );
    expect(html).toContain("live(source, params, callback, every)");
    expect(html).toContain("read(source, params)");
    expect(html).toContain("[data-rc-live]");
  });
});
