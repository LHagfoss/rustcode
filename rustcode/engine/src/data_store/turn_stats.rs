//! Turn phases, tool failure classes and delivery outcomes (issue 4858).
//!
//! A turn's `duration_ms` is wall time: queueing, waiting for a person,
//! retries, backoff, sleep and reconnects sit in it beside any real work, so
//! one "average duration" mixes a two-minute turn with a ten-hour one. This
//! module reports each phase the store recorded, the count that had none, and
//! never turns a missing number into a zero.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::{Map, Value, json};

use super::{GroupBy, open_readonly, single_statement, value_json};

/// Percentiles need every turn's milliseconds, not one page of them, so this
/// reader carries its own cap rather than the 1000 rows `query_data` answers.
const ROW_CAP: usize = 200_000;
/// The slowest turns kept as traces beside the aggregate.
const OUTLIERS: usize = 5;
/// Tools one group names before it counts the rest.
const TOOLS_PER_GROUP: usize = 12;

pub(crate) const SECTIONS: [&str; 4] = ["timing", "failures", "delivery", "tokens"];

pub(super) fn turn_key_columns() -> (String, &'static str) {
    (
        "CAST(t.id AS TEXT) AS turn, t.thread_id AS thread, \
         t.started_at AS turn_started_at, COALESCE(t.finished_at, '') AS turn_finished_at, \
         COALESCE(t.harness, 'unknown') AS harness, COALESCE(t.model, '') AS model_reported, \
         COALESCE(t.requested_model, '') AS model_requested, COALESCE(t.effort, '') AS effort, \
         COALESCE(t.account, '') AS account, COALESCE(t.machine, '') AS machine, \
         COALESCE(t.status, '') AS turn_status, \
         COALESCE(t.requested_service_tier, '') AS requested_service_tier, \
         COALESCE(t.cost_usd_source, '') AS cost_usd_source"
            .to_owned(),
        "1",
    )
}

/// The columns a section reads as values; every other column of its statement
/// is part of the group's key.
const TIMING_VALUES: [&str; 6] = [
    "duration_ms",
    "time_to_first_token_ms",
    "model_time_ms",
    "tool_time_ms",
    "started_at",
    "status",
];
const FAILURE_VALUES: [&str; 8] = [
    "tool_name",
    "mcp_server",
    "command_name",
    "harness_tool",
    "success",
    "exit_code",
    "error_kind",
    "calls",
];
const DELIVERY_VALUES: [&str; 3] = ["repo", "pr_number", "state"];
const TOKEN_VALUES: [&str; 10] = [
    "per_harness",
    "input_tokens",
    "output_tokens",
    "cached_tokens",
    "cache_write_tokens",
    "reasoning_tokens",
    "cost_usd",
    "requested_model",
    "turn_model",
    "started_day",
];

/// The key columns of a statement, as `(name, value)` pairs, skipping the ones
/// it reads as values and the ones the answer does not group by.
fn key_of(columns: &[String], row: &Value, values: &[&str]) -> Vec<(String, String)> {
    columns
        .iter()
        .filter(|column| !values.contains(&column.as_str()))
        .filter(|column| !column.starts_with("raw_") && !column.ends_with("_title"))
        .map(|column| (column.clone(), text(row, column).unwrap_or_default()))
        .collect()
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn number(value: &Value, key: &str) -> Option<i64> {
    value.get(key).and_then(Value::as_i64)
}

fn insert_key(row: &mut Map<String, Value>, key: &[(String, String)]) {
    for (name, value) in key {
        row.insert(name.clone(), json!(value));
    }
}

/// Reads one statement's rows, up to [`ROW_CAP`], read-only.
fn read(path: &Path, sql: &str) -> Result<(Vec<String>, Vec<Value>), String> {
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
    let mut rows = Vec::new();
    let mut query = statement
        .query([])
        .map_err(|error| format!("SQL: {error}"))?;
    while let Some(row) = query.next().map_err(|error| format!("SQL: {error}"))? {
        if rows.len() >= ROW_CAP {
            break;
        }
        let mut object = Map::with_capacity(columns.len());
        for (index, name) in columns.iter().enumerate() {
            let value = row
                .get_ref(index)
                .map_err(|error| format!("SQL: {error}"))?;
            object.insert(name.clone(), value_json(value));
        }
        rows.push(Value::Object(object));
    }
    Ok((columns, rows))
}

/// The class a tool call's outcome falls in: a non-zero exit a caller expected
/// is not the same failure as a rejection, a timeout or an error.
fn class_of(row: &Value) -> &'static str {
    let success = number(row, "success");
    let exit = number(row, "exit_code");
    let kind = text(row, "error_kind").unwrap_or_default();
    match success {
        None => "unknown",
        Some(1) if exit.is_some_and(|code| code != 0) => "nonzero_exit",
        Some(1) => "ok",
        _ if exit.is_some_and(|code| code == 124 || code == 137) => "timeout",
        _ => match kind.as_str() {
            "PermissionDenied" => "rejected",
            "Cancelled" => "cancelled",
            "" => "unknown",
            _ => "error",
        },
    }
}

