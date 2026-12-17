use std::path::Path;

use rusqlite::{OptionalExtension, params};
use serde_json::Value;

pub(crate) fn record(plans: &[Value]) {
    if !plans.iter().any(|plan| {
        plan.get("status").and_then(Value::as_str) == Some("ok")
            && plan
                .get("windows")
                .and_then(Value::as_array)
                .is_some_and(|windows| !windows.is_empty())
    }) {
        return;
    }
    let Some(path) = super::data_path() else {
        return;
    };
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    if let Err(error) = record_at(&path, plans, &now) {
        crate::dbg_log!("data store: quota observations not recorded: {error}");
    }
}

fn record_at(path: &Path, plans: &[Value], recorded_at: &str) -> Result<(), String> {
    let connection = super::open(path)?;
    let transaction = connection
        .unchecked_transaction()
        .map_err(|error| error.to_string())?;
    for plan in plans {
        if plan.get("status").and_then(Value::as_str) != Some("ok") {
            continue;
        }
        let Some(harness) = plan
            .get("harness")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let account = plan.get("account").and_then(Value::as_str).unwrap_or("");
        let plan_name = plan.get("plan").and_then(Value::as_str);
        let as_of = plan.get("asOf").and_then(Value::as_i64);
        let Some(windows) = plan.get("windows").and_then(Value::as_array) else {
            continue;
        };
        for window in windows {
            let Some(label) = window
                .get("label")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let Some(used) = window
                .get("usedPercent")
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite() && (0.0..=100.0).contains(v))
            else {
                continue;
            };
            let minutes = window.get("windowMinutes").and_then(Value::as_i64);
            if windows
                .iter()
                .filter(|candidate| {
                    candidate.get("label").and_then(Value::as_str) == Some(label)
                        && candidate.get("windowMinutes").and_then(Value::as_i64) == minutes
                })
                .count()
                != 1
            {
                continue;
            }
            let resets = window.get("resetsAt").and_then(Value::as_i64);
            let previous: Option<(Option<String>, f64, Option<i64>, Option<i64>, Option<i64>)> = transaction.query_row(
                "SELECT plan, used_percent, window_minutes, resets_at, source_as_of FROM quota_observations WHERE harness = ?1 AND account = ?2 AND window_label = ?3 AND window_minutes IS ?4 ORDER BY id DESC LIMIT 1",
                params![harness, account, label, minutes],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
            ).optional().map_err(|error| error.to_string())?;
            if previous.as_ref().is_some_and(|(p, u, m, r, a)| {
                p.as_deref() == plan_name
                    && *u == used
                    && *m == minutes
                    && *r == resets
                    && *a == as_of
            }) {
                continue;
            }
            transaction.execute(
                "INSERT INTO quota_observations (recorded_at, source_as_of, harness, account, plan, window_label, used_percent, window_minutes, resets_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![recorded_at, as_of, harness, account, plan_name, label, used, minutes, resets],
            ).map_err(|error| error.to_string())?;
        }
    }
    transaction.commit().map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn intervals_count_threads_without_allocating_quota_or_crossing_resets() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(super::super::DATA_FILE);
        let db = super::super::open(&path).unwrap();
        db.execute_batch(
            "INSERT INTO quota_observations
             (recorded_at, harness, account, window_label, used_percent, resets_at, source_as_of)
             VALUES ('1970-01-01T00:00:00Z','codex','a','Weekly',10,100,NULL),
                    ('1970-01-01T00:00:01Z','codex','b','Weekly',90,100,NULL),
                    ('1970-01-01T00:00:15Z','codex','a','Weekly',15,100,10),
                    ('1970-01-01T00:00:16Z','codex','a','Weekly',16,100,10),
                    ('1970-01-01T00:02:00Z','codex','a','Weekly',20,200,NULL),
                    ('1970-01-01T00:02:01Z','codex','a','Weekly',18,100,30);
             INSERT INTO turns (thread_id, started_at, harness, account, status)
             VALUES ('one','1970-01-01T00:00:00Z','codex','a','ok'),
                    ('one','1970-01-01T00:00:01Z','codex','a','ok'),
                    ('two','1970-01-01T00:00:02Z','codex','a','ok'),
                    ('other','1970-01-01T00:00:03Z','codex','b','ok'),
                    ('next','1970-01-01T00:00:10Z','codex','a','ok');",
        )
        .unwrap();
        let rows = db.prepare(
            "SELECT id, increase_points, threads_starting_turns FROM quota_intervals ORDER BY id",
        ).unwrap().query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<f64>>(1)?, r.get::<_, i64>(2)?)))
            .unwrap().collect::<Result<Vec<_>, _>>().unwrap();
        assert_eq!(
            rows,
            vec![(3, Some(5.0), 2), (5, None, 0), (6, Some(2.0), 1)]
        );
    }

    #[test]
    fn observations_keep_accounts_and_source_time_without_repeating_cached_values() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(super::super::DATA_FILE);
        let plan = |account: &str, used: f64| {
            json!({
                "harness": "codex", "account": account, "status": "ok", "asOf": 123,
                "windows": [{"label": "Weekly", "usedPercent": used, "resetsAt": 456}]
            })
        };
        record_at(&path, &[plan("a", 10.0), plan("b", 10.0)], "first").unwrap();
        record_at(
            &path,
            &[
                plan("a", 10.0),
                plan("b", 20.0),
                json!({"harness":"codex", "status":"unavailable"}),
            ],
            "second",
        )
        .unwrap();
        let db = super::super::open(&path).unwrap();
        let rows: Vec<(String, f64, i64, String)> = db.prepare("SELECT account, used_percent, source_as_of, recorded_at FROM quota_observations ORDER BY id").unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap().map(Result::unwrap).collect();
        assert_eq!(
            rows,
            vec![
                ("a".into(), 10.0, 123, "first".into()),
                ("b".into(), 10.0, 123, "first".into()),
                ("b".into(), 20.0, 123, "second".into())
            ]
        );
    }

    #[test]
    fn skips_ambiguous_windows_and_keeps_zero_with_unknown_source_time() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(super::super::DATA_FILE);
        let value = json!({"harness":"codex", "status":"ok", "windows": [
            {"label":"Weekly", "windowMinutes":10080, "usedPercent":0},
            {"label":"Usage", "usedPercent":10},
            {"label":"Usage", "usedPercent":20}
        ]});
        record_at(&path, &[value], "first").unwrap();
        let db = super::super::open(&path).unwrap();
        let row: (i64, f64, Option<i64>) = db
            .query_row(
                "SELECT COUNT(*), used_percent, source_as_of FROM quota_observations",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(row, (1, 0.0, None));
    }

    #[test]
    fn migration_keeps_existing_turns() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(super::super::DATA_FILE);
        let db = super::super::open(&path).unwrap();
        db.execute_batch("INSERT INTO turns (thread_id, started_at, status) VALUES ('existing', '2026-01-01', 'completed'); DROP TABLE quota_observations; DELETE FROM schema_migrations WHERE id = 21;").unwrap();
        drop(db);
        let db = super::super::open(&path).unwrap();
        let turns: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM turns WHERE thread_id = 'existing'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let observations: i64 = db
            .query_row("SELECT COUNT(*) FROM quota_observations", [], |r| r.get(0))
            .unwrap();
        assert_eq!((turns, observations), (1, 0));
    }
}
