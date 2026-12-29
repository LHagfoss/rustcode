import { describe, expect, test } from "bun:test";
import {
  collapseNotices,
  collapseRepeats,
  compactLiveSteps,
  foldEnds,
  foldLabel,
  foldTurns,
  footerChangeTurns,
  groupStatuses,
  groupTools,
  inferToolKind,
  liveActivityStart,
  liveHeaderIndex,
  newestTurnEnd,
  QUICK_REPLY_MS,
  type TurnFold,
  toolGroupLabel,
  turnChangeLine,
  turnFoldKey,
  turnItemsByEnd,
  writingRow,
} from "./fold";
import type { TranscriptItem } from "./thread";

const user = (id: string): TranscriptItem => ({ kind: "user", id, text: id });
const reply = (id: string): TranscriptItem => ({ kind: "assistant", id, text: id });
const thought = (id: string): TranscriptItem => ({
  kind: "thought",
  id,
  text: id,
  summary: false,
  startedAt: 0,
  done: true,
});
const tool = (
  id: string,
  status: "completed" | "failed" | "in_progress" = "completed",
  path?: string,
): TranscriptItem => ({
  kind: "tool",
  id,
  title: id,
  status,
  diffs: path ? [{ path, oldText: "a", newText: "b" } as never] : [],
});
/** A fan-out over `harnesses`, as the call's input holds it. */
const fanOut = (id: string, harnesses: string[]): TranscriptItem => ({
  kind: "tool",
  id,
  title: "mcp__rustcode__fan_out",
  status: "completed",
  input: { harnesses: harnesses.map((harness) => ({ harness })) },
  diffs: [],
});
const end = (id: string, elapsedMs = 80_000): TranscriptItem => ({
  kind: "turnEnd",
  id,
  elapsedMs,
  outcome: "completed",
});
const error = (id: string): TranscriptItem => ({ kind: "notice", id, text: id, tone: "error" });

const keys = (rows: ReturnType<typeof foldTurns>) =>
  rows.map((r) => ("fold" in r ? `[${r.fold.key}]` : r.key));

describe("turn folding", () => {
  const items = [
    user("u1"),
    thought("t1"),
    reply("r1"), // between steps: folds
    tool("c1", "completed", "src/a.ts"),
    tool("c2", "failed"),
    tool("c3", "completed", "src/a.ts"),
    reply("r2"), // the final answer
    end("e1"),
    user("u2"),
    thought("t2"),
    tool("c4"),
    reply("r3"),
  ];

  test("a finished turn folds its work above the final answer", () => {
    const rows = foldTurns(items, true, new Set());
    expect(keys(rows).slice(0, 4)).toEqual(["u1", "[fold-e1]", "r2", "e1"]);
    const fold = rows.find((r) => "fold" in r)!;
    expect("fold" in fold && fold.fold).toMatchObject({
      steps: 5,
      tools: 3,
      failed: 1,
      files: 1,
      open: false,
    });
  });

  test("a short running turn shows every step", () => {
    const rows = foldTurns(items, true, new Set());
    expect(keys(rows).slice(4)).toEqual(["u2", "t2", "c4", "r3"]);
  });

  test("once it is not running, the last turn folds too (a replayed thread)", () => {
    const rows = foldTurns(items, false, new Set());
    expect(keys(rows).slice(4)).toEqual(["u2", "[fold-t2]", "r3"]);
  });

  test("an opened turn shows its steps in order after the summary", () => {
    const rows = foldTurns(items, true, new Set(["fold-e1"]));
    expect(keys(rows).slice(0, 9)).toEqual(["u1", "[fold-e1]", "t1", "r1", "c1", "c2", "c3", "r2", "e1"]);
    expect(rows.filter((r) => "inFold" in r && r.inFold === "fold-e1").length).toBe(5);
  });

  test("errors stay visible and plain replies leave their time to the footer", () => {
    const rows = foldTurns(
      [user("u1"), tool("c1"), error("x1"), reply("r1"), end("e1"), user("u2"), reply("r2"), end("e2")],
      false,
      new Set(),
    );
    expect(keys(rows)).toEqual(["u1", "[fold-e1]", "x1", "r1", "e1", "u2", "r2", "e2"]);
  });

  test("the divider reads how long it worked, or that you stopped it", () => {
    const seconds = (ms: number) => `${Math.round(ms / 1000)}s`;
    const rows = foldTurns(items, true, new Set());
    const fold = rows.find((r) => "fold" in r);
    expect(fold && "fold" in fold ? foldLabel(fold.fold, seconds) : "").toBe("Worked for 80s");
    const stopped = foldTurns(
      [
        user("u"),
        tool("c"),
        reply("r"),
        { kind: "turnEnd", id: "e", elapsedMs: 12_000, outcome: "cancelled" },
      ],
      false,
      new Set(),
    ).find((r) => "fold" in r);
    expect(stopped && "fold" in stopped ? foldLabel(stopped.fold, seconds) : "").toBe(
      "You stopped after 12s",
    );
  });

  test("a failed step marks itself, never the header of a turn that finished", () => {
    const fold = (rows: ReturnType<typeof foldTurns>) => rows.find((r) => "fold" in r) as { fold: TurnFold };
    // Two calls failed inside a turn that then answered: the header stays clean, so a reader
    // cannot take the turn for a failure.
    expect(fold(foldTurns(items, false, new Set())).fold).toMatchObject({
      failed: 1,
      failedTurn: false,
      stopped: false,
    });
    const failedTurn = [
      user("u"),
      tool("c"),
      { kind: "turnEnd", id: "e", elapsedMs: 3_000, at: 9, outcome: "failed" },
    ] as TranscriptItem[];
    expect(fold(foldTurns(failedTurn, false, new Set())).fold).toMatchObject({ failedTurn: true });
  });

  test("a turn that wrote no answer keeps the time in its header", () => {
    const answered = foldTurns(items, false, new Set()).find((r) => "fold" in r) as { fold: TurnFold };
    expect(answered.fold.answered).toBe(true);
    const empty = [
      user("u"),
      tool("c"),
      { kind: "turnEnd", id: "e", elapsedMs: 4_000, at: 1_700_000_000_000, outcome: "completed" },
    ] as TranscriptItem[];
    const fold = foldTurns(empty, false, new Set()).find((r) => "fold" in r) as { fold: TurnFold };
    expect(fold.fold).toMatchObject({ answered: false, time: 1_700_000_000_000, elapsedMs: 4_000 });
    // A reply of spaces is no answer either.
    const blank = foldTurns(
      [user("u"), tool("c"), reply(" "), { kind: "turnEnd", id: "e", elapsedMs: 4_000 }] as TranscriptItem[],
      false,
      new Set(),
    ).find((r) => "fold" in r) as { fold: TurnFold };
    expect(blank.fold.answered).toBe(false);
  });

  test("a turn that wrote no answer says what it did in its header", () => {
    const woken = [
      thought("t"),
      { ...tool("r"), toolKind: "read" },
      { ...tool("w"), toolKind: "edit" },
      end("e", 13_000),
    ] as TranscriptItem[];
    const fold = (rows: ReturnType<typeof foldTurns>) => rows.find((r) => "fold" in r) as { fold: TurnFold };
    const silent = fold(foldTurns(woken, false, new Set())).fold;
    expect(silent.summary).toBe("Read 1 file and edited 1 file");
    expect(
      fold(foldTurns([user("u"), thought("t"), end("e")], false, new Set())).fold.summary,
    ).toBeUndefined();
    const answered = [user("u"), tool("c"), reply("done"), end("e")];
    expect(fold(foldTurns(answered, false, new Set())).fold.summary).toBeUndefined();
  });
});