/// Nearest rank: the smallest sample value at or above `share` of the values.
fn percentile(sorted: &[i64], share: f64) -> Value {
    if sorted.is_empty() {
        return Value::Null;
    }
    let rank = (share * sorted.len() as f64).ceil() as usize;
    json!(sorted[rank.clamp(1, sorted.len()) - 1])
}

/// A phase's spread, with the sample it was taken over: no sample means no
/// percentile, not a zero.
fn spread(values: &mut Vec<i64>) -> Value {
    values.sort_unstable();
    json!({
        "sum_ms": if values.is_empty() { Value::Null } else { json!(values.iter().sum::<i64>()) },
        "p50_ms": percentile(values, 0.50),
        "p95_ms": percentile(values, 0.95),
        "p99_ms": percentile(values, 0.99),
        "sample": values.len(),
    })
}

fn epoch_ms(stamp: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(stamp)
        .ok()
        .map(|at| at.timestamp_millis())
}

/// The span the turns cover together, which is what really elapsed when they
/// ran at the same time, beside the sum of their durations.
fn union_ms(spans: &[(i64, i64)]) -> i64 {
    let mut spans = spans.to_vec();
    spans.sort_unstable();
    let mut total = 0;
    let mut current: Option<(i64, i64)> = None;
    for (start, end) in spans {
        current = match current {
            Some((from, to)) if start <= to => Some((from, to.max(end))),
            Some((from, to)) => {
                total += to - from;
                Some((start, end))
            }
            None => Some((start, end)),
        };
    }
    if let Some((from, to)) = current {
        total += to - from;
    }
    total
}

fn sum_of(rows: &[Value], path: &[&str]) -> i64 {
    rows.iter()
        .filter_map(|row| {
            let mut value = row;
            for step in path {
                value = value.get(*step)?;
            }
            value.as_i64()
        })
        .sum()
}

fn filters(
    since: Option<&str>,
    project: Option<&str>,
    thread_id: Option<&str>,
    offset: i32,
) -> Vec<String> {
    let mut filters = Vec::new();
    if let Some(since) = since.filter(|since| !since.trim().is_empty()) {
        filters.push(crate::usage_days::since_filter(since, offset));
    }
    if let Some(project) = project.filter(|project| !project.trim().is_empty()) {
        filters.push(format!(
            "COALESCE(th.project, th.cwd, '') = '{}'",
            project.replace('\'', "''")
        ));
    }
    if let Some(id) = thread_id.filter(|id| !id.trim().is_empty()) {
        filters.push(format!("t.thread_id = '{}'", id.replace('\'', "''")));
    }
    filters
}

fn where_clause(filters: &[String]) -> String {
    if filters.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", filters.join(" AND "))
    }
}

fn section_key(key: String, group_by: GroupBy) -> String {
    if matches!(
        group_by,
        GroupBy::Model | GroupBy::DayModel | GroupBy::ModelEffort
    ) {
        key.replace(
            "json_group_array(DISTINCT t.model) AS raw_models",
            "t.model AS raw_models",
        )
    } else {
        key
    }
}

