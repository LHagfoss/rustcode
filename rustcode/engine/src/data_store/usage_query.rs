//! Grouped usage queries and their filters.

use super::*;

pub fn usage_in_thread(
    path: &Path,
    since: Option<&str>,
    group_by: GroupBy,
    project: Option<&str>,
    thread_id: Option<&str>,
    utc_offset_minutes: i32,
) -> Result<Value, String> {
    let thread_id = match thread_id {
        Some(id) if id.trim().is_empty() => return Err("thread_id must not be empty".to_owned()),
        Some(id) => Some(id.trim()),
        None => None,
    };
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
    if let Some(thread_id) = thread_id.filter(|id| !id.trim().is_empty()) {
        filters.push(format!("t.thread_id = '{}'", thread_id.replace('\'', "''")));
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
        "thread_id": thread_id,
        "rows": result.rows,
        "totals": totals,
        "truncated": result.truncated,
        "note": "tokens are what each harness reported; cost_usd is the USD a harness reported, never a price RustCode computed; best_cost_usd fills the gaps and is the sum of its reported, rebuilt, estimated and rough parts",
    }))
}
