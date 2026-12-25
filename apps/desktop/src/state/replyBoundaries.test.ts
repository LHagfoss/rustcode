import { expect, test } from "bun:test";
import { foldTurns } from "./fold";
import {
  applyUpdate,
  beginEnginePhase,
  beginTurn,
  emptyThread,
  endEnginePhase,
  finishLoad,
  finishTurn,
  withWakeMark,
} from "./thread";

function adjacentWakes() {
  const first = applyUpdate(emptyThread("s", "/p"), { kind: "user", text: withWakeMark("First") }, 1000);
  return beginTurn(first, withWakeMark("Second"), 1000);
}

test("two wakes announced before either reply keep separate live answers and clocks", () => {
  let s = beginEnginePhase(adjacentWakes(), 1000);
  s = applyUpdate(s, { kind: "agent", text: "One." }, 3900);
  s = endEnginePhase(s, 4000);
  s = beginEnginePhase(s, 4100);
  s = applyUpdate(s, { kind: "agent", text: "**Tw" }, 5000);
  s = beginEnginePhase(s, 4100);
  s = applyUpdate(s, { kind: "agent", text: "o**." }, 8000);
  s = finishTurn(endEnginePhase(s, 8100), "completed", 8100);
  expect(s.items).toMatchObject([
    { kind: "user", wake: true },
    { kind: "user", wake: true },
    { kind: "assistant", text: "One." },
    { kind: "turnEnd", elapsedMs: 3000 },
    { kind: "assistant", text: "**Two**." },
    { kind: "turnEnd", elapsedMs: 4000 },
  ]);
  expect(foldTurns(s.items, false, new Set()).some((row) => "fold" in row)).toBe(false);
});

test("replay splits adjacent turn IDs but keeps Markdown chunks in the same turn together", () => {
  const first = { id: "a", elapsedMs: 6000, endedAt: 7000 };
  const second = { id: "b", elapsedMs: 8000, endedAt: 15000 };
  let s = emptyThread("s", "/p");
  s = applyUpdate(s, { kind: "agent", text: "One.", turn: first });
  s = applyUpdate(s, { kind: "agent", text: "[Tw", turn: second });
  s = applyUpdate(s, { kind: "agent", text: "o](url)", turn: second });
  s = finishLoad(s);
  expect(s.items).toMatchObject([
    { kind: "assistant", text: "One." },
    { kind: "turnEnd", elapsedMs: 6000, at: 7000 },
    { kind: "assistant", text: "[Two](url)" },
    { kind: "turnEnd", elapsedMs: 8000, at: 15000 },
  ]);
  const rows = foldTurns(s.items, false, new Set());
  expect(
    rows.map((row) => ("item" in row && row.item.kind === "turnEnd" ? row.item.elapsedMs : row.key)),
  ).toEqual([s.items[0]!.id, 6000, s.items[2]!.id, 8000]);
});

test("an empty timing marker closes its own turn without borrowing the previous answer", () => {
  let s = emptyThread("s", "/p");
  s = applyUpdate(s, { kind: "agent", text: "Done.", turn: { id: "a", elapsedMs: 2000 } });
  s = applyUpdate(s, { kind: "agent", text: "", turn: { id: "b", outcome: "cancelled" } });
  expect(finishLoad(s).items).toMatchObject([
    { kind: "assistant", text: "Done." },
    { kind: "turnEnd", elapsedMs: 2000, outcome: "completed" },
    { kind: "turnEnd", outcome: "cancelled" },
  ]);
});