fn timing_section(
    path: &Path,
    group_by: GroupBy,
    offset: i32,
    filters: &[String],
) -> Result<Value, String> {
    let (key, group) = super::key_columns(offset, group_by);
    let key = section_key(key, group_by);
    let sql = format!(
        "{}SELECT {key}, t.duration_ms, t.time_to_first_token_ms, t.model_time_ms, \
         t.tool_time_ms, t.started_at, t.status \
         FROM turns t LEFT JOIN threads th ON th.id = t.thread_id{}{}",
        super::model_names_cte(group_by),
        super::model_join(group_by),
        where_clause(filters),
    );
    let (columns, rows) = read(path, &sql)?;
    let _ = group;
    let mut groups: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    let mut slowest: Vec<(i64, String, Value)> = Vec::new();
    for row in rows {
        let key = key_of(&columns, &row, &TIMING_VALUES);
        let name = key
            .iter()
            .map(|(column, value)| format!("{column}={value}"))
            .collect::<Vec<_>>()
            .join("\u{1f}");
        if let Some(ms) = number(&row, "duration_ms") {
            let unmeasured = match (number(&row, "model_time_ms"), number(&row, "tool_time_ms")) {
                (Some(model), Some(tools)) => json!((ms - model - tools).max(0)),
                _ => Value::Null,
            };
            slowest.push((
                ms,
                text(&row, "started_at").unwrap_or_default(),
                json!({
                    "duration_ms": ms,
                    "started_at": text(&row, "started_at"),
                    "status": text(&row, "status"),
                    "thread": key.iter().find(|(column, _)| column == "thread").map(|(_, value)| value.clone()),
                    "unmeasured_ms": unmeasured,
                }),
            ));
        }
        groups.entry(name).or_default().push(row);
    }
    let mut answer = Vec::new();
    for (_, rows) in groups {
        let mut row = Map::new();
        insert_key(&mut row, &key_of(&columns, &rows[0], &TIMING_VALUES));
        if let Some(model_name) = row.remove("model") {
            row.insert("model_name".to_owned(), model_name);
        }
        let mut wall: Vec<i64> = rows
            .iter()
            .filter_map(|row| number(row, "duration_ms"))
            .collect();
        let mut first: Vec<i64> = rows
            .iter()
            .filter_map(|row| number(row, "time_to_first_token_ms"))
            .collect();
        let mut model: Vec<i64> = rows
            .iter()
            .filter_map(|row| number(row, "model_time_ms"))
            .collect();
        let mut tools: Vec<i64> = rows
            .iter()
            .filter_map(|row| number(row, "tool_time_ms"))
            .collect();
        let mut unmeasured: Vec<i64> = rows
            .iter()
            .filter_map(|row| {
                Some(
                    (number(row, "duration_ms")?
                        - number(row, "model_time_ms")?
                        - number(row, "tool_time_ms")?)
                    .max(0),
                )
            })
            .collect();
        let spans: Vec<(i64, i64)> = rows
            .iter()
            .filter_map(|row| {
                let start = epoch_ms(&text(row, "started_at")?)?;
                Some((start, start + number(row, "duration_ms")?))
            })
            .collect();
        let count = |status: &str| {
            rows.iter()
                .filter(|row| text(row, "status").as_deref() == Some(status))
                .count()
        };
        let turns = rows.len();
        row.insert("turns".to_owned(), json!(turns));
        for (name, status) in [
            ("completed", "completed"),
            ("failed", "failed"),
            ("cancelled", "cancelled"),
        ] {
            row.insert(name.to_owned(), json!(count(status)));
        }
        row.insert(
            "other_status".to_owned(),
            json!(turns - count("completed") - count("failed") - count("cancelled")),
        );
        row.insert("wall".to_owned(), spread(&mut wall));
        row.insert(
            "wall_missing".to_owned(),
            json!(
                rows.iter()
                    .filter(|row| number(row, "duration_ms").is_none())
                    .count()
            ),
        );
        row.insert("to_first_token".to_owned(), spread(&mut first));
        row.insert("model".to_owned(), spread(&mut model));
        row.insert("tools".to_owned(), spread(&mut tools));
        row.insert("unmeasured".to_owned(), spread(&mut unmeasured));
        row.insert(
            "cumulative_ms".to_owned(),
            json!(row["wall"]["sum_ms"].as_i64().unwrap_or(0)),
        );
        row.insert("elapsed_union_ms".to_owned(), json!(union_ms(&spans)));
        row.insert("elapsed_turns".to_owned(), json!(spans.len()));
        answer.push(Value::Object(row));
    }
    slowest.sort_by(|left, right| right.0.cmp(&left.0).then(left.1.cmp(&right.1)));
    let turns: i64 = answer.iter().filter_map(|row| row["turns"].as_i64()).sum();
    let with_duration: i64 = answer
        .iter()
        .filter_map(|row| row["wall"]["sample"].as_i64())
        .sum();
    Ok(json!({
        "rows": answer,
        "outliers": slowest.iter().take(OUTLIERS).map(|(_, _, trace)| trace.clone()).collect::<Vec<_>>(),
        "coverage": {
            "turns": turns,
            "with_duration": with_duration,
            "without_duration": turns - with_duration,
            "note": "a turn recorded before phase timing has no duration and is refused a percentile rather than defaulted to zero",
        },
        "percentiles": "nearest rank",
        "elapsed": "elapsed_union_ms is the span these turns really cover; cumulative_ms adds each turn's wall time, so turns that ran at the same time count twice there",
        "phases": "wall is what the turn took; model and tools are the work measured inside it; unmeasured is the rest, which is queueing, waiting, backoff, sleep or reconnects, never assumed idle",
    }))
}

