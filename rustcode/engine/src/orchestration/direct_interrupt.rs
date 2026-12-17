use std::future::Future;
use std::path::Path;

use rustcode_client::{Machine, MachineRegistry};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::local::inventory_route::failure;
use super::tool_socket::CallAnswer;

pub(super) fn outside_caller(caller: &str) -> bool {
    caller
        .strip_prefix(super::outside::CALLER_PREFIX)
        .is_some_and(|id| !id.starts_with(super::outside_hub::HUB_GRANT_PREFIX))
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
            "Cross-project access is disabled here. Nothing was stopped.",
        );
    }
    if let Err(message) = super::validate(super::INTERRUPT_SESSION, args) {
        return failure("INVALID_INTERRUPT", &message);
    }
    let Some(fields) = args.as_object() else {
        return failure(
            "INVALID_INTERRUPT",
            "Interrupt arguments must be an object.",
        );
    };
    if fields
        .keys()
        .any(|key| !["machine", "session_id"].contains(&key.as_str()))
    {
        return failure("INVALID_INTERRUPT", "Interrupt arguments are invalid.");
    }
    let machine = match super::direct_projects::select(registry, selector) {
        Ok(machine) if !machine.paused => machine.clone(),
        Ok(machine) => {
            return failure(
                "MACHINE_OFFLINE",
                &format!("{} is paused; nothing was stopped.", machine.display()),
            );
        }
        Err(message) => return failure("INVALID_MACHINE", &message),
    };
    let id = args["session_id"].as_str().unwrap_or("").trim();
    let target = if let Some((host, id)) = id.split_once('/') {
        if !super::direct_projects::select(registry, host)
            .is_ok_and(|selected| selected.host_id == machine.host_id)
        {
            return failure(
                "INVALID_MACHINE",
                "The thread's machine does not match the selected machine. Nothing was stopped.",
            );
        }
        id
    } else {
        id
    };
    if !rustcode_session::valid_session_id(target) {
        return failure(
            "INVALID_INTERRUPT",
            "A valid thread id is required. Nothing was stopped.",
        );
    }
    let mut answer = match send(machine.clone(), json!({"session_id":target})).await {
        Ok(answer) => answer,
        Err(reason) => {
            return failure(
                "REMOTE_ERROR",
                &format!(
                    "Could not confirm the stop on {}: {reason}. It may have stopped there; check that thread before retrying. Nothing was stopped locally.",
                    machine.display()
                ),
            );
        }
    };
    if answer["error"]["code"] == "not_allowed" {
        return failure(
            "PERMISSION_DENIED",
            "Cross-project access is disabled on the target. Nothing was stopped.",
        );
    }
    if answer.get("error").is_some() {
        return CallAnswer::failure(answer.to_string());
    }
    if answer["session_id"].as_str() != Some(target)
        || !answer["interrupted"].is_boolean()
        || !answer["status"].is_string()
    {
        return failure(
            "INVALID_INTERRUPT",
            "The target sent an incomplete stop result. The thread may have stopped there; check it before retrying. Nothing was stopped locally.",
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
        .request(2, "_rustcode/paired/interrupt", params)
        .await
        .map_err(|error| format!("{error:#}"))?;
    answer
        .get("result")
        .cloned()
        .ok_or_else(|| "the target sent no stop result".to_owned())
}

pub(super) fn handles(tool: &str, args: &Value) -> bool {
    tool == super::INTERRUPT_SESSION && super::local::targets_remote_machine(args)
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
            "RustCode has no configuration directory. Nothing was stopped.",
        ));
    };
    let registry = match MachineRegistry::load(&dir) {
        Ok(registry) => registry,
        Err(error) => {
            return Some(failure(
                "NO_ROUTE",
                &format!("Could not read saved machines: {error:#}. Nothing was stopped."),
            ));
        }
    };
    Some(tokio::select! {
        _ = cancel.cancelled() => failure("REMOTE_ERROR", "The stop was cancelled. It may have stopped on the remote machine; check the thread before retrying. Nothing was stopped locally."),
        answer = route_with(&registry, selector, args, super::local::read_across_projects(), |machine, params| send(&dir, machine, params)) => answer,
    })
}
