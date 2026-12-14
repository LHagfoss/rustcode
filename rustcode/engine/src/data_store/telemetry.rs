use super::*;

/// The most of one provider request or response payload a row keeps. Applied
/// again at the insert, after redaction, so a caller's mistake cannot write
/// more than this.
pub const MAX_PROVIDER_PAYLOAD_BYTES: usize = 64 * 1024;

/// The most of one JSON-RPC message a row keeps.
pub const MAX_RPC_PAYLOAD_BYTES: usize = 16 * 1024;

/// The most of one `operational_events.fields_json` a row keeps.
pub const MAX_EVENT_FIELDS_BYTES: usize = 8 * 1024;

/// How long a row keeps its payload. After this the payload columns are set
/// to NULL and the metadata row stays.
pub const PAYLOAD_RETENTION_DAYS: i64 = 7;

/// Payloads of streaming deltas and repeated status pings are dropped on
/// every pass, whatever their age: they are the bulk of the store and carry
/// no question an agent asks. The metadata row stays.
pub const NOISE_METHODS: [&str; 2] = [
    "account/rateLimits/updated",
    "mcpServer/startupStatus/updated",
];

/// A streaming row's payload above this size is a raw frame body, not the
/// `{coalesced, update, bytes}` metadata a recorder writes for a folded chunk
/// (`harness/rpc_capture.rs`). Only the raw body is noise; the metadata is how
/// the folded row can be read at all and is kept.
pub const STREAMED_PAYLOAD_BODY_BYTES: i64 = 512;

/// How long a command receipt stays usable: an orchestration call retried
/// inside this window is answered from its receipt, and one retried later is
/// a new call, like one that carried no retry key.
pub const COMMAND_RECEIPT_RETENTION_DAYS: i64 = 7;

/// The most receipts the store keeps. The oldest go first, so the retry
/// window is bounded in rows as well as in days.
pub const COMMAND_RECEIPT_MAX_ROWS: i64 = 10_000;

/// The most of one receipt's recorded result a row keeps: a `start_session`
/// or `fan_out` answer is a few hundred bytes, so more is a mistake.
pub const MAX_RECEIPT_RESULT_BYTES: usize = 16 * 1024;

/// What `provider_requests` and `harness_rpc_messages` may hold together in
/// payload bytes before the oldest payloads are dropped.
pub const TELEMETRY_MAX_BYTES: i64 = 256 * 1024 * 1024;

/// The `direction` of a message that came from the harness.
pub const DIRECTION_HARNESS_TO_RUSTCODE: &str = "harness_to_rustcode";
/// The `direction` of a message RustCode sent to the harness.
pub const DIRECTION_RUSTCODE_TO_HARNESS: &str = "rustcode_to_harness";
/// The `message_kind` of a JSON-RPC request.
pub const KIND_REQUEST: &str = "request";
/// The `message_kind` of a JSON-RPC response.
pub const KIND_RESPONSE: &str = "response";
/// The `message_kind` of a JSON-RPC notification.
pub const KIND_NOTIFICATION: &str = "notification";

/// `store_meta` key holding when the last pass ran, in Unix seconds.
const PRUNE_META_KEY: &str = "telemetry_pruned_at";
const PRUNE_INTERVAL_SECS: i64 = 60 * 60;

/// One compaction of a thread's history, from whichever side ran it.
///
/// `trigger` says why (`auto_context`, `manual`, `cache_expiry`,
/// `harness_auto`); `mode` how (`ai_summary`, `deterministic_record`,
/// `harness_summary`). Token counts stay `NULL` when the source did not say,
/// never `0`. `external_id` is the harness's own id for the event, so a
/// repeated protocol update updates its row instead of adding another one.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CompactionRow {
    pub thread_id: String,
    pub turn_id: Option<String>,
    pub harness: Option<String>,
    pub model: Option<String>,
    pub at: String,
    pub duration_ms: Option<i64>,
    pub trigger: String,
    pub mode: Option<String>,
    pub tokens_before: Option<i64>,
    pub tokens_after: Option<i64>,
    pub messages_before: Option<i64>,
    pub messages_after: Option<i64>,
    pub idle_secs_before: Option<i64>,
    /// How many compactions the session had performed, this one included.
    pub count: Option<i64>,
    pub success: bool,
    pub error_kind: Option<String>,
    pub external_id: Option<String>,
    /// Where the record came from: `rustcode`, `codex`, `claude-code`, …
    pub source: Option<String>,
}

