import { describe, expect, test } from "bun:test";
import { foldTurns, groupStatuses } from "./fold";
import { summarizeNotice } from "./noticeSummary";
import { noticeLine, type TranscriptItem, withPullMark } from "./thread";
import { foldUpdateRuns, UPDATE_MAX_MS, updateRunLabel } from "./updateRuns";

const user = (id: string, text = id): TranscriptItem => ({ kind: "user", id, text });
const pull = (id: string, n: number): TranscriptItem => ({
  kind: "user",
  id,
  text: `Pull request #${n}: Merged`,
  continued: true,
});
const wake = (id: string): TranscriptItem => ({
  kind: "notice",
  id: `wake-${id}`,
  text: "Background task finished",
  tone: "info",
});
const reply = (id: string): TranscriptItem => ({ kind: "assistant", id, text: id });
const tool = (id: string): TranscriptItem => ({
  kind: "tool",
  id,
  title: id,
  status: "completed",
  diffs: [],
});
const end = (id: string, elapsedMs = 2_000): TranscriptItem => ({
  kind: "turnEnd",
  id,
  elapsedMs,
  outcome: "completed",
});

const news = (n: number, elapsedMs?: number) => [pull(`p${n}`, n), reply(`r${n}`), end(`e${n}`, elapsedMs)];

const rowsOf = (items: TranscriptItem[], open: ReadonlySet<string> = new Set()) =>
  foldUpdateRuns(foldTurns(items, false, open), open);

const keys = (rows: ReturnType<typeof rowsOf>) =>
  rows.map((r) => ("updates" in r ? `[${r.key}]` : "fold" in r && r.fold ? `(${r.key})` : r.key));

