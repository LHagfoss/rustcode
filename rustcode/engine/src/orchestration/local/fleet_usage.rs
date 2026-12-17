use std::future::Future;

use futures_util::{StreamExt, stream};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::orchestration::tool_socket::CallAnswer;

fn unavailable(coverage: &str, reason: &str) -> Value {
    json!({"coverage": coverage, "reason": reason, "turns": null, "cost_usd": null})
}

const COUNTERS: [&str; 9] = [
    "input_tokens",
    "output_tokens",
    "cached_tokens",
    "cache_write_tokens",
    "turns_without_input_tokens",
    "turns_without_output_tokens",
    "turns_without_cached_tokens",
    "turns_without_cache_write_tokens",
    "turns_without_cost",
];

fn count(value: &Value) -> Option<u64> {
    let n = value.as_f64()?;
    (n >= 0.0 && n.fract() == 0.0 && n < 9_007_199_254_740_992.0).then_some(n as u64)
}

fn verified_counter(rows: &[Value], totals: &Value, key: &str) -> Option<u64> {
    let total = count(&totals[key])?;
    let missing = key.starts_with("turns_without_");
    let mut sum = None;
    for row in rows {
        let value = row.get(key)?;
        if !missing && value.is_null() {
            continue;
        }
        let n = count(value)?;
        if missing && n > count(&row["turns"])? {
            return None;
        }
        sum = Some(sum.unwrap_or(0_u64).checked_add(n)?);
    }
    (sum.unwrap_or_default() == total && (missing || sum.is_some())).then_some(total)
}

fn received(answer: CallAnswer) -> Value {
    let as_of = chrono::Utc::now().to_rfc3339();
    let body = serde_json::from_str::<Value>(&answer.content).unwrap_or(Value::Null);
    if !answer.success {
        return unavailable(
            if body["error"]["code"] == "PERMISSION_DENIED" {
                "unauthorized"
            } else {
                "unavailable"
            },
            body["error"]["message"]
                .as_str()
                .unwrap_or("The usage read failed; retry the machine directly."),
        );
    }
    let Some(rows) = body["rows"].as_array() else {
        return unavailable("unavailable", "The usage report was incomplete.");
    };
    let turns = body["totals"]["turns"].as_f64();
    let cost = body["totals"].get("cost_usd");
    if body["group_by"] != "harness"
        || body.get("since") != Some(&Value::Null)
        || body.get("project") != Some(&Value::Null)
        || !turns.is_some_and(|n| n.is_finite() && n >= 0.0)
        || !cost
            .is_some_and(|n| n.is_null() || n.as_f64().is_some_and(|v| v.is_finite() && v >= 0.0))
        || !body["truncated"].is_boolean()
    {
        return unavailable("unavailable", "The usage report was invalid or incomplete.");
    }
    if body["truncated"] == true || rows.len() >= crate::data_store::MAX_ROWS {
        return unavailable("incomplete", "The usage report reached its group limit.");
    }
    let row_turns = rows.iter().try_fold(0.0, |sum, row| {
        row["turns"]
            .as_f64()
            .filter(|n| n.is_finite() && *n >= 0.0)
            .map(|n| sum + n)
    });
    let row_cost = rows
        .iter()
        .try_fold(None, |sum: Option<f64>, row| match row.get("cost_usd") {
            Some(Value::Null) => Some(sum),
            Some(value) => value
                .as_f64()
                .filter(|n| n.is_finite() && *n >= 0.0)
                .map(|n| Some(sum.unwrap_or(0.0) + n)),
            None => None,
        });
    if row_turns != turns
        || row_turns.is_none_or(|n| !n.is_finite())
        || row_cost != Some(cost.and_then(Value::as_f64))
        || row_cost.flatten().is_some_and(|n| !n.is_finite())
    {
        return unavailable("unavailable", "The usage rows do not match their totals.");
    }
    let mut usage = json!({
        "coverage": "included",
        "reason": "A live read of this machine's recorded usage succeeded.",
        "as_of": as_of,
        "turns": body["totals"]["turns"],
        "cost_usd": body["totals"]["cost_usd"],
    });
    for key in COUNTERS {
        usage[key] = json!(verified_counter(rows, &body["totals"], key));
    }
    usage
}

