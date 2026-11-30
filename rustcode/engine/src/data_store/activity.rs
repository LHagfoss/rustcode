use super::*;

/// How many items one `read_activity` page holds by default, and at most.
pub const DEFAULT_ACTIVITY_ITEMS: usize = 50;
pub const MAX_ACTIVITY_ITEMS: usize = 200;

/// The three sources an activity page merges, in cursor tie-break order.
const ACTIVITY_SOURCES: [&str; 3] = ["event", "provider_request", "rpc_message"];

/// One page of a thread's recorded activity: its allowlisted operational
/// events, built-in provider attempts and harness protocol messages, merged
/// in time order. Payload columns are never selected: these are summaries.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize)]
pub struct ActivityPage {
    pub items: Vec<Value>,
    /// The opaque cursor token of the last item; pass it back as `after`. At
    /// most one `|`-free `at`, a source name and a row id, so it stays short.
    pub next: Option<String>,
    pub has_more: bool,
}

/// One thread's activity, oldest first, from the store the app reads.
pub fn activity(
    thread_id: &str,
    after: Option<&str>,
    limit: usize,
) -> Result<ActivityPage, String> {
    activity_ordered(thread_id, after, limit, false)
}

pub fn activity_ordered(
    thread_id: &str,
    after: Option<&str>,
    limit: usize,
    newest: bool,
) -> Result<ActivityPage, String> {
    let path = data_path().ok_or_else(|| "no config directory".to_owned())?;
    activity_at_ordered(&path, thread_id, after, limit, newest)
}

/// [`activity`] against one store file (tests). A store that does not exist
/// yet is an empty page, not an error: a new thread has done nothing.
pub fn activity_at(
    path: &Path,
    thread_id: &str,
    after: Option<&str>,
    limit: usize,
) -> Result<ActivityPage, String> {
    activity_at_ordered(path, thread_id, after, limit, false)
}

pub fn activity_at_ordered(
    path: &Path,
    thread_id: &str,
    after: Option<&str>,
    limit: usize,
    newest: bool,
) -> Result<ActivityPage, String> {
    let thread_id = thread_id.trim();
    if thread_id.is_empty() {
        return Err("session_id is required".to_owned());
    }
    let (after_at, after_source, after_row) = activity_cursor(after)?;
    let limit = limit.clamp(1, MAX_ACTIVITY_ITEMS);
    if !path.is_file() {
        return Ok(ActivityPage::default());
    }
    let connection = open_readonly(path)?;
    let newest_sql = newest.then(|| {
        queries::ACTIVITY_SQL
            .replace(
                "(at, source, row_id) > (?2, ?3, ?4)",
                "(?2 = '' OR (at, source, row_id) < (?2, ?3, ?4))",
            )
            .replace(
                "ORDER BY at, source, row_id",
                "ORDER BY at DESC, source DESC, row_id DESC",
            )
    });
    let mut statement = connection
        .prepare(newest_sql.as_deref().unwrap_or(queries::ACTIVITY_SQL))
        .map_err(|error| error.to_string())?;
    // One more than the page, so `has_more` needs no second count.
    let mut rows = statement
        .query(params![
            thread_id,
            after_at,
            after_source,
            after_row,
            (limit + 1) as i64
        ])
        .map_err(query_error)?;
    let mut page: Vec<(Value, String)> = Vec::with_capacity(limit + 1);
    while let Some(row) = rows.next().map_err(query_error)? {
        let at: String = row.get("at").map_err(query_error)?;
        let source: String = row.get("source").map_err(query_error)?;
        let row_id: i64 = row.get("row_id").map_err(query_error)?;
        let item = activity_item(row, &source, &at).map_err(query_error)?;
        page.push((item, format!("{at}|{source}|{row_id}")));
    }
    let has_more = page.len() > limit;
    page.truncate(limit);
    let next = page.last().map(|(_, cursor)| cursor.clone());
    Ok(ActivityPage {
        items: page.into_iter().map(|(item, _)| item).collect(),
        next,
        has_more,
    })
}

/// The named account of `harness` the user's turns ran on most recently: what
/// a scheduled job with no account of its own runs on (issue: every run of a
/// job saved before it had an account started on the signed-out default login).
pub fn last_account(harness: &str) -> Option<String> {
    last_account_at(&data_path()?, harness).ok().flatten()
}