describe("tool groups", () => {
  const kinded = (
    id: string,
    toolKind: string,
    status: "completed" | "failed" | "in_progress" = "completed",
  ): TranscriptItem => ({
    kind: "tool",
    id,
    title: id,
    toolKind,
    status,
    diffs: [],
  });
  const live = (items: TranscriptItem[], open: ReadonlySet<string> = new Set()) =>
    groupTools(foldTurns(items, true, new Set()), open);

  test("two or more finished calls in a row fold into one row", () => {
    const rows = live([
      user("u"),
      kinded("a", "read"),
      kinded("b", "read"),
      kinded("c", "execute"),
      kinded("d", "edit", "in_progress"),
    ]);
    expect(rows.map((r) => r.key)).toEqual(["u", "tools-a", "d"]);
    const group = rows[1]!;
    expect("group" in group && group.group.label).toBe("Read 2 files and ran 1 command");
    expect("group" in group && group.group.kind).toBe("read");
  });

  test("one call stays as it is, and an open group lists its calls", () => {
    expect(
      live([user("u"), kinded("a", "read"), kinded("b", "read", "in_progress")]).map((r) => r.key),
    ).toEqual(["u", "a", "b"]);
    const rows = live(
      [user("u"), kinded("a", "read"), kinded("b", "read"), kinded("c", "read")],
      new Set(["tools-a"]),
    );
    expect(rows.map((r) => r.key)).toEqual(["u", "tools-a", "a", "b", "c"]);
    expect(rows[2] && "inFold" in rows[2] ? rows[2].inFold : undefined).toBe("tools-a");
  });

  test("the label counts what the calls did, most first", () => {
    expect(toolGroupLabel(["execute", "read", "execute", "search", undefined])).toBe(
      "Ran 2 commands, read 1 file and performed 2 other actions",
    );
    expect(toolGroupLabel(["read", "read"])).toBe("Read 2 files");
    expect(toolGroupLabel(["read", "edit", "execute"])).toBe(
      "Read 1 file, edited 1 file and performed 1 other action",
    );
  });

  test("orchestration calls read as what each did to threads", () => {
    expect(toolGroupLabel(["start", "start", "start", "execute"])).toBe(
      "Started 3 threads and ran 1 command",
    );
    expect(toolGroupLabel(["message", "message"])).toBe("Messaged 2 threads");
    expect(toolGroupLabel(["wait", "wait"])).toBe("Waited for threads");
    expect(toolGroupLabel(["read_thread", "list_thread"])).toBe("Read 1 thread and listed threads");
  });

  test("a fan-out keeps its own row between the calls around it", () => {
    const rows = live([user("u"), kinded("a", "read"), fanOut("f", ["a", "b"]), kinded("b", "read")]);
    expect(rows.map((row) => ("item" in row ? row.item.id : row.key))).toEqual(["u", "a", "f", "b"]);
  });

  test("an orchestration call's kind comes from its name, on RustCode's server or bare", () => {
    const kindOf = (title: string) => inferToolKind({ title });
    expect(kindOf("mcp__rustcode__start_session")).toBe("start");
    expect(kindOf("start_session")).toBe("start");
    expect(kindOf("message_session")).toBe("message");
    expect(kindOf("mcp__rustcode__fan_out")).toBe("start");
    expect(kindOf("mcp__rustcode__wait_session")).toBe("wait");
    expect(kindOf("read_session")).toBe("read_thread");
    expect(kindOf("mcp__rustcode__list_sessions")).toBe("list_thread");
    expect(kindOf("Run mcp_rustcode_list_threads")).toBe("list_thread");
    expect(kindOf("Run mcp_socraticode_codebase_search")).toBe("search");
    expect(kindOf("Run manage_task")).toBe("other");
    // Another server's tool of the same name is not RustCode's: it keeps its own reading.
    expect(kindOf("mcp__github__list_sessions")).toBe("other");
    expect(kindOf("mcp__github__start_session")).toBe("other");
    // Everything else reads as before.
    expect(kindOf("Read")).toBe("read");
    expect(kindOf("bash")).toBe("execute");
    expect(kindOf("bin/run_tests")).toBe("other");
  });
});

