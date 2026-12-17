//! A SQLite store of what the threads did, for questions the folders cannot
//! answer cheaply: tokens per harness and model per day, how many turns and
//! tool calls a thread spent, which tools failed.
//!
//! **Metadata only.** No message text, tool arguments or tool output is kept
//! here; those stay in each thread's `history.json`. Because the per-turn
//! token deltas of an external harness cannot be recovered once its session
//! is over, this file is not a disposable cache like `index.sqlite`: it is
//! never deleted or rebuilt on a read error.
//!
//! The request and protocol tables ([`record_provider_request`],
//! [`record_rpc_message`], [`record_operational_event`]) record identifiers,
//! timings and counts by default. A payload is stored only when the user turned
//! on `capture_provider_payloads` or `capture_harness_rpc_payloads`, and even
//! then it is redacted and clipped ([`redact`]) before it is written, kept for
//! [`PAYLOAD_RETENTION_DAYS`] days, and pruned to a byte budget
//! ([`prune`]).
//!
//! Writes never fail a turn: [`record_turn`] logs and returns. Reads go
//! through [`query`], a read-only connection with a two-second cap, a single
//! statement, no `ATTACH` and at most [`MAX_ROWS`] rows.
//!
//! The reference point for the schema is `docs/data-store.md`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use rusqlite::limits::Limit;
use rusqlite::types::ValueRef;
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior, params,
};
use serde_json::{Value, json};

mod migrations;
mod queries;
pub mod redact;
use migrations::MIGRATIONS;
mod links;
pub use links::*;
mod receipts;
pub mod run_usage;
mod shared;
mod single_statement;
pub use receipts::*;
pub use shared::Store;
use single_statement::single_statement;
mod activity;
mod estimates;
mod outcomes;
pub mod pricing;
pub(crate) mod quota;
mod telemetry;
pub(crate) mod turn_stats;
pub mod usage_norm;
pub use activity::*;
pub use outcomes::*;
pub use telemetry::*;

/// In the configuration directory, beside `index.sqlite`.
pub const DATA_FILE: &str = "data.sqlite";

/// Most rows one `data query` returns.
pub const MAX_ROWS: usize = 1000;

/// Wall-clock cap for one `data query`, enforced by the progress handler.
const QUERY_TIMEOUT: Duration = Duration::from_secs(2);

/// One turn's token totals. Each is optional: a harness that reports no count
/// stores NULL and the number is never guessed. `cached` is the prompt cache
/// that was read; `cache_write` the prompt cache that was written.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
pub struct TokenTotals {
    pub input: Option<i64>,
    pub output: Option<i64>,
    pub cached: Option<i64>,
    pub cache_write: Option<i64>,
}

impl TokenTotals {
    pub fn is_empty(&self) -> bool {
        self.input.is_none()
            && self.output.is_none()
            && self.cached.is_none()
            && self.cache_write.is_none()
    }

    /// Adds another count to this one, keeping NULL only when both are NULL.
    pub fn add(&mut self, other: &TokenTotals) {
        self.input = sum(self.input, other.input);
        self.output = sum(self.output, other.output);
        self.cached = sum(self.cached, other.cached);
        self.cache_write = sum(self.cache_write, other.cache_write);
    }
}

fn sum(left: Option<i64>, right: Option<i64>) -> Option<i64> {
    match (left, right) {
        (None, None) => None,
        (left, right) => Some(left.unwrap_or(0) + right.unwrap_or(0)),
    }
}

/// A session's cumulative usage: token totals, the cost the harness reported
/// for them (USD), and when its last entry was.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize)]
pub struct SessionUsage {
    pub tokens: TokenTotals,
    pub cost_usd: Option<f64>,
    /// The last entry's timestamp, RFC 3339 UTC, when the source carries one.
    pub at: Option<String>,
}

/// The cumulative totals in a harness `usage` value, when it reports them.
///
/// RustCode's harnesses put session totals in `_meta.rustcode` (see
/// `acp/usage.rs`); the standard `usage_update` fields only describe the
/// context window, so a harness that sends no `_meta` yields `None` rather
/// than a made-up number.
pub fn totals(usage: &Value) -> Option<TokenTotals> {
    let meta = usage.get("_meta")?.get("rustcode")?;
    let count = |key: &str| meta.get(key).and_then(Value::as_i64);
    let totals = TokenTotals {
        input: count("inputTokens"),
        output: count("outputTokens"),
        cached: count("cachedTokens"),
        cache_write: count("cacheWriteTokens"),
    };
    (!totals.is_empty()).then_some(totals)
}

/// The cost a `usage` value reports, in USD. A cost in another currency is
/// not converted and not stored: an approximate dollar figure is worse than
/// a blank one.
pub fn cost_usd(usage: &Value) -> Option<f64> {
    let cost = usage.get("cost")?;
    let currency = cost.get("currency").and_then(Value::as_str)?;
    if !currency.eq_ignore_ascii_case("usd") {
        return None;
    }
    cost.get("amount")
        .and_then(Value::as_f64)
        .filter(|amount| amount.is_finite())
}

/// The growth from `before` to `now`, which is what one turn spent. Counters
/// that went backwards (a harness restarted its own session) yield zero for
/// the missing side rather than a negative number.
pub fn delta(now: TokenTotals, before: Option<TokenTotals>) -> TokenTotals {
    let Some(before) = before else {
        return now;
    };
    let subtract = |now: Option<i64>, before: Option<i64>| match (now, before) {
        (Some(now), Some(before)) => (now > before).then_some(now - before),
        (now, _) => now,
    };
    TokenTotals {
        input: subtract(now.input, before.input),
        output: subtract(now.output, before.output),
        cached: subtract(now.cached, before.cached),
        cache_write: subtract(now.cache_write, before.cache_write),
    }
}

/// A thread row, as far as the store is allowed to care.
#[derive(Debug, Clone, Default)]
pub struct ThreadRow {
    pub id: String,
    pub title: Option<String>,
    pub project: Option<String>,
    pub cwd: Option<String>,
    pub harness: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    /// The thread that started this one, from its metadata. Kept so a usage
    /// read can roll a thread's delegates up without the app's session list.
    pub parent_id: Option<String>,
    /// The parent's title, when only a title was recovered (older threads).
    pub parent_title: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
}

/// One tool call, without its arguments or output.
#[derive(Debug, Clone, Default)]
pub struct ToolCallRow {
    pub tool_name: String,
    pub success: Option<bool>,
    pub exit_code: Option<i64>,
    /// When the call finished, from the transcript's message timestamp.
    pub at: Option<String>,
    /// When the call started, when a duration could be subtracted from `at`.
    pub started_at: Option<String>,
    pub duration_ms: Option<i64>,
    /// Bytes of the result text, not the text itself.
    pub output_bytes: Option<i64>,
    pub truncated: Option<bool>,
    /// The MCP server in an `mcp__<server>__<tool>` name.
    pub mcp_server: Option<String>,
    /// An external harness's own name for the tool (`Bash`, `Read`,
    /// `mcp__rustcode__wait_session`, a Codex item type), where `tool_name`
    /// holds the ACP kind (`execute`, `other`). `None` for the built-in
    /// harness, whose `tool_name` is already the tool's name.
    pub harness_tool: Option<String>,
    /// The first word of a shell command (`cargo`, `git`, `bun`), never the
    /// whole command.
    pub command_name: Option<String>,
    pub error_kind: Option<String>,
}

/// One turn to record. `started_at` and `finished_at` are RFC 3339 in UTC,
/// which sorts and groups by day; `(thread_id, started_at)` is the identity,
/// so recording the same turn twice updates it instead of duplicating it.
#[derive(Debug, Clone, Default)]
pub struct TurnRow {
    pub thread_id: String,
    pub started_at: String,
    pub finished_at: Option<String>,
    pub harness: Option<String>,
    pub model: Option<String>,
    /// The model the caller asked for, when it differs from the one the
    /// harness reports it ran (`model`).
    pub requested_model: Option<String>,
    pub input_tokens: Option<i64>,
    pub output_tokens: Option<i64>,
    pub cached_tokens: Option<i64>,
    pub cache_write_tokens: Option<i64>,
    /// The reasoning share of `output_tokens`, when the provider splits one
    /// out. NULL where it does not say, which is not the same as none.
    pub reasoning_tokens: Option<i64>,
    pub cost_usd: Option<f64>,
    pub status: String,
    /// Wall time of the whole turn, when the caller measured it.
    pub duration_ms: Option<i64>,
    pub time_to_first_token_ms: Option<i64>,
    pub model_time_ms: Option<i64>,
    pub tool_time_ms: Option<i64>,
    /// Tokens the model's context held at the turn's last measurement.
    pub context_tokens: Option<i64>,
    /// The model's context window in tokens, as the profile or harness said.
    pub context_window: Option<i64>,
    /// How the model's turn ended (`completed`, `cancelled`, `max_tokens`,
    /// `refused`, `recovery_failed`, …), when the caller knows more than
    /// `status`.
    pub stop_reason: Option<String>,
    /// The reasoning effort the turn ran with, when the thread has one.
    pub effort: Option<String>,
    /// The named harness account the turn ran on.
    pub account: Option<String>,
    /// Uncommitted changes in the thread's checkout when the turn ended
    /// (`git diff --numstat HEAD`): files, added lines and removed lines. The
    /// store fills these in when the caller leaves them empty.
    pub diff_files: Option<i64>,
    pub diff_added: Option<i64>,
    pub diff_removed: Option<i64>,
    /// Why a failed turn failed, as a short kind (`unknown_session`,
    /// `harness_exited`, `rate_limited`, …; see [`turn_failure_kind`]),
    /// never the error text.
    pub error_kind: Option<String>,
    pub tool_calls: Vec<ToolCallRow>,
}

