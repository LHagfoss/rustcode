//! `rc usage --limits`: print live subscription rate-limit windows per harness
//! and named account.

use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

const EARLIEST_PACE_SHARE: f64 = 0.1;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PlanPace {
    RunsOut {
        at: i64,
        early_secs: i64,
        even_left_percent: i64,
        projected_used_percent: i64,
    },
    AtReset {
        projected_used_percent: i64,
        even_left_percent: i64,
    },
}

/// Fetch and print live subscription plan limits from this machine's signed-in
/// harnesses (`Claude Code`, `Codex`, `Antigravity`), with pace forecasts.
pub(crate) async fn run_limits_command(json: bool) -> Result<(), String> {
    let mut payload = rustcode::manage::usage::plan_limits(false).await;
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_secs() as i64);
    attach_forecasts(&mut payload, now_secs);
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
    let rows = format_plan_rows(plans, now_secs);
    println!("RustCode usage · live subscription plan limits\n");
    crate::run::print_rows(
        &[
            "provider", "plan", "status", "window", "used", "resets", "forecast",
        ],
        &rows,
    );
    Ok(())
}

/// Add a `forecast` object to each rate-limit window whose elapsed share and
/// usage are enough to project pace through reset.
pub(crate) fn attach_forecasts(payload: &mut Value, now_secs: i64) {
    let Some(plans) = payload.get_mut("plans").and_then(Value::as_array_mut) else {
        return;
    };
    for plan in plans {
        let Some(windows) = plan.get_mut("windows").and_then(Value::as_array_mut) else {
            continue;
        };
        for window in windows {
            let Some(pace) = window_pace(window, now_secs) else {
                continue;
            };
            let forecast = forecast_json(&pace, now_secs);
            if let Some(object) = window.as_object_mut() {
                object.insert("forecast".to_owned(), forecast);
            }
        }
    }
}

/// Project where a rate-limit window is heading if it keeps filling at its
/// current rate, matching the Usage tab's `planPace` calculation.
pub(crate) fn window_pace(window: &Value, now_secs: i64) -> Option<PlanPace> {
    let minutes = window.get("windowMinutes").and_then(Value::as_u64)?;
    let resets_at = window.get("resetsAt").and_then(Value::as_i64)?;
    let used_percent = window.get("usedPercent").and_then(Value::as_f64)?;
    if minutes == 0 || resets_at <= 0 {
        return None;
    }
    let length_secs = i64::try_from(minutes.checked_mul(60)?).ok()?;
    let length = length_secs as f64;
    let elapsed = (now_secs - (resets_at - length_secs)) as f64;
    if elapsed < length * EARLIEST_PACE_SHARE || elapsed >= length {
        return None;
    }
    let used = used_percent.clamp(0.0, 100.0);
    if !(1.0..100.0).contains(&used) {
        return None;
    }
    let even_left_percent = (100.0 - (elapsed / length) * 100.0).round() as i64;
    let projected = (used * length) / elapsed;
    let projected_used_percent = projected.round() as i64;
    if projected < 100.0 {
        return Some(PlanPace::AtReset {
            projected_used_percent,
            even_left_percent,
        });
    }
    let remaining_secs = ((100.0 - used) / used) * elapsed;
    let at = now_secs + remaining_secs.round() as i64;
    let early_secs = (resets_at - at).max(0);
    Some(PlanPace::RunsOut {
        at,
        early_secs,
        even_left_percent,
        projected_used_percent,
    })
}

fn forecast_json(pace: &PlanPace, now_secs: i64) -> Value {
    match pace {
        PlanPace::RunsOut {
            at,
            early_secs,
            even_left_percent,
            projected_used_percent,
        } => serde_json::json!({
            "kind": "runsOut",
            "runsOutAt": at,
            "earlySeconds": early_secs,
            "evenLeftPercent": even_left_percent,
            "projectedUsedPercent": projected_used_percent,
            "summary": format_forecast(pace, now_secs),
        }),
        PlanPace::AtReset {
            projected_used_percent,
            even_left_percent,
        } => serde_json::json!({
            "kind": "atReset",
            "projectedUsedPercent": projected_used_percent,
            "projectedLeftPercent": (100 - projected_used_percent).clamp(0, 100),
            "evenLeftPercent": even_left_percent,
            "summary": format_forecast(pace, now_secs),
        }),
    }
}

fn format_forecast(pace: &PlanPace, now_secs: i64) -> String {
    match pace {
        PlanPace::RunsOut { at, early_secs, .. } => {
            let when = if *at <= now_secs {
                "now".to_owned()
            } else {
                format_duration_secs(at - now_secs)
            };
            format!("runs out {when} ({} early)", format_span_secs(*early_secs))
        }
        PlanPace::AtReset {
            projected_used_percent,
            ..
        } => {
            let left = (100 - projected_used_percent).clamp(0, 100);
            format!("about {left}% left at reset")
        }
    }
}

fn format_span_secs(secs: i64) -> String {
    let mins = ((secs + 30) / 60).max(1);
    if mins < 60 {
        format!("{mins}m")
    } else {
        let hours = (mins + 30) / 60;
        if hours < 48 {
            format!("{hours}h")
        } else {
            format!("{}d", (hours + 12) / 24)
        }
    }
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
            let forecast = window_pace(window, now_secs)
                .map(|pace| format_forecast(&pace, now_secs))
                .unwrap_or_else(|| dash.to_owned());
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
                forecast,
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
                    { "label": "5-hour", "usedPercent": 42.4, "windowMinutes": 300, "resetsAt": now + 7_500 },
                    { "label": "7-day", "usedPercent": 88.6, "windowMinutes": 10_080, "resetsAt": now + 2 * 86_400 + 3 * 3_600 }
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
                "in 2h 5m",
                "about 27% left at reset"
            ]
        );
        assert_eq!(
            rows[1],
            vec![
                "",
                "",
                "",
                "7-day",
                "89%",
                "in 2d 3h",
                "runs out in 15h 3m (36h early)"
            ]
        );
        assert_eq!(
            rows[2],
            vec!["ChatGPT", "—", "unavailable (expired)", "—", "—", "—", "—"]
        );
    }

    #[test]
    fn attaches_structured_forecasts_and_skips_young_windows() {
        let now = 1_700_000_000_i64;
        let mut payload = json!({
            "plans": [{
                "id": "codex",
                "name": "ChatGPT",
                "status": "ok",
                "windows": [
                    { "label": "5-hour", "usedPercent": 5.0, "windowMinutes": 300, "resetsAt": now + 17_500 },
                    { "label": "7-day", "usedPercent": 60.0, "windowMinutes": 10_080, "resetsAt": now + 5 * 86_400 }
                ]
            }]
        });
        attach_forecasts(&mut payload, now);
        let windows = payload["plans"][0]["windows"].as_array().unwrap();
        assert!(windows[0].get("forecast").is_none());
        let forecast = &windows[1]["forecast"];
        assert_eq!(forecast["kind"], "runsOut");
        assert_eq!(forecast["projectedUsedPercent"], 210);
        assert_eq!(forecast["evenLeftPercent"], 71);
        assert!(forecast["runsOutAt"].as_i64().unwrap() > now);
        assert!(forecast["earlySeconds"].as_i64().unwrap() > 0);
        assert!(
            forecast["summary"]
                .as_str()
                .unwrap()
                .starts_with("runs out ")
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
