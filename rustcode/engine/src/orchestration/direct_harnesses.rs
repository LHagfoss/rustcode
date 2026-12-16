//! Harness inventory over an authenticated paired machine's ACP snapshot.

use std::future::Future;
use std::path::Path;

use rustcode_client::{Machine, MachineRegistry};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::tool_socket::CallAnswer;

const LISTED_MODELS: usize = 12;
const FILTERED_MODELS: usize = 50;

fn failure(code: &str, message: impl Into<String>) -> CallAnswer {
    CallAnswer::failure(json!({"error":{"code":code,"message":message.into()}}).to_string())
}

pub(super) async fn route_with<F, Fut>(
    registry: &MachineRegistry,
    selector: &str,
    args: &Value,
    fetch: F,
) -> CallAnswer
where
    F: FnOnce(Machine) -> Fut,
    Fut: Future<Output = Result<Value, String>>,
{
    let machine = match super::direct_projects::select(registry, selector) {
        Ok(machine) if !machine.paused => machine.clone(),
        Ok(machine) => {
            return failure(
                "unavailable",
                format!(
                    "{} is paused; reconnect it before listing harnesses",
                    machine.display()
                ),
            );
        }
        Err(error) => return failure("unavailable", error),
    };
    let snapshot = match fetch(machine.clone()).await {
        Ok(snapshot) => snapshot,
        Err(error) => {
            return failure(
                "unavailable",
                format!(
                    "Could not read harnesses on {}: {error}. Nothing was returned.",
                    machine.display()
                ),
            );
        }
    };
    match listing(&machine, args, &snapshot) {
        Ok(body) => CallAnswer {
            success: true,
            content: body.to_string(),
        },
        Err((code, message)) => failure(code, message),
    }
}

fn text<'a>(row: &'a Value, key: &str) -> Option<&'a str> {
    row.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

fn unavailable(row: &Value) -> Result<Option<&'static str>, String> {
    let installed = row["installed"]
        .as_bool()
        .ok_or("missing installation state")?;
    let enabled = row["enabled"].as_bool().ok_or("missing enabled state")?;
    if !installed {
        return Ok(Some("Not installed"));
    }
    if !enabled {
        return Ok(Some("Turned off in Settings › Harnesses"));
    }
    let accounts = row["accounts"].as_array().ok_or("missing accounts")?;
    if !accounts.is_empty() {
        return Ok(accounts
            .iter()
            .all(|account| account["auth"] == "needs_login")
            .then_some("Sign in an account"));
    }
    Ok((row["auth"] == "needs_login").then_some("Sign in first"))
}

