import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { parseQuotaHistory, quotaHistorySql } from "./QuotaHistory";

describe("quota history", () => {
  test("pagination uses only positive integer observation IDs", () => {
    expect(quotaHistorySql(42)).toContain("WHERE id < 42 ORDER BY id DESC");
    expect(quotaHistorySql(-1)).not.toContain("WHERE");
    expect(quotaHistorySql(Number.NaN)).not.toContain("WHERE");
  });
  test("pages through every stored observation without repeats", () => {
    const db = new Database(":memory:");
    try {
      db.run(`CREATE TABLE quota_observations (
        id INTEGER PRIMARY KEY, recorded_at TEXT, source_as_of INTEGER, harness TEXT,
        account TEXT, plan TEXT, window_label TEXT, used_percent REAL,
        window_minutes INTEGER, resets_at INTEGER
      )`);
      for (let id = 1; id <= 101; id++) {
        db.run(
          "INSERT INTO quota_observations (id, recorded_at, harness, account, window_label, used_percent) VALUES (?, ?, ?, ?, ?, ?)",
          [id, "2026-01-01T00:00:00Z", "codex", "work", "Weekly", 0],
        );
      }
      const ids: number[] = [];
      let before: number | undefined;
      for (;;) {
        const rows = db.query(`${quotaHistorySql(before)} LIMIT 50`).all() as { id: number }[];
        if (!rows.length) break;
        ids.push(...rows.map((row) => row.id));
        before = rows.at(-1)?.id;
      }
      expect(ids).toEqual(Array.from({ length: 101 }, (_, index) => 101 - index));
    } finally {
      db.close();
    }
  });
  test("keeps accounts, windows, zero and unknown source time separate", () => {
    const history = parseQuotaHistory({
      rows: [
        {
          id: 2,
          recorded_at: "2026-01-02T00:00:00Z",
          harness: "codex",
          account: "work",
          window_label: "Weekly",
          used_percent: 0,
          source_as_of: null,
          resets_at: 300,
        },
        {
          id: 1,
          recorded_at: "2026-01-01T00:00:00Z",
          harness: "codex",
          account: "personal",
          window_label: "Weekly",
          used_percent: 40,
          source_as_of: 200,
        },
        { id: 0, recorded_at: "2026-01-01", harness: "codex", used_percent: 10 },
      ],
      truncated: true,
    });
    expect(history.truncated).toBe(true);
    expect(
      history.rows.map(({ account, window, used, sourceAt, resetsAt }) => [
        account,
        window,
        used,
        sourceAt,
        resetsAt,
      ]),
    ).toEqual([
      ["work", "Weekly", 0, undefined, 300],
      ["personal", "Weekly", 40, 200, undefined],
    ]);
  });
});

import { quotaKeys, readPlan } from "./QuotaPlan";

test("plan details follow the login and plan while sharing follows each window", () => {
  const row = { harness: "codex", account: "work", plan: "Plus", window: "Weekly", minutes: 10080 };
  const keys = quotaKeys(row);
  for (const change of [{ account: "" }, { harness: "claude" }, { plan: "Pro" }]) {
    const other = quotaKeys({ ...row, ...change });
    expect(other.plan).not.toBe(keys.plan);
    expect(other.pool).not.toBe(keys.pool);
  }
  const other = quotaKeys({ ...row, minutes: 300 });
  expect(other.plan).toBe(keys.plan);
  expect(other.pool).not.toBe(keys.pool);
  expect(readPlan('["Free","Monthly","0","USD"]')[2]).toBe("0");
  for (const raw of [null, "broken", '["Free","Monthly",0,"USD"]'])
    expect(readPlan(raw)).toEqual(["", "", "", ""]);
});
