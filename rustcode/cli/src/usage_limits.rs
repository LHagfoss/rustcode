//! `rc usage --limits`: print live subscription rate-limit windows per harness
//! and named account.

use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

/// Fetch and print live subscription plan limits from this machine's signed-in
/// harnesses (`Claude Code`, `Codex`, `Antigravity`).
pub(crate) async fn run_limits_command(json: bool) -> Result<(), String> {
    let payload = rustcode::manage::usage::plan_limits(false).await;
    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(&payload).map_err(|error| error.to_string())?
        );
        return Ok(());
    }
    let plans = payload
        .get("plans")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    if plans.is_empty() {
        println!("No signed-in subscription plans reported.");
        return Ok(());
    }
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_secs() as i64);
    let rows = format_plan_rows(plans, now_secs);
    println!("RustCode usage · live subscription plan limits\n");
    crate::run::print_rows(
        &["provider", "plan", "status", "window", "used", "resets"],
        &rows,
    );
    Ok(())
}

fn format_plan_rows(plans: &[Value], now_secs: i64) -> Vec<Vec<String>> {
    let dash = "—";
    let mut rows = Vec::new();
    for plan in plans {
        let name = plan
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .or_else(|| plan.get("id").and_then(Value::as_str))
            .unwrap_or("unknown");
        let tier = plan
            .get("plan")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(dash);
        let status = format_status(plan);
        let windows = plan
            .get("windows")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        if windows.is_empty() {
            rows.push(vec![
                name.to_owned(),
                tier.to_owned(),
                status,
                dash.to_owned(),
                dash.to_owned(),
                dash.to_owned(),
            ]);
            continue;
        }
        for (index, window) in windows.iter().enumerate() {
            let label = window
                .get("label")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(dash);
            let used = window
                .get("usedPercent")
                .and_then(Value::as_f64)
                .map(|pct| format!("{:.0}%", pct.clamp(0.0, 100.0)))
                .unwrap_or_else(|| dash.to_owned());
            let resets = format_reset(window.get("resetsAt"), now_secs);
            rows.push(vec![
                if index == 0 {
                    name.to_owned()
                } else {
                    String::new()
                },
                if index == 0 {
                    tier.to_owned()
                } else {
                    String::new()
                },
                if index == 0 {
                    status.clone()
                } else {
                    String::new()
                },
                label.to_owned(),
                used,
                resets,
            ]);
        }
    }
    rows
}

fn format_status(plan: &Value) -> String {
    let status = plan
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let detail = plan
        .get("reason")
        .and_then(Value::as_str)
        .or_else(|| plan.get("error").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match (status, detail) {
        ("ok", _) => "ok".to_owned(),
        (status, Some(detail)) => format!("{status} ({detail})"),
        (status, None) => status.to_owned(),
    }
}

fn format_reset(resets_at: Option<&Value>, now_secs: i64) -> String {
    match resets_at {
        Some(Value::Number(number)) => match number.as_i64() {
            Some(epoch) if epoch <= now_secs => "now".to_owned(),
            Some(epoch) => format_duration_secs(epoch - now_secs),
            None => "—".to_owned(),
        },
        Some(Value::String(text)) if !text.trim().is_empty() => text.trim().to_owned(),
        _ => "—".to_owned(),
    }
}

fn format_duration_secs(secs: i64) -> String {
    let mins = (secs + 30) / 60;
    if mins < 1 {
        return "<1m".to_owned();
    }
    let days = mins / (24 * 60);
    let hours = (mins % (24 * 60)) / 60;
    let rem_mins = mins % 60;
    if days > 0 {
        format!("in {days}d {hours}h")
    } else if hours > 0 {
        format!("in {hours}h {rem_mins}m")
    } else {
        format!("in {rem_mins}m")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn formats_plan_windows_and_non_ok_statuses() {
        let now = 1_700_000_000_i64;
        let plans = vec![
            json!({
                "id": "claude",
                "name": "Claude · Personal",
                "plan": "Max",
                "status": "ok",
                "windows": [
                    { "label": "5-hour", "usedPercent": 42.4, "resetsAt": now + 7_500 },
                    { "label": "7-day", "usedPercent": 88.6, "resetsAt": now + 2 * 86_400 + 3 * 3_600 }
                ]
            }),
            json!({
                "id": "codex",
                "name": "ChatGPT",
                "status": "unavailable",
                "reason": "expired",
                "windows": []
            }),
        ];
        let rows = format_plan_rows(&plans, now);
        assert_eq!(rows.len(), 3);
        assert_eq!(
            rows[0],
            vec![
                "Claude · Personal",
                "Max",
                "ok",
                "5-hour",
                "42%",
                "in 2h 5m"
            ]
        );
        assert_eq!(rows[1], vec!["", "", "", "7-day", "89%", "in 2d 3h"]);
        assert_eq!(
            rows[2],
            vec!["ChatGPT", "—", "unavailable (expired)", "—", "—", "—"]
        );
    }

    #[test]
    fn formats_past_and_string_reset_values() {
        assert_eq!(format_reset(Some(&json!(100)), 200), "now");
        assert_eq!(format_reset(Some(&json!(210)), 200), "<1m");
        assert_eq!(format_reset(Some(&json!("3:00pm")), 200), "3:00pm");
        assert_eq!(format_reset(None, 200), "—");
    }
}
