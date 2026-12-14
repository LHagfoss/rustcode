import { describe, expect, test } from "bun:test";
import { moveBy } from "./sidebarOrder";
import {
  cleanFolds,
  contextRow,
  hiddenKind,
  isNestedKey,
  keepListed,
  listedPicks,
  listSpread,
  nestedKey,
  nextRow,
  type OrderKey,
  opensRowMenu,
  type Placement,
  pendingRowStatus,
  placeSetup,
  placeThread,
  rangeRows,
  rowIdOf,
  rowKeyAction,
  rowRecedes,
  rowStatus,
  rowVariant,
  SHELF_DEFAULT_OPEN,
  sectionsOf,
  settledShelfDefault,
  shelfOpen,
  shelfRows,
  sortSection,
  visibleRows,
  workingLabel,
} from "./sidebarRows";

const ROWS = ["a", "b", "c", "d", "e"];

describe("the rows the list draws", () => {
  // A local parent with its open remote delegate under it, other rows between that and the
  // delegate's own row in its machine's group.
  const twice = [
    {
      id: "threads",
      groups: [
        { key: "local", rows: [{ id: "parent" }, { id: nestedKey("host/1") }, { id: "other" }] },
        { key: "host", rows: [{ id: "host/0" }, { id: "host/1" }, { id: "host/2" }] },
      ],
    },
  ];

  test("a delegate drawn twice has a key per place, so every row is a stop", () => {
    const rows = visibleRows(twice);
    expect(rows).toEqual(["parent", "nested:host/1", "other", "host/0", "host/1", "host/2"]);
    expect(new Set(rows).size).toBe(rows.length);
    expect(rows.map(rowIdOf)).toEqual(["parent", "host/1", "other", "host/0", "host/1", "host/2"]);
    expect(rows.filter(isNestedKey)).toEqual(["nested:host/1"]);
  });

  test("the keyboard moves from the row that has it, not from the delegate's other copy", () => {
    const rows = visibleRows(twice);
    // On the group row: ↓ is the next row of the group, ↑ the one above it.
    expect(nextRow(rows, "host/1", 1)).toBe("host/2");
    expect(nextRow(rows, "host/1", -1)).toBe("host/0");
    // On the copy under the parent: the rows around it there.
    expect(nextRow(rows, nestedKey("host/1"), 1)).toBe("other");
    expect(nextRow(rows, nestedKey("host/1"), -1)).toBe("parent");
    expect(rangeRows(rows, "parent", "host/1")).toEqual(rows.slice(0, 5));
  });

  test("one row holds the tab stop however many places draw the thread", () => {
    const rows = visibleRows(twice);
    for (const current of ["host/1", nestedKey("host/1")]) {
      expect(rows.filter((key) => key === current)).toHaveLength(1);
      // The thread's two rows never both match the row the keyboard is on.
      expect(rows.filter((key) => key === current && rowIdOf(key) === "host/1")).toHaveLength(1);
    }
  });

  test("the open delegate's context is the copy it was opened from, else its own row, else its parent", () => {
    const parentOf = new Map([["host/1", "parent"]]);
    expect(contextRow("host/1", visibleRows(twice), parentOf)).toBe("nested:host/1");
    const folded = [{ id: "threads", groups: [twice[0]!.groups[1]!] }];
    expect(contextRow("host/1", visibleRows(folded), parentOf)).toBe("host/1");
    const parentOnly = [{ id: "threads", rows: [{ id: "parent" }] }];
    expect(contextRow("host/1", visibleRows(parentOnly), parentOf)).toBe("parent");
  });

  test("only the thread's own row has a place to drag or arrange in", () => {
    // The sidebar's homes are built from the plain ids of each list's items (ui/Sidebar.tsx).
    const group = ["host/0", "host/1", "host/2"];
    const homes = new Map(group.map((id) => [id, { key: "host", ids: group }] as const));
    expect(homes.get("host/1")).toBeDefined();
    expect(homes.get(nestedKey("host/1"))).toBeUndefined();
    // Arranging from the group row moves it there and leaves the copy under the parent out of it.
    expect(moveBy([], group, "host/1", 1)).toEqual(["host/0", "host/2", "host/1"]);
    expect(moveBy([], group, nestedKey("host/1"), 1)).toBeNull();
  });

  test("sections keep their order, and a shut one draws none of its rows", () => {
    expect(
      visibleRows([
        { id: "working", rows: [{ id: "w1" }, { id: "w2" }] },
        { id: "settled", shut: true, rows: [{ id: "s1" }] },
        { id: "threads", rows: [{ id: "a" }] },
      ]),
    ).toEqual(["w1", "w2", "a"]);
  });

  test("a grouped section draws its open projects, each project's shut one draw nothing", () => {
    expect(
      visibleRows([
        {
          id: "threads",
          groups: [
            { key: "/one", rows: [{ id: "a" }] },
            { key: "/two", shut: true, rows: [{ id: "b" }] },
            { key: "/three", rows: [{ id: "c" }] },
          ],
        },
      ]),
    ).toEqual(["a", "c"]);
  });

  test("a delegated thread has no row of its own: only what is drawn is drawn", () => {
    const rows = [{ id: "p" }, { id: "q" }, { id: "r" }];
    expect(visibleRows([{ id: "threads", rows }])).toEqual(["p", "q", "r"]);
  });

  test("nothing drawn is nothing to move through", () => {
    expect(visibleRows([{ id: "settled", shut: true, rows: [{ id: "a" }] }])).toEqual([]);
  });
});