/// What a backfill found.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct BackfillReport {
    pub threads: usize,
    pub turns: usize,
    pub errors: usize,
}

/// The columns and rows of one read-only query.
#[derive(Debug, Clone, serde::Serialize)]
pub struct QueryResult {
    pub columns: Vec<String>,
    pub rows: Vec<Value>,
    pub truncated: bool,
}

/// How `thread_usage` groups its rows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupBy {
    Harness,
    Model,
    Day,
    DayModel,
    ModelEffort,
    Project,
    Thread,
    Turn,
    Account,
    Machine,
}

impl GroupBy {
    pub const ALL: [&'static str; 10] = [
        "harness",
        "model",
        "day",
        "day_model",
        "model_effort",
        "project",
        "thread",
        "turn",
        "account",
        "machine",
    ];

    pub fn parse(name: &str) -> Option<Self> {
        match name.trim().to_ascii_lowercase().as_str() {
            "" | "harness" => Some(Self::Harness),
            "model" => Some(Self::Model),
            "day" => Some(Self::Day),
            "day_model" => Some(Self::DayModel),
            "model_effort" => Some(Self::ModelEffort),
            "project" => Some(Self::Project),
            "thread" => Some(Self::Thread),
            "turn" => Some(Self::Turn),
            "account" => Some(Self::Account),
            "machine" => Some(Self::Machine),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Harness => "harness",
            Self::Model => "model",
            Self::Day => "day",
            Self::DayModel => "day_model",
            Self::ModelEffort => "model_effort",
            Self::Project => "project",
            Self::Thread => "thread",
            Self::Turn => "turn",
            Self::Account => "account",
            Self::Machine => "machine",
        }
    }
}

/// A day for `thread_usage`'s `since`: `YYYY-MM-DD` or `YYYY-MM`.
pub fn parse_since(value: &str) -> Result<String, String> {
    let value = value.trim();
    let day = if value.len() == 7 {
        chrono::NaiveDate::parse_from_str(&format!("{value}-01"), "%Y-%m-%d")
    } else {
        chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d")
    };
    day.map(|day| {
        if value.len() == 7 {
            value.to_owned()
        } else {
            day.format("%Y-%m-%d").to_string()
        }
    })
    .map_err(|_| format!("since must be a day or month, YYYY-MM-DD or YYYY-MM, not {value:?}"))
}

/// Tokens and reported cost over `turns`, grouped as asked, for `thread_usage`.
/// Read-only, like [`query`], and bounded to [`MAX_ROWS`] groups. A cost is
/// only ever the USD a harness reported: nothing here prices a request.
/// Days start at `utc_offset_minutes` east of UTC; zero keeps UTC days.
pub fn usage(
    since: Option<&str>,
    group_by: GroupBy,
    project: Option<&str>,
    utc_offset_minutes: i32,
) -> Result<Value, String> {
    let path = data_path().ok_or_else(|| "no config directory".to_owned())?;
    usage_in(&path, since, group_by, project, utc_offset_minutes)
}

/// [`usage`] against one store file in UTC days, for a test or a peer.
pub fn usage_at(
    path: &Path,
    since: Option<&str>,
    group_by: GroupBy,
    project: Option<&str>,
) -> Result<Value, String> {
    usage_in(path, since, group_by, project, 0)
}

/// [`usage_at`] with days at `utc_offset_minutes` east of UTC.
pub fn usage_in(
    path: &Path,
    since: Option<&str>,
    group_by: GroupBy,
    project: Option<&str>,
    utc_offset_minutes: i32,
) -> Result<Value, String> {
    let offset = crate::usage_days::clamp(utc_offset_minutes);
    let (key, group) = key_columns(offset, group_by);
    let no_cache_write = "t.cache_write_tokens IS NULL AND t.harness IS NOT 'codex'";
    let needs_threads = project.is_some_and(|project| !project.trim().is_empty())
        || matches!(group_by, GroupBy::Project | GroupBy::Thread);
    let threads_join = if needs_threads {
        " LEFT JOIN threads th ON th.id = t.thread_id"
    } else {
        ""
    };
    let mut sql = format!(
        "SELECT {key}, \
                SUM(t.input_tokens) AS input_tokens, SUM(t.output_tokens) AS output_tokens, \
                SUM(t.cached_tokens) AS cached_tokens, \
                SUM(t.cache_write_tokens) AS cache_write_tokens, SUM(t.cost_usd) AS cost_usd, \
                COUNT(*) AS turns, \
                SUM(CASE WHEN t.input_tokens IS NULL AND t.output_tokens IS NULL THEN 1 ELSE 0 END) \
                    AS turns_without_tokens, \
                SUM(CASE WHEN t.input_tokens IS NULL OR t.output_tokens IS NULL \
                    OR t.cached_tokens IS NULL OR ({no_cache_write}) THEN 1 ELSE 0 END) \
                    AS turns_without_any_tokens, \
                SUM(CASE WHEN t.input_tokens IS NULL THEN 1 ELSE 0 END) \
                    AS turns_without_input_tokens, \
                SUM(CASE WHEN t.output_tokens IS NULL THEN 1 ELSE 0 END) \
                    AS turns_without_output_tokens, \
                SUM(CASE WHEN t.cached_tokens IS NULL THEN 1 ELSE 0 END) \
                    AS turns_without_cached_tokens, \
                SUM(CASE WHEN {no_cache_write} THEN 1 ELSE 0 END) \
                    AS turns_without_cache_write_tokens, \
                SUM(CASE WHEN t.cost_usd IS NULL THEN 1 ELSE 0 END) AS turns_without_cost, \
                SUM(t.duration_ms) AS total_turn_ms, COUNT(t.duration_ms) AS timed_turns, \
                MAX(t.duration_ms) AS longest_turn_ms, json_group_array(t.id) AS turn_ids \
         FROM turns t{threads_join}"
    );
    sql = format!("{}{sql}", model_names_cte(group_by));
    sql.push_str(model_join(group_by));
    let mut filters: Vec<String> = Vec::new();
    if let Some(since) = since.filter(|since| !since.trim().is_empty()) {
        filters.push(crate::usage_days::since_filter(since, offset));
    }
    if let Some(project) = project.filter(|project| !project.trim().is_empty()) {
        filters.push(format!(
            "COALESCE(th.project, th.cwd, '') = '{}'",
            project.replace('\'', "''")
        ));
    }
    if !filters.is_empty() {
        sql.push_str(" WHERE ");
        sql.push_str(&filters.join(" AND "));
    }
    sql.push_str(&format!(
        " GROUP BY {group} \
         ORDER BY (COALESCE(SUM(t.input_tokens), 0) + COALESCE(SUM(t.output_tokens), 0)) DESC, 1 \
         LIMIT {}",
        MAX_ROWS + 1
    ));
    let mut result = query_path(path, &sql, MAX_ROWS)?;
    let number = |row: &Value, key: &str| row.get(key).and_then(Value::as_f64);
    let sum = |key: &str| {
        result
            .rows
            .iter()
            .filter_map(|row| number(row, key))
            .sum::<f64>()
    };
    // A column no row reported stays absent, never 0: an all-NULL group has no
    // total, not a total of nothing. Counts below always have a value.
    let sum_optional = |key: &str| {
        let mut total = 0.0;
        let mut any = false;
        for row in &result.rows {
            if let Some(value) = number(row, key) {
                any = true;
                total += value;
            }
        }
        any.then_some(total)
    };
    let mut totals = json!({
        "input_tokens": sum_optional("input_tokens"),
        "output_tokens": sum_optional("output_tokens"),
        "cached_tokens": sum_optional("cached_tokens"),
        "cache_write_tokens": sum_optional("cache_write_tokens"),
        "cost_usd": sum_optional("cost_usd"),
        "total_turn_ms": sum_optional("total_turn_ms"),
        "timed_turns": sum("timed_turns"),
        "turns": sum("turns"),
        "turns_without_tokens": sum("turns_without_tokens"),
        "turns_without_any_tokens": sum("turns_without_any_tokens"),
        "turns_without_input_tokens": sum("turns_without_input_tokens"),
        "turns_without_output_tokens": sum("turns_without_output_tokens"),
        "turns_without_cached_tokens": sum("turns_without_cached_tokens"),
        "turns_without_cache_write_tokens": sum("turns_without_cache_write_tokens"),
        "turns_without_cost": sum("turns_without_cost"),
    });
    estimates::annotate(path, &mut result.rows, &mut totals)?;
    Ok(json!({
        "group_by": group_by.name(),
        "since": since,
        "project": project,
        "rows": result.rows,
        "totals": totals,
        "truncated": result.truncated,
        "note": "tokens are what each harness reported; cost_usd is the USD a harness reported, never a price RustCode computed; best_cost_usd fills the gaps and is the sum of its reported, rebuilt, estimated and rough parts",
    }))
}