describe("the running turn", () => {
  const long = [
    user("u"),
    thought("t"),
    tool("a1", "completed", "src/x.ts"),
    tool("a2", "failed"),
    tool("a3"),
    reply("r"),
    tool("b1"),
    tool("b2"),
  ];

  test("live work stays after answered questions and the progress replies between commands", () => {
    const question = (id: string): TranscriptItem => ({ kind: "question", id, text: id, answer: "Yes" });
    const items = [
      user("u"),
      tool("a"),
      tool("b"),
      question("q1"),
      reply("progress"),
      question("q2"),
      tool("check"),
      reply("plan"),
      tool("next", "in_progress"),
      reply("streaming"),
    ];
    const shown = new Set<string>();
    const rows = groupTools(foldTurns(items, true, shown), shown, true);
    const start = liveActivityStart(rows, 1);
    expect(compactLiveSteps(rows, start).map((step) => step.id)).toEqual(["next"]);
    expect(rows.slice(0, start).map((row) => row.key)).toEqual([
      "u",
      "tools-a",
      "q1",
      "progress",
      "q2",
      "check",
      "plan",
    ]);
    expect(rows[start]?.key).toBe("streaming");
    expect(liveActivityStart([...rows, { key: "new", item: user("new") }], 0)).toBe(0);
  });

  test("failed calls and automatic approvals stay inspectable inside live activity", () => {
    const rows = groupTools(
      foldTurns(
        [
          ...long,
          {
            kind: "notice",
            id: "allowed",
            tone: "info",
            text: "Read a thread · allowed by Full access",
            count: 9,
          },
          reply("last"),
          thought("done"),
          tool("now", "in_progress"),
          reply("answer"),
        ],
        true,
        new Set(),
      ),
      new Set(),
      true,
    );
    expect(compactLiveSteps(rows, 1).map((s) => s.id)).toEqual([
      "t",
      "a1",
      "a2",
      "a3",
      "r",
      "b1",
      "b2",
      "allowed",
      "last",
      "done",
      "now",
    ]);
    expect(rows.map((r) => r.key)).toEqual(["u", "answer"]);
  });

  test("live steps never cross an intervention, thread launch or status update", () => {
    const boundaries = [
      { item: { kind: "user", id: "pivot", text: "Only the export", steered: true } as const },
      { item: tool("start_thread") },
      { item: tool("run_workflow") },
      { item: fanOut("compare", ["codex", "pi"]) },
      { item: error("interrupted") },
      { threads: [{}] },
      { agents: {} },
      { statusGroup: {} },
      { item: tool("review", "in_progress"), approval: { asyncFollowUp: true } },
    ];
    for (const boundary of boundaries) {
      const rows = [
        { key: "u", item: user("u") },
        { key: "earlier", item: tool("earlier") },
        { key: "event", ...boundary },
        { key: "next", item: tool("next", "in_progress") },
        { key: "reply", item: reply("reply") },
      ];
      const start = liveActivityStart(rows, 1);
      expect(start).toBe(3);
      expect(compactLiveSteps(rows, start).map((step) => step.id)).toEqual(["next"]);
      expect(rows.map((row) => row.key)).toEqual(["u", "earlier", "event", "reply"]);
    }
  });

  test("activity follows the latest steer and its compaction but precedes the reply", () => {
    const rows = [
      { key: "u", item: user("u") },
      { key: "t", item: tool("t") },
      { key: "s", item: { kind: "user", id: "s", text: "pivot", steered: true } },
      { key: "c", item: { kind: "notice", id: "c", text: "Context compacted.", tone: "info" } },
      { key: "r", item: reply("r") },
    ] satisfies { key: string; item: TranscriptItem }[];
    expect(compactLiveSteps(rows, 1).map((s) => s.id)).toEqual(["t"]);
    expect(liveHeaderIndex(rows, 1)).toBe(3);
    expect(liveHeaderIndex(rows, 4)).toBe(4);
  });

  test("an approval keeps its command visible even with hundreds of steps collapsed", () => {
    const rows = [
      ...Array.from({ length: 500 }, (_, i) => ({ key: String(i), item: tool(String(i)) })),
      { key: "pending", item: tool("pending", "in_progress"), approval: true },
    ];
    expect(compactLiveSteps(rows, 0)).toHaveLength(500);
    expect(rows.map((row) => row.key)).toEqual(["pending"]);
  });

  test("shows as it streams, nothing folded", () => {
    expect(keys(foldTurns(long, true, new Set()))).toEqual(["u", "t", "a1", "a2", "a3", "r", "b1", "b2"]);
  });

  test("its finished calls group without swallowing the thought before them", () => {
    const rows = groupTools(foldTurns(long, true, new Set()), new Set());
    expect(rows.map((r) => r.key)).toEqual(["u", "t", "tools-a1", "r", "tools-b1"]);
    const first = rows[2]!;
    expect("group" in first && first.group).toMatchObject({ count: 3, failed: 1 });
  });

  test("thoughts separate runs of tool calls", () => {
    const run = [
      user("u"),
      thought("t1"),
      { ...tool("r1"), toolKind: "read" },
      thought("t2"),
      { ...tool("e1"), toolKind: "execute" },
      thought("t3"),
      { ...tool("r2"), toolKind: "read" },
    ] as TranscriptItem[];
    const rows = groupTools(foldTurns(run, true, new Set()), new Set());
    expect(keys(rows)).toEqual(["u", "t1", "r1", "t2", "e1", "t3", "r2"]);
  });
});

