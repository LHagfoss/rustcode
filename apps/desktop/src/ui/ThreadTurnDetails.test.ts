import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { parseTurnDetails, threadTurnsSql } from "./ThreadTurnDetails";

test("turn pages stay on one thread and preserve missing counters and reported zero", () => {
  const db = new Database(":memory:");
  try {
    db.run(
      `CREATE TABLE turns(id INTEGER PRIMARY KEY,thread_id TEXT,started_at TEXT,harness TEXT,model TEXT,requested_model TEXT,effort TEXT,requested_service_tier TEXT,status TEXT,duration_ms INTEGER,tool_calls INTEGER,input_tokens INTEGER,cached_tokens INTEGER,cache_write_tokens INTEGER,output_tokens INTEGER,reasoning_tokens INTEGER,cost_usd REAL,prompt TEXT)`,
    );
    for (let i = 0; i < 8; i++)
      db.run(
        "INSERT INTO turns(thread_id,started_at,requested_service_tier,reasoning_tokens,cost_usd,prompt) VALUES (?,?,?,?,?,?)",
        [i === 5 ? "other" : "a'b", `2026-01-01T10:00:0${i}Z`, i === 7 ? "priority" : null, i, 0, "private"],
      );
    expect(db.query(threadTurnsSql("a'b", undefined, 25)).all()).toHaveLength(7);
    db.run("ALTER TABLE turns ADD COLUMN cost_usd_source TEXT");
    db.run("ALTER TABLE turns ADD COLUMN observed_cost_amount REAL");
    db.run("ALTER TABLE turns ADD COLUMN observed_cost_currency TEXT");
    db.run(
      "UPDATE turns SET cost_usd_source='harness_log', observed_cost_amount=0, observed_cost_currency='EUR' WHERE reasoning_tokens=7",
    );
    expect(db.query(threadTurnsSql("a'b", undefined, 26)).all()).toHaveLength(7);
    db.run(
      "CREATE VIEW turn_activity AS SELECT id AS turn_id, 0 AS observed_http_retries, reasoning_tokens AS observed_stream_retries, NULL AS observed_compactions FROM turns",
    );
    expect(db.query(threadTurnsSql("a'b", undefined, 27)).all()).toHaveLength(7);
    db.run("ALTER TABLE turns ADD COLUMN reported_total_tokens INTEGER");
    db.run("ALTER TABLE turns ADD COLUMN session_total_tokens INTEGER");
    db.run("ALTER TABLE turns ADD COLUMN session_reasoning_tokens INTEGER");
    db.run("UPDATE turns SET session_total_tokens=200,session_reasoning_tokens=0 WHERE reasoning_tokens=7");
    db.run("UPDATE turns SET reported_total_tokens=75 WHERE reasoning_tokens=6");
    const read = (before?: string) =>
      parseTurnDetails({
        rows: db.query(`${threadTurnsSql("a'b", before)} LIMIT 5`).all() as Record<
          string,
          string | number | null
        >[],
      }).rows;
    const first = read();
    expect(first[0]?.tier).toBe("priority");
    expect(first[0]).toMatchObject({ sessionTotal: 200, sessionReasoning: 0 });
    expect(first[0]?.promptTotal).toBeUndefined();
    expect(first[1]?.promptTotal).toBe(75);
    expect(first[1]?.sessionTotal).toBeUndefined();
    expect(first[0]?.http).toBe(0);
    expect(first[0]?.stream).toBe(7);
    expect(first[0]?.compactions).toBeUndefined();
    expect(first[0]?.input).toBeUndefined();
    expect(first[0]?.cost).toBe(0);
    expect(first[0]).toMatchObject({ source: "harness_log", sessionAmount: 0, currency: "EUR" });
    expect(first[1]?.sessionAmount).toBeUndefined();
    expect([...first, ...read(first.at(-1)?.start)].map((r) => r.reasoning)).toEqual([7, 6, 4, 3, 2, 1, 0]);
    expect(threadTurnsSql("a'b")).not.toContain("prompt");
    expect(db.query(threadTurnsSql("a'b", "' OR 1=1 --")).all()).toEqual([]);
  } finally {
    db.close();
  }
});
