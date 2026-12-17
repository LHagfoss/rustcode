use std::collections::BTreeSet;

use super::*;

/// The plan SQLite chooses for `sql`, one detail line per step, with unbound
/// parameters.
fn query_plan(connection: &Connection, sql: &str) -> Vec<String> {
    let mut statement = connection
        .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
        .unwrap_or_else(|error| panic!("failed to explain `{sql}`: {error}"));
    let mut rows = statement.raw_query();
    let mut plan = Vec::new();
    while let Some(row) = rows.next().unwrap() {
        plan.push(row.get::<_, String>(3).unwrap());
    }
    plan
}

fn line_uses_index(line: &str, index: &str) -> bool {
    line.contains(&format!("INDEX {index} ")) || line.ends_with(&format!("INDEX {index}"))
}

fn is_unindexed_table_scan(line: &str) -> bool {
    line.starts_with("SCAN ")
        && !line.contains(" USING ")
        && !line.contains("VIRTUAL TABLE")
        && !line.contains("CONSTANT ROW")
        && !line.contains("subquery")
        && line != "SCAN merged"
}

fn assert_plan_uses(connection: &Connection, sql: &str, index: &str) -> Vec<String> {
    let plan = query_plan(connection, sql);
    assert!(
        plan.iter().any(|line| line_uses_index(line, index)),
        "expected index `{index}` for `{sql}`, got:\n{plan:#?}"
    );
    let full_scans: Vec<&String> = plan
        .iter()
        .filter(|line| is_unindexed_table_scan(line))
        .collect();
    assert!(
        full_scans.is_empty(),
        "unexpected full table scan for `{sql}`:\n{plan:#?}"
    );
    plan
}

fn assert_plan_uses_any(connection: &Connection, sql: &str, indexes: &[&str]) -> Vec<String> {
    let plan = query_plan(connection, sql);
    assert!(
        indexes
            .iter()
            .any(|index| plan.iter().any(|line| line_uses_index(line, index))),
        "expected one of {indexes:?} for `{sql}`, got:\n{plan:#?}"
    );
    let full_scans: Vec<&String> = plan
        .iter()
        .filter(|line| is_unindexed_table_scan(line))
        .collect();
    assert!(
        full_scans.is_empty(),
        "unexpected full table scan for `{sql}`:\n{plan:#?}"
    );
    plan
}