type FailureGroup = (
    i64,
    i64,
    BTreeMap<&'static str, i64>,
    BTreeMap<String, (i64, i64)>,
);

fn failures_section(
    path: &Path,
    group_by: GroupBy,
    offset: i32,
    filters: &[String],
) -> Result<Value, String> {
    let (key, group) = super::key_columns(offset, group_by);
    let sql = format!(
        "{}SELECT {key}, tc.tool_name AS tool_name, tc.mcp_server AS mcp_server, \
         tc.command_name AS command_name, tc.harness_tool AS harness_tool, tc.success AS success, \
         tc.exit_code AS exit_code, tc.error_kind AS error_kind, COUNT(*) AS calls \
         FROM tool_calls tc \
         JOIN turns t ON t.id = tc.turn_id \
         LEFT JOIN threads th ON th.id = tc.thread_id{}{} \
         GROUP BY {group}, tc.tool_name, tc.mcp_server, tc.command_name, tc.harness_tool, \
         tc.success, tc.exit_code, tc.error_kind",
        super::model_names_cte(group_by),
        super::model_join(group_by),
        where_clause(filters),
    );
    let (columns, rows) = read(path, &sql)?;
    let mut groups: BTreeMap<String, (Vec<(String, String)>, FailureGroup)> = BTreeMap::new();
    for row in &rows {
        let calls = number(row, "calls").unwrap_or(0);
        let Some(tool) = text(row, "tool_name") else {
            continue;
        };
        let class = class_of(row);
        let identity = {
            let mut parts = vec![tool];
            for (label, column) in [
                ("server", "mcp_server"),
                ("command", "command_name"),
                ("harness_tool", "harness_tool"),
            ] {
                if let Some(value) = text(row, column) {
                    parts.push(format!("{label}:{value}"));
                }
            }
            parts.join(" ")
        };
        let key = key_of(&columns, row, &FAILURE_VALUES);
        let name = key
            .iter()
            .map(|(column, value)| format!("{column}={value}"))
            .collect::<Vec<_>>()
            .join("\u{1f}");
        let entry = groups
            .entry(name)
            .or_insert_with(|| (key, (0, 0, BTreeMap::new(), BTreeMap::new())));
        entry.1.0 += calls;
        if class != "ok" {
            entry.1.1 += calls;
        }
        *entry.1.2.entry(class).or_insert(0) += calls;
        let tool = entry.1.3.entry(identity).or_insert((0, 0));
        tool.0 += calls;
        if class != "ok" {
            tool.1 += calls;
        }
    }
    let mut answer = Vec::new();
    for (_, (key, (calls, failed, classes, tools))) in groups {
        let mut row = Map::new();
        insert_key(&mut row, &key);
        row.insert("calls".to_owned(), json!(calls));
        row.insert("failed".to_owned(), json!(failed));
        row.insert("classes".to_owned(), json!(classes));
        let mut tools: Vec<Value> = tools
            .iter()
            .map(|(tool, (calls, failed))| json!({"tool": tool, "calls": calls, "failed": failed}))
            .collect();
        tools.sort_by(|left, right| right["calls"].as_i64().cmp(&left["calls"].as_i64()));
        let omitted = tools.len().saturating_sub(TOOLS_PER_GROUP);
        tools.truncate(TOOLS_PER_GROUP);
        row.insert("tools".to_owned(), json!(tools));
        if omitted > 0 {
            row.insert("omitted_tools".to_owned(), json!(omitted));
        }
        answer.push(Value::Object(row));
    }
    Ok(json!({
        "rows": answer,
        "totals": {
            "calls": sum_of(&answer, &["calls"]),
            "failed": sum_of(&answer, &["failed"]),
        },
        "classes": {
            "ok": "the call succeeded",
            "nonzero_exit": "the command ran and exited non-zero, which a caller often expects",
            "timeout": "exit code 124 or 137",
            "rejected": "the user or the command policy refused it",
            "cancelled": "the turn was interrupted while it ran",
            "error": "it failed for another reason",
            "unknown": "no outcome was recorded",
        },
        "note": "each call's own name, MCP server and command sit beside its class, so a failure is attributable; calls a turn did not record are left out",
    }))
}

