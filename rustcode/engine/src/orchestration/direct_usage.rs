//! Scoped usage reports over an authenticated paired machine connection.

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
            "Cross-project usage reads are disabled here. Ask the owner to review “Let agents read threads in other projects” in Settings › Harnesses on this machine.",
        );
    }
    if let Err(message) = super::validate(super::THREAD_USAGE, args) {
        return failure("INVALID_USAGE", &message);
    }
    let Some(fields) = args.as_object() else {
        return failure("INVALID_USAGE", "Usage arguments must be an object.");
    };
    if fields.keys().any(|key| {
        ![
            "machine",
            "since",
            "group_by",
            "project",
            "thread_id",
            "sections",
        ]
        .contains(&key.as_str())
    }) || fields
        .get("since")
        .is_some_and(|value| !value.is_null() && !value.is_string())
    {
        return failure("INVALID_USAGE", "Usage filters are invalid.");
    }
    let machine = match super::direct_projects::select(registry, selector) {
        Ok(machine) if !machine.paused => machine.clone(),
        Ok(machine) => {
            return failure(
                "MACHINE_OFFLINE",
                &format!(
                    "{} is paused; reconnect it before reading usage.",
                    machine.display()
                ),
            );
        }
        Err(error) => return failure("INVALID_MACHINE", &error),
    };
    let mut params = args.clone();
    let fields = params.as_object_mut().expect("validated object");
    fields.remove("machine");
    for key in ["since", "group_by", "project", "thread_id"] {
        if let Some(Value::String(value)) = fields.get_mut(key) {
            *value = value.trim().to_owned();
        }
    }
    let mut answer = match fetch(machine.clone(), params.clone()).await {
        Ok(answer) => answer,
        Err(error) => {
            return failure(
                "REMOTE_ERROR",
                &format!(
                    "Could not read usage on {}: {error}. Check the paired connection and the target's RustCode version. Nothing was returned.",
                    machine.display()
                ),
            );
        }
    };
    if answer["error"]["code"] == "not_allowed" {
        return failure(
            "PERMISSION_DENIED",
            "Cross-project reads are disabled on the target. Ask its owner to review “Let agents read threads in other projects” in Settings › Harnesses.",
        );
    }
    if answer.get("error").is_some() {
        return CallAnswer::failure(answer.to_string());
    }
    let group = params
        .get("group_by")
        .and_then(Value::as_str)
        .and_then(crate::data_store::GroupBy::parse)
        .unwrap_or(crate::data_store::GroupBy::Harness)
        .name();
    let expected = |key: &str| {
        params
            .get(key)
            .filter(|value| !value.is_null())
            .and_then(Value::as_str)
    };
    let matches_filter = |key: &str| match (params.get(key), answer.get(key)) {
        (None | Some(Value::Null), Some(Value::Null)) => true,
        (Some(Value::String(expected)), Some(Value::String(actual))) => expected == actual,
        _ => false,
    };
    let sections_present =
        params
            .get("sections")
            .and_then(Value::as_array)
            .is_none_or(|sections| {
                sections.iter().all(|section| {
                    section
                        .as_str()
                        .is_some_and(|name| answer.get(name).is_some_and(Value::is_object))
                })
            });
    if answer["group_by"].as_str() != Some(group)
        || !matches_filter("since")
        || !matches_filter("project")
        || (expected("thread_id").is_some() && !matches_filter("thread_id"))
        || !answer["rows"].is_array()
        || !answer["totals"].is_object()
        || !answer["truncated"].is_boolean()
        || !sections_present
    {
        return failure(
            "INVALID_USAGE",
            "The paired machine returned an incomplete or mismatched usage report; check its version and retry.",
        );
    }
    answer["machine"] = json!(machine.display());
    answer["machine_id"] = json!(machine.host_id);
    answer["scope"] = json!(if expected("project").is_some() {
        "this project"
    } else {
        "every project"
    });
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
    rustcode_client::inventory::usage(&mut channel, params)
        .await
        .map_err(|error| format!("{error:#}"))
}

pub(super) fn handles(tool: &str, args: &Value) -> bool {
    tool == super::THREAD_USAGE && super::local::targets_remote_machine(args)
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
        _ = cancel.cancelled() => failure("REMOTE_ERROR", "Usage read was cancelled."),
        answer = route_with(&registry, selector, args, super::local::read_across_projects(), |machine, params| fetch(&dir, machine, params)) => answer,
    })
}