describe("the open thread's context", () => {
  const parentOf = new Map([
    ["child", "parent"],
    ["grandchild", "child"],
  ]);

  test("the open thread's own row when it has one", () => {
    expect(contextRow("a", ROWS, parentOf)).toBe("a");
    expect(contextRow(null, ROWS, parentOf)).toBeNull();
  });

  test("a delegated thread answers with the nearest ancestor that is drawn", () => {
    // Both children have no row; the parent does, and it keeps the highlight.
    expect(contextRow("child", ["parent", "b"], parentOf)).toBe("parent");
    expect(contextRow("grandchild", ["parent", "b"], parentOf)).toBe("parent");
    // A delegation tree with no row at all has no context, so the keyboard starts at the top.
    expect(contextRow("grandchild", ["b"], parentOf)).toBeNull();
  });
});

describe("moving the highlight", () => {
  test("↓ and ↑ step one row and stop at the ends", () => {
    expect(nextRow(ROWS, "a", 1)).toBe("b");
    expect(nextRow(ROWS, "e", 1)).toBe("e");
    expect(nextRow(ROWS, "a", -1)).toBe("a");
    expect(nextRow(ROWS, "c", -1)).toBe("b");
  });

  test("with no highlight, ↓ starts at the top and ↑ at the bottom", () => {
    expect(nextRow(ROWS, null, 1)).toBe("a");
    expect(nextRow(ROWS, null, -1)).toBe("e");
  });

  test("a highlight that left the list starts again from its end", () => {
    expect(nextRow(ROWS, "gone", 1)).toBe("a");
    expect(nextRow(ROWS, "gone", -1)).toBe("e");
    expect(nextRow([], null, 1)).toBeNull();
  });
});

describe("selecting a range", () => {
  test("a range runs both ways and includes both ends", () => {
    expect(rangeRows(ROWS, "b", "d")).toEqual(["b", "c", "d"]);
    expect(rangeRows(ROWS, "d", "b")).toEqual(["b", "c", "d"]);
    expect(rangeRows(ROWS, "c", "c")).toEqual(["c"]);
  });

  test("without an anchor the range is the row itself", () => {
    expect(rangeRows(ROWS, null, "c")).toEqual(["c"]);
  });

  test("an end that is not drawn gives nothing", () => {
    expect(rangeRows(ROWS, "a", "gone")).toEqual([]);
    expect(rangeRows(ROWS, "gone", "c")).toEqual(["c"]);
  });
});

describe("dropping what left the list", () => {
  test("threads the list no longer draws leave the selection", () => {
    expect([...keepListed(new Set(["a", "b", "gone"]), ROWS)]).toEqual(["a", "b"]);
  });

  test("the same set comes back when nothing left, so nothing re-renders", () => {
    const selected = new Set(["a", "c"]);
    expect(keepListed(selected, ROWS)).toBe(selected);
  });
});

