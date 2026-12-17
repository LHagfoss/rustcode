use super::{data_path, open};
use rusqlite::Connection;

pub fn set(thread: &str, tag: &str, present: bool) -> Result<bool, String> {
    let path = data_path().ok_or_else(|| "no config directory".to_owned())?;
    let db = open(&path)?;
    set_in(&db, thread, tag, present)
}

fn set_in(db: &Connection, thread: &str, tag: &str, present: bool) -> Result<bool, String> {
    let tag = tag.trim();
    if tag.is_empty() || tag.chars().count() > 64 || tag.chars().any(char::is_control) {
        return Err("Use a task tag of 1 to 64 characters without control characters".into());
    }
    if present
        && !db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM threads WHERE id = ?1)",
                [thread],
                |r| r.get::<_, bool>(0),
            )
            .map_err(|e| e.to_string())?
    {
        return Err("Thread not found in this computer's data store".into());
    }
    let sql = if present {
        "INSERT INTO task_tags(thread_id, tag) VALUES (?1, ?2) ON CONFLICT DO NOTHING"
    } else {
        "DELETE FROM task_tags WHERE thread_id = ?1 AND tag = ?2"
    };
    db.execute(sql, [thread, tag])
        .map(|n| n > 0)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tags_are_reversible_and_never_multiply_delivery_rows() {
        let dir = tempfile::tempdir().unwrap();
        let db = open(&dir.path().join("data.sqlite")).unwrap();
        db.execute_batch(
            "INSERT INTO threads(id) VALUES ('a'),('b');
            INSERT INTO turns(thread_id,started_at,status,cost_usd)
            VALUES ('a','2026-01-01','completed',2),('b','2026-01-01','completed',3);",
        )
        .unwrap();
        assert!(set_in(&db, "missing", "speed", true).is_err());
        for bad in [" ", "a\nb", &"x".repeat(65)] {
            assert!(set_in(&db, "a", bad, true).is_err());
        }
        assert!(set_in(&db, "a", " speed ", true).unwrap());
        assert!(!set_in(&db, "a", "speed", true).unwrap());
        assert!(set_in(&db, "a", "dev's run", true).unwrap());
        assert!(set_in(&db, "b", "speed", true).unwrap());
        let total = || {
            db.query_row(
                "SELECT SUM(reported_cost_usd) FROM thread_delivery WHERE thread_id IN
             (SELECT thread_id FROM task_tags WHERE tag IN ('speed','dev''s run'))",
                [],
                |r| r.get::<_, f64>(0),
            )
            .unwrap()
        };
        assert_eq!(total(), 5.0);
        assert!(set_in(&db, "b", "speed", false).unwrap());
        assert!(!set_in(&db, "b", "speed", false).unwrap());
        assert_eq!(total(), 2.0);
    }
}