fn delivery_section(
    path: &Path,
    group_by: GroupBy,
    offset: i32,
    filters: &[String],
) -> Result<Value, String> {
    if matches!(
        group_by,
        GroupBy::Day | GroupBy::DayModel | GroupBy::ModelEffort | GroupBy::Turn
    ) {
        return Ok(json!({
            "rows": [],
            "note": "a pull request has no day or individual turn of its own: group by thread, project, harness or model to read delivery",
        }));
    }
    let _ = offset;
    // A pull request hangs off its thread, not off a turn, so its key is the
    // thread's: `t.` columns have no row to read here.
    let (key, group) = match group_by {
        GroupBy::Harness => ("COALESCE(th.harness, 'unknown') AS harness".to_owned(), "1"),
        GroupBy::Model => ("th.model AS model".to_owned(), "1"),
        GroupBy::Project => (
            "COALESCE(th.project, th.cwd, '') AS project".to_owned(),
            "1",
        ),
        GroupBy::Account => ("COALESCE(t.account, '') AS account".to_owned(), "1"),
        GroupBy::Machine => ("COALESCE(t.machine, '') AS machine".to_owned(), "1"),
        _ => (
            "th.id AS thread, COALESCE(th.project, th.cwd, '') AS project, \
             COALESCE(th.harness, 'unknown') AS harness"
                .to_owned(),
            "1, 2, 3",
        ),
    };
    let sql = format!(
        "SELECT {key}, oc.repo AS repo, oc.pr_number AS pr_number, oc.state AS state \
         FROM thread_outcomes oc \
         LEFT JOIN threads th ON th.id = oc.thread_id \
         LEFT JOIN turns t ON t.id = (SELECT MIN(id) FROM turns WHERE thread_id = oc.thread_id){} \
         GROUP BY {group}, oc.repo, oc.pr_number, oc.state",
        where_clause(filters),
    );
    let (columns, rows) = read(path, &sql)?;
    let mut groups: BTreeMap<String, (Vec<(String, String)>, BTreeMap<(String, String), String>)> =
        BTreeMap::new();
    for row in &rows {
        let pull = (
            text(row, "repo").unwrap_or_default(),
            text(row, "pr_number").unwrap_or_default(),
        );
        let state = text(row, "state").unwrap_or_default();
        let key = key_of(&columns, row, &DELIVERY_VALUES);
        let name = key
            .iter()
            .map(|(column, value)| format!("{column}={value}"))
            .collect::<Vec<_>>()
            .join("\u{1f}");
        groups
            .entry(name)
            .or_insert_with(|| (key, BTreeMap::new()))
            .1
            .insert(pull, state);
    }
    let mut answer = Vec::new();
    for (_, (key, pulls)) in groups {
        let mut row = Map::new();
        insert_key(&mut row, &key);
        row.insert(
            "merged_prs".to_owned(),
            json!(pulls.values().filter(|state| *state == "merged").count()),
        );
        row.insert("pull_requests".to_owned(), json!(pulls.len()));
        row.insert(
            "unmerged_pull_requests".to_owned(),
            json!(pulls.values().filter(|state| *state != "merged").count()),
        );
        answer.push(Value::Object(row));
    }
    let (_, children) = read(
        path,
        "SELECT COUNT(*) AS children FROM threads WHERE parent_id IS NOT NULL AND parent_id <> ''",
    )?;
    let turns = read(
        path,
        &format!(
            "SELECT COUNT(*) AS turns FROM turns t LEFT JOIN threads th ON th.id = t.thread_id{}",
            where_clause(filters)
        ),
    )?
    .1;
    Ok(json!({
        "rows": answer,
        "turns": turns.first().and_then(|row| number(row, "turns")).unwrap_or(0),
        "delegation": {
            "orchestrated_children": children.first().and_then(|row| number(row, "children")).unwrap_or(0),
            "harness_native_subagents": "unknown",
            "reason": "no harness reports how many subagents it started, so a count here would be an estimate",
        },
        "delivery": {
            "merged": "a pull request the record says merged, deduplicated by repository and number, so a thread that names one twice counts once",
            "pushed": "unknown",
            "answered": "the store keeps a turn's answer as text, not as an outcome",
        },
        "note": "a completed turn is not a delivered result: pull_requests counts what the store linked, and a push or an answer is not recorded as delivery",
    }))
}