/// One built-in provider HTTP attempt: what was asked, where, how long it
/// took, and — only when `capture_provider_payloads` is on — a redacted,
/// capped copy of the request.
///
/// `endpoint_host` and `endpoint_path` are stored without the query or
/// fragment, which can carry a key. The payload fields are stored as given:
/// redact them with [`redact::prepare_payload`] before setting them, and the
/// insert clips them again if they are still over the cap. The insert also
/// redacts them again, so a caller that forgot cannot write a secret.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ProviderRequestRow {
    pub thread_id: String,
    pub turn_id: Option<String>,
    /// The request round within the turn, when the caller counts them.
    pub round: Option<i64>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub endpoint_host: Option<String>,
    pub endpoint_path: Option<String>,
    pub method: Option<String>,
    /// 1 for the first send, 2 for the first retry, and so on.
    pub attempt: Option<i64>,
    pub started_at: String,
    /// When the response headers arrived, if they did.
    pub headers_at: Option<String>,
    pub finished_at: Option<String>,
    pub latency_ms: Option<i64>,
    pub status_code: Option<i64>,
    pub request_bytes: Option<i64>,
    pub response_bytes: Option<i64>,
    pub stream_event_count: Option<i64>,
    pub input_tokens: Option<i64>,
    pub output_tokens: Option<i64>,
    pub cached_tokens: Option<i64>,
    /// A short classification (`timeout`, `http_500`, `stream_failure`), never
    /// the provider's message text.
    pub error_kind: Option<String>,
    pub request_payload_json: Option<String>,
    /// A summary of the response, not the raw body.
    pub response_summary_json: Option<String>,
    /// Set by the clip; a caller that clipped already may set it too.
    pub payload_truncated: bool,
}

/// One JSON-RPC message that crossed RustCode's ACP or Codex stdio boundary.
/// These are harness-to-RustCode protocol messages: an external harness's own
/// provider HTTP traffic never passes through here.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RpcMessageRow {
    pub thread_id: String,
    pub turn_id: Option<String>,
    pub harness: Option<String>,
    /// `acp` or `codex-app-server`, when the caller knows.
    pub protocol: Option<String>,
    /// [`DIRECTION_HARNESS_TO_RUSTCODE`] or [`DIRECTION_RUSTCODE_TO_HARNESS`].
    pub direction: String,
    /// [`KIND_REQUEST`], [`KIND_RESPONSE`] or [`KIND_NOTIFICATION`].
    pub message_kind: String,
    /// The JSON-RPC id as text, so an integer and a string id both fit.
    pub rpc_id: Option<String>,
    pub method: Option<String>,
    pub at: String,
    /// A request's answer time, when the caller could pair them.
    pub latency_ms: Option<i64>,
    pub byte_size: Option<i64>,
    pub payload_json: Option<String>,
    pub payload_truncated: bool,
}

/// One allowlisted operational event, projected for an agent to read.
///
/// The sequence is per thread and assigned by the store: it is the cursor a
/// reader pages with, so it is monotonic even when two writers race.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct OperationalEventRow {
    pub thread_id: String,
    pub turn_id: Option<String>,
    pub event_type: String,
    pub at: String,
    /// Safe, bounded fields only: a provider error's text does not belong here.
    pub fields_json: Option<String>,
    pub original_bytes: Option<i64>,
    /// Set by the caller, or by the clip when the fields were too long.
    pub captured_bytes: Option<i64>,
    pub payload_truncated: bool,
}

