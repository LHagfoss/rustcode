use std::fmt::Write as _;
use std::time::{Duration, Instant};

use super::*;

const THREADS: usize = 500;
const TURNS: usize = 50_000;
const RPC_MESSAGES: usize = 500_000;
const SPAN_DAYS: i64 = 120;
const TIMED_WRITES: usize = 200;
const PAYLOAD_PAD: &str = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";

/// Ceilings for one timed operation on the fixture: a timing past its budget
/// fails the run. They sit several times above what CI measured, so they
/// catch a lost index or an accidental full scan rather than runner noise.
struct Budget {
    write_turn_each: Duration,
    activity_page: Duration,
    usage_by_day: Duration,
    prune: Duration,
}

const BUDGET: Budget = Budget {
    write_turn_each: Duration::from_millis(2),
    activity_page: Duration::from_millis(50),
    usage_by_day: Duration::from_millis(500),
    prune: Duration::from_secs(15),
};

fn thread_id(index: usize) -> String {
    format!("bench-thread-{:04}", index % THREADS)
}

/// An RFC 3339 instant `step` of `steps` evenly spread over the last
/// [`SPAN_DAYS`] before `now`, oldest first.
fn instant_at(now: chrono::DateTime<chrono::Utc>, step: usize, steps: usize) -> String {
    let span = chrono::Duration::days(SPAN_DAYS).num_seconds();
    let offset = span - span * step as i64 / steps as i64;
    (now - chrono::Duration::seconds(offset)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn turn(index: usize, started_at: String) -> TurnRow {
    TurnRow {
        thread_id: thread_id(index),
        started_at,
        harness: Some(["codex", "claude", "gemini"][index % 3].to_owned()),
        model: Some(["gpt-5", "claude-opus-5-5", "gemini-3-pro"][index % 3].to_owned()),
        input_tokens: Some(12_000),
        output_tokens: Some(800),
        cached_tokens: Some(9_000),
        cost_usd: Some(0.04),
        status: "completed".to_owned(),
        duration_ms: Some(30_000),
        ..TurnRow::default()
    }
}

fn seed(connection: &Connection) {
    let now = chrono::Utc::now();
    let thread_ids: Vec<String> = (0..THREADS).map(thread_id).collect();
    let transaction = connection.unchecked_transaction().unwrap();
    for index in 0..TURNS {
        write_turn_in(&transaction, &turn(index, instant_at(now, index, TURNS))).unwrap();
    }
    {
        let mut insert = transaction
            .prepare_cached(
                "INSERT INTO harness_rpc_messages (thread_id, turn_id, harness, protocol,
                        direction, message_kind, rpc_id, method, at, latency_ms, byte_size,
                        payload_json, payload_truncated, redaction_version)
                 VALUES (?1, NULL, 'codex', 'acp', ?2, ?3, NULL, 'session/update', ?4, NULL,
                        180, ?5, 0, ?6)",
            )
            .unwrap();
        let mut payload = String::with_capacity(200);
        for index in 0..RPC_MESSAGES {
            payload.clear();
            let _ = write!(
                payload,
                "{{\"jsonrpc\":\"2.0\",\"method\":\"tool/result\",\"params\":{{\"index\":{index},\"text\":\"{PAYLOAD_PAD}\"}}}}"
            );
            let at = instant_at(now, index, RPC_MESSAGES);
            insert
                .execute(params![
                    &thread_ids[index % THREADS],
                    DIRECTION_HARNESS_TO_RUSTCODE,
                    KIND_NOTIFICATION,
                    &at,
                    &payload,
                    redact::REDACTION_VERSION,
                ])
                .unwrap();
        }
    }
    transaction.commit().unwrap();
    connection.execute_batch("ANALYZE").unwrap();
}

fn timed<T>(name: &str, budget: Duration, run: impl FnOnce() -> T) -> T {
    let started = Instant::now();
    let value = run();
    let took = started.elapsed();
    println!("data store bench: {name} took {took:?} (budget {budget:?})");
    assert!(
        took <= budget,
        "{name} took {took:?}, over its {budget:?} budget"
    );
    value
}

#[test]
#[ignore = "storage benchmark: run with --ignored, as CI's test job does"]
fn data_store_operations_stay_within_budget_on_a_large_store() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(DATA_FILE);
    let connection = open(&path).unwrap();
    let seeding = Instant::now();
    seed(&connection);
    println!(
        "data store bench: seeded {TURNS} turns and {RPC_MESSAGES} rpc messages in {:?}",
        seeding.elapsed()
    );

    let now = chrono::Utc::now();
    timed(
        "write_turn x200",
        BUDGET.write_turn_each * TIMED_WRITES as u32,
        || {
            for index in 0..TIMED_WRITES {
                let started_at = (now + chrono::Duration::milliseconds(index as i64))
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                write_turn(&connection, &turn(index, started_at)).unwrap();
            }
        },
    );

    let busiest = thread_id(0);
    let first = timed("activity first page", BUDGET.activity_page, || {
        activity_at_ordered(&path, &busiest, None, MAX_ACTIVITY_ITEMS, false).unwrap()
    });
    assert_eq!(first.items.len(), MAX_ACTIVITY_ITEMS);
    let last = timed("activity newest page", BUDGET.activity_page, || {
        activity_at_ordered(&path, &busiest, None, MAX_ACTIVITY_ITEMS, true).unwrap()
    });
    assert_eq!(last.items.len(), MAX_ACTIVITY_ITEMS);

    let usage = timed("usage by day", BUDGET.usage_by_day, || {
        usage_at(&path, None, GroupBy::Day, None).unwrap()
    });
    assert!(
        usage["rows"]
            .as_array()
            .is_some_and(|rows| rows.len() > 100),
        "usage by day should hold a row per day: {usage}"
    );

    let report = timed("prune with 30-day retention", BUDGET.prune, || {
        prune_with(&connection, TELEMETRY_MAX_BYTES, Some(30)).unwrap()
    });
    assert!(
        report.rows_deleted > RPC_MESSAGES / 2,
        "prune should delete the rows older than 30 days: {report:?}"
    );
}
