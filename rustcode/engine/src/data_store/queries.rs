//! Named SQL statements for hot data-store reads, writes and pruning passes.
//!
//! `query_plan_tests` runs `EXPLAIN QUERY PLAN` against these exact constants
//! so schema or query edits cannot silently introduce full table scans.

pub(super) const STORED_CURSOR_SQL: &str =
    "SELECT input_tokens, output_tokens, cached_tokens, cache_write_tokens, cost_usd
     FROM usage_cursors WHERE thread_id = ?1 AND harness = ?2 AND series = ?3";

pub(super) const HAS_CURSOR_SQL: &str =
    "SELECT 1 FROM usage_cursors WHERE thread_id = ?1 AND harness = ?2 LIMIT 1";

pub(super) const RECORDED_TURNS_SQL: &str =
    "SELECT COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0),
            COALESCE(SUM(cached_tokens), 0), COALESCE(SUM(cache_write_tokens), 0),
            COALESCE(SUM(cost_usd), 0.0), COUNT(*)
     FROM turns WHERE thread_id = ?1 AND harness = ?2";

pub(super) const REMOVE_BACKFILL_TURNS_SQL: &str =
    "DELETE FROM turns WHERE thread_id = ?1 AND status = 'backfill'";

pub(super) const TURN_ID_BY_KEY_SQL: &str =
    "SELECT id FROM turns WHERE thread_id = ?1 AND started_at = ?2";

pub(super) const DELETE_TURN_TOOL_CALLS_SQL: &str = "DELETE FROM tool_calls WHERE turn_id = ?1";

pub(super) const THREAD_OUTCOME_LOOKUP_SQL: &str =
    "SELECT head, failed_head, ci_failures, fix_rounds FROM thread_outcomes
     WHERE thread_id = ?1 AND repo = ?2 AND pr_number = ?3";

pub(super) const THREAD_OUTCOME_MARK_REVERTED_SQL: &str =
    "UPDATE thread_outcomes SET reverted = 1, reverted_by = ?2
     WHERE repo = ?1 AND pr_number <> ?2 AND state = 'merged'
       AND (pr_number = ?3 OR (?4 IS NOT NULL AND title = ?4))";

pub(super) const TELEMETRY_BYTES_SQL: &str =
    "SELECT COALESCE((SELECT SUM(LENGTH(COALESCE(request_payload_json, '')) +
                               LENGTH(COALESCE(response_summary_json, '')))
                        FROM provider_requests
                       WHERE request_payload_json IS NOT NULL
                          OR response_summary_json IS NOT NULL), 0)
          + COALESCE((SELECT SUM(LENGTH(COALESCE(payload_json, '')))
                       FROM harness_rpc_messages
                      WHERE payload_json IS NOT NULL), 0)";

pub(super) const CLEAR_NOISE_DELTA_SQL: &str = "UPDATE harness_rpc_messages SET payload_json = NULL
     WHERE payload_json IS NOT NULL
       AND ((method GLOB '*/outputDelta' AND LENGTH(payload_json) > ?1)
            OR method = ?2 OR method = ?3)";

pub(super) const CLEAR_NOISE_SESSION_UPDATE_SQL: &str =
    "UPDATE harness_rpc_messages SET payload_json = NULL
     WHERE payload_json IS NOT NULL AND method = 'session/update'
       AND LENGTH(payload_json) > ?1
       AND (payload_json LIKE '%\"sessionUpdate\":\"agent_message_chunk\"%'
            OR payload_json LIKE '%\"sessionUpdate\":\"agent_thought_chunk\"%'
            OR payload_json LIKE '%\"sessionUpdate\":\"user_message_chunk\"%')";

pub(super) const CLEAR_PROVIDER_PAYLOADS_BEFORE_SQL: &str =
    "UPDATE provider_requests SET request_payload_json = NULL, response_summary_json = NULL
     WHERE started_at < ?1
       AND (request_payload_json IS NOT NULL OR response_summary_json IS NOT NULL)";

pub(super) const CLEAR_RPC_PAYLOADS_BEFORE_SQL: &str =
    "UPDATE harness_rpc_messages SET payload_json = NULL
     WHERE at < ?1 AND payload_json IS NOT NULL";

pub(super) const DELETE_PROVIDER_ROWS_BEFORE_SQL: &str =
    "DELETE FROM provider_requests WHERE started_at < ?1";

pub(super) const DELETE_RPC_ROWS_BEFORE_SQL: &str =
    "DELETE FROM harness_rpc_messages WHERE at < ?1";