describe("what a finished turn keeps in view", () => {
  test("subagents and started threads stay out of the fold", () => {
    const tool = (id: string, title: string, toolName?: string): TranscriptItem => ({
      kind: "tool",
      id,
      title,
      toolName,
      status: "completed",
      diffs: [],
    });
    const rows = foldTurns(
      [
        { kind: "user", id: "u", text: "go" },
        tool("r", "Read a.ts"),
        tool("a", "Agent", "Agent"),
        tool("s", "start_session"),
        tool("m", "message_thread"),
        tool("f", "mcp__rustcode__fan_out"),
        tool("w", "run_workflow"),
        { kind: "turnEnd", id: "e", outcome: "completed" },
      ],
      false,
      new Set(),
    );
    const keys = rows.flatMap((r) => ("item" in r ? [r.item.id] : []));
    expect(keys).toEqual(["u", "a", "s", "m", "f", "w", "e"]);
  });
});

describe("the change line a finished turn draws", () => {
  const completion = (
    added: number,
    removed: number,
    files = 1,
    checks: { command: string; outcome: "passed" | "failed" | "unknown" }[] = [],
  ) => ({
    files: Array.from({ length: files }, (_, i) => ({ path: `src/f${i}.ts`, added, removed })),
    added: added * files,
    removed: removed * files,
    checks,
  });
  const checkpoint = (insertions: number, deletions: number, filesChanged = 1) => ({
    turn: 1,
    ref: "refs/rustcode/checkpoints/t/1",
    prompt: "go",
    filesChanged,
    insertions,
    deletions,
  });

  test("a turn that reported a completion draws that card and no chip", () => {
    const line = turnChangeLine({ completion: completion(1, 0), checkpoint: checkpoint(9, 9) });
    expect(line?.kind).toBe("completion");
    // Its numbers are the completion's, the one source, so the two can never disagree.
    expect(line?.kind === "completion" && line.completion).toMatchObject({ added: 1, removed: 0 });
  });

  test("without a completion the checkpoint chip draws, from the checkpoint alone", () => {
    const line = turnChangeLine({ completion: null, checkpoint: checkpoint(4, 2) });
    expect(line?.kind).toBe("checkpoint");
    expect(line?.kind === "checkpoint" && line.checkpoint).toMatchObject({ insertions: 4, deletions: 2 });
  });

  test("a checkpoint that changed no files draws nothing, and so does no report", () => {
    expect(turnChangeLine({ completion: null, checkpoint: checkpoint(0, 0, 0) })).toBeUndefined();
    expect(turnChangeLine({})).toBeUndefined();
  });

  test("a completion with only checks keeps its card", () => {
    const checks = [{ command: "bun test", outcome: "passed" as const }];
    const line = turnChangeLine({
      completion: { files: [], added: 0, removed: 0, checks },
      checkpoint: checkpoint(3, 1),
    });
    expect(line?.kind).toBe("completion");
  });
});

describe("changes once a newer turn exists", () => {
  const turn = (n: number): TranscriptItem[] => [
    { kind: "user", id: `u${n}`, text: `go ${n}` },
    tool(`t${n}`, "completed", `src/f${n}.ts`),
    reply(`a${n}`),
    end(`e${n}`),
  ];
  const completion = (n: number) => ({
    files: [{ path: `src/f${n}.ts`, added: n, removed: n }],
    added: n,
    removed: n,
    checks: [],
  });
  const checkpoint = (n: number) => ({
    turn: n,
    ref: `refs/rustcode/checkpoints/t/${n}`,
    prompt: `go ${n}`,
    filesChanged: 1,
    insertions: n,
    deletions: n,
  });

  test("three finished turns keep one fold row each and one change line each", () => {
    const rows = foldTurns([...turn(1), ...turn(2), ...turn(3)], false, new Set());
    // Scrolling back reads one `Worked for …` row per turn: the old work is folded away.
    expect(rows.flatMap((r) => ("fold" in r ? [r.fold.key] : []))).toEqual(["fold-e1", "fold-e2", "fold-e3"]);
    expect(newestTurnEnd(rows)).toBe("e3");
    // Every turn has both a completion and a checkpoint to draw from; the completion wins, once.
    const lines = [1, 2, 3].map((n) =>
      turnChangeLine({ completion: completion(n), checkpoint: checkpoint(n) }),
    );
    expect(lines.map((l) => l?.kind)).toEqual(["completion", "completion", "completion"]);
    expect(lines.map((l) => l?.kind === "completion" && l.completion.added)).toEqual([1, 2, 3]);
  });

  test("the newest turn keeps its line whether it reported a completion or only a checkpoint", () => {
    const rows = foldTurns([...turn(1), ...turn(2)], false, new Set());
    expect(newestTurnEnd(rows)).toBe("e2");
    expect(turnChangeLine({ completion: null, checkpoint: checkpoint(2) })?.kind).toBe("checkpoint");
  });

  test("an older turn draws its change line as the last row inside its own fold", () => {
    const items = [...turn(1), ...turn(2), ...turn(3)];
    // Folded shut, an old turn's steps are not on the page, and neither is its change line.
    expect(foldEnds(foldTurns(items, false, new Set()))).toEqual({});
    const opened = foldTurns(items, false, new Set(["e1", "e2", "e3"].map(turnFoldKey)));
    const ends = foldEnds(opened);
    // Each fold ends on its own turn's last step: after it, before the next turn's header.
    for (const n of [1, 2, 3]) {
      const at = ends[turnFoldKey(`e${n}`)]!;
      expect(opened[at]).toMatchObject({ item: { kind: "tool", id: `t${n}` } });
      const next = opened.findIndex((r) => "fold" in r && r.fold.key === turnFoldKey(`e${n + 1}`));
      if (next >= 0) expect(at).toBeLessThan(next);
    }
  });

  test("a turn with nothing folded keeps its line in its footer", () => {
    // Two turns that only wrote an answer: no `Worked for …` row to hold a change line, so the
    // older one would lose its changes entirely if it were left to the fold (the chip that
    // disappeared after a rewind).
    const items: TranscriptItem[] = [
      { kind: "user", id: "u1", text: "go 1" },
      reply("a1"),
      end("e1"),
      { kind: "user", id: "u2", text: "go 2" },
      reply("a2"),
      end("e2"),
    ];
    const rows = foldTurns(items, false, new Set());
    // Each says how long it took, but folds nothing away.
    expect(rows.every((r) => !("fold" in r) || r.fold.steps === 0)).toBe(true);
    const ends = items.flatMap((item) => (item.kind === "turnEnd" ? [item.id] : []));
    expect(footerChangeTurns(ends, { last: newestTurnEnd(rows), folded: new Set() })).toEqual(["e1", "e2"]);
  });

  test("an older turn with steps keeps its line inside its fold, the newest in its footer", () => {
    const rows = foldTurns([...turn(1), ...turn(2)], false, new Set());
    const folded = new Set(rows.flatMap((r) => ("fold" in r ? [r.fold.key.slice("fold-".length)] : [])));
    const ends = ["e1", "e2"];
    expect(footerChangeTurns(ends, { last: newestTurnEnd(rows), folded })).toEqual(["e2"]);
  });

  test("an opened fold keeps its calls flat without nesting a second tool group", () => {
    const rows = foldTurns(
      [{ kind: "user", id: "u", text: "go" }, tool("a"), tool("b"), end("e")],
      false,
      new Set([turnFoldKey("e")]),
    );
    const grouped = groupTools(rows, new Set());
    expect(grouped.some((row) => "group" in row)).toBe(false);
    expect(grouped[foldEnds(grouped)[turnFoldKey("e")]!]).toMatchObject({ item: { id: "b" } });
  });
});