/// The five normalized counters per group, each with the turns it rested on,
/// beside the raw columns untouched (issue 4855). A harness whose counters
/// mean something else is not summed into the same input total.
fn tokens_section(
    path: &Path,
    group_by: GroupBy,
    offset: i32,
    filters: &[String],
) -> Result<Value, String> {
    let (key, _) = super::key_columns(offset, group_by);
    let key = section_key(key, group_by);
    let sql = format!(
        "{}SELECT {key}, COALESCE(t.harness, 'unknown') AS per_harness, t.input_tokens, \
         t.output_tokens, t.cached_tokens, t.cache_write_tokens, t.reasoning_tokens, \
         t.cost_usd, COALESCE(t.requested_model, t.model) AS requested_model, \
         t.model AS turn_model, substr(t.started_at, 1, 10) AS started_day \
         FROM turns t LEFT JOIN threads th ON th.id = t.thread_id{}{}",
        super::model_names_cte(group_by),
        super::model_join(group_by),
        where_clause(filters),
    );
    let (columns, rows) = read(path, &sql)?;
    let own = super::pricing::load_beside(path);
    let catalog = match &own {
        Some(catalog) => catalog,
        None => super::pricing::shipped(),
    };
    let mut groups: BTreeMap<String, (Vec<(String, String)>, super::usage_norm::Group)> =
        BTreeMap::new();
    for row in &rows {
        let raw = super::usage_norm::RawCounters {
            input: number(row, "input_tokens"),
            output: number(row, "output_tokens"),
            cached_read: number(row, "cached_tokens"),
            cache_write: number(row, "cache_write_tokens"),
            reasoning: number(row, "reasoning_tokens"),
        };
        let key = key_of(&columns, row, &TOKEN_VALUES);
        let name = key
            .iter()
            .map(|(column, value)| format!("{column}={value}"))
            .collect::<Vec<_>>()
            .join("\u{1f}");
        let group = groups
            .entry(name)
            .or_insert_with(|| (key, super::usage_norm::Group::default()));
        let model = text(row, "turn_model").unwrap_or_default();
        let day = text(row, "started_day").unwrap_or_default();
        let counters = super::pricing::Counters {
            uncached_input: super::usage_norm::uncached_input_of(
                text(row, "per_harness").as_deref(),
                &raw,
            ),
            cached_read: raw.cached_read,
            cache_write: raw.cache_write,
            output: raw.output,
        };
        let priced = Some(
            catalog
                .estimate(&model, &day, counters)
                .map_err(|reason| (model.as_str(), reason)),
        );
        group.1.add_turn(
            text(row, "per_harness").as_deref(),
            &raw,
            row.get("cost_usd").and_then(Value::as_f64),
            priced,
        );
    }
    let mut answer = Vec::new();
    let mut total = super::usage_norm::Group::default();
    for (_, (key, group)) in groups {
        let mut row = Map::new();
        insert_key(&mut row, &key);
        if let Value::Object(fields) = group.value() {
            row.extend(fields);
        }
        answer.push(Value::Object(row));
        total.merge(&group);
    }
    let mut summary = Map::new();
    if let Value::Object(fields) = total.value() {
        summary.extend(fields);
    }
    Ok(json!({
        "rows": answer,
        "totals": Value::Object(summary),
        "semantics": super::usage_norm::semantics_table(),
        "pricing": super::pricing::describe(catalog),
        "costs": "three numbers that are never merged: cost_usd is what the harnesses themselves reported, estimated_api_equivalent_usd is a file's rates applied to the normalized counters, and billed_usd is unknown because the store records no charge",
        "note": "raw counters are kept exactly as each harness reported them; the normalized ones subtract what the harness's own input counter already holds, so they can be added up across harnesses. A counter the adapter does not describe is unknown, not zero.",
    }))
}