/// The key columns `thread_usage` groups on, so a row says what it is, and the
/// `GROUP BY` numbers that make them one row.
fn key_columns(offset: i32, group_by: GroupBy) -> (String, &'static str) {
    match group_by {
        GroupBy::Harness => ("COALESCE(t.harness, 'unknown') AS harness".to_owned(), "1"),
        GroupBy::Model => (
            "COALESCE(t.harness, 'unknown') AS harness, names.model AS model, \
             json_group_array(DISTINCT t.model) AS raw_models"
                .to_owned(),
            "1, 2",
        ),
        GroupBy::Day => (crate::usage_days::day_key(offset), "1"),
        GroupBy::DayModel => (
            format!(
                "{}, COALESCE(t.harness, 'unknown') AS harness, names.model AS model, \
                 json_group_array(DISTINCT t.model) AS raw_models",
                crate::usage_days::day_key(offset)
            ),
            "1, 2, 3",
        ),
        GroupBy::ModelEffort => (
            "COALESCE(t.harness, 'unknown') AS harness, names.model AS model, \
             COALESCE(t.effort, '') AS effort, json_group_array(DISTINCT t.model) AS raw_models"
                .to_owned(),
            "1, 2, 3",
        ),
        GroupBy::Project => ("COALESCE(th.project, th.cwd, '') AS project".to_owned(), "1"),
        GroupBy::Account => ("COALESCE(t.account, '') AS account".to_owned(), "1"),
        GroupBy::Machine => ("COALESCE(t.machine, '') AS machine".to_owned(), "1"),
        GroupBy::Turn => turn_stats::turn_key_columns(),
        GroupBy::Thread => (
            "t.thread_id AS thread, th.title AS title, \
             COALESCE(th.project, th.cwd, '') AS project, COALESCE(th.harness, t.harness) AS harness, \
             CASE WHEN COUNT(DISTINCT COALESCE(t.harness, '') || '/' || COALESCE(t.model, '')) = 1 \
                  THEN MAX(t.model) END AS model, \
             CASE WHEN COUNT(DISTINCT COALESCE(t.harness, '') || '/' || COALESCE(t.model, '')) = 1 \
                  THEN MAX(t.harness) END AS model_harness, \
             th.parent_id AS parent_id, th.parent_title AS parent_title"
                .to_owned(),
            "1",
        ),
    }
}

/// Provider namespaces, resolved only for grouping: turns keep the harness's
/// exact reported model, and an old `default` alias is never guessed at.
fn model_names_cte(group_by: GroupBy) -> &'static str {
    if matches!(
        group_by,
        GroupBy::Model | GroupBy::DayModel | GroupBy::ModelEffort
    ) {
        "WITH RECURSIVE names(raw, model) AS (
         SELECT DISTINCT COALESCE(model, ''), COALESCE(model, '') FROM turns
         UNION ALL SELECT raw, substr(model, instr(model, '/') + 1) FROM names
         WHERE instr(model, '/') > 0) "
    } else {
        ""
    }
}

/// The join [`model_names_cte`] needs, empty for every other grouping.
fn model_join(group_by: GroupBy) -> &'static str {
    if matches!(
        group_by,
        GroupBy::Model | GroupBy::DayModel | GroupBy::ModelEffort
    ) {
        " JOIN names ON names.raw = COALESCE(t.model, '') AND instr(names.model, '/') = 0"
    } else {
        ""
    }
}

pub fn data_path() -> Option<PathBuf> {
    crate::config::get_config_dir().map(|dir| dir.join(DATA_FILE))
}

/// Opens (creating and migrating) the store. Used by writers and by the CLI's
/// one-time backfill; reads use [`query`] instead. The user's own store
/// reuses one connection ([`shared`]).
pub fn open(path: &Path) -> Result<Store, String> {
    let store = shared::connect(path, data_path().as_deref(), open_connection)?;
    // Retention is checked here rather than after every write: every writer
    // opens the store, and the pass itself runs at most once an hour.
    maybe_prune(&store);
    Ok(store)
}

fn open_connection(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let connection = Connection::open(path).map_err(|error| error.to_string())?;
    connection
        .execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;",
        )
        .map_err(|error| error.to_string())?;
    migrate(&connection)?;
    Ok(connection)
}

fn migrate(connection: &Connection) -> Result<(), String> {
    connection
        .execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL);",
        )
        .map_err(|error| error.to_string())?;
    for (id, name, sql) in MIGRATIONS {
        let recorded: Option<String> = connection
            .query_row(
                "SELECT name FROM schema_migrations WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        match recorded {
            Some(recorded) if recorded == *name => continue,
            Some(recorded) => {
                return Err(format!(
                    "data store migration {id} is recorded as {recorded:?}, expected {name:?}"
                ));
            }
            None => {
                let transaction = connection
                    .unchecked_transaction()
                    .map_err(|error| error.to_string())?;
                transaction
                    .execute_batch(sql)
                    .map_err(|error| error.to_string())?;
                transaction
                    .execute(
                        "INSERT INTO schema_migrations (id, name) VALUES (?1, ?2)",
                        params![id, name],
                    )
                    .map_err(|error| error.to_string())?;
                transaction.commit().map_err(|error| error.to_string())?;
            }
        }
    }
    Ok(())
}

/// Records a turn (and its tool calls) in the store; a failure is logged and
/// swallowed, because the turn itself already succeeded or failed on its own.
pub fn record_turn(turn: &TurnRow) {
    if turn.thread_id.trim().is_empty() || turn.started_at.trim().is_empty() {
        return;
    }
    // A title, compaction or recap request is not a thread.
    if rustcode_session::is_scratch_session_id(&turn.thread_id) {
        return;
    }
    let Some(path) = data_path() else { return };
    let turn = &with_checkout_diff(turn);
    let written = open(&path).and_then(|connection| write_turn(&connection, turn));
    if let Err(error) = written {
        crate::dbg_log!(
            "data store: turn of {} not recorded: {error}",
            turn.thread_id
        );
    }
}

/// Records a turn whose harness reported *cumulative* session usage (its
/// `usage_update`, or its own log): the row keeps the growth over the last
/// total the same session series reported, not over the sum of what was
/// already recorded. `series` names that series (the harness's native session
/// id, with the account it ran as, see [`record_cumulative_turn`]'s caller): a
/// different one is a restarted or switched harness whose whole total is this
/// turn's.
///
/// A turn that reports the same total as the one before it records zero, and a
/// counter that dipped alone records zero rather than a whole session. Only a
/// new series, or every reported counter dropping together, is a restart.
pub fn record_cumulative_turn(turn: &TurnRow, cumulative: SessionUsage, series: Option<&str>) {
    if turn.thread_id.trim().is_empty() || turn.started_at.trim().is_empty() {
        return;
    }
    if rustcode_session::is_scratch_session_id(&turn.thread_id) {
        return;
    }
    let Some(path) = data_path() else { return };
    let turn = &with_checkout_diff(turn);
    let written = open(&path)
        .and_then(|connection| write_cumulative_turn(&connection, turn, cumulative, series));
    if let Err(error) = written {
        crate::dbg_log!(
            "data store: turn of {} not recorded: {error}",
            turn.thread_id
        );
    }
}

