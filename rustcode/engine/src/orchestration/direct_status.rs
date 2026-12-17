use std::future::Future;
use std::path::Path;

use rustcode_client::{Machine, MachineRegistry};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::local::inventory_route::failure;
use super::tool_socket::CallAnswer;

pub(super) fn describe_outside(entry: &mut Value) {
    entry["description"] = json!(
        "Update a named thread's title, pin or status (active, review, settled). For a directly paired machine, pass its machine-qualified thread_id, or its exact selector as machine and a thread_id; only status is supported. Both machines must allow cross-project access and the target must grant this device Threads access. unread and snoozed_until require an app."
    );
}

pub(crate) fn prepare_target(args: &Value) -> Result<Value, String> {
    let fields = args
        .as_object()
        .ok_or("Status arguments must be an object")?;
    if fields.len() != 2
        || fields
            .keys()
            .any(|key| !["session_id", "status"].contains(&key.as_str()))
    {
        return Err("Paired updates support only session_id and status".into());
    }
    if !fields
        .get("session_id")
        .and_then(Value::as_str)
        .is_some_and(rustcode_session::valid_session_id)
    {
        return Err("A local thread id is required".into());
    }
    if !fields
        .get("status")
        .and_then(Value::as_str)
        .is_some_and(|status| super::SESSION_STATUSES.contains(&status))
    {
        return Err("status must be active, review or settled".into());
    }
    Ok(args.clone())
}

pub(super) async fn route_with<F, Fut>(
    registry: &MachineRegistry,
    selector: &str,
    args: &Value,
    allow_across_projects: bool,
    send: F,
) -> CallAnswer
where
    F: FnOnce(Machine, Value) -> Fut,
    Fut: Future<Output = Result<Value, String>>,
{
    if !allow_across_projects {
        return failure(
            "PERMISSION_DENIED",
            "Cross-project access is disabled here. Nothing was changed.",
        );
    }
    if let Err(message) = super::validate(super::UPDATE_SESSION, args) {
        return failure("INVALID_UPDATE", &message);
    }
    let machine = match super::direct_projects::select(registry, selector) {
        Ok(machine) if !machine.paused => machine.clone(),
        Ok(machine) => {
            return failure(
                "MACHINE_OFFLINE",
                &format!("{} is paused; nothing was changed.", machine.display()),
            );
        }
        Err(message) => return failure("INVALID_MACHINE", &message),
    };
    if selector.trim() != machine.host_id.as_str() {
        return failure(
            "INVALID_MACHINE",
            "Pass the exact selector from list_machines for a paired update. Nothing was changed.",
        );
    }
    let mut params = args.clone();
    let Some(fields) = params.as_object_mut() else {
        return failure("INVALID_UPDATE", "Update arguments must be an object.");
    };
    fields.remove("machine");
    let id = fields
        .get("session_id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let target = if let Some((host, id)) = id.split_once('/') {
        if host != machine.host_id {
            return failure(
                "INVALID_MACHINE",
                "The thread's machine does not match the selected machine. Nothing was changed.",
            );
        }
        id
    } else {
        id
    }
    .to_owned();
    fields.insert("session_id".into(), json!(target));
    let params = match prepare_target(&params) {
        Ok(params) => params,
        Err(message) => {
            return failure(
                "INVALID_UPDATE",
                &format!("{message}. Nothing was changed."),
            );
        }
    };
    let mut answer = match send(machine.clone(), params.clone()).await {
        Ok(answer) => answer,
        Err(reason) => {
            return failure(
                "REMOTE_ERROR",
                &format!(
                    "Could not confirm the update on {}: {reason}. The status may have changed there; check that thread before retrying. Nothing was changed locally.",
                    machine.display()
                ),
            );
        }
    };
    if answer["error"]["code"] == "not_allowed" {
        return failure(
            "PERMISSION_DENIED",
            "Cross-project access is disabled on the target. Nothing was changed.",
        );
    }
    if answer.get("error").is_some() {
        return CallAnswer::failure(answer.to_string());
    }
    if answer["session_id"].as_str() != Some(target.as_str())
        || answer["status"] != params["status"]
    {
        return failure(
            "INVALID_UPDATE",
            "The target sent an incomplete update result. The status may have changed there; check it before retrying. Nothing was changed locally.",
        );
    }
    answer["session_id"] = json!(format!("{}/{target}", machine.host_id));
    answer["machine"] = json!(machine.display());
    answer["machine_id"] = json!(machine.host_id);
    CallAnswer {
        success: true,
        content: answer.to_string(),
    }
}

async fn send(dir: &Path, machine: Machine, params: Value) -> Result<Value, String> {
    super::direct_threads::guard_direct(dir, &machine.host_id)?;
    let mut channel = super::direct_projects::channel(dir, &machine).await?;
    channel
        .request(1, "initialize", json!({"protocolVersion":1}))
        .await
        .map_err(|error| format!("{error:#}"))?;
    let answer = channel
        .request(2, "_rustcode/paired/status", params)
        .await
        .map_err(|error| format!("{error:#}"))?;
    answer
        .get("result")
        .cloned()
        .ok_or_else(|| "the target sent no update result".to_owned())
}

pub(super) fn handles(tool: &str, args: &Value) -> bool {
    tool == super::UPDATE_SESSION && super::local::targets_remote_machine(args)
}

pub(super) async fn forward(
    tool: &str,
    args: &Value,
    cancel: &CancellationToken,
) -> Option<CallAnswer> {
    if !handles(tool, args) {
        return None;
    }
    let selector = args
        .get("machine")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            args.get("session_id")
                .and_then(Value::as_str)
                .and_then(|id| id.trim().split_once('/').map(|(host, _)| host))
        })?;
    let Some(dir) = crate::config::get_config_dir() else {
        return Some(failure(
            "NO_ROUTE",
            "RustCode has no configuration directory. Nothing was changed.",
        ));
    };
    let registry = match MachineRegistry::load(&dir) {
        Ok(registry) => registry,
        Err(error) => {
            return Some(failure(
                "NO_ROUTE",
                &format!("Could not read saved machines: {error:#}. Nothing was changed."),
            ));
        }
    };
    Some(tokio::select! {
        _ = cancel.cancelled() => failure("REMOTE_ERROR", "The update was cancelled. The status may have changed on the remote machine; check it before retrying. Nothing was changed locally."),
        answer = route_with(&registry, selector, args, super::local::read_across_projects(), |machine, params| send(&dir, machine, params)) => answer,
    })
}