/// The sections the usage answer adds, as the caller named them.
#[cfg(test)]
pub(crate) fn sections(
    path: &Path,
    since: Option<&str>,
    group_by: GroupBy,
    project: Option<&str>,
    utc_offset_minutes: i32,
    wanted: &[String],
) -> Result<Map<String, Value>, String> {
    sections_for_thread(
        path,
        since,
        group_by,
        project,
        None,
        utc_offset_minutes,
        wanted,
    )
}

pub(crate) fn sections_for_thread(
    path: &Path,
    since: Option<&str>,
    group_by: GroupBy,
    project: Option<&str>,
    thread_id: Option<&str>,
    utc_offset_minutes: i32,
    wanted: &[String],
) -> Result<Map<String, Value>, String> {
    let thread_id = match thread_id {
        Some(id) if id.trim().is_empty() => return Err("thread_id must not be empty".to_owned()),
        Some(id) => Some(id.trim()),
        None => None,
    };
    let offset = crate::usage_days::clamp(utc_offset_minutes);
    let filters = filters(since, project, thread_id, offset);
    let mut chosen: Vec<&str> = Vec::new();
    for name in wanted {
        let name = name.trim();
        let found = SECTIONS
            .iter()
            .find(|section| **section == name)
            .copied()
            .ok_or_else(|| format!("sections must be from {SECTIONS:?}"))?;
        if !chosen.contains(&found) {
            chosen.push(found);
        }
    }
    let mut answer = Map::new();
    for section in chosen {
        let value = match section {
            "timing" => timing_section(path, group_by, offset, &filters)?,
            "failures" => failures_section(path, group_by, offset, &filters)?,
            "tokens" => tokens_section(path, group_by, offset, &filters)?,
            _ if thread_id.is_some() => {
                json!({"rows": [], "note": "delivery is recorded on threads, not individual turns; remove the thread filter to read delivery"})
            }
            _ => delivery_section(path, group_by, offset, &filters)?,
        };
        answer.insert(section.to_owned(), value);
    }
    Ok(answer)
}