/// [`record_cumulative_turn`] against an open connection (tests, backfill).
fn write_cumulative_turn(
    connection: &Connection,
    turn: &TurnRow,
    cumulative: SessionUsage,
    series: Option<&str>,
) -> Result<(), String> {
    let harness = turn.harness.clone().unwrap_or_default();
    let series = series.unwrap_or_default();
    // IMMEDIATE, not the default DEFERRED: the cursor is read before the turn
    // is written, and a read snapshot another writer commits past cannot be
    // upgraded — SQLite answers `SQLITE_BUSY_SNAPSHOT` without retrying it, so
    // a concurrent turn would be lost instead of waiting its turn.
    let transaction = Transaction::new_unchecked(connection, TransactionBehavior::Immediate)
        .map_err(|error| error.to_string())?;
    remove_backfill(&transaction, &turn.thread_id)?;
    let baseline = baseline(&transaction, &turn.thread_id, &harness, series, &cumulative)?;
    let (spent, next) = advance(&cumulative, baseline.as_ref());
    let mut row = turn.clone();
    row.input_tokens = spent.tokens.input;
    row.output_tokens = spent.tokens.output;
    row.cached_tokens = spent.tokens.cached;
    row.cache_write_tokens = spent.tokens.cache_write;
    row.cost_usd = spent.cost_usd;
    write_turn_in(&transaction, &row)?;
    move_cursor(&transaction, &turn.thread_id, &harness, series, &next, turn)?;
    transaction.commit().map_err(|error| error.to_string())
}

/// The total this turn's reading is measured against.
///
/// - The last total the same session series reported, when the store has it.
/// - `None` when the store holds cursors for this thread and harness but not
///   this series: a restarted or switched harness, whose own total is this
///   turn's.
/// - Otherwise the thread's rows predate cursors (an older release, or a
///   backfill) and their sum is the baseline its last row was written against.
///   That sum can already be inflated (#3169), so the lower of it and this
///   reading is used: the first turn after the release counts nothing it had
///   already counted, rather than adding one more whole total on top. The cost
///   is that a restart that happened between those rows and this reading is not
///   counted, which undercounts one turn instead of double counting a session.
fn baseline(
    connection: &Connection,
    thread_id: &str,
    harness: &str,
    series: &str,
    cumulative: &SessionUsage,
) -> Result<Option<SessionUsage>, String> {
    if let Some(stored) = stored_cursor(connection, thread_id, harness, series)? {
        return Ok(Some(stored));
    }
    if has_cursor(connection, thread_id, harness)? {
        return Ok(None);
    }
    let sum = recorded(connection, thread_id, harness)?;
    Ok(Some(lower_of(sum, cumulative)))
}