describe("the selection bar's threads", () => {
  test("only picked threads still in the list are acted on", () => {
    const sessions = [
      { id: "a", cwd: "/one" },
      { id: "b", cwd: "/two" },
    ];
    expect(listedPicks(sessions, new Set(["a", "b", "gone"])).map((s) => s.id)).toEqual(["a", "b"]);
    expect(listedPicks(sessions, new Set(["gone"]))).toEqual([]);
    expect(listedPicks(sessions, new Set())).toEqual([]);
  });
});

describe("the keys the list answers", () => {
  test("↑ ↓ ⏎ and Esc are the list's", () => {
    expect(rowKeyAction({ key: "ArrowDown" })).toEqual({ kind: "move", delta: 1 });
    expect(rowKeyAction({ key: "ArrowUp" })).toEqual({ kind: "move", delta: -1 });
    expect(rowKeyAction({ key: "Enter" })).toEqual({ kind: "open" });
    expect(rowKeyAction({ key: "Escape" })).toEqual({ kind: "clear" });
  });

  test("a field inside the list keeps its keys", () => {
    expect(rowKeyAction({ key: "ArrowDown", editable: true })).toBeNull();
    expect(rowKeyAction({ key: "Enter", editable: true })).toBeNull();
  });

  test("⌘ ⌃ ⌥ and other keys belong to the app", () => {
    expect(rowKeyAction({ key: "ArrowDown", metaKey: true })).toBeNull();
    expect(rowKeyAction({ key: "Enter", ctrlKey: true })).toBeNull();
    expect(rowKeyAction({ key: "Escape", altKey: true })).toBeNull();
    expect(rowKeyAction({ key: "a" })).toBeNull();
  });
});

describe("the keys that open a row's menu", () => {
  test("Shift+F10 and the ContextMenu key, and nothing else", () => {
    expect(opensRowMenu({ key: "F10", shiftKey: true })).toBe(true);
    expect(opensRowMenu({ key: "ContextMenu" })).toBe(true);
    // F10 alone is the window's, and Shift with another key is not this.
    expect(opensRowMenu({ key: "F10" })).toBe(false);
    expect(opensRowMenu({ key: "F2", shiftKey: true })).toBe(false);
    expect(opensRowMenu({ key: "Enter" })).toBe(false);
  });
});

describe("a row's one status chip", () => {
  const idle = { running: false };

  test("an idle or settled row has no chip: it shows its age instead", () => {
    expect(rowStatus(idle)).toBeUndefined();
    expect(rowStatus({ running: false, failed: false, review: false })).toBeUndefined();
  });

  test("a request outranks everything, and says whether it is a question or an approval", () => {
    const read = { running: true, waiting: { label: "Waiting on 1 thread", title: "Ship it" }, failed: true };
    expect(rowStatus({ ...read, request: { title: "edit src/app.ts" } })).toEqual({
      kind: "needs",
      label: "Needs you",
      title: "Approval: edit src/app.ts",
      approval: true,
    });
    expect(
      rowStatus({ ...read, request: { title: "Which runner?", question: { text: "Which test runner?" } } }),
    ).toEqual({ kind: "needs", label: "Needs you", title: "Which test runner?", approval: false });
  });

  test("working outranks waiting, and waiting outranks the failure it is clearing up", () => {
    const waiting = { label: "Waiting on 2 threads", title: "Ship it, Review it" };
    expect(rowStatus({ running: true, waiting, failed: true })).toEqual({
      kind: "working",
      label: "Working",
    });
    expect(rowStatus({ running: false, waiting, failed: true })).toEqual({
      kind: "waiting",
      label: "Waiting",
      title: "Waiting on 2 threads: Ship it, Review it",
    });
  });

  test("a wait says what it waits on, and one kind of wait needs no list", () => {
    expect(
      rowStatus({ running: false, waiting: { label: "Waiting on a background command", title: "" } }),
    ).toEqual({
      kind: "waiting",
      label: "Waiting",
      title: "Waiting on a background command",
    });
  });

  test("a failure, then a completion you have not seen, then a review, each in its own words", () => {
    expect(rowStatus({ running: false, failed: true, review: true })).toEqual({
      kind: "failed",
      label: "Failed",
      title: "Its last turn failed",
    });
    expect(rowStatus({ running: false, failed: true, fresh: true })).toEqual({
      kind: "failed",
      label: "Failed",
      title: "Its last turn failed",
    });
    expect(rowStatus({ running: false, fresh: true, review: true })).toEqual({
      kind: "completed",
      label: "Done",
      title: "It finished while you were elsewhere",
    });
    expect(rowStatus({ running: false, review: true })).toEqual({
      kind: "review",
      label: "Review",
      title: "It waits for your review",
    });
  });
});