fn listing(
    machine: &Machine,
    args: &Value,
    snapshot: &Value,
) -> Result<Value, (&'static str, String)> {
    let invalid_snapshot = |reason: &str| {
        (
            "unavailable",
            format!(
                "{} returned an invalid harness inventory: {reason}",
                machine.display()
            ),
        )
    };
    let rows = snapshot["harnesses"]
        .as_array()
        .ok_or_else(|| invalid_snapshot("missing harnesses"))?;
    if rows
        .iter()
        .any(|row| text(row, "id").is_none() || text(row, "name").is_none())
    {
        return Err(invalid_snapshot("missing harness identity"));
    }
    let asked = args
        .get("harness")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let chosen: Vec<&Value> = if let Some(asked) = asked {
        let by_id: Vec<_> = rows
            .iter()
            .filter(|row| text(row, "id").is_some_and(|id| id.eq_ignore_ascii_case(asked)))
            .collect();
        let matches = if by_id.is_empty() {
            rows.iter()
                .filter(|row| {
                    text(row, "name").is_some_and(|name| name.eq_ignore_ascii_case(asked))
                })
                .collect()
        } else {
            by_id
        };
        if matches.is_empty() {
            return Err((
                "invalid",
                format!(
                    "no harness “{asked}” on {}; it has {}",
                    machine.display(),
                    rows.iter()
                        .filter_map(|row| text(row, "id"))
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
            ));
        }
        if matches.len() > 1 {
            return Err((
                "invalid",
                format!(
                    "“{asked}” names multiple harnesses on {}; pass the id",
                    machine.display()
                ),
            ));
        }
        matches
    } else {
        rows.iter().collect()
    };
    let filter = args
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    let mut result = Vec::with_capacity(chosen.len());
    for row in chosen {
        let id = text(row, "id").unwrap();
        let name = text(row, "name").unwrap();
        if let Some(reason) = unavailable(row).map_err(|reason| invalid_snapshot(&reason))? {
            if asked.is_some() {
                return Err((
                    "not_allowed",
                    format!(
                        "{name} cannot run a thread on {}: {reason}",
                        machine.display()
                    ),
                ));
            }
            result.push(json!({"id":id,"name":name,"available":false,"reason":reason}));
            continue;
        }
        let accounts = row["accounts"]
            .as_array()
            .ok_or_else(|| invalid_snapshot("missing accounts"))?;
        let mut safe_accounts = Vec::with_capacity(accounts.len());
        for account in accounts {
            let id = text(account, "id").ok_or_else(|| invalid_snapshot("missing account id"))?;
            let name =
                text(account, "name").ok_or_else(|| invalid_snapshot("missing account name"))?;
            let auth = text(account, "auth")
                .ok_or_else(|| invalid_snapshot("missing account auth state"))?;
            if !matches!(auth, "ok" | "needs_login" | "unknown") {
                return Err(invalid_snapshot("invalid account auth state"));
            }
            safe_accounts.push(json!({"id":id,"name":name,"auth":auth}));
        }
        let models = row["models"]
            .as_array()
            .ok_or_else(|| invalid_snapshot("missing models"))?;
        let mut matched = Vec::new();
        for model in models {
            let id = text(model, "id").ok_or_else(|| invalid_snapshot("missing model id"))?;
            let name = text(model, "name").ok_or_else(|| invalid_snapshot("missing model name"))?;
            if filter.as_ref().is_some_and(|filter| {
                !id.to_lowercase().contains(filter) && !name.to_lowercase().contains(filter)
            }) {
                continue;
            }
            let mut item = json!({"id":id,"name":name});
            if let Some(efforts) = model
                .get("efforts")
                .and_then(Value::as_array)
                .filter(|efforts| !efforts.is_empty())
            {
                if !efforts.iter().all(Value::is_string) {
                    return Err(invalid_snapshot("invalid model efforts"));
                }
                item["efforts"] = json!(efforts);
            }
            matched.push(item);
        }
        let cap = if filter.is_some() {
            FILTERED_MODELS
        } else {
            LISTED_MODELS
        };
        let omitted = matched.len().saturating_sub(cap);
        matched.truncate(cap);
        let mut item = json!({"id":id,"name":name,"available":true,"models":matched});
        if !safe_accounts.is_empty() {
            item["accounts"] = json!(safe_accounts);
        }
        if omitted > 0 {
            item["omitted_models"] = json!(omitted);
        }
        if filter.is_some() && item["models"].as_array().is_some_and(Vec::is_empty) {
            item["filter"] = json!("no model matches; pass a shorter substring");
        }
        result.push(item);
    }
    Ok(
        json!({"machine":machine.display(),"machine_id":machine.host_id,"source":"paired_harness_snapshot","freshness":"live_snapshot","harnesses":result,
        "note":"The paired snapshot can include cached harness detection and learned model lists; stale model lists may refresh in the background."}),
    )
}

async fn fetch(dir: &Path, machine: Machine) -> Result<Value, String> {
    let mut channel = super::direct_projects::channel(dir, &machine).await?;
    rustcode_client::inventory::harnesses(&mut channel)
        .await
        .map_err(|error| format!("{error:#}"))
}

pub(super) fn handles(tool: &str, args: &Value) -> bool {
    tool == super::LIST_HARNESSES && super::local::targets_remote_machine(args)
}

pub(super) async fn forward(
    tool: &str,
    args: &Value,
    cancel: &CancellationToken,
) -> Option<CallAnswer> {
    if !handles(tool, args) {
        return None;
    }
    let selector = args.get("machine").and_then(Value::as_str)?;
    let Some(dir) = crate::config::get_config_dir() else {
        return Some(failure(
            "unavailable",
            "RustCode has no configuration directory",
        ));
    };
    let registry = match MachineRegistry::load(&dir) {
        Ok(registry) => registry,
        Err(error) => {
            return Some(failure(
                "unavailable",
                format!("Could not read saved machines: {error:#}"),
            ));
        }
    };
    Some(tokio::select! {
        _ = cancel.cancelled() => failure("unavailable", "Harness inventory was cancelled"),
        answer = route_with(&registry, selector, args, |machine| fetch(&dir, machine)) => answer,
    })
}