/// Records one provider attempt. A failure is logged and swallowed: a turn
/// must not fail because telemetry storage is locked or full.
pub fn record_provider_request(row: &ProviderRequestRow) {
    if !wants_row(&row.thread_id, &row.started_at) {
        return;
    }
    let Some(path) = data_path() else { return };
    if let Err(error) = record_provider_request_at(&path, row) {
        crate::dbg_log!(
            "data store: provider request of {} not recorded: {error}",
            row.thread_id
        );
    }
}

/// [`record_provider_request`] against one store file (tests, backfill).
pub fn record_provider_request_at(path: &Path, row: &ProviderRequestRow) -> Result<(), String> {
    let connection = open(path)?;
    write_provider_request(&connection, row)
}

pub(super) fn write_provider_request(
    connection: &Connection,
    row: &ProviderRequestRow,
) -> Result<(), String> {
    if !wants_row(&row.thread_id, &row.started_at) {
        return Ok(());
    }
    let (request_payload, request_clipped) = capped_payload(
        row.request_payload_json.as_deref(),
        MAX_PROVIDER_PAYLOAD_BYTES,
    );
    let (response_summary, response_clipped) = capped_payload(
        row.response_summary_json.as_deref(),
        MAX_PROVIDER_PAYLOAD_BYTES,
    );
    let payload_truncated = row.payload_truncated || request_clipped || response_clipped;
    let redaction_version =
        redaction_version(request_payload.as_deref(), response_summary.as_deref());
    connection
        .execute(
            "INSERT INTO provider_requests (thread_id, turn_id, round, provider, model,
                    endpoint_host, endpoint_path, method, attempt, started_at, headers_at,
                    finished_at, latency_ms, status_code, request_bytes, response_bytes,
                    stream_event_count, input_tokens, output_tokens, cached_tokens, error_kind,
                    request_payload_json, response_summary_json, payload_truncated,
                    redaction_version)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16,
                    ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25)",
            params![
                row.thread_id,
                row.turn_id,
                row.round,
                row.provider,
                row.model,
                row.endpoint_host,
                row.endpoint_path,
                row.method,
                row.attempt,
                at_rfc3339(&row.started_at),
                row.headers_at.as_deref().map(at_rfc3339),
                row.finished_at.as_deref().map(at_rfc3339),
                row.latency_ms,
                row.status_code,
                row.request_bytes,
                row.response_bytes,
                row.stream_event_count,
                row.input_tokens,
                row.output_tokens,
                row.cached_tokens,
                row.error_kind,
                request_payload,
                response_summary,
                payload_truncated,
                redaction_version,
            ],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// Records one JSON-RPC message. Logged and swallowed, like the others.
pub fn record_rpc_message(row: &RpcMessageRow) {
    record_rpc_messages(std::slice::from_ref(row));
}

/// Records messages that crossed the harness boundary in one transaction, so
/// a busy turn pays for one open and one commit. Rows with no thread, no
/// direction or no kind are skipped; a failure is logged and swallowed.
pub fn record_rpc_messages(rows: &[RpcMessageRow]) {
    let rows: Vec<&RpcMessageRow> = rows
        .iter()
        .filter(|row| wants_row(&row.thread_id, &row.at))
        .filter(|row| !row.direction.trim().is_empty() && !row.message_kind.trim().is_empty())
        .collect();
    if rows.is_empty() {
        return;
    }
    let Some(path) = data_path() else { return };
    if let Err(error) = record_rpc_messages_at(&path, &rows) {
        crate::dbg_log!(
            "data store: {} rpc message(s) not recorded: {error}",
            rows.len()
        );
    }
}

/// [`record_rpc_messages`] against one store file (tests).
pub fn record_rpc_messages_at(path: &Path, rows: &[&RpcMessageRow]) -> Result<usize, String> {
    if rows.is_empty() {
        return Ok(0);
    }
    let connection = open(path)?;
    write_rpc_messages(&connection, rows)
}

