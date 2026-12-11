use std::path::PathBuf;

use crate::data_store::{
    DATA_FILE, GroupBy, SessionUsage, TokenTotals, TurnRow, advance, open, usage_at, write_turn,
};
use serde_json::Value;

struct Ledger {
    _dir: tempfile::TempDir,
    path: PathBuf,
}

impl Ledger {
    fn of(turns: &[TurnRow]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DATA_FILE);
        let connection = open(&path).unwrap();
        for turn in turns {
            write_turn(&connection, turn).unwrap();
        }
        Self { _dir: dir, path }
    }

    fn totals(&self) -> Value {
        usage_at(&self.path, None, GroupBy::Harness, None).unwrap()["totals"].clone()
    }
}

fn turn(started_at: &str, harness: &str, model: &str) -> TurnRow {
    TurnRow {
        thread_id: "t".to_owned(),
        started_at: started_at.to_owned(),
        harness: Some(harness.to_owned()),
        model: Some(model.to_owned()),
        status: "completed".to_owned(),
        ..Default::default()
    }
}

fn near(value: &Value, expected: f64) {
    let found = value.as_f64().unwrap_or(f64::NAN);
    assert!((found - expected).abs() < 1e-9, "{value} is not {expected}");
}

#[test]
fn a_cost_meter_that_restarted_alone_still_counts_the_turn() {
    let usage = |output: i64, cost: f64| SessionUsage {
        tokens: TokenTotals {
            output: Some(output),
            ..Default::default()
        },
        cost_usd: Some(cost),
        at: None,
    };
    let (spent, cursor) = advance(&usage(900, 0.75), Some(&usage(400, 12.0)));
    assert_eq!(spent.tokens.output, Some(500));
    assert_eq!(spent.cost_usd, Some(0.75));
    assert_eq!(cursor.cost_usd, Some(0.75));
}

#[test]
fn a_turn_without_a_cost_is_priced_from_its_tokens() {
    let ledger = Ledger::of(&[TurnRow {
        input_tokens: Some(1_000_000),
        cached_tokens: Some(400_000),
        output_tokens: Some(100_000),
        ..turn("2026-11-20T10:00:00Z", "codex", "gpt-6.2-sol")
    }]);
    let totals = ledger.totals();
    assert!(totals["cost_usd"].is_null(), "{totals}");
    near(&totals["estimated_cost_usd"], 2.24);
    near(&totals["best_cost_usd"], 2.24);
    assert_eq!(totals["uncached_input_tokens"], 600_000);
    assert_eq!(totals["turns_without_best_cost"], 0);
}

#[test]
fn running_session_totals_become_what_each_turn_added() {
    let cost = |started_at: &str, usd: f64| TurnRow {
        cost_usd: Some(usd),
        ..turn(started_at, "claude-code", "opus")
    };
    let ledger = Ledger::of(&[
        cost("2026-11-05T10:00:00Z", 10.0),
        cost("2026-11-05T11:00:00Z", 15.0),
        cost("2026-11-05T12:00:00Z", 2.0),
        cost("2026-11-20T10:00:00Z", 4.0),
    ]);
    open(&ledger.path)
        .unwrap()
        .execute("UPDATE turns SET rustcode_version = NULL", [])
        .unwrap();
    let totals = ledger.totals();
    near(&totals["cost_usd"], 31.0);
    near(&totals["reported_cost_usd"], 16.0);
    near(&totals["rebuilt_cost_usd"], 5.0);
    near(&totals["best_cost_usd"], 21.0);
}

#[test]
fn a_claude_answer_recorded_as_free_is_estimated_and_so_is_the_one_after() {
    let answered = |started_at: &str, usd: f64| TurnRow {
        input_tokens: Some(0),
        output_tokens: Some(1_000_000),
        cost_usd: Some(usd),
        ..turn(started_at, "claude-code", "opus")
    };
    let ledger = Ledger::of(&[
        answered("2026-11-20T10:00:00Z", 1.0),
        answered("2026-11-20T11:00:00Z", 0.0),
        answered("2026-11-20T12:00:00Z", 0.5),
        answered("2026-11-20T13:00:00Z", 3.0),
    ]);
    let totals = ledger.totals();
    near(&totals["reported_cost_usd"], 4.0);
    near(&totals["estimated_cost_usd"], 40.0);
    near(&totals["best_cost_usd"], 44.0);
}

#[test]
fn a_turn_with_no_tokens_costs_what_similar_turns_do() {
    let minutes = |hour: u32, minutes: i64, cost_usd: Option<f64>| TurnRow {
        duration_ms: Some(minutes * 60_000),
        cost_usd,
        ..turn(
            &format!("2026-11-20T{hour:02}:00:00Z"),
            "pi",
            "some-new-model",
        )
    };
    let mut turns: Vec<TurnRow> = (0..5).map(|hour| minutes(hour, 2, Some(1.0))).collect();
    turns.push(minutes(6, 1, None));
    turns.push(minutes(7, 60, None));
    turns.push(TurnRow {
        status: "failed".to_owned(),
        ..minutes(8, 1, None)
    });
    let totals = Ledger::of(&turns).totals();
    near(&totals["reported_cost_usd"], 5.0);
    near(&totals["rough_cost_usd"], 1.5);
    assert_eq!(totals["turns_without_best_cost"], 0);
}

#[test]
fn nothing_to_learn_from_stays_unknown() {
    let ledger = Ledger::of(&[turn("2026-11-20T10:00:00Z", "codex", "some-new-model")]);
    let usage = usage_at(&ledger.path, None, GroupBy::Harness, None).unwrap();
    let row = &usage["rows"][0];
    assert!(row.get("best_cost_usd").is_none(), "{row}");
    assert_eq!(row["turns_without_best_cost"], 1);
    assert!(row.get("turn_ids").is_none(), "{row}");
}

#[test]
fn a_harness_that_does_not_say_what_its_input_holds_is_rough() {
    let ledger = Ledger::of(&[TurnRow {
        input_tokens: Some(1_000_000),
        cached_tokens: Some(500_000),
        output_tokens: Some(0),
        ..turn("2026-11-20T10:00:00Z", "gemini-cli", "gemini-4-neon")
    }]);
    let totals = ledger.totals();
    near(&totals["rough_cost_usd"], 1.575);
    assert_eq!(totals["uncached_input_tokens"], 500_000);
}
