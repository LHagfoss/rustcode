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

import { quotaKeys, readPlan, recordChange, revisions } from "./QuotaPlan";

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

test("interval pages keep measured zero separate from missing changes and thread counts", () => {
  const db = new Database(":memory:");
  try {
    db.run(
      `CREATE TABLE quota_intervals (id INTEGER,interval_start TEXT,interval_end TEXT,harness TEXT,account TEXT,plan TEXT,window_label TEXT,used_percent REAL,previous_used REAL,window_minutes INTEGER,resets_at INTEGER,increase_points REAL,threads_starting_turns INTEGER)`,
    );
    for (const id of [1, 2, 3])
      db.run(
        "INSERT INTO quota_intervals VALUES (?, 'start','end','codex','work',NULL,'Weekly',21,21,NULL,NULL,?,?)",
        [id, id === 1 ? null : 0, id === 1 ? null : 0],
      );
    const rows = db.query(quotaHistorySql(3, true)).all();
    expect(
      parseQuotaHistory({ rows: rows as Record<string, string | number | null>[] }).rows.map((r) => [
        r.id,
        r.start,
        r.recordedAt,
        r.previous,
        r.increase,
        r.threads,
      ]),
    ).toEqual([
      [2, "start", "end", 21, 0, 0],
      [1, "start", "end", 21, undefined, undefined],
    ]);
  } finally {
    db.close();
  }
});

test("manual history preserves undated values, skips unchanged saves and clears fully", () => {
  for (const [old, value] of [
    ['["Free","","0","USD"]', '["Pro","","20","USD"]'],
    ["independent", "shared:Team"],
  ] as const) {
    const date = "2026-12-17T00:00:00Z";
    const raw = recordChange(old, value, date);
    expect(revisions(raw)).toEqual([
      { savedAt: date, value },
      { savedAt: null, value: old },
    ]);
    expect(recordChange(raw, value, "later")).toBe(raw);
    expect(recordChange(raw, "", date)).toBeNull();
    expect(revisions(recordChange(null, value, date))).toEqual([{ savedAt: date, value }]);
  }
});