describe("runs of short automatic turns", () => {
  test("three or more fold under one row, and the newest stays in view", () => {
    const items = [user("u"), reply("r"), end("e", 60_000), ...news(1), ...news(2), ...news(3)];
    const rows = rowsOf(items);
    expect(keys(rows)).toEqual(["u", "r", "e", "[updates-p1]", "p3", "r3", "e3"]);
    const run = rows.find((r) => "updates" in r);
    expect(run && "updates" in run ? updateRunLabel(run.updates) : undefined).toEqual({
      label: "2 earlier updates",
      detail: "#1, #2",
    });
  });

  test("a long run summarizes distinct pull requests without listing every number", () => {
    const rows = rowsOf([1, 2, 1, 3, 4, 5].flatMap((n) => news(n)));
    const run = rows[0]!;
    expect("updates" in run && updateRunLabel(run.updates)).toEqual({
      label: "5 earlier updates",
      detail: "4 pull requests",
    });
  });

  test("a successful reply to a failed or blocked delegate does not hide the alert", () => {
    for (const text of [
      "Delegate failed: Task",
      "Delegate asks: Task",
      "Delegate stalled: Task",
      "1 child finished · 1 needs you",
      "2 delegates need you",
    ]) {
      const alert: TranscriptItem = { kind: "user", id: "alert", text, wake: true };
      expect(keys(rowsOf([alert, reply("answer"), end("done"), ...news(1), ...news(2)]))).toContain("alert");
    }
  });

  test("PR failures stay visible after a successful reply and adjacent status updates", () => {
    for (const text of ["Pull request #7: Checks failed\nlog", "Pull request #7: Merge conflict"]) {
      const notice = { ...wake("pr"), text };
      for (const start of [
        [{ ...pull("pr", 7), text }],
        [{ ...user("pr"), text, wake: true }],
        [notice, wake("after")],
        [wake("before"), notice],
      ]) {
        const rows = rowsOf([...start, tool("check"), reply("answer"), end("done"), ...news(1), ...news(2)]);
        const grouped = groupStatuses(rows, new Set());
        expect(grouped.map((row) => row.key)).toContain(start[0]?.kind === "user" ? "pr" : "wake-pr");
      }
    }
  });

  test("repeated merge failures keep the latest reply and each distinct check visible", () => {
    const failure = (id: string, name = "simulator", number = 5700) => {
      const result = { number, state: "failing", merged: false, failing: [name] };
      const text = withPullMark(
        `Pull request #${number}: a check failed; nothing was merged\n\n${JSON.stringify(result)}`,
      );
      return [{ ...pull(id, number), text }, tool(`t${id}`), reply(`r${id}`), end(`e${id}`, 53_000)];
    };
    const repeated = [...failure("a"), ...failure("b"), ...failure("c")];
    const items = [...repeated, ...failure("d", "WebKit"), ...failure("e", "WebKit", 5701)];
    expect(keys(rowsOf(items))).toEqual([
      "[updates-a]",
      "c",
      "(fold-ec)",
      "rc",
      "ec",
      "d",
      "(fold-ed)",
      "rd",
      "ed",
      "e",
      "(fold-ee)",
      "re",
      "ee",
    ]);
    expect(keys(rowsOf(items, new Set(["updates-a"])))).toContain("ra");
    const first = items[0]!;
    expect(first.kind === "user" && summarizeNotice(noticeLine(first.text))).toBe(
      "PR #5700 · Failed check: simulator",
    );
    const edit = { ...tool("edit"), diffs: [{ path: "a.ts" } as never] };
    repeated.splice(1, 1, edit);
    expect(keys(rowsOf(repeated))).toContain("ra");
  });

  test("PR comments with failure logs below the headline still group", () => {
    const comment = { ...wake("pr"), text: "Pull request #7: Review comment\nChecks failed" };
    expect(keys(rowsOf([comment, end("done"), ...news(1), ...news(2)]))).toContain("[updates-wake-pr]");
  });

  test("an opened run shows its turns under its row", () => {
    const items = [...news(1), ...news(2), ...news(3)];
    const rows = rowsOf(items, new Set(["updates-p1"]));
    expect(keys(rows)).toEqual(["[updates-p1]", "p1", "r1", "e1", "p2", "r2", "e2", "p3", "r3", "e3"]);
  });

  test("two in a row stay as they are", () => {
    const items = [...news(1), ...news(2)];
    expect(keys(rowsOf(items))).toEqual(["p1", "r1", "e1", "p2", "r2", "e2"]);
  });

  test("a turn the engine woke on its own counts, by its notice", () => {
    const items = [...news(1), wake("w"), reply("rw"), end("ew"), ...news(2)];
    const rows = rowsOf(items);
    expect(keys(rows)).toEqual(["[updates-p1]", "p2", "r2", "e2"]);
    const run = rows[0]!;
    expect("updates" in run && run.updates.count).toBe(2);
  });

  test("a long or busy turn breaks the run: its report keeps its place", () => {
    const long = [...news(1), ...news(2, UPDATE_MAX_MS), ...news(3), ...news(4)];
    expect(keys(rowsOf(long)).some((k) => k.startsWith("[updates"))).toBe(false);
    const typed = [...news(1), user("u"), reply("ru"), end("eu"), ...news(2), ...news(3)];
    expect(keys(rowsOf(typed)).some((k) => k.startsWith("[updates"))).toBe(false);
  });

  test("a turn that changed files breaks the run", () => {
    const edit: TranscriptItem = {
      kind: "tool",
      id: "edit",
      title: "Edit",
      status: "completed",
      diffs: [{ path: "a.ts", oldText: "a", newText: "b" } as never],
    };
    const items = [...news(1), pull("p2", 2), edit, reply("r2"), end("e2"), ...news(3), ...news(4)];
    expect(keys(rowsOf(items)).some((k) => k.startsWith("[updates"))).toBe(false);
  });

  test("a quiet turn that ran a check still folds with its steps", () => {
    const items = [...news(1), pull("p2", 2), tool("gh"), reply("r2"), end("e2"), ...news(3)];
    expect(keys(rowsOf(items))).toEqual(["[updates-p1]", "p3", "r3", "e3"]);
  });
});