pub(super) fn write_rpc_messages(
    connection: &Connection,
    rows: &[&RpcMessageRow],
) -> Result<usize, String> {
    let transaction = connection
        .unchecked_transaction()
        .map_err(|error| error.to_string())?;
    let mut written = 0usize;
    {
        let mut insert = transaction
            .prepare_cached(
                "INSERT INTO harness_rpc_messages (thread_id, turn_id, harness, protocol,
                        direction, message_kind, rpc_id, method, at, latency_ms, byte_size,
                        payload_json, payload_truncated, redaction_version)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            )
            .map_err(|error| error.to_string())?;
        for row in rows {
            if !wants_row(&row.thread_id, &row.at)
                || row.direction.trim().is_empty()
                || row.message_kind.trim().is_empty()
            {
                continue;
            }
            let (payload, clipped) =
                capped_payload(row.payload_json.as_deref(), MAX_RPC_PAYLOAD_BYTES);
            let redaction_version = redaction_version(payload.as_deref(), None);
            insert
                .execute(params![
                    row.thread_id,
                    row.turn_id,
                    row.harness,
                    row.protocol,
                    row.direction,
                    row.message_kind,
                    row.rpc_id,
                    row.method,
                    at_rfc3339(&row.at),
                    row.latency_ms,
                    row.byte_size,
                    payload,
                    row.payload_truncated || clipped,
                    redaction_version,
                ])
                .map_err(|error| error.to_string())?;
            written += 1;
        }
    }
    transaction.commit().map_err(|error| error.to_string())?;
    Ok(written)
}

/// Records one operational event and answers its per-thread sequence. Logged
/// and swallowed: returns 0 when it was not written.
pub fn record_operational_event(row: &OperationalEventRow) -> i64 {
    if !wants_row(&row.thread_id, &row.at) || row.event_type.trim().is_empty() {
        return 0;
    }
    let Some(path) = data_path() else { return 0 };
    match record_operational_event_at(&path, row) {
        Ok(sequence) => sequence,
        Err(error) => {
            crate::dbg_log!(
                "data store: {} event of {} not recorded: {error}",
                row.event_type,
                row.thread_id
            );
            0
        }
    }
}

/// [`record_operational_event`] against one store file (tests), returning the
/// sequence it was given.
pub fn record_operational_event_at(path: &Path, row: &OperationalEventRow) -> Result<i64, String> {
    let connection = open(path)?;
    write_operational_event(&connection, row)
}

pub(super) fn write_operational_event(
    connection: &Connection,
    row: &OperationalEventRow,
) -> Result<i64, String> {
    if !wants_row(&row.thread_id, &row.at) || row.event_type.trim().is_empty() {
        return Ok(0);
    }
    let (fields, clipped) = capped_payload(row.fields_json.as_deref(), MAX_EVENT_FIELDS_BYTES);
    let captured_bytes = fields
        .as_deref()
        .map(|fields| fields.len() as i64)
        .or(row.captured_bytes);
    let redaction_version = redaction_version(fields.as_deref(), None);
    // The sequence is assigned by the same statement that reads it, so two
    // writers cannot pick the same one and a retry cannot skip a number that
    // another writer took.
    connection
        .execute(
            "INSERT INTO operational_events (thread_id, turn_id, sequence, event_type, at,
                    fields_json, original_bytes, captured_bytes, payload_truncated,
                    redaction_version)
             SELECT ?1, ?2, COALESCE(MAX(sequence), 0) + 1, ?3, ?4, ?5, ?6, ?7, ?8, ?9
             FROM operational_events WHERE thread_id = ?1",
            params![
                row.thread_id,
                row.turn_id,
                row.event_type,
                at_rfc3339(&row.at),
                fields,
                row.original_bytes,
                captured_bytes,
                row.payload_truncated || clipped,
                redaction_version,
            ],
        )
        .map_err(|error| error.to_string())?;
    let id = connection.last_insert_rowid();
    connection
        .query_row(
            "SELECT sequence FROM operational_events WHERE id = ?1",
            [id],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())
}

