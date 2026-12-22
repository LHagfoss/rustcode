//! Thread inventory through the paired machine's scoped read endpoint.

use std::future::Future;
use std::path::Path;

use rustcode_client::{Machine, MachineRegistry};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::local::inventory_route::{denied, failure};
use super::tool_socket::CallAnswer;

pub(super) async fn route_with<F, Fut>(
    registry: &MachineRegistry,
    selector: &str,
    args: &Value,
    allow_across_projects: bool,
    fetch: F,
) -> CallAnswer
where
    F: FnOnce(Machine, Value) -> Fut,
    Fut: Future<Output = Result<Value, String>>,
{
    if !allow_across_projects {
        return failure(
            "PERMISSION_DENIED",
            "Cross-project inventory is disabled here. Ask the owner to review “Let agents read threads in other projects” in Settings › Harnesses on this machine.",
        );
    }
    let machine = match super::direct_projects::select(registry, selector) {
        Ok(machine) if !machine.paused => machine.clone(),
        Ok(machine) => {
            return failure(
                "MACHINE_OFFLINE",
                &format!(
                    "{} is paused; reconnect it before listing threads.",
                    machine.display()
                ),
            );
        }
        Err(error) => return failure("INVALID_MACHINE", &error),
    };
    let mut params = args.clone();
    let Some(fields) = params.as_object_mut() else {
        return failure(
            "INVALID_INVENTORY",
            "Thread inventory arguments must be an object.",
        );
    };
    fields.remove("machine");
    let mut page = match fetch(machine.clone(), params).await {
        Ok(page) => page,
        Err(error) => {
            return failure(
                "REMOTE_ERROR",
                &format!(
                    "Could not read threads on {}: {error}. Check the paired connection and the target's RustCode version. Nothing was returned.",
                    machine.display()
                ),
            );
        }
    };
    if page["error"]["code"] == "not_allowed" {
        return denied();
    }
    if page.get("error").is_some() {
        return failure(
            "REMOTE_ERROR",
            &format!(
                "{} refused the inventory: {}",
                machine.display(),
                page["error"]
            ),
        );
    }
    if !valid_page(&page) || !super::local::inventory_route::supports_listing(&page, args) {
        return failure(
            "INVALID_INVENTORY",
            "The paired machine returned an incomplete thread inventory; check its version and retry.",
        );
    }
    page["machine"] = json!(machine.display());
    page["machine_id"] = json!(machine.host_id);
    page["scope"]["machine"] = json!(machine.display());
    page["scope"]["machine_id"] = json!(machine.host_id);
    for row in page["sessions"].as_array_mut().into_iter().flatten() {
        row["machine"] = json!(machine.display());
        row["machine_id"] = json!(machine.host_id);
    }
    page["source"] = json!("paired_scoped_inventory");
    page["freshness"] = json!("live");
    CallAnswer {
        success: true,
        content: page.to_string(),
    }
}

pub(super) fn valid_page(page: &Value) -> bool {
    let valid_cursor = match (page["has_more"].as_bool(), page.get("next")) {
        (Some(true), Some(Value::String(cursor))) => !cursor.is_empty(),
        (Some(false), None | Some(Value::Null)) => true,
        _ => false,
    };
    let valid_rows = page["sessions"].as_array().is_some_and(|rows| {
        rows.iter()
            .all(|row| row["session_id"].as_str().is_some_and(|id| !id.is_empty()))
    });
    page.is_object() && page["scope"].is_object() && valid_cursor && valid_rows
}

pub(super) fn guard_direct(dir: &Path, host_id: &str) -> Result<(), String> {
    if crate::remote_gateway::hub_link::Members::new(dir).knows(host_id) {
        return Err("The machine is a remembered hub member; retry through its hub".to_owned());
    }
    Ok(())
}

async fn fetch(dir: &Path, machine: Machine, params: Value) -> Result<Value, String> {
    guard_direct(dir, &machine.host_id)?;
    let mut channel = super::direct_projects::channel(dir, &machine).await?;
    rustcode_client::inventory::thread_page(&mut channel, params)
        .await
        .map_err(|error| format!("{error:#}"))
}

pub(super) fn handles(tool: &str, args: &Value) -> bool {
    tool == super::LIST_SESSIONS && super::local::targets_remote_machine(args)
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
            "NO_ROUTE",
            "RustCode has no configuration directory.",
        ));
    };
    let registry = match MachineRegistry::load(&dir) {
        Ok(registry) => registry,
        Err(error) => {
            return Some(failure(
                "NO_ROUTE",
                &format!("Could not read saved machines: {error:#}"),
            ));
        }
    };
    Some(tokio::select! {
        _ = cancel.cancelled() => failure("REMOTE_ERROR", "Thread inventory was cancelled."),
        answer = route_with(&registry, selector, args, super::local::read_across_projects(), |machine, params| fetch(&dir, machine, params)) => answer,
    })
}