/// The cursor row for one session series, when the store has it.
fn stored_cursor(
    connection: &Connection,
    thread_id: &str,
    harness: &str,
    series: &str,
) -> Result<Option<SessionUsage>, String> {
    let stored: Option<(
        Option<i64>,
        Option<i64>,
        Option<i64>,
        Option<i64>,
        Option<f64>,
    )> = connection
        .query_row(
            queries::STORED_CURSOR_SQL,
            params![thread_id, harness, series],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .optional()
        .map_err(|error| error.to_string())?;
    Ok(stored.map(
        |(input, output, cached, cache_write, cost_usd)| SessionUsage {
            tokens: TokenTotals {
                input,
                output,
                cached,
                cache_write,
            },
            cost_usd,
            at: None,
        },
    ))
}

/// Whether any series of this thread and harness has a cursor.
fn has_cursor(connection: &Connection, thread_id: &str, harness: &str) -> Result<bool, String> {
    connection
        .query_row(queries::HAS_CURSOR_SQL, params![thread_id, harness], |_| {
            Ok(())
        })
        .optional()
        .map(|found| found.is_some())
        .map_err(|error| error.to_string())
}

/// Per counter, the lower of a thread's recorded sum and a reading of it.
fn lower_of(sum: SessionUsage, cumulative: &SessionUsage) -> SessionUsage {
    let lower = |sum: Option<i64>, now: Option<i64>| match (sum, now) {
        (Some(sum), Some(now)) => Some(sum.min(now)),
        (sum, _) => sum,
    };
    SessionUsage {
        tokens: TokenTotals {
            input: lower(sum.tokens.input, cumulative.tokens.input),
            output: lower(sum.tokens.output, cumulative.tokens.output),
            cached: lower(sum.tokens.cached, cumulative.tokens.cached),
            cache_write: lower(sum.tokens.cache_write, cumulative.tokens.cache_write),
        },
        cost_usd: match (sum.cost_usd, cumulative.cost_usd) {
            (Some(sum), Some(now)) => Some(sum.min(now)),
            (sum, _) => sum,
        },
        at: None,
    }
}

/// What one turn spent, and where its cursor goes next.
///
/// `None` is a series the store has not seen: it reports a whole session total,
/// which is this turn's, and the cursor starts there. Within one series a
/// counter that is gone stays gone, a counter that rose grew by the difference,
/// and a counter that fell is a restart when every reported counter fell with
/// it (a new session in the same log) — otherwise a log the harness rewrote
/// (rotated, truncated, an account directory that went missing): that counter
/// records nothing and keeps the higher cursor, so the next reading above it
/// grows from there. Recording the whole total then would re-count a session
/// whose other counters say it never restarted. A cost that fell is always a
/// restart: the harness process holds that meter, and no log remembers it.
fn advance(
    cumulative: &SessionUsage,
    baseline: Option<&SessionUsage>,
) -> (SessionUsage, SessionUsage) {
    let Some(baseline) = baseline else {
        return (cumulative.clone(), cumulative.clone());
    };
    let restart = all_reported_dropped(cumulative, baseline);
    let step = |now: Option<i64>, base: Option<i64>| match (now, base) {
        (None, base) => (None, base),
        (Some(now), None) => (Some(now), Some(now)),
        (Some(now), Some(_)) if restart => (Some(now), Some(now)),
        (Some(now), Some(base)) if now >= base => (Some(now - base), Some(now)),
        (Some(_), Some(base)) => (Some(0), Some(base)),
    };
    let cost = match (cumulative.cost_usd, baseline.cost_usd) {
        (None, base) => (None, base),
        (Some(now), None) => (Some(now), Some(now)),
        (Some(now), Some(base)) if now >= base => (Some(now - base), Some(now)),
        (Some(now), Some(_)) => (Some(now), Some(now)),
    };
    let (input, next_input) = step(cumulative.tokens.input, baseline.tokens.input);
    let (output, next_output) = step(cumulative.tokens.output, baseline.tokens.output);
    let (cached, next_cached) = step(cumulative.tokens.cached, baseline.tokens.cached);
    let (cache_write, next_cache_write) =
        step(cumulative.tokens.cache_write, baseline.tokens.cache_write);
    (
        SessionUsage {
            tokens: TokenTotals {
                input,
                output,
                cached,
                cache_write,
            },
            cost_usd: cost.0,
            at: cumulative.at.clone(),
        },
        SessionUsage {
            tokens: TokenTotals {
                input: next_input,
                output: next_output,
                cached: next_cached,
                cache_write: next_cache_write,
            },
            cost_usd: cost.1,
            at: cumulative.at.clone(),
        },
    )
}

/// Whether every counter both sides reported fell: a session that restarted
/// inside the same log. A single counter that fell while another rose is a log
/// the harness rewrote, not a restart.
fn all_reported_dropped(cumulative: &SessionUsage, baseline: &SessionUsage) -> bool {
    let pairs = [
        (cumulative.tokens.input, baseline.tokens.input),
        (cumulative.tokens.output, baseline.tokens.output),
        (cumulative.tokens.cached, baseline.tokens.cached),
        (cumulative.tokens.cache_write, baseline.tokens.cache_write),
    ];
    let (mut reported, mut dropped) = (0, 0);
    for (now, base) in pairs {
        if let (Some(now), Some(base)) = (now, base) {
            reported += 1;
            dropped += i64::from(now < base);
        }
    }
    let (cost_reported, cost_dropped) = match (cumulative.cost_usd, baseline.cost_usd) {
        (Some(now), Some(base)) => (1, i64::from(now < base)),
        _ => (0, 0),
    };
    reported += cost_reported;
    dropped += cost_dropped;
    reported > 0 && dropped == reported
}

/// Writes the cursor this turn leaves behind, in the same transaction as the
/// turn, so a failed write leaves it where it was.
fn move_cursor(
    connection: &Connection,
    thread_id: &str,
    harness: &str,
    series: &str,
    next: &SessionUsage,
    turn: &TurnRow,
) -> Result<(), String> {
    connection
        .execute(
            "INSERT INTO usage_cursors (thread_id, harness, series, input_tokens,
                    output_tokens, cached_tokens, cache_write_tokens, cost_usd, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(thread_id, harness, series) DO UPDATE SET
                input_tokens = excluded.input_tokens,
                output_tokens = excluded.output_tokens,
                cached_tokens = excluded.cached_tokens,
                cache_write_tokens = excluded.cache_write_tokens,
                cost_usd = excluded.cost_usd,
                updated_at = excluded.updated_at",
            params![
                thread_id,
                harness,
                series,
                next.tokens.input,
                next.tokens.output,
                next.tokens.cached,
                next.tokens.cache_write,
                next.cost_usd,
                turn.finished_at
                    .clone()
                    .or_else(|| Some(turn.started_at.clone())),
            ],
        )
        .map_err(|error| error.to_string())?;
    Ok(())
}

/// What the store already holds for one thread on one harness: the sum of its
/// recorded rows, which is the baseline a thread recorded before cursors
/// existed was written against. [`baseline`] takes the lower of it and a live
/// reading, because such a sum can already be inflated.
pub fn recorded(
    connection: &Connection,
    thread_id: &str,
    harness: &str,
) -> Result<SessionUsage, String> {
    connection
        .query_row(
            queries::RECORDED_TURNS_SQL,
            params![thread_id, harness],
            |row| {
                let input: i64 = row.get(0)?;
                let output: i64 = row.get(1)?;
                let cached: i64 = row.get(2)?;
                let cache_write: i64 = row.get(3)?;
                let cost: f64 = row.get(4)?;
                let turns: i64 = row.get(5)?;
                Ok((input, output, cached, cache_write, cost, turns))
            },
        )
        .map(
            |(input, output, cached, cache_write, cost, turns)| SessionUsage {
                tokens: TokenTotals {
                    input: (turns > 0).then_some(input),
                    output: (turns > 0).then_some(output),
                    cached: (turns > 0).then_some(cached),
                    cache_write: (turns > 0).then_some(cache_write),
                },
                cost_usd: (turns > 0).then_some(cost),
                at: None,
            },
        )
        .map_err(|error| error.to_string())
}

fn remove_backfill(connection: &Connection, thread_id: &str) -> Result<(), String> {
    connection
        .prepare_cached(queries::REMOVE_BACKFILL_TURNS_SQL)
        .map_err(|error| error.to_string())?
        .execute([thread_id])
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn write_turn(connection: &Connection, turn: &TurnRow) -> Result<(), String> {
    let transaction = connection
        .unchecked_transaction()
        .map_err(|error| error.to_string())?;
    write_turn_in(&transaction, turn)?;
    transaction.commit().map_err(|error| error.to_string())
}

/// [`write_turn`] inside a transaction the caller already opened, so a turn and
/// its usage cursor move together.
fn write_turn_in(transaction: &Connection, turn: &TurnRow) -> Result<(), String> {
    remove_backfill(transaction, &turn.thread_id)?;
    let thread = live_thread(turn);
    upsert_thread(transaction, &thread)?;
    transaction
        .prepare_cached(
            "INSERT INTO turns (thread_id, started_at, finished_at, harness, model,
                    input_tokens, output_tokens, cached_tokens, cache_write_tokens,
                    cost_usd, tool_calls, status, duration_ms, time_to_first_token_ms,
                    model_time_ms, tool_time_ms, context_tokens, context_window, stop_reason,
                    effort, account, machine, rustcode_version, diff_files, diff_added,
                    diff_removed, error_kind, reasoning_tokens, requested_model)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
                     ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27,
                     ?28, ?29)
             ON CONFLICT(thread_id, started_at) DO UPDATE SET
                finished_at = excluded.finished_at,
                harness = COALESCE(excluded.harness, turns.harness),
                model = COALESCE(excluded.model, turns.model),
                input_tokens = excluded.input_tokens,
                output_tokens = excluded.output_tokens,
                cached_tokens = excluded.cached_tokens,
                cache_write_tokens = excluded.cache_write_tokens,
                reasoning_tokens = COALESCE(excluded.reasoning_tokens, turns.reasoning_tokens),
                requested_model = COALESCE(excluded.requested_model, turns.requested_model),
                cost_usd = excluded.cost_usd,
                tool_calls = excluded.tool_calls,
                status = excluded.status,
                duration_ms = COALESCE(excluded.duration_ms, turns.duration_ms),
                time_to_first_token_ms = COALESCE(
                    excluded.time_to_first_token_ms, turns.time_to_first_token_ms),
                model_time_ms = COALESCE(excluded.model_time_ms, turns.model_time_ms),
                tool_time_ms = COALESCE(excluded.tool_time_ms, turns.tool_time_ms),
                context_tokens = COALESCE(excluded.context_tokens, turns.context_tokens),
                context_window = COALESCE(excluded.context_window, turns.context_window),
                stop_reason = COALESCE(excluded.stop_reason, turns.stop_reason),
                effort = COALESCE(excluded.effort, turns.effort),
                account = COALESCE(excluded.account, turns.account),
                machine = COALESCE(turns.machine, excluded.machine),
                rustcode_version = COALESCE(excluded.rustcode_version, turns.rustcode_version),
                diff_files = COALESCE(excluded.diff_files, turns.diff_files),
                diff_added = COALESCE(excluded.diff_added, turns.diff_added),
                diff_removed = COALESCE(excluded.diff_removed, turns.diff_removed),
                error_kind = excluded.error_kind",
        )
        .map_err(|error| error.to_string())?
        .execute(params![
            turn.thread_id,
            turn.started_at,
            turn.finished_at,
            turn.harness,
            turn.model,
            turn.input_tokens,
            turn.output_tokens,
            turn.cached_tokens,
            turn.cache_write_tokens,
            turn.cost_usd,
            turn.tool_calls.len() as i64,
            turn.status,
            turn.duration_ms,
            turn.time_to_first_token_ms,
            turn.model_time_ms,
            turn.tool_time_ms,
            turn.context_tokens,
            turn.context_window,
            turn.stop_reason,
            turn.effort.clone().or_else(|| thread.effort.clone()),
            turn.account,
            local_machine(),
            env!("CARGO_PKG_VERSION"),
            turn.diff_files,
            turn.diff_added,
            turn.diff_removed,
            turn.error_kind,
            turn.reasoning_tokens,
            turn.requested_model,
        ])
        .map_err(|error| error.to_string())?;
    transaction
        .prepare_cached(
            "UPDATE threads SET
                account = COALESCE(?2, account),
                machine = COALESCE(machine, ?3),
                created_with_version = COALESCE(created_with_version, ?4)
             WHERE id = ?1",
        )
        .map_err(|error| error.to_string())?
        .execute(params![
            turn.thread_id,
            turn.account,
            local_machine(),
            env!("CARGO_PKG_VERSION")
        ])
        .map_err(|error| error.to_string())?;
    let turn_id: i64 = transaction
        .prepare_cached(queries::TURN_ID_BY_KEY_SQL)
        .map_err(|error| error.to_string())?
        .query_row(params![turn.thread_id, turn.started_at], |row| row.get(0))
        .map_err(|error| error.to_string())?;
    // A re-recorded turn (a retried write) replaces its calls instead of
    // adding a second copy.
    transaction
        .prepare_cached(queries::DELETE_TURN_TOOL_CALLS_SQL)
        .map_err(|error| error.to_string())?
        .execute([turn_id])
        .map_err(|error| error.to_string())?;
    if !turn.tool_calls.is_empty() {
        let mut insert_call = transaction
            .prepare_cached(
                "INSERT INTO tool_calls (thread_id, turn_id, tool_name, success, exit_code, at,
                        started_at, duration_ms, output_bytes, truncated, mcp_server,
                        command_name, error_kind, harness_tool)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            )
            .map_err(|error| error.to_string())?;
        for call in &turn.tool_calls {
            let mcp_server = call
                .mcp_server
                .clone()
                .or_else(|| mcp_server_of(&call.tool_name).map(str::to_owned))
                .or_else(|| {
                    call.harness_tool
                        .as_deref()
                        .and_then(mcp_server_of)
                        .map(str::to_owned)
                });
            let command_name = call.command_name.clone();
            insert_call
                .execute(params![
                    turn.thread_id,
                    turn_id,
                    call.tool_name,
                    call.success,
                    call.exit_code,
                    call.at,
                    call.started_at,
                    call.duration_ms,
                    call.output_bytes,
                    call.truncated,
                    mcp_server,
                    command_name,
                    call.error_kind,
                    call.harness_tool,
                ])
                .map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

/// Make sure a `threads` row exists for `thread_id` so an outcome recorded
/// before the first turn (or for an older thread) has a row to land on.
fn ensure_thread(connection: &Connection, thread_id: &str) -> Result<(), String> {
    connection
        .execute(
            "INSERT INTO threads (id) VALUES (?1) ON CONFLICT(id) DO NOTHING",
            [thread_id],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// This machine's name, kept on each thread and turn so data from several
/// machines can be told apart. Read once: it does not change under a run.
fn local_machine() -> Option<String> {
    static NAME: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    NAME.get_or_init(|| {
        sysinfo::System::host_name()
            .map(|name| name.trim().to_owned())
            .filter(|name| !name.is_empty())
    })
    .clone()
}

/// `turn` with its diff columns filled from the thread's checkout when the
/// caller left them empty. A folder that is not a git checkout, or a git that
/// does not answer, leaves them NULL rather than 0.
fn with_checkout_diff(turn: &TurnRow) -> TurnRow {
    let mut turn = turn.clone();
    if turn.diff_files.is_some() {
        return turn;
    }
    let cwd = crate::harness::store::load(&turn.thread_id)
        .map(|record| record.cwd)
        .or_else(|| {
            crate::sessions::load_session_workspace(&turn.thread_id).map(|workspace| workspace.cwd)
        });
    if let Some((files, added, removed)) = cwd.as_deref().and_then(checkout_diff) {
        turn.diff_files = Some(files);
        turn.diff_added = Some(added);
        turn.diff_removed = Some(removed);
    }
    turn
}

/// Files, added lines and removed lines of the uncommitted changes in `cwd`.
fn checkout_diff(cwd: &Path) -> Option<(i64, i64, i64)> {
    if !cwd.is_dir() {
        return None;
    }
    let output = rustcode_command::hidden_command("git")
        .args(["diff", "--numstat", "HEAD"])
        .current_dir(cwd)
        .output()
        .ok()
        .filter(|output| output.status.success())?;
    Some(parse_numstat(&String::from_utf8_lossy(&output.stdout)))
}

/// Sums `git diff --numstat` lines; a binary file (`-\t-\t...`) counts as a
/// changed file with no lines.
fn parse_numstat(text: &str) -> (i64, i64, i64) {
    let (mut files, mut added, mut removed) = (0, 0, 0);
    for line in text.lines() {
        let mut parts = line.splitn(3, '\t');
        let (Some(add), Some(remove), Some(_)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        files += 1;
        added += add.parse::<i64>().unwrap_or(0);
        removed += remove.parse::<i64>().unwrap_or(0);
    }
    (files, added, removed)
}

/// Why a turn failed, as a short kind from its error text. The text itself
/// is never stored: it can hold paths, prompts or tokens.
pub fn turn_failure_kind(error: &str) -> String {
    let text = error.to_ascii_lowercase();
    let has = |needles: &[&str]| needles.iter().any(|needle| text.contains(needle));
    // An HTTP status only as a status, never as digits inside an id.
    let status = |codes: &[u16]| {
        codes.iter().any(|code| {
            ["http ", "status ", "status code ", "status: ", "("]
                .iter()
                .any(|prefix| text.contains(&format!("{prefix}{code}")))
        })
    };
    let kind = if has(&[
        "unknown acp session",
        "session not found",
        "no such session",
    ]) {
        "unknown_session"
    } else if status(&[429]) || has(&["rate limit", "rate_limit", "too many requests"]) {
        "rate_limited"
    } else if has(&[
        "usage limit",
        "quota",
        "credit balance",
        "insufficient_quota",
    ]) {
        "usage_limit"
    } else if status(&[401, 403])
        || has(&[
            "unauthorized",
            "forbidden",
            "not logged in",
            "authentication",
            "token request failed",
            "invalid api key",
        ])
    {
        "auth"
    } else if has(&[
        "context window",
        "context length",
        "prompt is too long",
        "too many tokens",
    ]) {
        "context_overflow"
    } else if status(&[500, 502, 503, 504, 529])
        || has(&["overloaded", "internal server error", "server error"])
    {
        "provider_error"
    } else if has(&["timed out", "timeout"]) {
        "timeout"
    } else if has(&[
        "exited",
        "broken pipe",
        "connection closed",
        "process ended",
        "killed",
        "signal",
    ]) {
        "harness_exited"
    } else if has(&[
        "failed to start",
        "spawn",
        "not found in path",
        "no such file",
    ]) {
        "harness_start"
    } else if has(&[
        "tls",
        "certificate",
        "unknownissuer",
        "dns",
        "connection refused",
        "network",
    ]) {
        "network"
    } else {
        "other"
    };
    kind.to_owned()
}

/// The server in an `mcp__<server>__<tool>` tool name, if it is one.
fn mcp_server_of(tool_name: &str) -> Option<&str> {
    let rest = tool_name.strip_prefix("mcp__")?;
    let (server, _) = rest.split_once("__")?;
    (!server.is_empty()).then_some(server)
}

/// What is known about the thread outside the store: its title, where it
/// lives, and the harness and model that ran. Missing pieces stay NULL.
fn live_thread(turn: &TurnRow) -> ThreadRow {
    let id = turn.thread_id.as_str();
    let record = crate::harness::store::load(id);
    let dir = crate::sessions::get_active_session_dir(id);
    let cwd = record
        .as_ref()
        .map(|record| record.cwd.display().to_string())
        .or_else(|| {
            crate::sessions::load_session_workspace(id)
                .map(|workspace| workspace.cwd.display().to_string())
        });
    let metadata = crate::sessions::load_session_metadata(id);
    let created_at = record
        .as_ref()
        .map(|record| record.created_at.clone())
        .or_else(|| {
            metadata
                .as_ref()
                .map(|metadata| millis_to_rfc3339(metadata.created_at_ms as i64))
        });
    // Only a delegate rolls up into its parent's statistics: a fork or a side
    // chat is the user's own thread, with its own cost.
    let parent = metadata
        .as_ref()
        .and_then(|metadata| metadata.parent.as_ref())
        .filter(|parent| parent.relationship() == rustcode_session::SessionRelationship::Delegate);
    ThreadRow {
        id: id.to_owned(),
        title: record
            .as_ref()
            .and_then(|record| record.title.clone())
            .or_else(|| crate::sessions::load_session_title(id)),
        project: project_of(dir.as_deref(), cwd.as_deref()),
        cwd,
        harness: turn.harness.clone(),
        model: turn.model.clone(),
        effort: record.as_ref().and_then(|record| record.effort.clone()),
        parent_id: parent.and_then(|parent| parent.id.clone()),
        parent_title: parent.and_then(|parent| parent.title.clone()),
        created_at,
        updated_at: turn.finished_at.clone(),
    }
}

fn upsert_thread(connection: &Connection, thread: &ThreadRow) -> Result<(), String> {
    connection
        .prepare_cached(
            "INSERT INTO threads (id, title, project, cwd, harness, model, effort,
                    parent_id, parent_title, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(id) DO UPDATE SET
                title = COALESCE(NULLIF(excluded.title, ''), threads.title),
                project = COALESCE(excluded.project, threads.project),
                cwd = COALESCE(excluded.cwd, threads.cwd),
                harness = COALESCE(excluded.harness, threads.harness),
                model = COALESCE(excluded.model, threads.model),
                effort = COALESCE(excluded.effort, threads.effort),
                parent_id = COALESCE(excluded.parent_id, threads.parent_id),
                parent_title = COALESCE(excluded.parent_title, threads.parent_title),
                created_at = COALESCE(threads.created_at, excluded.created_at),
                updated_at = COALESCE(excluded.updated_at, threads.updated_at)",
        )
        .map_err(|error| error.to_string())?
        .execute(params![
            thread.id,
            thread.title.clone().unwrap_or_default(),
            thread.project,
            thread.cwd,
            thread.harness,
            thread.model,
            thread.effort,
            thread.parent_id,
            thread.parent_title,
            thread.created_at,
            thread.updated_at,
        ])
        .map_err(|error| error.to_string())?;
    Ok(())
}

/// The project a thread belongs to: the repository of its worktree when it
/// has one, else the folder it runs in.
fn project_of(dir: Option<&Path>, cwd: Option<&str>) -> Option<String> {
    let from_worktree = dir
        .and_then(|dir| std::fs::read_to_string(dir.join("worktree.json")).ok())
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value.get("repo").and_then(Value::as_str).map(str::to_owned));
    from_worktree.or_else(|| cwd.map(str::to_owned))
}

// ---------------------------------------------------------------- backfill

/// One thread folder's metadata, read without loading its history.
#[derive(Default)]
struct FolderFacts {
    title: Option<String>,
    project: Option<String>,
    cwd: Option<String>,
    harness: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    native_session_id: Option<String>,
    /// The named account the thread ran on (`harness.json` `account`).
    account: Option<String>,
    parent_id: Option<String>,
    parent_title: Option<String>,
    created_at: Option<String>,
    updated_at: Option<String>,
    /// The thread ran on an external harness, so its usage is a session total.
    external: bool,
    usage: Option<Value>,
}

#[derive(serde::Deserialize)]
struct HarnessFile {
    harness: String,
    #[serde(default)]
    account: Option<String>,
    #[serde(default)]
    native_session_id: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    created_at: Option<String>,
    #[serde(default)]
    updated_at: Option<String>,
    #[serde(default)]
    usage: Option<Value>,
}

#[derive(serde::Deserialize)]
struct CreatedFile {
    #[serde(default)]
    created_at_ms: Option<i64>,
    #[serde(default)]
    parent: Option<rustcode_session::SessionParent>,
    #[serde(default)]
    title: Option<String>,
}

#[derive(serde::Deserialize)]
struct CwdFile {
    #[serde(default)]
    cwd: Option<String>,
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn text_file(path: &Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

fn modified_rfc3339(path: &Path) -> Option<String> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    let millis = modified
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as i64;
    Some(millis_to_rfc3339(millis))
}

fn millis_to_rfc3339(millis: i64) -> String {
    chrono::DateTime::from_timestamp_millis(millis)
        .unwrap_or_else(chrono::Utc::now)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn facts(dir: &Path) -> FolderFacts {
    let harness_file: Option<HarnessFile> = read_json(&dir.join("harness.json"));
    let created: Option<CreatedFile> = read_json(&dir.join("metadata.json"));
    let parent = created
        .as_ref()
        .and_then(|file| file.parent.clone())
        .filter(|parent| parent.relationship() == rustcode_session::SessionRelationship::Delegate);
    let workspace: Option<CwdFile> = read_json(&dir.join("workspace.json"));
    let cwd = harness_file
        .as_ref()
        .and_then(|file| file.cwd.clone())
        .or_else(|| workspace.and_then(|file| file.cwd));
    let created_at_ms = created.as_ref().and_then(|file| file.created_at_ms);
    let created_at = harness_file
        .as_ref()
        .and_then(|file| file.created_at.clone())
        .or_else(|| created_at_ms.map(millis_to_rfc3339))
        .or_else(|| modified_rfc3339(&dir.join("history.json")));
    let title = harness_file
        .as_ref()
        .and_then(|file| file.title.clone())
        .or_else(|| text_file(&dir.join("title.txt")))
        .or_else(|| {
            created
                .and_then(|f| f.title)
                .filter(|t| !t.trim().is_empty())
        });
    FolderFacts {
        title,
        project: project_of(Some(dir), cwd.as_deref()),
        cwd,
        harness: harness_file
            .as_ref()
            .map(|file| file.harness.clone())
            .or_else(|| Some(crate::harness::BUILTIN_ID.to_owned())),
        model: harness_file.as_ref().and_then(|file| file.model.clone()),
        effort: harness_file.as_ref().and_then(|file| file.effort.clone()),
        native_session_id: harness_file
            .as_ref()
            .and_then(|file| file.native_session_id.clone()),
        account: harness_file.as_ref().and_then(|file| file.account.clone()),
        parent_id: parent.as_ref().and_then(|parent| parent.id.clone()),
        parent_title: parent.as_ref().and_then(|parent| parent.title.clone()),
        external: harness_file.is_some(),
        usage: harness_file.as_ref().and_then(|file| file.usage.clone()),
        created_at,
        updated_at: harness_file
            .and_then(|file| file.updated_at)
            .or_else(|| modified_rfc3339(&dir.join("history.json"))),
    }
}

/// Thread folders under `config_dir/threads`, each one holding a
/// `history.json`. Not following symlinks: `sessions` links to `threads` on
/// older layouts and would otherwise be counted twice.
fn thread_folders(config_dir: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut pending = vec![(config_dir.join("threads"), 0usize)];
    while let Some((dir, depth)) = pending.pop() {
        if depth > 6 {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_symlink() {
                continue;
            }
            if !kind.is_dir() {
                continue;
            }
            if path.join("history.json").is_file() {
                found.push(path);
            } else {
                pending.push((path, depth + 1));
            }
        }
    }
    found
}

/// Fills the store from the thread folders: a `threads` row for every thread,
/// and one summary turn per thread that ran on an external harness, from its
/// own session log or its saved session usage, marked `backfill`. Safe to run
/// again: thread rows are updated in place, and a summary turn is rewritten
/// only while its status is still `backfill` — a live turn is never
/// overwritten or duplicated.
pub fn backfill(connection: &Connection, config_dir: &Path) -> Result<BackfillReport, String> {
    let mut report = BackfillReport::default();
    let transaction = connection
        .unchecked_transaction()
        .map_err(|error| error.to_string())?;
    for dir in thread_folders(config_dir) {
        let Some(id) = dir
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
        else {
            continue;
        };
        if !rustcode_session::valid_session_id(&id) {
            continue;
        }
        let facts = facts(&dir);
        let thread = ThreadRow {
            id: id.clone(),
            title: facts.title.clone(),
            project: facts.project.clone(),
            cwd: facts.cwd.clone(),
            harness: facts.harness.clone(),
            model: facts.model.clone(),
            effort: facts.effort.clone(),
            parent_id: facts.parent_id.clone(),
            parent_title: facts.parent_title.clone(),
            created_at: facts.created_at.clone(),
            updated_at: facts.updated_at.clone(),
        };
        if let Err(error) = upsert_thread(&transaction, &thread) {
            crate::dbg_log!("data store: thread {id} not recorded: {error}");
            report.errors += 1;
            continue;
        }
        report.threads += 1;
        if !facts.external {
            continue;
        }
        let Some(started_at) = facts.created_at.clone() else {
            continue;
        };
        // The harness's own log has the real token counts when it keeps one
        // (Claude Code, Pi); a harness whose only usage is the context gauge
        // falls back to the session totals in `_meta.rustcode`, and keeps NULL
        // when it reports neither.
        let harness = facts.harness.as_deref().unwrap_or_default();
        let account_dir = facts.account.as_deref().and_then(|account| {
            let dir = crate::harness::config::config_dir().ok()?;
            crate::harness::config::load_accounts_in(&dir)
                .into_iter()
                .find(|known| known.id == account && known.harness == harness)
                .map(|known| known.resolved_dir())
        });
        let from_log = crate::harness_usage::session_usage(
            harness,
            facts.native_session_id.as_deref(),
            facts.cwd.as_deref().map(Path::new),
            account_dir.as_deref(),
        );
        let totals = from_log
            .as_ref()
            .map(|usage| usage.tokens)
            .filter(|tokens| !tokens.is_empty())
            .or_else(|| facts.usage.as_ref().and_then(totals))
            .unwrap_or_default();
        // The harness's reported USD cost first (it may include turns the log
        // does not), else the cost its log priced.
        let cost = facts
            .usage
            .as_ref()
            .and_then(cost_usd)
            .or_else(|| from_log.as_ref().and_then(|usage| usage.cost_usd));
        let finished_at = from_log
            .as_ref()
            .and_then(|usage| usage.at.clone())
            .or_else(|| facts.updated_at.clone());
        let written = transaction.execute(
            "INSERT INTO turns (thread_id, started_at, finished_at, harness, model,
                    input_tokens, output_tokens, cached_tokens, cache_write_tokens,
                    cost_usd, tool_calls, status)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, 'backfill'
             WHERE NOT EXISTS (SELECT 1 FROM turns WHERE thread_id = ?1 AND status != 'backfill')
             ON CONFLICT(thread_id, started_at) DO UPDATE SET
                finished_at = excluded.finished_at,
                input_tokens = excluded.input_tokens,
                output_tokens = excluded.output_tokens,
                cached_tokens = excluded.cached_tokens,
                cache_write_tokens = excluded.cache_write_tokens,
                cost_usd = excluded.cost_usd
             WHERE turns.status = 'backfill'",
            params![
                id,
                started_at,
                finished_at,
                facts.harness,
                facts.model,
                totals.input,
                totals.output,
                totals.cached,
                totals.cache_write,
                cost,
            ],
        );
        match written {
            Ok(1) => report.turns += 1,
            Ok(_) => {}
            Err(error) => {
                crate::dbg_log!("data store: backfill turn of {id} not recorded: {error}");
                report.errors += 1;
            }
        }
    }
    transaction.commit().map_err(|error| error.to_string())?;
    Ok(report)
}

/// The backfill's own version. Bumped when a later release can read more than
/// the previous one (v2: token counts from Claude Code and Pi logs, cost;
/// v3: parent links): the pass runs again and rewrites only rows still marked
/// `backfill`.
const BACKFILL_VERSION: i64 = 3;

/// Opens the store and backfills it once, on first use. Called at engine
/// start (in the background) and by the `usage` / `data` commands.
pub fn ensure_ready() -> Result<PathBuf, String> {
    let path = data_path().ok_or_else(|| "no config directory".to_owned())?;
    let connection = open(&path)?;
    let done: Option<String> = connection
        .query_row(
            "SELECT value FROM store_meta WHERE key = 'backfill_version'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let current = done
        .as_deref()
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(0);
    if current < BACKFILL_VERSION {
        let config_dir = path
            .parent()
            .ok_or_else(|| "the data store has no parent directory".to_owned())?;
        let report = backfill(&connection, config_dir)?;
        connection
            .execute(
                "INSERT INTO store_meta (key, value) VALUES ('backfill_version', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [BACKFILL_VERSION.to_string()],
            )
            .map_err(|error| error.to_string())?;
        crate::logger::operational_event(
            "data_store.backfill",
            json!({
                "threads": report.threads,
                "turns": report.turns,
                "errors": report.errors,
            }),
        );
    }
    Ok(path)
}

/// Backfills in the background at engine start, so nothing waits for it.
pub fn warm() {
    std::thread::spawn(|| {
        if let Err(error) = ensure_ready() {
            crate::dbg_log!("data store: not ready: {error}");
        }
    });
}

/// One `store_meta` value, for a pass that must remember it ran once
/// (`docs/data-store.md` › Schema).
pub fn meta(key: &str) -> Option<String> {
    let path = data_path()?;
    let connection = open(&path).ok()?;
    connection
        .query_row(
            "SELECT value FROM store_meta WHERE key = ?1",
            [key],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten()
}

/// Remember that a one-time pass ran (`meta`).
pub fn set_meta(key: &str, value: &str) -> Result<(), String> {
    let path = data_path().ok_or_else(|| "no config directory".to_owned())?;
    let connection = open(&path)?;
    connection
        .execute(
            "INSERT INTO store_meta (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// Opens the store read-only with the guards every query runs under: no
/// writes, no `ATTACH`, and a progress handler that stops after two seconds.
pub fn open_readonly(path: &Path) -> Result<Connection, String> {
    let connection = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| format!("{}: {error}", path.display()))?;
    connection
        .execute_batch("PRAGMA query_only = ON;")
        .map_err(|error| error.to_string())?;
    let _ = connection.set_limit(Limit::SQLITE_LIMIT_ATTACHED, 0);
    let started = Instant::now();
    connection.progress_handler(10_000, Some(move || started.elapsed() >= QUERY_TIMEOUT));
    Ok(connection)
}

/// Runs one read-only statement against the store and returns its rows.
///
/// `limit` is clamped to [`MAX_ROWS`]. A second statement, a write, `ATTACH`
/// and a read of another database file are refused; a query that runs longer
/// than two seconds is stopped.
pub fn query(sql: &str, limit: usize) -> Result<QueryResult, String> {
    let path = data_path().ok_or_else(|| "no config directory".to_owned())?;
    query_path(&path, sql, limit)
}

/// What `rc usage --pull-requests` prints (#3907): per harness and
/// model, the pull requests its threads linked, how many merged, their CI
/// failures and fix rounds, and the cost and tokens per merged one, as the
/// `pr_outcomes_by_model` view has them.
pub const PULL_REQUEST_OUTCOMES_SQL: &str = "SELECT * FROM pr_outcomes_by_model \
     ORDER BY merged DESC, pull_requests DESC, harness, model";

pub fn pull_request_outcomes() -> Result<QueryResult, String> {
    query(PULL_REQUEST_OUTCOMES_SQL, 1000)
}

/// Per-table row counts and sizes, so growth itself can be tracked
/// (`rc data stats`). Table and view names come from `sqlite_master`;
/// a size is `dbstat`'s for the table together with its indexes (they grow
/// with it), when SQLite has that virtual table, and `NULL` otherwise, never
/// a guess.
pub fn stats() -> Result<Value, String> {
    let path = data_path().ok_or_else(|| "no config directory".to_owned())?;
    stats_at(&path)
}

/// [`stats`] against one store file, so a test can read a temporary one.
pub fn stats_at(path: &Path) -> Result<Value, String> {
    if !path.is_file() {
        return Err(format!(
            "no data store yet at {}; open the app once or run a turn so it is created",
            path.display()
        ));
    }
    let connection = open(path)?;
    let objects: Vec<(String, String)> = {
        let mut statement = connection
            .prepare(
                "SELECT type, name FROM sqlite_master
                 WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
                   AND name <> 'schema_migrations'
                 ORDER BY type, name",
            )
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?
    };
    // `tbl_name` is the table an index belongs to, so summing by it counts a
    // table's own pages and its indexes: an index is most of a narrow table's
    // growth, and leaving it out would understate what the store holds.
    let sizes: std::collections::HashMap<String, i64> = connection
        .prepare(
            "SELECT master.tbl_name, SUM(dbstat.pgsize)
             FROM dbstat JOIN sqlite_master AS master ON master.name = dbstat.name
             GROUP BY master.tbl_name",
        )
        .and_then(|mut statement| {
            let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
            rows.collect::<Result<Vec<(String, i64)>, _>>()
        })
        .map(|rows| rows.into_iter().collect())
        .unwrap_or_default();
    let mut out = Vec::with_capacity(objects.len());
    for (kind, name) in objects {
        let quoted = format!("\"{}\"", name.replace('"', "\"\""));
        let rows: i64 = connection
            .query_row(&format!("SELECT COUNT(*) FROM {quoted}"), [], |row| {
                row.get(0)
            })
            .unwrap_or(-1);
        out.push(json!({
            "type": kind,
            "name": name,
            "rows": (rows >= 0).then_some(rows),
            "bytes": sizes.get(&name),
        }));
    }
    Ok(json!({
        "path": path.display().to_string(),
        "total_bytes": std::fs::metadata(path).map(|meta| meta.len()).ok(),
        "objects": out,
    }))
}

/// All-time input and output tokens the local store recorded, without adding
/// cached-token columns that may already be included in input totals.
pub(crate) fn total_reported_tokens() -> Result<Option<u64>, String> {
    let result = query(
        "SELECT CASE WHEN SUM(input_tokens) IS NULL AND SUM(output_tokens) IS NULL THEN NULL \
         ELSE COALESCE(SUM(input_tokens), 0) + COALESCE(SUM(output_tokens), 0) END \
         AS total_tokens FROM turns",
        1,
    )?;
    Ok(result
        .rows
        .first()
        .and_then(|row| row.get("total_tokens"))
        .and_then(serde_json::Value::as_u64))
}

fn query_path(path: &Path, sql: &str, limit: usize) -> Result<QueryResult, String> {
    if sql.trim().is_empty() {
        return Err("no SQL given".to_owned());
    }
    if !single_statement(sql) {
        return Err("one statement only".to_owned());
    }
    if !path.is_file() {
        return Err(format!(
            "no data store yet at {}; open the app once or run a turn so it is created",
            path.display()
        ));
    }
    let connection = open_readonly(path)?;
    let mut statement = connection
        .prepare(sql)
        .map_err(|error| format!("SQL: {error}"))?;
    let columns: Vec<String> = statement
        .column_names()
        .into_iter()
        .map(str::to_owned)
        .collect();
    let cap = limit.clamp(1, MAX_ROWS);
    let mut result = QueryResult {
        columns: columns.clone(),
        rows: Vec::new(),
        truncated: false,
    };
    let mut rows = statement.query([]).map_err(query_error)?;
    while let Some(row) = rows.next().map_err(query_error)? {
        if result.rows.len() >= cap {
            result.truncated = true;
            break;
        }
        let mut object = serde_json::Map::with_capacity(columns.len());
        for (index, name) in columns.iter().enumerate() {
            let value = row.get_ref(index).map_err(query_error)?;
            object.insert(name.clone(), value_json(value));
        }
        result.rows.push(Value::Object(object));
    }
    Ok(result)
}

fn query_error(error: rusqlite::Error) -> String {
    let text = error.to_string();
    if text.contains("interrupted") {
        format!("query stopped after {} s", QUERY_TIMEOUT.as_secs())
    } else {
        text
    }
}

fn value_json(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(number) => json!(number),
        ValueRef::Real(number) => json!(number),
        ValueRef::Text(text) => json!(String::from_utf8_lossy(text)),
        ValueRef::Blob(bytes) => json!(format!("<{} bytes>", bytes.len())),
    }
}

#[cfg(test)]
#[path = "data_store_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "data_store/query_plan_tests.rs"]
mod query_plan_tests;

#[cfg(test)]
#[path = "data_store/bench_tests.rs"]
mod bench_tests;