/// Records one compaction off the caller's path, logging and swallowing a
/// failure like every other telemetry write: a compaction that already
/// happened must not fail because its row could not be written.
pub fn record_compaction(row: &CompactionRow) {
    if !wants_row(&row.thread_id, &row.at) || row.trigger.trim().is_empty() {
        return;
    }
    let Some(path) = data_path() else { return };
    let row = row.clone();
    // Opening the store and inserting must not stall a turn, as with an
    // operational event (`crate::logger`).
    let write = move || {
        if let Err(error) = record_compaction_at(&path, &row) {
            crate::dbg_log!(
                "data store: compaction of {} not recorded: {error}",
                row.thread_id
            );
        }
    };
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => {
            let _ = handle.spawn_blocking(write);
        }
        Err(_) => write(),
    }
}

/// [`record_compaction`] against one store file (tests), answering the row id.
pub fn record_compaction_at(path: &Path, row: &CompactionRow) -> Result<i64, String> {
    let connection = open(path)?;
    write_compaction(&connection, row)
}

fn write_compaction(connection: &Connection, row: &CompactionRow) -> Result<i64, String> {
    if !wants_row(&row.thread_id, &row.at) || row.trigger.trim().is_empty() {
        return Ok(0);
    }
    connection
        .execute(
            "INSERT INTO compactions (thread_id, turn_id, harness, model, at, duration_ms,
                    trigger, mode, tokens_before, tokens_after, messages_before, messages_after,
                    idle_secs_before, count, success, error_kind, external_id, source)
             VALUES (?1, ?2,
                    COALESCE(?3, (SELECT harness FROM threads WHERE id = ?1)),
                    COALESCE(?4, (SELECT model FROM threads WHERE id = ?1)),
                    ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
             ON CONFLICT(thread_id, external_id) DO UPDATE SET
                at = excluded.at,
                harness = COALESCE(excluded.harness, compactions.harness),
                model = COALESCE(excluded.model, compactions.model),
                duration_ms = COALESCE(excluded.duration_ms, compactions.duration_ms),
                trigger = excluded.trigger,
                mode = COALESCE(excluded.mode, compactions.mode),
                tokens_before = COALESCE(excluded.tokens_before, compactions.tokens_before),
                tokens_after = COALESCE(excluded.tokens_after, compactions.tokens_after),
                messages_before = COALESCE(excluded.messages_before, compactions.messages_before),
                messages_after = COALESCE(excluded.messages_after, compactions.messages_after),
                count = COALESCE(excluded.count, compactions.count),
                success = excluded.success,
                error_kind = COALESCE(excluded.error_kind, compactions.error_kind),
                source = COALESCE(excluded.source, compactions.source)",
            params![
                row.thread_id,
                row.turn_id,
                row.harness,
                row.model,
                at_rfc3339(&row.at),
                row.duration_ms,
                row.trigger,
                row.mode,
                row.tokens_before,
                row.tokens_after,
                row.messages_before,
                row.messages_after,
                row.idle_secs_before,
                row.count,
                row.success,
                row.error_kind,
                row.external_id,
                row.source,
            ],
        )
        .map_err(|error| error.to_string())?;
    Ok(connection.last_insert_rowid())
}

/// A row is only worth storing when it names a thread and a time.
fn wants_row(thread_id: &str, at: &str) -> bool {
    !thread_id.trim().is_empty()
        && !at.trim().is_empty()
        && !rustcode_session::is_scratch_session_id(thread_id)
}

/// `at` in the one format the store writes: RFC 3339 in UTC with
/// milliseconds, so string order is time order and pruning compares strings.
fn at_rfc3339(at: &str) -> String {
    chrono::DateTime::parse_from_rfc3339(at)
        .map(|at| {
            at.with_timezone(&chrono::Utc)
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        })
        .unwrap_or_else(|_| at.to_owned())
}