fn explicit_indexes(connection: &Connection) -> BTreeSet<String> {
    let mut statement = connection
        .prepare(
            "SELECT name FROM sqlite_master
             WHERE type = 'index' AND sql IS NOT NULL
             ORDER BY name",
        )
        .unwrap();
    statement
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

fn seed_realistic_rows(connection: &Connection) {
    for idx in 0..200_i64 {
        let thread_id = format!("t{}", idx % 40);
        let day = (idx % 28) + 1;
        let minute = idx % 60;
        let ts = format!("2026-11-{day:02}T10:{minute:02}:{minute:02}.000Z");
        connection
            .execute(
                "INSERT OR IGNORE INTO threads (id, title, parent_id) VALUES (?1, ?2, ?3)",
                params![
                    &thread_id,
                    format!("Thread {thread_id}"),
                    (idx > 0).then(|| format!("t{}", idx % 5)),
                ],
            )
            .unwrap();
        connection
            .execute(
                "INSERT OR IGNORE INTO turns
                    (thread_id, started_at, harness, model, input_tokens, output_tokens, account, status)
                 VALUES (?1, ?2, ?3, 'gpt-6-luna', 100, 20, ?4, 'completed')",
                params![
                    &thread_id,
                    &ts,
                    if idx % 2 == 0 { "codex" } else { "claude-code" },
                    (idx % 3 == 0).then_some("work"),
                ],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO harness_rpc_messages
                    (thread_id, direction, message_kind, method, at, payload_json)
                 VALUES (?1, 'in', 'notification', ?2, ?3, ?4)",
                params![
                    &thread_id,
                    if idx % 2 == 0 {
                        "session/update"
                    } else {
                        "item/outputDelta"
                    },
                    &ts,
                    (idx % 20 == 0).then_some("{\"sessionUpdate\":\"agent_message_chunk\"}"),
                ],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO provider_requests
                    (thread_id, started_at, status_code, request_payload_json)
                 VALUES (?1, ?2, ?3, ?4)",
                params![
                    &thread_id,
                    &ts,
                    if idx % 25 == 0 { 500_i64 } else { 200_i64 },
                    (idx % 20 == 0).then_some("{\"ok\":true}"),
                ],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO outside_agent_calls
                    (at, client_id, client_name, scope, tool, outcome)
                 VALUES (?1, ?2, 'Cursor', 'read_only', 'list_sessions', 'ok')",
                params![&ts, format!("c{}", idx % 10)],
            )
            .unwrap();
    }
    connection.execute_batch("ANALYZE;").unwrap();
}

fn assert_all_hot_queries_indexed(connection: &Connection) {
    let mut covered = BTreeSet::new();
    let mut check = |sql: &str, index: &str| -> Vec<String> {
        covered.insert(index.to_owned());
        assert_plan_uses(connection, sql, index)
    };

    check(
        queries::STORED_CURSOR_SQL,
        "sqlite_autoindex_usage_cursors_1",
    );
    check(queries::HAS_CURSOR_SQL, "sqlite_autoindex_usage_cursors_1");
    check(queries::RECORDED_TURNS_SQL, "turns_thread");
    check(queries::REMOVE_BACKFILL_TURNS_SQL, "turns_thread");
    check(queries::TURN_ID_BY_KEY_SQL, "sqlite_autoindex_turns_1");
    check(queries::DELETE_TURN_TOOL_CALLS_SQL, "tool_calls_turn");
    check(
        queries::THREAD_OUTCOME_LOOKUP_SQL,
        "sqlite_autoindex_thread_outcomes_1",
    );
    check(
        queries::THREAD_OUTCOME_MARK_REVERTED_SQL,
        "thread_outcomes_pull",
    );
    check(queries::LAST_PROVIDER_ERROR_SQL, "provider_requests_thread");
    check(
        queries::CHECK_RECEIPT_SQL,
        "sqlite_autoindex_command_receipts_1",
    );
    check(
        queries::PRUNE_RECEIPTS_BEFORE_SQL,
        "command_receipts_created",
    );
    check(
        queries::PRUNE_OUTSIDE_CALLS_BEFORE_SQL,
        "outside_agent_calls_at",
    );

    let last_account_plan = check(queries::LAST_ACCOUNT_SQL, "turns_harness_account");
    assert!(
        last_account_plan
            .iter()
            .any(|line| line.contains("COVERING INDEX turns_harness_account")),
        "expected covering index for LAST_ACCOUNT_SQL:\n{last_account_plan:#?}"
    );
    assert!(
        !last_account_plan
            .iter()
            .any(|line| line.contains("TEMP B-TREE")),
        "unexpected temp B-tree for LAST_ACCOUNT_SQL:\n{last_account_plan:#?}"
    );

    let outside_client_plan = check(
        queries::RECENT_OUTSIDE_CALLS_BY_CLIENT_SQL,
        "outside_agent_calls_client",
    );
    assert!(
        !outside_client_plan
            .iter()
            .any(|line| line.contains("TEMP B-TREE")),
        "unexpected temp B-tree for RECENT_OUTSIDE_CALLS_BY_CLIENT_SQL:\n{outside_client_plan:#?}"
    );

    check(
        queries::CLEAR_PROVIDER_PAYLOADS_BEFORE_SQL,
        "provider_requests_payload",
    );
    check(
        queries::CLEAR_OLDEST_PROVIDER_PAYLOADS_SQL,
        "provider_requests_payload",
    );
    check(
        queries::CLEAR_RPC_PAYLOADS_BEFORE_SQL,
        "harness_rpc_messages_payload",
    );
    check(
        queries::CLEAR_OLDEST_RPC_PAYLOADS_SQL,
        "harness_rpc_messages_payload",
    );
    check(
        queries::CLEAR_NOISE_DELTA_SQL,
        "harness_rpc_messages_payload_method",
    );
    check(
        queries::CLEAR_NOISE_SESSION_UPDATE_SQL,
        "harness_rpc_messages_payload_method",
    );

    let telemetry_plan = assert_plan_uses(
        connection,
        queries::TELEMETRY_BYTES_SQL,
        "provider_requests_payload",
    );
    assert!(
        telemetry_plan.iter().any(|line| {
            line_uses_index(line, "harness_rpc_messages_payload")
                || line_uses_index(line, "harness_rpc_messages_payload_method")
        }),
        "expected partial payload index on harness_rpc_messages in TELEMETRY_BYTES_SQL:\n{telemetry_plan:#?}"
    );

    check(
        queries::DELETE_PROVIDER_ROWS_BEFORE_SQL,
        "provider_requests_started",
    );
    check(
        queries::DELETE_OLDEST_PROVIDER_ROWS_SQL,
        "provider_requests_started",
    );
    check(
        queries::DELETE_RPC_ROWS_BEFORE_SQL,
        "harness_rpc_messages_at",
    );
    check(
        queries::DELETE_OLDEST_RPC_ROWS_SQL,
        "harness_rpc_messages_at",
    );

    for index in [
        "operational_events_thread",
        "provider_requests_thread",
        "harness_rpc_messages_thread",
    ] {
        check(queries::ACTIVITY_SQL, index);
    }
    let newest_activity_sql = queries::ACTIVITY_SQL
        .replace(
            "(at, source, row_id) > (?2, ?3, ?4)",
            "(?2 = '' OR (at, source, row_id) < (?2, ?3, ?4))",
        )
        .replace(
            "ORDER BY at, source, row_id",
            "ORDER BY at DESC, source DESC, row_id DESC",
        );
    for index in [
        "operational_events_thread",
        "provider_requests_thread",
        "harness_rpc_messages_thread",
    ] {
        assert_plan_uses(connection, &newest_activity_sql, index);
    }

    check(
        "SELECT date(t.started_at) AS day, SUM(t.input_tokens)
         FROM turns t LEFT JOIN threads th ON th.id = t.thread_id
         WHERE t.started_at >= ?1
         GROUP BY 1",
        "turns_day",
    );
    check(
        "SELECT id FROM threads WHERE parent_id = ?1",
        "threads_parent",
    );
    check(
        "SELECT id FROM thread_links WHERE target = ?1",
        "thread_links_target",
    );
    check(
        "SELECT id FROM tool_calls WHERE thread_id = ?1",
        "tool_calls_thread",
    );
    check(
        "SELECT id FROM tool_calls WHERE tool_name = ?1",
        "tool_calls_name",
    );
    check(
        "SELECT id FROM harness_rpc_messages WHERE method = ?1",
        "harness_rpc_messages_method",
    );
    check(
        "SELECT id FROM operational_events WHERE at >= ?1",
        "operational_events_at",
    );
    check(
        "SELECT id FROM compactions WHERE thread_id = ?1 ORDER BY at",
        "compactions_thread",
    );
    check(
        "SELECT id FROM compactions WHERE at >= ?1",
        "compactions_at",
    );
    check(
        "SELECT plan, used_percent, window_minutes, resets_at, source_as_of
         FROM quota_observations WHERE harness = ?1 AND account = ?2
           AND window_label = ?3 AND window_minutes IS ?4 ORDER BY id DESC LIMIT 1",
        "quota_observations_account",
    );
    check(
        "SELECT thread_id FROM task_tags WHERE tag = ?1",
        "task_tags_by_tag",
    );
    check(
        "SELECT id FROM quota_observations WHERE recorded_at >= ?1",
        "quota_observations_time",
    );
    check(
        "SELECT id FROM approvals WHERE thread_id = ?1 ORDER BY requested_at",
        "approvals_thread",
    );
    assert_plan_uses_any(
        connection,
        "SELECT thread_id, SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)) AS tokens
         FROM turns WHERE thread_id IN (?1, ?2) GROUP BY thread_id",
        &["turns_thread", "sqlite_autoindex_turns_1"],
    );

    for index in explicit_indexes(connection) {
        assert!(
            covered.contains(&index),
            "schema index `{index}` has no EXPLAIN QUERY PLAN check"
        );
    }
}

#[test]
fn hot_data_store_queries_use_their_indexes_empty_and_analyzed() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(DATA_FILE);
    let connection = open(&path).unwrap();
    assert_all_hot_queries_indexed(&connection);

    seed_realistic_rows(&connection);
    assert_all_hot_queries_indexed(&connection);
}

