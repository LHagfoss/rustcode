import { describe, expect, test } from "bun:test";
import type { SessionSummary } from "../acp/types";
import { sidebarIdle } from "../state/thread";
import { settledResults } from "./SettledPanel";
import { placeSidebarThread, sidebarShelfOpen } from "./Sidebar";

const DAY = 86_400_000;
const NOW = 100 * DAY;
const SETTLE_MS = 3 * DAY;
const CWD = "/code/app";

function place(
  thread: Partial<SessionSummary>,
  over: Partial<Parameters<typeof placeSidebarThread>[0]> = {},
) {
  const session: SessionSummary = { id: "thread", cwd: CWD, updatedAt: NOW - 60_000, ...thread };
  return placeSidebarThread({
    session,
    marks: {},
    settledKids: new Set(),
    pinned: false,
    snoozed: false,
    needs: false,
    working: false,
    waiting: false,
    fresh: false,
    layout: "top",
    isIdle: sidebarIdle({}, null),
    now: NOW,
    settleMs: SETTLE_MS,
    ...over,
  });
}

function shelves(placed: ReturnType<typeof place>[], stored?: boolean) {
  const activeThreads = placed.filter((row) => row.section === "threads").length;
  const hasIdleSettled = placed.some((row) => row.section === "settled" && !row.markedSettled);
  return sidebarShelfOpen(
    { working: undefined, snoozed: undefined, settled: stored },
    hasIdleSettled,
    activeThreads,
  );
}

describe("the Sidebar's shelves", () => {
  test("idle-settled threads open Settled only when idleness left Threads empty", () => {
    const idle = place({ updatedAt: NOW - 10 * DAY });
    expect(idle).toEqual({ section: "settled", markedSettled: false });
    expect(shelves([idle]).settled).toBe(true);

    const active = place({ id: "active", updatedAt: NOW - 60_000 });
    expect(shelves([active, idle]).settled).toBe(false);
  });

  test("threads marked Settled keep the shelf folded when Threads is empty", () => {
    const done = place({ status: "done", updatedAt: NOW - 10 * DAY });
    expect(done).toEqual({ section: "settled", markedSettled: true });
    expect(shelves([done]).settled).toBe(false);

    const marked = place({ id: "marked" }, { marks: { marked: "done" } });
    expect(marked).toEqual({ section: "settled", markedSettled: true });
    expect(shelves([marked]).settled).toBe(false);
  });

  test("a stored fold choice wins over idleness", () => {
    const idle = place({ updatedAt: NOW - 10 * DAY });
    expect(shelves([idle], false).settled).toBe(false);
    expect(shelves([idle], true).settled).toBe(true);
  });
});

test("remote standalone threads follow the working, snoozed and settled shelves", () => {
  const row = { host: "vps", id: "vps/task", cwd: "/home/lucas/app" };
  expect(place(row, { layout: "shelf", working: true }).section).toBe("working");
  expect(place(row, { layout: "shelf", working: true, snoozed: true }).section).toBe("snoozed");
  expect(place({ ...row, status: "done" }).section).toBe("settled");
});

test("Settled searches and sorts the full project before pagination without changing the saved order", () => {
  const rows = Array.from({ length: 13 }, (_, n) => ({
    id: String(n),
    title: n >= 10 ? "Release" : "Other",
    cwd: n === 11 ? "/code/web" : CWD,
    updatedAt: n,
  }));
  const filters = { project: CWD, query: " RELEASE ", sort: "new" };
  expect(settledResults(rows, filters).map((row) => row.id)).toEqual(["12", "10"]);
  expect(settledResults(rows, { ...filters, sort: "old" }).map((row) => row.id)).toEqual(["10", "12"]);
  expect(settledResults(rows, { project: "", query: "web", sort: "" })[0]?.id).toBe("11");
  expect(rows[0]?.id).toBe("0");
});