/// The `redaction_version` a row carries: the rules used, or 0 when it holds
/// no payload at all.
pub(super) fn redaction_version(payload: Option<&str>, other: Option<&str>) -> i64 {
    if payload.is_some() || other.is_some() {
        redact::REDACTION_VERSION
    } else {
        0
    }
}

/// An optional payload held to `max` bytes. A payload a caller already
/// clipped passes through; one that is still too long is clipped rather than
/// stored (or dropped), and the flag says so.
/// An optional payload held to `max` bytes and redacted on the way in.
///
/// Redaction is applied here as well as by [`redact::prepare_payload`]: it is
/// idempotent, and the second pass means a caller that forgot cannot write a
/// secret to disk. A payload that is not JSON keeps its text, redacted and cut.
/// The flag says it was clipped.
fn capped_payload(payload: Option<&str>, max: usize) -> (Option<String>, bool) {
    let Some(text) = payload.map(str::trim).filter(|text| !text.is_empty()) else {
        return (None, false);
    };
    match serde_json::from_str::<Value>(text) {
        Ok(value) => {
            let redacted = redact::redact(&value);
            let text = redacted.to_string();
            if text.len() <= max {
                (Some(text), false)
            } else {
                let (clipped, _) = redact::clip_json(&redacted, max);
                (Some(clipped), true)
            }
        }
        Err(_) => {
            let text = redact::redact_bearer(text);
            let clipped = text.len() > max;
            (Some(redact::clip_text(&text, max)), clipped)
        }
    }
}

/// What one retention pass did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
pub struct PruneReport {
    /// Payload columns set to NULL.
    pub payloads_cleared: usize,
    /// Rows deleted.
    pub rows_deleted: usize,
    /// Payload bytes before the pass.
    pub bytes_before: i64,
    /// Payload bytes after it.
    pub bytes_after: i64,
}

/// [`prune`] against one store file, answering what it did.
pub fn prune_telemetry_at(path: &Path) -> Result<PruneReport, String> {
    let connection = open(path)?;
    prune(&connection)
}

/// The retention policy: structured rows are the history and are never
/// deleted. Streaming-delta and status-ping payloads are dropped on every
/// pass (they are text the thread already holds). Everything else is kept
/// under the default `telemetry_retention = "forever"`. Only when
/// `telemetry_retention` names a number of days do payloads older than
/// [`PAYLOAD_RETENTION_DAYS`] go, raw `provider_requests` and
/// `harness_rpc_messages` rows older than that number of days, and the raw
/// tables are held under [`TELEMETRY_MAX_BYTES`] by dropping payloads before
/// rows. Command receipts
/// have their own, shorter window ([`COMMAND_RECEIPT_RETENTION_DAYS`],
/// [`COMMAND_RECEIPT_MAX_ROWS`]): they exist to make a retry safe for a while,
/// not to keep history. The file is then checkpointed (and vacuumed only when
/// the database already vacuums incrementally) so deleting rows actually frees
/// space.
pub fn prune(connection: &Connection) -> Result<PruneReport, String> {
    prune_with(
        connection,
        TELEMETRY_MAX_BYTES,
        configured_row_retention_days(),
    )
}

/// `telemetry_retention` from `config.toml`: `None` for `forever` (the
/// default), else the number of days a raw protocol row is kept.
pub fn configured_row_retention_days() -> Option<i64> {
    let retention = crate::config::load_config().2.telemetry_retention;
    parse_retention_days(&retention)
}

pub(super) fn parse_retention_days(value: &str) -> Option<i64> {
    let value = value.trim();
    if value.is_empty() || value.eq_ignore_ascii_case("forever") {
        return None;
    }
    value.parse::<i64>().ok().filter(|days| *days > 0)
}