describe("repeated notices", () => {
  const ALLOWED = "Cleaned up a delegate's worktree · allowed by Full access";
  type NoticeRow = { key: string; item?: TranscriptItem; inFold?: string };
  const notice = (
    id: string,
    text = ALLOWED,
    tone: "info" | "warning" | "error" = "info",
    progress = false,
  ): NoticeRow => ({
    key: id,
    item: progress
      ? { kind: "notice", id, text, tone, progress: true }
      : { kind: "notice", id, text, tone, ...(id.endsWith("-x") ? { count: 2 } : {}) },
  });
  const ids = (rows: readonly NoticeRow[]) =>
    rows.map((row) => (row.item && row.item.kind === "notice" ? row.item.id : row.key));

  test("a finished turn keeps automatic permissions inside Worked, with alerts always visible", () => {
    const items = [user("u"), tool("read"), notice("allowed").item!, error("alert"), reply("a"), end("e")];
    expect(keys(foldTurns(items, false, new Set()))).toEqual(["u", "[fold-e]", "alert", "a", "e"]);
    const open = foldTurns(items, false, new Set(["fold-e"]));
    expect(open[3]).toMatchObject({ key: "allowed", inFold: "fold-e" });
    expect(groupTools(open, new Set())).toEqual(open);
    expect(keys(foldTurns(items, false, new Set(), { showTools: false }))).toContain("allowed");
  });

  test("Worked keeps repeated permissions and failed calls flat inside its fold", () => {
    const shown = new Set(["fold-e"]);
    const grouped = (call: TranscriptItem, permission: TranscriptItem) =>
      groupTools(foldTurns([user("u"), call, permission, reply("a"), end("e")], false, shown), shown);
    const withRepeat = grouped(tool("read"), notice("allowed-x").item!);
    expect(withRepeat.some((row) => "group" in row)).toBe(false);
    expect(withRepeat[2]).toMatchObject({ key: "read", inFold: "fold-e" });
    expect(withRepeat[3]).toMatchObject({ key: "allowed-x", inFold: "fold-e" });
    const withFailure = grouped(tool("read", "failed"), notice("allowed").item!);
    expect(withFailure[2]).toMatchObject({ key: "read", inFold: "fold-e" });
  });

  test("mixed access notices fold together after a turn and between live calls", () => {
    const items = [
      tool("a"),
      notice("first").item!,
      tool("b", "failed"),
      notice("second", "Started a thread · allowed by Full access").item!,
      notice("warning", ALLOWED, "warning").item!,
      notice("progress", ALLOWED, "info", true).item!,
    ];
    const live = foldTurns(items, true, new Set());
    const grouped = groupTools(live, new Set());
    expect(grouped.map((row) => row.key)).toEqual(["tools-a", "warning", "progress"]);
    expect(grouped[0]).toMatchObject({
      group: { label: "2 actions allowed by Full access · 2 tool calls", failed: 1 },
    });
    expect(
      groupTools(live, new Set(["tools-a"]))
        .slice(1)
        .map((row) => row.key),
    ).toEqual(items.map((item) => item.id));
    const done = groupTools(foldTurns(items, false, new Set()), new Set());
    expect(done[1]).toMatchObject({ group: { label: "2 actions allowed by Full access" } });
  });

  test("a compaction and its continuation keep one turn boundary and the settings link", () => {
    const next: NoticeRow = {
      key: "next",
      item: { kind: "user", id: "next", text: "Continued after compaction", continued: true },
    };
    const done = notice("c", "Context compacted.");
    expect(collapseNotices([done, next]).map((r) => r.key)).toEqual(["next"]);
    const restart: NoticeRow = {
      key: "restart",
      item: { kind: "user", id: "restart", text: "Resumed after restart", continued: true },
    };
    expect(collapseNotices([done, restart])).toHaveLength(2);
    const automatic: NoticeRow = {
      key: "auto",
      item: {
        kind: "notice",
        id: "auto",
        tone: "info",
        text: "Compacted automatically.",
        setting: "auto-compact",
      },
    };
    expect(collapseNotices<NoticeRow>([automatic, next])[0]).toMatchObject({
      key: "next",
      compaction: { setting: "auto-compact" },
    });
    for (const other of [
      notice("x", "Context compacted.", "error"),
      notice("p", "Context compacted.", "info", true),
      notice("n"),
    ]) {
      expect(collapseNotices([other, next])).toHaveLength(2);
    }
    expect(collapseNotices([done, { key: "u", item: user("u") }, next])).toHaveLength(3);
  });

  test("copies of one notice back to back read as one row that says how many", () => {
    const rows = collapseNotices([
      { key: "m", item: user("m") },
      ...Array.from({ length: 6 }, (_, i) => notice(`n${i}`)),
    ]);
    expect(rows).toHaveLength(2);
    // The first notice keeps the row, and so the key it is drawn under.
    expect(rows[1]).toMatchObject({ key: "n0", item: { id: "n0", text: ALLOWED, count: 6 } });
  });

  test("a different notice keeps its row, and the order they came in", () => {
    const rows = collapseNotices([
      notice("a"),
      notice("b", "Started 2 threads · allowed by Full access"),
      notice("a2"),
      notice("w1", "The turn failed: no output", "warning"),
      notice("w2", "The turn failed: no output", "warning"),
    ]);
    expect(ids(rows)).toEqual(["a", "b", "a2", "w1"]);
    expect(rows.at(-1)?.item).toMatchObject({ id: "w1", count: 2 });
  });

  test("a row between them keeps them apart", () => {
    const rows = collapseNotices<NoticeRow>([notice("a"), { key: "t", item: tool("t") }, notice("b")]);
    expect(ids(rows)).toEqual(["a", "t", "b"]);
    expect(rows.some((row) => row.item?.kind === "notice" && row.item.count)).toBe(false);
  });

  test("a compaction still running is never folded into a finished one", () => {
    const rows = collapseNotices([notice("done"), notice("live", ALLOWED, "info", true), notice("again")]);
    expect(ids(rows)).toEqual(["done", "live", "again"]);
  });

  test("a row that already carries a count adds to it", () => {
    const rows = collapseNotices([notice("n-x"), notice("n2")]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.item).toMatchObject({ id: "n-x", count: 3 });
  });
});

