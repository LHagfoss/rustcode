import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { combineQuota, quotaComparisonSql, quotaReport, quotaText } from "./QuotaComparison";

test("quota comparison keeps reset peaks, source dates and separate machine windows", () => {
  const db = new Database(":memory:");
  try {
    db.run(
      "CREATE TABLE quota_observations(id INTEGER PRIMARY KEY,recorded_at TEXT,source_as_of INTEGER,harness TEXT,account TEXT,plan TEXT,window_label TEXT,window_minutes INTEGER,used_percent REAL,resets_at INTEGER)",
    );
    for (const [id, source, account, used] of [
      [1, 0, "work", 99],
      [2, 86400, "work", 88],
      [3, 86500, "work", 0],
      [4, null, "=private", 40],
      [5, 86399, "work", 91],
    ] as const) {
      db.run(
        "INSERT INTO quota_observations VALUES(?,'1970-01-03T00:00:00Z',?,'codex',?,'Plus','Weekly',10080,?,?)",
        [id, source, account, used, id * 10000],
      );
    }
    const data = quotaReport({
      rows: db.query(quotaComparisonSql("1970-01-02", 0)).all() as Record<string, string | number | null>[],
    });
    expect(data.rows).toHaveLength(2);
    expect(data.rows[1]).toMatchObject({ peak_percent: 88, latest_percent: 0, source_unix: 86500 });
    expect(db.query(quotaComparisonSql("1970-01-02", 60)).all()[1]).toMatchObject({ peak_percent: 91 });
    const merged = combineQuota(
      [
        { host: "", data },
        { host: "peer", data },
      ],
      [],
    );
    const json = JSON.parse(quotaText(merged, "json", undefined, 0, null, Date.now()));
    expect(json.rows).toHaveLength(4);
    expect(json.rows[3].machine).toBe("peer");
    expect(quotaText(merged, "csv", undefined, 0, null, Date.now())).toContain("'=private");
  } finally {
    db.close();
  }
});