/// [`prune`] with an explicit payload budget and raw-row retention, so a test
/// can prove the byte cap without writing 256 MiB.
pub(super) fn prune_with(
    connection: &Connection,
    max_bytes: i64,
    row_retention_days: Option<i64>,
) -> Result<PruneReport, String> {
    let now = chrono::Utc::now();
    let payload_cutoff = rfc3339_days_ago(now, PAYLOAD_RETENTION_DAYS);
    let mut report = PruneReport {
        bytes_before: telemetry_bytes(connection)?,
        ..PruneReport::default()
    };
    let transaction = connection
        .unchecked_transaction()
        .map_err(|error| error.to_string())?;
    // Age and size limits are opt-in: with `telemetry_retention = "forever"`
    // (the default) no stored payload is cleared or deleted because it is old
    // or because the file is large.
    if let Some(days) = row_retention_days {
        let row_cutoff = rfc3339_days_ago(now, days);
        report.rows_deleted += delete_rows_before(&transaction, &row_cutoff)?;
    }
    report.payloads_cleared += clear_noise_payloads(&transaction)?;
    if row_retention_days.is_some() {
        report.payloads_cleared += clear_payloads_before(&transaction, &payload_cutoff)?;
    }
    report.rows_deleted += prune_receipts(
        &transaction,
        COMMAND_RECEIPT_RETENTION_DAYS,
        COMMAND_RECEIPT_MAX_ROWS,
    )?;
    report.rows_deleted += prune_outside_calls(&transaction)?;
    report.bytes_after = if row_retention_days.is_some() {
        trim_to_budget(&transaction, max_bytes, &mut report)?
    } else {
        telemetry_bytes(&transaction)?
    };
    transaction.commit().map_err(|error| error.to_string())?;
    compact(connection);
    Ok(report)
}