describe("status groups", () => {
  const event = (id: string): TranscriptItem => ({
    kind: "switch",
    id,
    change: { modelFrom: "gpt-5", modelTo: "deepseek-flash", effortFrom: "high", effortTo: "low" },
  });
  const move = (id: string): TranscriptItem => ({ kind: "handoff", id, from: "codex", to: "pi" });
  const info = (id: string): TranscriptItem => ({ kind: "notice", id, text: id, tone: "info" });
  const warning = (id: string): TranscriptItem => ({ kind: "notice", id, text: id, tone: "warning" });
  const rowsOf = (...items: TranscriptItem[]) => items.map((item) => ({ key: item.id, item }));

  test("consecutive delegate outcomes open on failure and stop at a request", () => {
    const wake = (id: string, state = "done"): TranscriptItem => ({
      kind: "user",
      id,
      wake: true,
      text: `Delegate finished: ${id}\n- link_id parent/${id} · ${state} · “${id}” · session ${id}`,
    });
    const successes = rowsOf(wake("a"), wake("b"));
    expect(groupStatuses(successes, new Set())[0]).toMatchObject({
      key: "statuses-a",
      statusGroup: { open: false, count: 2 },
    });
    const outcomes = [wake("a"), wake("b"), wake("c", "failed"), wake("d")];
    const batch = rowsOf(info("n"), ...outcomes, wake("e", "needs_user"), wake("f"));
    const rows = groupStatuses(batch, new Set(["statuses-a"]));
    expect(rows.map((r) => r.key)).toEqual(["n", "failed-statuses-a", "e", "f"]);
    expect(rows[1]).toMatchObject({
      item: wake("d"),
      statusGroup: { open: true, count: 4, items: outcomes },
    });
    expect(groupStatuses(batch, new Set([rows[1]!.key]))[1]).toMatchObject({
      statusGroup: { open: false, items: outcomes },
    });
    expect(groupStatuses(batch, new Set(), false)).toEqual(batch);
  });

  test("replayed batches can join an adjacent result without absorbing an action", () => {
    const wake = (id: string, text: string): TranscriptItem => ({
      kind: "user",
      id,
      wake: true,
      text: `${text}\n\n<!-- rustcode:wake -->`,
    });
    const mixed = wake(
      "a",
      "2 delegates finished · 1 failed\n- link_id a · failed · “A”\n  answer: Offline\n- link_id b · done · “B”",
    );
    const done = wake("c", "Delegate finished: C");
    const asks = wake("d", "1 child finished · 1 needs you\n- link_id d · done · “D”");
    const stalled = wake("e", "Delegate finished: E · Delegate stalled: F");
    const rows = groupStatuses(rowsOf(mixed, done, asks, stalled), new Set());
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ statusGroup: { open: true, items: [mixed, done] } });
    expect(rows.slice(1)).toEqual(rowsOf(asks, stalled));
  });

  test("adjacent status dividers become one bar, opening to the lines they hold", () => {
    const closed = groupStatuses(rowsOf(event("s"), move("h"), info("n")), new Set());
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ key: "statuses-s", statusGroup: { count: 3, open: false } });

    const opened = groupStatuses(rowsOf(event("s"), move("h"), info("n")), new Set(["statuses-s"]));
    expect(opened.map((row) => row.key)).toEqual(["statuses-s"]);
    expect(opened[0]).toMatchObject({
      statusGroup: { count: 3, open: true, items: [event("s"), move("h"), info("n")] },
    });
  });

  test("any other row between status dividers keeps them apart", () => {
    const rows = groupStatuses(rowsOf(event("s"), warning("w"), info("n")), new Set());
    expect(rows.map((row) => row.key)).toEqual(["s", "w", "n"]);
  });

  test("a lone status divider and a progress notice stay as they are", () => {
    const rows = groupStatuses(
      [
        { key: "s", item: event("s") },
        {
          key: "p",
          item: { kind: "notice", id: "p", text: "Compacting", tone: "info", progress: true },
        },
        { key: "n", item: info("n") },
      ],
      new Set(),
    );
    expect(rows.map((row) => row.key)).toEqual(["s", "p", "n"]);
  });

  test("status dividers inside an open fold do not join one outside it", () => {
    const rows = groupStatuses(
      [
        { key: "s", item: event("s"), inFold: "fold-e" },
        { key: "h", item: move("h"), inFold: "fold-e" },
      ],
      new Set(),
    );
    expect(rows.map((row) => row.key)).toEqual(["s", "h"]);
  });
});