fn summarize(rows: &[Value]) -> Value {
    let included: Vec<&Value> = rows
        .iter()
        .filter(|row| row["usage"]["coverage"] == "included")
        .collect();
    let incomplete = rows
        .iter()
        .filter(|row| row["usage"]["coverage"] == "incomplete")
        .count();
    let costs: Vec<f64> = included
        .iter()
        .filter_map(|row| row["usage"]["cost_usd"].as_f64())
        .collect();
    let turns = (!included.is_empty()).then(|| {
        included
            .iter()
            .filter_map(|row| row["usage"]["turns"].as_f64())
            .sum::<f64>()
    });
    let cost = (!costs.is_empty()).then(|| costs.iter().sum::<f64>());
    let mut summary = json!({
        "machines": rows.len(),
        "included": included.len(),
        "incomplete": incomplete,
        "unavailable": rows.len() - included.len() - incomplete,
        "turns": turns,
        "reported_cost_usd": cost,
        "cost_unreported_machines": included.len() - costs.len(),
        "note": "Totals cover included machines only; unavailable and incomplete machines are unknown, not zero. Cost is what harnesses reported and may omit turns with no reported cost.",
    });
    for key in COUNTERS {
        let mut values = included.iter().filter_map(|row| row["usage"][key].as_u64());
        let covered = values.clone().count();
        let sum = values
            .next()
            .and_then(|first| values.try_fold(first, u64::checked_add));
        summary[key] = json!(sum);
        summary["counter_machines"][key] = json!(covered);
    }
    summary
}

pub(super) async fn collect_with<F, Fut>(
    answer: &mut Value,
    allow_across_projects: bool,
    approval_required: bool,
    fetch: F,
) where
    F: Fn(String) -> Fut,
    Fut: Future<Output = CallAnswer>,
{
    let Some(rows) = answer["machines"].as_array_mut() else {
        return;
    };
    let mut jobs = Vec::new();
    for (index, row) in rows.iter_mut().enumerate() {
        let current = row["current"] == true;
        let reason = if !allow_across_projects {
            Some((
                "unauthorized",
                "Cross-project reads are disabled on this machine.",
            ))
        } else if !current && approval_required {
            Some((
                "approval_required",
                "Open the RustCode app to approve a remote read.",
            ))
        } else if !current && row.get("hub").is_some() {
            Some((
                "unavailable",
                "This machine is a hub member; query its usage through the hub.",
            ))
        } else if !current && row["registration"]["state"] != "paired" {
            Some(("unavailable", "This machine has no paired route here."))
        } else if !current && row["paused"] == true {
            Some(("unavailable", "This machine is paused."))
        } else if row["id"].as_str().is_none_or(str::is_empty) {
            Some(("unavailable", "This machine has no selector."))
        } else {
            None
        };
        if let Some((coverage, reason)) = reason {
            row["usage"] = unavailable(coverage, reason);
            if !allow_across_projects {
                row["stats"] = super::machines::stats(
                    "unauthorized",
                    "Cross-project reads are disabled on this machine.",
                );
            }
        } else if let Some(id) = row["id"].as_str() {
            jobs.push((index, id.to_owned()));
        }
    }
    let results: Vec<_> = stream::iter(jobs.into_iter().map(|(index, id)| {
        let request = fetch(id);
        async move { (index, received(request.await)) }
    }))
    .buffer_unordered(8)
    .collect()
    .await;
    for (index, usage) in results {
        let row = &mut rows[index];
        if row["current"] != true && usage["coverage"] == "included" {
            let mut stats = super::machines::stats(
                "partial",
                "Usage was read; thread and project counts were not collected.",
            );
            stats["turns"] = usage["turns"].clone();
            if !usage["cost_usd"].is_null() {
                stats["cost_usd"] = usage["cost_usd"].clone();
            }
            stats["as_of"] = usage["as_of"].clone();
            row["stats"] = stats;
            row["authentication"] = json!({"state":"authenticated", "reason":"The paired usage read authenticated for this call; permissions can change."});
        } else if row["current"] != true {
            if usage["coverage"] == "unauthorized" {
                row["stats"] =
                    super::machines::stats("unauthorized", "The machine denied the usage read.");
            } else if usage["coverage"] == "incomplete" {
                row["stats"] = super::machines::stats(
                    "unknown",
                    "The usage read exceeded its group limit; other counts were not collected.",
                );
                row["authentication"] = json!({"state":"authenticated", "reason":"The paired usage read authenticated for this call; permissions can change."});
            } else {
                row["stats"] = super::machines::stats(
                    "unknown",
                    "The usage read failed; thread and project counts were not collected.",
                );
            }
        }
        row["usage"] = usage;
    }
    let summary = summarize(rows);
    answer["fleet_usage"] = summary;
}

pub(super) async fn collect(answer: &mut Value, caller: &str, cancel: &CancellationToken) {
    collect_with(
        answer,
        super::read_across_projects(),
        !crate::orchestration::outside::is_caller(caller) && super::read_needs_approval(caller),
        |id| async move {
            if id == super::LOCAL_MACHINE_ID {
                return match crate::data_store::usage(
                    None,
                    crate::data_store::GroupBy::Harness,
                    None,
                    0,
                ) {
                    Ok(value) => CallAnswer {
                        success: true,
                        content: value.to_string(),
                    },
                    Err(reason) => CallAnswer::failure(reason),
                };
            }
            let args = json!({"machine": id, "group_by": "harness"});
            crate::orchestration::direct_usage::forward(
                crate::orchestration::THREAD_USAGE,
                &args,
                cancel,
            )
            .await
            .unwrap_or_else(|| CallAnswer::failure("No paired route for usage."))
        },
    )
    .await;
}
