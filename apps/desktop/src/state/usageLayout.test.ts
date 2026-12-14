import { expect, test } from "bun:test";
import { parseUsageReport } from "../acp/rustcode";
import { readPref, writePref } from "./sidebarPrefs";
import { harnessTotals } from "./statistics";
import {
  filterVisiblePlans,
  moveUsageItem,
  normalizeHiddenAccounts,
  toggleHiddenAccount,
  USAGE_LAYOUT,
  usageAccountKey,
  usageLayout,
  visibleUsageGroups,
} from "./usageLayout";

test("Usage restores saved order, labels and visibility without changing recorded totals", () => {
  const rows = parseUsageReport({
    group_by: "model",
    totals: {},
    rows: ["codex", "claude-code"].map((harness) => ({
      harness,
      model: "example",
      input_tokens: 100,
      cost_usd: 2,
      turns: 1,
    })),
  }).rows;
  const totals = harnessTotals(rows);
  const ids = ["codex", "claude-code"];
  const initial = usageLayout(null, ids);
  const moved = moveUsageItem(initial, ids[0]!, ids[1]!);
  const saved = moved.map((item) => ({ ...item, hidden: item.harness === "codex", label: "Work" }));
  const key = `${USAGE_LAYOUT}.test`;
  writePref(key, saved);
  const reloaded = usageLayout(readPref(key, null), ids);
  expect(reloaded).toEqual(saved);
  expect(visibleUsageGroups(totals, reloaded).map((g) => [g.harness, g.label])).toEqual([
    ["claude-code", "Work"],
  ]);
  expect(totals).toEqual(harnessTotals(rows));
  expect(totals.map((g) => g.totals.input)).toEqual([100, 100]);
  expect(totals.map((g) => g.cost.usd)).toEqual([2, 2]);
  expect(
    visibleUsageGroups(
      totals,
      reloaded.map((item) => ({ ...item, hidden: false })),
    ).map((g) => g.harness),
  ).toEqual(["claude-code", "codex"]);
  writePref(key, []);
  expect(usageLayout(readPref(key, null), ids)).toEqual(initial);
});

test("new harnesses append and absent machines retain their preferences", () => {
  const items = usageLayout(
    [null, { harness: "remote", hidden: true }, { harness: "remote" }, 42],
    ["local"],
  );
  expect(items).toEqual([
    { harness: "remote", hidden: true, label: "" },
    { harness: "local", hidden: false, label: "" },
  ]);
  expect(visibleUsageGroups([{ harness: "remote" }], items)).toEqual([]);
});

test("hidden usage accounts normalize, toggle, and filter visible plans", () => {
  expect(normalizeHiddenAccounts(["claude:fp-1", "", 42, "claude:fp-1", "codex:id-2"])).toEqual([
    "claude:fp-1",
    "codex:id-2",
  ]);
  const a = { plan: { harness: "claude-code", id: "claude:old", fingerprint: "fp-old", name: "Personal 1" } };
  const b = { plan: { harness: "claude-code", id: "claude:work", name: "Paral 2" } };
  const keyA = usageAccountKey(a.plan);
  expect(keyA).toBe("claude-code:fp-old");
  expect(usageAccountKey(b.plan)).toBe("claude-code:claude:work");
  expect(usageAccountKey({ id: "codex", fingerprint: "fp-codex", name: "ChatGPT" })).toBe("codex:fp-codex");
  const hidden = toggleHiddenAccount([], keyA);
  expect(hidden).toEqual([keyA]);
  expect(filterVisiblePlans([a, b], new Set(hidden))).toEqual([b]);
  expect(toggleHiddenAccount(hidden, keyA)).toEqual([]);
});