describe("collapseRepeats", () => {
  test("the same automatic message back to back is one row with its count", () => {
    const resume = (id: string): TranscriptItem => ({ kind: "user", id, text: "resume" });
    const rows = collapseRepeats(
      [resume("a"), resume("b"), reply("c"), resume("d")].map(
        (item): { key: string; item: TranscriptItem; repeats?: number } => ({ key: item.id, item }),
      ),
      (item) => item.kind === "user" && item.text === "resume",
    );
    expect(rows.map((r) => [r.key, r.repeats])).toEqual([
      ["a", 2],
      ["c", undefined],
      ["d", undefined],
    ]);
  });
});

test("a turn under a second reads as 1s", () => {
  const rows = foldTurns([user("u"), tool("c"), reply("r"), end("e", 300)], false, new Set());
  const fold = rows.find((r) => "fold" in r);
  expect(fold && "fold" in fold ? foldLabel(fold.fold, (ms) => `${ms / 1000}s`) : "").toBe("Worked for 1s");
});

test("replies without steps leave the answer next to the question or delegate results", () => {
  const quick = foldTurns([user("u"), reply("r"), end("e", QUICK_REPLY_MS - 1)], false, new Set());
  expect(keys(quick)).toEqual(["u", "r", "e"]);
  const slow = foldTurns([user("u"), reply("r"), end("e", QUICK_REPLY_MS)], false, new Set());
  expect(keys(slow)).toEqual(["u", "r", "e"]);
  const receipt = { kind: "user", id: "result", text: "Delegate finished: Check", wake: true } as const;
  for (const previous of [receipt, tool("start_thread")]) {
    expect(keys(foldTurns([previous, reply("r"), end("e")], false, new Set()))).toEqual([
      previous.id,
      "r",
      "e",
    ]);
  }
  expect(keys(foldTurns([user("u"), end("e")], false, new Set()))).toContain("[fold-e]");
});

test("the harness's ToolSearch plumbing is left out of the transcript", () => {
  const search: TranscriptItem = { ...tool("s"), title: "ToolSearch" } as TranscriptItem;
  const rows = foldTurns([user("u"), search, tool("c"), reply("r"), end("e")], false, new Set(["fold-e"]));
  expect(keys(rows)).toEqual(["u", "[fold-e]", "c", "r", "e"]);
  const failed = { ...search, status: "failed" } as TranscriptItem;
  expect(keys(foldTurns([user("u"), failed, reply("r"), end("e")], false, new Set(["fold-e"])))).toContain(
    "s",
  );
});

test("status checks stay in Worked with their original output, away from launch cards", () => {
  const check: TranscriptItem = {
    kind: "tool",
    id: "status",
    title: "mcp__rustcode__thread_status",
    status: "completed",
    output: '{"delegates":[]}',
    diffs: [],
  };
  const items = [user("u"), tool("start_thread"), check, tool("thread_status"), reply("r"), end("e")];
  const fold = turnFoldKey("e");
  expect(keys(foldTurns(items, false, new Set()))).toEqual(["u", "start_thread", `[${fold}]`, "r", "e"]);
  const open = foldTurns(items, false, new Set([fold]));
  expect(open).toContainEqual({ key: "status", item: check, inFold: fold });
  expect(keys(open)).toContain("thread_status");
});

describe("Show tool calls off", () => {
  const items = [
    user("u1"),
    thought("t1"),
    tool("read", "completed", "a.ts"),
    error("e1"),
    tool("run"),
    reply("r1"),
    end("end1"),
    user("u2"),
    thought("t2"),
    tool("live"),
    reply("r2"),
  ];

  test("a finished turn keeps its Worked for line, with nothing to open", () => {
    const fold = turnFoldKey("end1");
    const rows = foldTurns(items, true, new Set([fold]), { showTools: false });
    const head = rows.find((r) => "fold" in r && r.fold.key === fold);
    expect(head && "fold" in head && head.fold).toMatchObject({ open: false, steps: 0, files: 1 });
    // The error notice and the reply stay; the calls and thoughts do not, even with the fold opened.
    expect(keys(rows).slice(0, 5)).toEqual(["u1", `[${fold}]`, "e1", "r1", "end1"]);
  });

  test("a running turn draws no tool calls, but keeps its thoughts and replies", () => {
    const rows = foldTurns(items, true, new Set(), { showTools: false });
    expect(keys(rows).slice(5)).toEqual(["u2", "t2", "r2"]);
  });

  test("threads a turn started still show", () => {
    const started: TranscriptItem = {
      kind: "tool",
      id: "start",
      title: "mcp__rustcode__start_session",
      status: "completed",
      diffs: [],
    };
    const rows = foldTurns([user("u"), tool("x"), started], true, new Set(), { showTools: false });
    expect(keys(rows)).toEqual(["u", "start"]);
  });

  test("on by default", () => {
    const fold = turnFoldKey("end1");
    const rows = foldTurns(items, false, new Set([fold]));
    expect(keys(rows)).toContain("read");
  });
});