describe("the shelves' fold state", () => {
  test("Working starts open, Snoozed and Settled shut", () => {
    expect(shelfOpen("working", undefined)).toBe(true);
    expect(shelfOpen("snoozed", undefined)).toBe(false);
    expect(shelfOpen("settled", undefined)).toBe(false);
    expect(SHELF_DEFAULT_OPEN).toEqual({ working: true, snoozed: false, settled: false });
  });

  test("the user's choice wins over a shelf's default", () => {
    expect(shelfOpen("settled", true)).toBe(true);
    expect(shelfOpen("working", false)).toBe(false);
  });

  test("Settled starts open when idleness moved a thread there, so it does not vanish unseen", () => {
    expect(settledShelfDefault(true)).toBe(true);
    expect(settledShelfDefault(false)).toBeUndefined();
    expect(shelfOpen("settled", settledShelfDefault(true))).toBe(true);
    // A thread the user settled themselves keeps the shelf folded until they open it.
    expect(shelfOpen("settled", settledShelfDefault(false))).toBe(false);
    // Once the user folds an idle-settled shelf, their stored choice wins over the default.
    expect(shelfOpen("settled", false)).toBe(false);
  });

  test("an open shelf lists its first rows, and the open thread's row when it is past them", () => {
    const items = ROWS.map((id) => ({ id }));
    const ids = (options: Parameters<typeof shelfRows>[1]) => shelfRows(items, options).map((x) => x.id);
    expect(ids({ open: true })).toEqual(ROWS);
    expect(ids({ open: true, limit: 2 })).toEqual(["a", "b"]);
    expect(ids({ open: true, limit: 2, keep: "b" })).toEqual(["a", "b"]);
    expect(ids({ open: true, limit: 2, keep: "d" })).toEqual(["a", "b", "d"]);
  });

  test("a folded shelf keeps only the open thread's row", () => {
    const items = ROWS.map((id) => ({ id }));
    expect(shelfRows(items, { open: false })).toEqual([]);
    expect(shelfRows(items, { open: false, keep: "elsewhere" })).toEqual([]);
    expect(shelfRows(items, { open: false, limit: 2, keep: "d" })).toEqual([{ id: "d" }]);
  });
});

