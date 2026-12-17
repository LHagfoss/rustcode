use super::{Connection, SessionUsage, TurnRow, advance, write_turn_in};

pub(super) fn turn_exists(connection: &Connection, thread: &str, at: &str) -> Result<bool, String> {
    connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM turns WHERE thread_id=?1 AND started_at=?2)",
            [thread, at],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())
}

pub(super) fn separate(
    connection: &Connection,
    turn: &TurnRow,
    base: &SessionUsage,
    before: &SessionUsage,
    spent: &mut SessionUsage,
) -> Result<(), String> {
    let Some(at) = before.at.as_deref() else {
        return Ok(());
    };
    if super::all_reported_dropped(before, base) {
        return Ok(());
    }
    let gap = advance(before, Some(base)).0.tokens;
    let mut remaining = spent.tokens;
    let mut changed = false;
    for (total, extra) in [
        (&mut remaining.input, gap.input),
        (&mut remaining.output, gap.output),
        (&mut remaining.cached, gap.cached),
        (&mut remaining.cache_write, gap.cache_write),
    ] {
        if let Some(extra) = extra.filter(|v| *v > 0) {
            let Some(value) = total.as_mut().filter(|v| **v >= extra) else {
                return Ok(());
            };
            *value -= extra;
            changed = true;
        }
    }
    if !changed || turn_exists(connection, &turn.thread_id, at)? {
        return Ok(());
    }
    write_turn_in(
        connection,
        &TurnRow {
            thread_id: turn.thread_id.clone(),
            started_at: at.to_owned(),
            finished_at: Some(at.to_owned()),
            harness: turn.harness.clone(),
            account: turn.account.clone(),
            status: "background".into(),
            input_tokens: gap.input,
            output_tokens: gap.output,
            cached_tokens: gap.cached,
            cache_write_tokens: gap.cache_write,
            ..Default::default()
        },
    )?;
    spent.tokens = remaining;
    spent.cost_usd = None;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::*;
    #[test]
    fn claude_wake_is_separate_from_the_next_prompt() {
        let dir = tempfile::tempdir().unwrap();
        let db = open(&dir.path().join(DATA_FILE)).unwrap();
        let turn = |second: u8| TurnRow {
            thread_id: "01a10000-0000-0000-0000-00000000000f".into(),
            started_at: format!("2026-12-17T10:22:{second:02}.000Z"),
            harness: Some("claude-code".into()),
            status: "completed".into(),
            ..Default::default()
        };
        let log = dir.path().join("session.jsonl");
        let line = |second, output| {
            serde_json::json!({
            "type":"assistant", "timestamp": turn(second).started_at,
            "message":{"id":second.to_string(),"usage":{"output_tokens":output,"cache_read_input_tokens":70}}
        }).to_string()
        };
        std::fs::write(
            &log,
            [line(1, 10), line(2, 98581), line(2, 98581), line(4, 883)].join("\n"),
        )
        .unwrap();
        let first = SessionUsage {
            tokens: TokenTotals {
                output: Some(10),
                cached: Some(70),
                ..Default::default()
            },
            ..Default::default()
        };
        write_cumulative_turn(&db, &turn(0), first, Some("a")).unwrap();
        let (total, before) = crate::harness_usage::claude_usage_at_prompt(
            &[log],
            Some(turn(3).started_at.parse().unwrap()),
        );
        write_with_background(&db, &turn(3), total.clone(), Some("a"), before).unwrap();
        write_cumulative_turn(&db, &turn(5), total, Some("a")).unwrap();
        let mut stmt = db
            .prepare("SELECT status,output_tokens,cached_tokens FROM turns ORDER BY started_at")
            .unwrap();
        let rows: Vec<(String, i64, i64)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            rows,
            [
                ("completed".into(), 10, 70),
                ("background".into(), 98581, 70),
                ("completed".into(), 883, 70),
                ("completed".into(), 0, 0)
            ]
        );
    }
}
