import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { combineDelivery, deliverySql, deliveryText, parseDelivery } from "./DeliveryComparison";

test("delivery includes local midnight, closed attempts and only consistently attributed work", () => {
  const db = new Database(":memory:");
  try {
    db.run(
      "CREATE TABLE thread_delivery(first_turn TEXT,harness TEXT,model TEXT,effort TEXT,state TEXT,recorded_rate_limits INTEGER,turns_without_cost INTEGER,reported_cost_usd REAL)",
    );
    db.run(`INSERT INTO thread_delivery VALUES
('2026-01-01T22:59:59Z','a','m','high','merged',0,0,100),
('2026-01-01T23:00:00Z','a','m','high','merged',1,0,2),
('2026-01-02T00:00:00Z','a','m','high','closed',2,0,1),
('2026-01-02T00:00:00Z','a','m',NULL,'merged',1,0,20),
('2026-01-02T00:00:00Z','a','m','low','merged',0,1,NULL),
('2026-01-02T00:00:00Z','a','m','low','open',1,0,10)`);
    const rows = db.query(deliverySql("2026-01-02", 60)).all() as Record<string, string | number | null>[];
    expect(
      parseDelivery({ rows }).rows.map((r) => [
        r.effort,
        r.decided,
        r.merged,
        r.interruptions,
        r.reported_usd_per_merge,
      ]),
    ).toEqual([
      ["high", 2, 1, 3, 3],
      ["low", 1, 1, 0, null],
    ]);
  } finally {
    db.close();
  }
});

test("delivery exports keep machines separate, preserve zero and omit extra fields", () => {
  const data = parseDelivery({
    truncated: true,
    rows: [
      {
        model: "=formula",
        harness: "a",
        effort: "high",
        decided: 1,
        merged: 1,
        interruptions: 0,
        missing_costs: 0,
        reported_usd_per_merge: 0,
        prompt: "private",
      },
    ],
  });
  const report = combineDelivery(
    [
      { host: "", data },
      { host: "peer", data: { ...data, received: [{ host: "", at: 1000 }] } },
    ],
    [{ host: "offline", reason: "timeout" }],
  );
  expect(report.rows.map((r) => r.machine)).toEqual(["This computer", "peer"]);
  expect(report.missing[0]?.host).toBe("offline");
  const context = {
    period: "all" as const,
    utcOffsetMinutes: 0,
    scope: "All machines",
    coverage: "offline unavailable",
    exportedAt: new Date(2000).toISOString(),
  };
  const json = JSON.parse(deliveryText(report, context, "json"));
  expect(json.freshness[1]).toEqual({
    machine: "peer",
    received_at: new Date(1000).toISOString(),
    stale: false,
  });
  expect(json.freshness).toHaveLength(2);
  expect(json.task_tag).toBeNull();
  expect(JSON.parse(deliveryText(report, context, "json", "optimization")).task_tag).toBe("optimization");
  expect(deliveryText(report, context, "csv", "=tag")).toContain("'=tag");
  expect(json.rows).toEqual(report.rows);
  expect(json.rows[0].reported_usd_per_merge).toBe(0);
  expect(json.truncated).toBe(true);
  const csv = deliveryText(report, context, "csv");
  expect(csv).toContain(new Date(1000).toISOString());
  expect(csv).toContain("'=formula");
  expect(csv).toContain("offline unavailable");
  expect(csv).not.toContain("private");
  expect(JSON.stringify(json)).not.toContain("private");
});

test("task tag filtering matches exact labels without multiplying multi-tag threads", () => {
  const db = new Database(":memory:");
  try {
    db.run("CREATE TABLE task_tags(thread_id TEXT,tag TEXT)");
    db.run(
      "CREATE TABLE thread_delivery(thread_id TEXT,harness TEXT,model TEXT,effort TEXT,state TEXT,recorded_rate_limits INTEGER,turns_without_cost INTEGER,reported_cost_usd REAL)",
    );
    db.run(
      "INSERT INTO thread_delivery VALUES ('a','a','m','high','merged',0,0,1),('b','a','m','high','merged',0,0,3)",
    );
    db.run("INSERT INTO task_tags VALUES ('a','dev''s run'),('a','speed'),('b','Speed')");
    const run = (tag: string) =>
      db.query(deliverySql(undefined, 0, tag)).all() as { decided: number; reported_usd_per_merge: number }[];
    expect(run("dev's run")[0]?.decided).toBe(1);
    expect(run("speed")[0]?.reported_usd_per_merge).toBe(1);
    expect(run("Speed")[0]?.reported_usd_per_merge).toBe(3);
    expect(run("")[0]?.decided).toBe(2);
    expect(run("dev' OR 1=1 --")).toEqual([]);
  } finally {
    db.close();
  }
});