describe("which section a thread is drawn under", () => {
  const base: Placement = {
    pinned: false,
    settled: false,
    aged: false,
    snoozed: false,
    needs: false,
    working: false,
    fresh: false,
    layout: "top",
  };
  const place = (over: Partial<Placement>) => placeThread({ ...base, ...over });

  test("the default layout is Pinned above one Threads list, then the shelves", () => {
    expect(sectionsOf("top")).toEqual(["pinned", "threads", "snoozed", "settled"]);
    // The layout before it keeps Working as a shelf at the foot, between Threads and Snoozed.
    expect(sectionsOf("shelf")).toEqual(["pinned", "threads", "working", "snoozed", "settled"]);
  });

  test("an idle thread is in Threads, a pinned one in Pinned", () => {
    expect(place({})).toBe("threads");
    expect(place({ pinned: true })).toBe("pinned");
  });

  test("a pinned thread that works stays Pinned, never in Working", () => {
    expect(place({ pinned: true, working: true })).toBe("pinned");
    expect(place({ pinned: true, working: true, layout: "shelf" })).toBe("pinned");
  });

  test("a settled thread is never under Pinned", () => {
    expect(place({ pinned: true, settled: true })).toBe("settled");
    // …unless it needs you or works again: then it is shown where it can be seen.
    expect(place({ pinned: true, settled: true, needs: true })).toBe("pinned");
    expect(place({ pinned: true, settled: true, working: true })).toBe("pinned");
  });

  test("running threads join the Threads list, which the shelf layout still gives its own shelf", () => {
    expect(place({ working: true })).toBe("threads");
    expect(place({ working: true, layout: "shelf" })).toBe("working");
  });

  test("a setup joins the running threads until it fails", () => {
    const setup = { id: "setup", title: "First prompt", text: "First prompt", cwd: "/repo", startedAt: 1 };
    expect(placeSetup(setup, "top")).toBe("threads");
    expect(placeSetup(setup, "shelf")).toBe("working");
    expect(pendingRowStatus(setup)).toEqual({ kind: "working", label: "Working" });
    const failed = { ...setup, failure: { text: "Could not start", at: 2 } };
    expect(placeSetup(failed, "shelf")).toBe("threads");
    expect(pendingRowStatus(failed)).toEqual({ kind: "failed", label: "Failed" });
  });

  test("an approval or a question keeps the thread in Threads, with its chip", () => {
    expect(place({ needs: true })).toBe("threads");
    expect(place({ needs: true, working: true })).toBe("threads");
    expect(place({ needs: true, aged: true })).toBe("threads");
    expect(place({ needs: true, settled: true, fresh: true })).toBe("threads");
    expect(place({ needs: true, layout: "shelf" })).toBe("threads");
  });

  test("a snoozed thread sleeps through a turn, a request and a finish", () => {
    expect(place({ snoozed: true })).toBe("snoozed");
    // What it does in the background is not a reason to come back: the snooze says where it is.
    expect(place({ snoozed: true, needs: true })).toBe("snoozed");
    expect(place({ snoozed: true, working: true })).toBe("snoozed");
    expect(place({ snoozed: true, working: true, layout: "shelf" })).toBe("snoozed");
    expect(place({ snoozed: true, fresh: true })).toBe("snoozed");
    expect(place({ snoozed: true, needs: true, working: true, fresh: true })).toBe("snoozed");
    // A pinned thread is still where the user put it, and a settled one stays settled.
    expect(place({ snoozed: true, pinned: true })).toBe("pinned");
    expect(place({ snoozed: true, settled: true })).toBe("settled");
  });

  test("a thread settled in the middle of a turn moves to Settled when the turn ends (issue 3529)", () => {
    // Settled while it works: it stays where it can be watched…
    expect(place({ settled: true, working: true })).toBe("threads");
    expect(place({ settled: true, working: true, layout: "shelf" })).toBe("working");
    // …and the turn ending leaves it "just finished, not seen": the settle still wins.
    expect(place({ settled: true, fresh: true })).toBe("settled");
    expect(place({ settled: true, fresh: true, layout: "shelf" })).toBe("settled");
    // Unsettle, then settle again by hand: it round-trips through the active list.
    expect(place({ settled: false, fresh: true })).toBe("threads");
    expect(place({ settled: true, fresh: true })).toBe("settled");
    // A request it asks still shows it (and a pinned one stays pinned while it works).
    expect(place({ settled: true, fresh: true, needs: true })).toBe("threads");
    expect(place({ pinned: true, settled: true, fresh: true })).toBe("settled");
  });

  test("a settled thread stays settled while a thread it messaged works", () => {
    // Waiting on a thread it handed work to is drawn with the working ones…
    expect(place({ waiting: true })).toBe("threads");
    expect(place({ waiting: true, layout: "shelf" })).toBe("working");
    expect(place({ waiting: true, aged: true })).toBe("threads");
    // …but once settled, only its own turn or a request brings it back.
    expect(place({ settled: true, waiting: true })).toBe("settled");
    expect(place({ settled: true, waiting: true, layout: "shelf" })).toBe("settled");
    expect(place({ settled: true, waiting: true, working: true })).toBe("threads");
  });

  test("a thread untouched for days is Settled, a freshly finished one is not", () => {
    expect(place({ aged: true })).toBe("settled");
    expect(place({ aged: true, fresh: true })).toBe("threads");
    expect(place({ aged: true, needs: true })).toBe("threads");
  });

  test("every section id a thread can be placed in is one the layout draws", () => {
    // Every combination of the flags, in both layouts: nothing can be placed where nothing is drawn.
    for (const layout of ["top", "shelf"] as const) {
      for (const pinned of [false, true])
        for (const settled of [false, true])
          for (const aged of [false, true])
            for (const snoozed of [false, true])
              for (const needs of [false, true])
                for (const working of [false, true])
                  for (const fresh of [false, true]) {
                    const id = place({ pinned, settled, aged, snoozed, needs, working, fresh, layout });
                    expect(sectionsOf(layout)).toContain(id);
                  }
    }
  });

  test("neither layout draws a separate Needs you section: the chip is the whole of it", () => {
    expect(sectionsOf("top") as readonly string[]).not.toContain("needs");
    expect(sectionsOf("shelf") as readonly string[]).not.toContain("needs");
  });
});