pub(super) const CLEAR_OLDEST_PROVIDER_PAYLOADS_SQL: &str =
    "UPDATE provider_requests SET request_payload_json = NULL, response_summary_json = NULL
     WHERE id IN (SELECT id FROM provider_requests
                  WHERE request_payload_json IS NOT NULL
                     OR response_summary_json IS NOT NULL
                  ORDER BY started_at, id LIMIT ?1)";

pub(super) const CLEAR_OLDEST_RPC_PAYLOADS_SQL: &str =
    "UPDATE harness_rpc_messages SET payload_json = NULL
     WHERE id IN (SELECT id FROM harness_rpc_messages
                  WHERE payload_json IS NOT NULL ORDER BY at, id LIMIT ?1)";

pub(super) const DELETE_OLDEST_PROVIDER_ROWS_SQL: &str = "DELETE FROM provider_requests WHERE id IN
        (SELECT id FROM provider_requests ORDER BY started_at, id LIMIT ?1)";

pub(super) const DELETE_OLDEST_RPC_ROWS_SQL: &str = "DELETE FROM harness_rpc_messages WHERE id IN
        (SELECT id FROM harness_rpc_messages ORDER BY at, id LIMIT ?1)";

pub(super) const LAST_ACCOUNT_SQL: &str = "SELECT account FROM turns
     WHERE harness = ?1 AND account IS NOT NULL AND account <> ''
     ORDER BY started_at DESC, id DESC LIMIT 1";

pub(super) const LAST_PROVIDER_ERROR_SQL: &str =
    "SELECT started_at, provider, model, status_code, error_kind, attempt
     FROM provider_requests
     WHERE thread_id = ?1 AND (error_kind IS NOT NULL OR status_code >= 400)
     ORDER BY started_at DESC, id DESC LIMIT 1";

/// The one statement behind [`super::activity`]: the three tables with the
/// columns each source needs, and a row-value comparison for the cursor, so a
/// page can neither repeat nor skip an item when two rows share a timestamp.
pub(super) const ACTIVITY_SQL: &str = "
WITH merged AS (
    SELECT 'event' AS source, id AS row_id, at AS at, event_type, fields_json,
           NULL AS provider, NULL AS model, NULL AS status_code, NULL AS latency_ms,
           NULL AS error_kind, NULL AS input_tokens, NULL AS output_tokens,
           NULL AS cached_tokens, NULL AS direction, NULL AS message_kind,
           NULL AS method, NULL AS byte_size, NULL AS attempt
      FROM operational_events WHERE thread_id = ?1
    UNION ALL
    SELECT 'provider_request', id, started_at, NULL, NULL, provider, model, status_code,
           latency_ms, error_kind, input_tokens, output_tokens, cached_tokens,
           NULL, NULL, NULL, NULL, attempt
      FROM provider_requests WHERE thread_id = ?1
    UNION ALL
    SELECT 'rpc_message', id, at, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
           NULL, direction, message_kind, method, byte_size, NULL
      FROM harness_rpc_messages WHERE thread_id = ?1
)
SELECT source, row_id, at, event_type, fields_json, provider, model, status_code,
       latency_ms, error_kind, input_tokens, output_tokens, cached_tokens, direction,
       message_kind, method, byte_size, attempt
  FROM merged
 WHERE (at, source, row_id) > (?2, ?3, ?4)
 ORDER BY at, source, row_id
 LIMIT ?5";

pub(super) const CHECK_RECEIPT_SQL: &str =
    "SELECT action, args_hash, result_json, created_at FROM command_receipts
     WHERE caller = ?1 AND client_request_id = ?2";

pub(super) const PRUNE_RECEIPTS_BEFORE_SQL: &str =
    "DELETE FROM command_receipts WHERE created_at < ?1";

pub(super) const RECENT_OUTSIDE_CALLS_SQL: &str =
    "SELECT at, client_id, client_name, scope, tool, outcome, duration_ms, detail
     FROM outside_agent_calls
     ORDER BY id DESC LIMIT ?1";

pub(super) const RECENT_OUTSIDE_CALLS_BY_CLIENT_SQL: &str =
    "SELECT at, client_id, client_name, scope, tool, outcome, duration_ms, detail
     FROM outside_agent_calls
     WHERE client_id = ?1
     ORDER BY at DESC, id DESC LIMIT ?2";

pub(super) const PRUNE_OUTSIDE_CALLS_BEFORE_SQL: &str =
    "DELETE FROM outside_agent_calls WHERE at < ?1";