describe("woken continuation turns", () => {
  test("while a woken turn runs, the earlier finished turn stays folded and the woken turn renders live", () => {
    const items: TranscriptItem[] = [
      user("u1"),
      thought("t1"),
      tool("cmd1"),
      reply("r1"),
      end("e1", 12_000),
      thought("t2"),
      { kind: "tool", id: "cmd2", title: "cmd2", status: "in_progress", diffs: [] },
      reply("r2"),
    ];
    const rows = foldTurns(items, true, new Set());
    expect(keys(rows)).toEqual(["u1", `[${turnFoldKey("e1")}]`, "r1", "e1", "t2", "cmd2", "r2"]);
  });

  test("once a woken turn finishes, it folds under its own divider separate from the earlier turn", () => {
    const items: TranscriptItem[] = [
      user("u1"),
      tool("cmd1"),
      reply("r1"),
      end("e1", 12_000),
      thought("t2"),
      tool("cmd2"),
      reply("r2"),
      end("e2", 5_000),
    ];
    const rows = foldTurns(items, false, new Set());
    expect(keys(rows)).toEqual([
      "u1",
      `[${turnFoldKey("e1")}]`,
      "r1",
      "e1",
      `[${turnFoldKey("e2")}]`,
      "r2",
      "e2",
    ]);
  });

  test("unsolicited work after a turn footer without a second footer does not fold into the earlier turn", () => {
    const items: TranscriptItem[] = [
      user("u1"),
      tool("cmd1"),
      reply("r1"),
      end("e1", 12_000),
      tool("cmd2"),
      reply("r2"),
    ];
    const rows = foldTurns(items, false, new Set());
    expect(keys(rows)).toEqual(["u1", `[${turnFoldKey("e1")}]`, "r1", "e1", "[fold-cmd2]", "r2"]);
  });

  test("a steered message mid-turn keeps the running turn live without a Worked fold", () => {
    const steer = (id: string): TranscriptItem => ({ kind: "user", id, text: id, steered: true });
    const items: TranscriptItem[] = [
      user("u1"),
      tool("c1"),
      reply("r1"),
      steer("s1"),
      reply("r2"),
      tool("c2"),
      reply("r3"),
    ];
    const live = foldTurns(items, true, new Set());
    expect(live.some((row) => "fold" in row)).toBe(false);
    expect(keys(live)).toEqual(["u1", "c1", "r1", "s1", "r2", "c2", "r3"]);

    const finished = foldTurns([...items, end("e1", 132_000)], false, new Set());
    expect(finished.filter((row) => "fold" in row)).toHaveLength(1);
    expect(keys(finished)).toEqual(["u1", `[${turnFoldKey("e1")}]`, "s1", "r3", "e1"]);

    const opened = foldTurns([...items, end("e1", 132_000)], false, new Set([turnFoldKey("e1")]));
    expect(keys(opened)).toEqual(["u1", `[${turnFoldKey("e1")}]`, "c1", "r1", "s1", "r2", "c2", "r3", "e1"]);
  });

  test("turnItemsByEnd slices replayed turns without turnEnd and keeps them out of later live turns", () => {
    const replayed: TranscriptItem[] = [
      user("u1"),
      tool("c1"),
      reply("r1"),
      user("u2"),
      reply("r2"),
      user("u3"),
      tool("c3"),
      reply("r3"),
      end("e3", 4_000),
    ];
    const byEnd = turnItemsByEnd(replayed);
    expect(Object.keys(byEnd)).toEqual(["u1", "u2", "e3"]);
    expect(byEnd.u1?.map((item) => item.id)).toEqual(["u1", "c1", "r1"]);
    expect(byEnd.u2?.map((item) => item.id)).toEqual(["u2", "r2"]);
    expect(byEnd.e3?.map((item) => item.id)).toEqual(["u3", "c3", "r3", "e3"]);
  });
});

describe("the row the harness writes into", () => {
  test("a reply with calls after it is not live, even once they read as one line", () => {
    const items = [user("u1"), reply("a1"), tool("t1"), tool("t2")];
    const rows = groupTools(foldTurns(items, true, new Set()), new Set());
    expect(keys(rows)).toEqual(["u1", "a1", "tools-t1"]);
    expect(writingRow(rows, items, true)).toBe(-1);
    expect(rows.findLastIndex((row) => "item" in row && !!row.item)).toBe(1);
  });

  test("the last item the turn appended is, while it runs", () => {
    const items = [user("u1"), reply("a1")];
    const rows = foldTurns(items, true, new Set());
    expect(writingRow(rows, items, true)).toBe(1);
    expect(writingRow(rows, items, false)).toBe(-1);
  });

  test("a call the rows hide still ends the reply's run", () => {
    const items = [user("u1"), reply("a1"), tool("t1")];
    const rows = foldTurns(items, true, new Set(), { showTools: false });
    expect(keys(rows)).toEqual(["u1", "a1"]);
    expect(writingRow(rows, items, true)).toBe(-1);
  });
});