#[test]
fn migration_18_adds_partial_indexes_without_losing_rows() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(DATA_FILE);
    {
        let connection = Connection::open(&path).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL);",
            )
            .unwrap();
        for (id, name, sql) in MIGRATIONS.iter().filter(|(id, _, _)| *id <= 17) {
            connection.execute_batch(sql).unwrap();
            connection
                .execute(
                    "INSERT INTO schema_migrations (id, name) VALUES (?1, ?2)",
                    params![id, name],
                )
                .unwrap();
        }
        connection
            .execute(
                "INSERT INTO turns (thread_id, started_at, harness, account, status)
                 VALUES ('t1', '2026-11-20T10:00:00Z', 'codex', 'work', 'completed')",
                [],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO harness_rpc_messages
                    (thread_id, direction, message_kind, method, at, payload_json)
                 VALUES ('t1', 'in', 'notification', 'session/update', '2026-11-20T10:00:01Z', '{\"a\":1}')",
                [],
            )
            .unwrap();
    }

    let connection = open(&path).unwrap();
    assert_eq!(
        last_account_at(&path, "codex").unwrap().as_deref(),
        Some("work")
    );
    assert_eq!(telemetry_bytes(&connection).unwrap(), 7);
    assert_all_hot_queries_indexed(&connection);
}