pub(crate) fn last_account_at(path: &Path, harness: &str) -> Result<Option<String>, String> {
    if !path.is_file() {
        return Ok(None);
    }
    let connection = open_readonly(path)?;
    use rusqlite::OptionalExtension;
    connection
        .query_row(queries::LAST_ACCOUNT_SQL, [harness], |row| {
            row.get::<_, String>(0)
        })
        .optional()
        .map_err(query_error)
}

pub fn last_provider_error(thread_id: &str) -> Result<Option<Value>, String> {
    let path = data_path().ok_or_else(|| "no config directory".to_owned())?;
    last_provider_error_at(&path, thread_id)
}

pub(super) fn last_provider_error_at(
    path: &Path,
    thread_id: &str,
) -> Result<Option<Value>, String> {
    if !path.is_file() {
        return Ok(None);
    }
    let connection = open_readonly(path)?;
    use rusqlite::OptionalExtension;
    connection.query_row(
        queries::LAST_PROVIDER_ERROR_SQL,
        [thread_id],
        |row| Ok(json!({"at": row.get::<_, String>(0)?, "provider": row.get::<_, Option<String>>(1)?, "model": row.get::<_, Option<String>>(2)?, "status_code": row.get::<_, Option<i64>>(3)?, "error_kind": row.get::<_, Option<String>>(4)?, "attempt": row.get::<_, Option<i64>>(5)?})),
    ).optional().map_err(query_error)
}

/// The cursor a page starts after: the `(at, source, row id)` of its last item,
/// or the beginning of the thread when `after` is absent.
fn activity_cursor(after: Option<&str>) -> Result<(String, String, i64), String> {
    let Some(after) = after.map(str::trim).filter(|after| !after.is_empty()) else {
        return Ok((String::new(), String::new(), 0));
    };
    let parts: Vec<&str> = after.split('|').collect();
    let invalid = || "after is not the next token an earlier read_activity returned".to_owned();
    let [at, source, row] = parts.as_slice() else {
        return Err(invalid());
    };
    if !ACTIVITY_SOURCES.contains(source) {
        return Err(invalid());
    }
    let row = row.parse::<i64>().map_err(|_| invalid())?;
    Ok((at.to_string(), source.to_string(), row))
}

/// One merged row as the item `read_activity` returns. `fields_json` was already
/// redacted and bounded when it was written; it is re-parsed so the answer is
/// JSON, never a string a reader has to decode.
fn activity_item(row: &rusqlite::Row<'_>, source: &str, at: &str) -> rusqlite::Result<Value> {
    let mut item = serde_json::Map::new();
    item.insert("source".to_owned(), json!(source));
    item.insert("at".to_owned(), json!(at));
    let text = |name: &str| row.get::<_, Option<String>>(name);
    let number = |name: &str| row.get::<_, Option<i64>>(name);
    match source {
        "event" => {
            item.insert(
                "type".to_owned(),
                json!(text("event_type")?.unwrap_or_default()),
            );
            if let Some(fields) = text("fields_json")? {
                let fields = serde_json::from_str::<Value>(&fields).unwrap_or(json!(fields));
                item.insert("fields".to_owned(), fields);
            }
        }
        "provider_request" => {
            insert_text(&mut item, "provider", text("provider")?);
            insert_text(&mut item, "model", text("model")?);
            insert_text(&mut item, "error_kind", text("error_kind")?);
            insert_number(&mut item, "status_code", number("status_code")?);
            insert_number(&mut item, "latency_ms", number("latency_ms")?);
            insert_number(&mut item, "input_tokens", number("input_tokens")?);
            insert_number(&mut item, "output_tokens", number("output_tokens")?);
            insert_number(&mut item, "cached_tokens", number("cached_tokens")?);
            insert_number(&mut item, "attempt", number("attempt")?);
        }
        "rpc_message" => {
            insert_text(&mut item, "direction", text("direction")?);
            insert_text(&mut item, "kind", text("message_kind")?);
            insert_text(&mut item, "method", text("method")?);
            insert_number(&mut item, "latency_ms", number("latency_ms")?);
            insert_number(&mut item, "byte_size", number("byte_size")?);
        }
        _ => {}
    }
    Ok(Value::Object(item))
}

fn insert_text(item: &mut serde_json::Map<String, Value>, key: &str, value: Option<String>) {
    if let Some(value) = value {
        item.insert(key.to_owned(), json!(value));
    }
}

fn insert_number(item: &mut serde_json::Map<String, Value>, key: &str, value: Option<i64>) {
    if let Some(value) = value {
        item.insert(key.to_owned(), json!(value));
    }
}