describe("the dot a folded group shows", () => {
  const row = (needs: boolean, working: boolean, unseen: boolean) => ({ needs, working, unseen });

  test("a Snoozed shelf says nothing, whatever its rows did while asleep", () => {
    // The user put them away: a request, work or a turn that ended is not news until the snooze
    // ends, and the shelf's count alone says it has rows.
    expect(hiddenKind("snoozed", [row(true, true, true)])).toBeUndefined();
    expect(hiddenKind("snoozed", [row(false, true, false), row(false, false, true)])).toBeUndefined();
    expect(hiddenKind("snoozed", [])).toBeUndefined();
  });

  test("the other shelves still say it, strongest first", () => {
    expect(hiddenKind("settled", [row(false, false, true), row(true, false, false)])).toBe("needs");
    expect(hiddenKind("working", [row(false, true, false), row(false, false, true)])).toBe("working");
    expect(hiddenKind("settled", [row(false, false, true)])).toBe("finished");
    expect(hiddenKind("threads", [row(false, false, false)])).toBeUndefined();
    expect(hiddenKind("threads", [])).toBeUndefined();
  });
});

describe("the folds the list keeps", () => {
  test("a stale section id is dropped and a project's or machine's own group stays", () => {
    expect(cleanFolds(["working", "threads", "project:/code/app", "needs", "settled"])).toEqual([
      "project:/code/app",
    ]);
    expect(cleanFolds(["project:/one", "project:/two"])).toEqual(["project:/one", "project:/two"]);
    expect(cleanFolds(["machine:gw-1", "project:/one"])).toEqual(["machine:gw-1", "project:/one"]);
    expect(cleanFolds([])).toEqual([]);
  });
});

describe("the order a section keeps", () => {
  type Row = { id: string; at: OrderKey };
  const rows = (list: [string, OrderKey][]): Row[] => list.map(([id, at]) => ({ id, at }));
  const ids = (list: Row[]) => list.map((r) => r.id);
  const order = (section: Parameters<typeof sortSection>[0], list: Row[]) =>
    ids(sortSection(section, list, (r) => r.at));

  test("Working puts the thread the user last sent work to first", () => {
    const list = rows([
      ["older", { backAt: 10, sentAt: 100 }],
      ["newest", { backAt: 20, sentAt: 300 }],
      ["middle", { backAt: 30, sentAt: 200 }],
    ]);
    expect(order("working", list)).toEqual(["newest", "middle", "older"]);
  });

  test("a working thread with no turn of its own falls back to when it last moved", () => {
    const list = rows([
      ["waiting", { backAt: 50 }],
      ["sent", { backAt: 10, sentAt: 40 }],
    ]);
    expect(order("working", list)).toEqual(["waiting", "sent"]);
  });

  test("Threads leads with what runs, then what asks you, then the rest", () => {
    const list = rows([
      ["idle", { backAt: 100 }],
      ["asking-recent", { backAt: 10, askedAt: 900, needs: true }],
      ["running-earlier", { backAt: 5, sentAt: 200, running: true }],
      ["asking-oldest", { backAt: 20, askedAt: 100, needs: true }],
      ["running-latest", { backAt: 1, sentAt: 300, running: true }],
    ]);
    expect(order("threads", list)).toEqual([
      "running-latest",
      "running-earlier",
      "asking-oldest",
      "asking-recent",
      "idle",
    ]);
  });

  test("a request with no recorded arrival reads by how recently it moved", () => {
    const list = rows([
      ["quiet", { backAt: 10 }],
      ["asking", { backAt: 20, askedAt: 5, needs: true }],
      ["fresh", { backAt: 30 }],
    ]);
    expect(order("threads", list)).toEqual(["asking", "fresh", "quiet"]);
  });

  test("the rest of Threads is the last one back first, with what came back unseen above it all", () => {
    const list = rows([
      ["read-hours-ago", { backAt: 100 }],
      ["unseen-yesterday", { backAt: 50, unseen: true }],
      ["read-newest", { backAt: 300 }],
      ["unseen-just-now", { backAt: 400, unseen: true }],
    ]);
    expect(order("threads", list)).toEqual([
      "unseen-just-now",
      "unseen-yesterday",
      "read-newest",
      "read-hours-ago",
    ]);
  });

  test("Pinned follows the pin order and Snoozed the soonest wake, unmarked rows last", () => {
    const pins = rows([
      ["third", { backAt: 1, pinRank: 2 }],
      ["first", { backAt: 2, pinRank: 0 }],
      ["unpinned", { backAt: 3 }],
      ["second", { backAt: 4, pinRank: 1 }],
    ]);
    expect(order("pinned", pins)).toEqual(["first", "second", "third", "unpinned"]);
    const sleeps = rows([
      ["tomorrow", { backAt: 1, wakeAt: 90 }],
      ["an-hour", { backAt: 2, wakeAt: 10 }],
      ["no-wake", { backAt: 3 }],
    ]);
    expect(order("snoozed", sleeps)).toEqual(["an-hour", "tomorrow", "no-wake"]);
  });

  test("Settled keeps the order the engine gave it", () => {
    const list = rows([
      ["old", { backAt: 1 }],
      ["new", { backAt: 900 }],
      ["middle", { backAt: 5 }],
    ]);
    expect(order("settled", list)).toEqual(["old", "new", "middle"]);
  });

  test("the order is the rows' own, and a fresh array every time", () => {
    const list = rows([
      ["a", { backAt: 2 }],
      ["b", { backAt: 1 }],
    ]);
    const sorted = sortSection("threads", list, (r) => r.at);
    expect(sorted).toEqual([list[0]!, list[1]!]);
    expect(sorted).not.toBe(list);
  });
});