pub(super) fn rfc3339_days_ago(now: chrono::DateTime<chrono::Utc>, days: i64) -> String {
    (now - chrono::Duration::days(days)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Payload bytes the raw protocol tables hold, as the store estimates them:
/// the length of every payload column. Structured rows are not counted,
/// because this budget never deletes them.
pub(super) fn telemetry_bytes(connection: &Connection) -> Result<i64, String> {
    connection
        .query_row(queries::TELEMETRY_BYTES_SQL, [], |row| row.get(0))
        .map_err(|error| error.to_string())
}

/// Drops the raw bodies of streaming deltas and repeated status pings,
/// whatever their age. The metadata row (method, at, latency, size) stays, and
/// so does a folded chunk's small payload.
fn clear_noise_payloads(connection: &Connection) -> Result<usize, String> {
    let mut cleared = connection
        .execute(
            queries::CLEAR_NOISE_DELTA_SQL,
            params![
                STREAMED_PAYLOAD_BODY_BYTES,
                NOISE_METHODS[0],
                NOISE_METHODS[1]
            ],
        )
        .map_err(|error| error.to_string())?;
    // A streaming chunk's row can carry the chunk text itself: a store from
    // before chunks were folded, or a recorder that forwarded one as a frame.
    // A captured tool-call payload is not that, whatever its size, and stays.
    cleared += connection
        .execute(
            queries::CLEAR_NOISE_SESSION_UPDATE_SQL,
            [STREAMED_PAYLOAD_BODY_BYTES],
        )
        .map_err(|error| error.to_string())?;
    Ok(cleared)
}

fn clear_payloads_before(connection: &Connection, cutoff: &str) -> Result<usize, String> {
    let mut cleared = connection
        .execute(queries::CLEAR_PROVIDER_PAYLOADS_BEFORE_SQL, [cutoff])
        .map_err(|error| error.to_string())?;
    cleared += connection
        .execute(queries::CLEAR_RPC_PAYLOADS_BEFORE_SQL, [cutoff])
        .map_err(|error| error.to_string())?;
    Ok(cleared)
}

/// Deletes only raw protocol rows. `turns`, `tool_calls`, `threads`,
/// `thread_links`, `operational_events` and `compactions` are the history and
/// are never deleted by the retention pass.
fn delete_rows_before(connection: &Connection, cutoff: &str) -> Result<usize, String> {
    let mut deleted = connection
        .execute(queries::DELETE_PROVIDER_ROWS_BEFORE_SQL, [cutoff])
        .map_err(|error| error.to_string())?;
    deleted += connection
        .execute(queries::DELETE_RPC_ROWS_BEFORE_SQL, [cutoff])
        .map_err(|error| error.to_string())?;
    Ok(deleted)
}

/// Drops payloads first, then raw rows, until the payload bytes fit the
/// budget. Bounded: a batch per step and a finite number of steps, so a
/// pathological store cannot hold the caller for long.
fn trim_to_budget(
    connection: &Connection,
    max_bytes: i64,
    report: &mut PruneReport,
) -> Result<i64, String> {
    const BATCH: i64 = 256;
    const MAX_PASSES: usize = 64;
    let mut total = telemetry_bytes(connection)?;
    for _ in 0..MAX_PASSES {
        if total <= max_bytes {
            return Ok(total);
        }
        let cleared = clear_oldest_payloads(connection, BATCH)?;
        if cleared > 0 {
            report.payloads_cleared += cleared;
            total = telemetry_bytes(connection)?;
            continue;
        }
        let deleted = delete_oldest_rows(connection, BATCH)?;
        if deleted == 0 {
            return Ok(total);
        }
        report.rows_deleted += deleted;
        total = telemetry_bytes(connection)?;
    }
    Ok(total)
}

fn clear_oldest_payloads(connection: &Connection, batch: i64) -> Result<usize, String> {
    let mut cleared = connection
        .execute(queries::CLEAR_OLDEST_PROVIDER_PAYLOADS_SQL, [batch])
        .map_err(|error| error.to_string())?;
    cleared += connection
        .execute(queries::CLEAR_OLDEST_RPC_PAYLOADS_SQL, [batch])
        .map_err(|error| error.to_string())?;
    Ok(cleared)
}

fn delete_oldest_rows(connection: &Connection, batch: i64) -> Result<usize, String> {
    let mut deleted = connection
        .execute(queries::DELETE_OLDEST_PROVIDER_ROWS_SQL, [batch])
        .map_err(|error| error.to_string())?;
    deleted += connection
        .execute(queries::DELETE_OLDEST_RPC_ROWS_SQL, [batch])
        .map_err(|error| error.to_string())?;
    Ok(deleted)
}

/// Writes the WAL back into the file, and reclaims pages only when the
/// database already vacuums incrementally: switching `auto_vacuum` on an
/// existing file needs a full `VACUUM`, which is not something a background
/// pass should start on a user's store.
pub(super) fn compact(connection: &Connection) {
    let _ = connection.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    let mode: i64 = connection
        .query_row("PRAGMA auto_vacuum", [], |row| row.get(0))
        .unwrap_or(0);
    if mode == 2 {
        let _ = connection.execute_batch("PRAGMA incremental_vacuum;");
    }
}

/// Runs [`prune`] at most [`PRUNE_INTERVAL_SECS`], stamped in `store_meta`.
/// Called from [`open`], so every writer checks retention without a timer.
pub(super) fn maybe_prune(connection: &Connection) {
    let now = chrono::Utc::now().timestamp();
    let last: Option<String> = connection
        .query_row(
            "SELECT value FROM store_meta WHERE key = ?1",
            [PRUNE_META_KEY],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    let last = last
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(0);
    if last > 0 && now.saturating_sub(last) < PRUNE_INTERVAL_SECS {
        return;
    }
    match prune(connection) {
        Ok(report) => {
            if report.payloads_cleared > 0 || report.rows_deleted > 0 {
                crate::dbg_log!(
                    "data store: telemetry pruned: {} payload(s) cleared, {} row(s) deleted, \
                     {} bytes",
                    report.payloads_cleared,
                    report.rows_deleted,
                    report.bytes_before - report.bytes_after
                );
            }
        }
        // The stamp is still written: a store that cannot be pruned must not
        // be retried on every single write.
        Err(error) => crate::dbg_log!("data store: telemetry not pruned: {error}"),
    }
    let _ = connection.execute(
        "INSERT INTO store_meta (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![PRUNE_META_KEY, now.to_string()],
    );
}
