//! Read-only SQL over an authenticated, explicitly authorized paired machine.

use std::future::Future;
use std::path::Path;

use rustcode_client::{Machine, MachineRegistry};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::local::inventory_route::failure;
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
            "SQL reads every project. Ask the owner to enable cross-project reads on this machine.",
        );
    }
    if let Err(message) = super::validate(super::QUERY_DATA, args) {
        return failure("INVALID_QUERY", &message);
    }
    let Some(fields) = args.as_object() else {
        return failure("INVALID_QUERY", "Query arguments must be an object.");
    };
    if fields
        .keys()
        .any(|key| !["machine", "sql", "limit"].contains(&key.as_str()))
    {
        return failure("INVALID_QUERY", "Unknown query arguments.");
    }
    let machine = match super::direct_projects::select(registry, selector) {
        Ok(machine) if !machine.paused => machine.clone(),
        Ok(machine) => {
            return failure(
                "MACHINE_OFFLINE",
                &format!(
                    "{} is paused; reconnect it before querying.",
                    machine.display()
                ),
            );
        }
        Err(error) => return failure("INVALID_MACHINE", &error),
    };
    let mut params = args.clone();
    params
        .as_object_mut()
        .expect("validated object")
        .remove("machine");
    let mut answer = match fetch(machine.clone(), params.clone()).await {
        Ok(answer) => answer,
        Err(error) => {
            return failure(
                "REMOTE_ERROR",
                &format!(
                    "Could not query {}: {error}. Check the paired connection, target permissions and RustCode version. Nothing was returned.",
                    machine.display()
                ),
            );
        }
    };
    if answer["error"]["code"] == "not_allowed" {
        return failure(
            "PERMISSION_DENIED",
            "Cross-project reads are disabled on the target. Ask its owner to review the setting.",
        );
    }
    if answer.get("error").is_some() {
        return CallAnswer::failure(answer.to_string());
    }
    let cap = params
        .get("limit")
        .and_then(Value::as_u64)
        .and_then(|limit| usize::try_from(limit).ok())
        .unwrap_or(crate::data_store::MAX_ROWS)
        .clamp(1, crate::data_store::MAX_ROWS);
    if !answer["columns"]
        .as_array()
        .is_some_and(|columns| columns.iter().all(Value::is_string))
        || !answer["rows"]
            .as_array()
            .is_some_and(|rows| rows.len() <= cap && rows.iter().all(Value::is_object))
        || !answer["truncated"].is_boolean()
    {
        return failure(
            "INVALID_QUERY",
            "The paired machine returned an incomplete query result; check its version and retry.",
        );
    }
    answer["machine"] = json!(machine.display());
    answer["machine_id"] = json!(machine.host_id);
    answer["freshness"] = json!("live");
    answer["not_recorded"] = json!(super::data_scope::NOT_RECORDED);
    CallAnswer {
        success: true,
        content: answer.to_string(),
    }
}

async fn fetch(dir: &Path, machine: Machine, params: Value) -> Result<Value, String> {
    super::direct_threads::guard_direct(dir, &machine.host_id)?;
    let mut channel = super::direct_projects::channel(dir, &machine).await?;
    rustcode_client::inventory::query(&mut channel, params)
        .await
        .map_err(|error| format!("{error:#}"))
}

pub(super) fn handles(tool: &str, args: &Value) -> bool {
    tool == super::QUERY_DATA && super::local::targets_remote_machine(args)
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
        _ = cancel.cancelled() => failure("REMOTE_ERROR", "Data query was cancelled."),
        answer = route_with(&registry, selector, args, super::local::read_across_projects(), |machine, params| fetch(&dir, machine, params)) => answer,
    })
}