describe("the compact row's leading mark", () => {
  test("flags what asks for you, works, failed or finished unseen, from the detailed row's chip", () => {
    const request = { title: "Run tests" };
    expect(rowRecedes(rowStatus({ request, running: true }))).toBe(true);
    const question = { title: "Which runner?", question: { text: "Which test runner?" } };
    expect(rowRecedes(rowStatus({ request: question, running: false }))).toBe(false);
    expect(rowRecedes(rowStatus({ running: true, failed: true }))).toBe(true);
    expect(rowRecedes(rowStatus({ running: false, failed: true, fresh: true }))).toBe(false);
    expect(rowRecedes(rowStatus({ running: false, fresh: true }))).toBe(false);
    expect(rowRecedes(rowStatus({ running: false, back: true }))).toBe(false);
  });

  test("a thread back from a snooze says Back, under anything newer it has to say", () => {
    expect(rowStatus({ running: false, back: true, review: true })).toMatchObject({
      kind: "back",
      label: "Back",
    });
    expect(rowStatus({ running: false, back: true, fresh: true })?.kind).toBe("completed");
    expect(rowStatus({ running: true, back: true })?.kind).toBe("working");
  });

  test("a waiting or read row steps back, and one to review keeps its weight", () => {
    const waiting = { label: "1 delegate", title: "" };
    expect(rowRecedes(rowStatus({ running: false, waiting }))).toBe(true);
    expect(rowRecedes(rowStatus({ running: false, review: true }))).toBe(false);
    expect(rowRecedes(rowStatus({ running: false }))).toBe(true);
  });

  test("a list on one machine lets rows drop it", () => {
    expect(listSpread([])).toEqual({ oneMachine: true });
    expect(listSpread([{ host: "vps" }, { host: "vps" }])).toEqual({ oneMachine: true });
    expect(listSpread([{ host: "vps" }, {}])).toEqual({ oneMachine: false });
  });

  test("a row's layout follows where it is drawn", () => {
    const place = { nested: false, inProject: false, compact: false };
    expect(rowVariant(place)).toBe("card");
    expect(rowVariant({ ...place, compact: true })).toBe("slim");
    expect(rowVariant({ ...place, inProject: true, compact: true })).toBe("folder");
    expect(rowVariant({ ...place, nested: true, inProject: true })).toBe("outline");
  });

  test("a running turn's clock keeps one or two units", () => {
    expect(workingLabel(12_900)).toBe("12s");
    expect(workingLabel(4 * 60_000)).toBe("4m");
    expect(workingLabel(65 * 60_000)).toBe("1h 5m");
    expect(workingLabel(Number.NaN)).toBe("0s");
  });
});
