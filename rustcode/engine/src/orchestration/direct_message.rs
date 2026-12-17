use std::future::Future;
use std::path::Path;
use std::time::Duration;

use rustcode_client::{Machine, MachineRegistry};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::local::inventory_route::failure;
use super::tool_socket::CallAnswer;

pub(crate) fn prepare_target(args: &Value) -> Result<Value, String> {
    let mut args = args.clone();
    let fields = args
        .as_object_mut()
        .ok_or("Message arguments must be an object")?;
    if fields
        .keys()
        .any(|key| !["session_id", "message", "return_to"].contains(&key.as_str()))
    {
        return Err(
            "Paired messages do not support attachments, steering, retry keys or other options"
                .into(),
        );
    }
    if fields
        .get("return_to")
        .is_some_and(|value| !value.is_null() && value.as_str() != Some("none"))
    {
        return Err("Paired messages are one-way; return_to must be none".into());
    }
    if !fields
        .get("session_id")
        .and_then(Value::as_str)
        .is_some_and(rustcode_session::valid_session_id)
    {
        return Err("A local thread id is required".into());
    }
    fields.insert("return_to".into(), json!("none"));
    super::validate(super::MESSAGE_SESSION, &args)?;
    Ok(args)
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
            "Cross-project access is disabled here. Nothing was sent.",
        );
    }
    if let Err(message) = super::validate(super::MESSAGE_SESSION, args) {
        return failure("INVALID_MESSAGE", &message);
    }
    let machine = match super::direct_projects::select(registry, selector) {
        Ok(machine) if !machine.paused => machine.clone(),
        Ok(machine) => {
            return failure(
                "MACHINE_OFFLINE",
                &format!("{} is paused; nothing was sent.", machine.display()),
            );
        }
        Err(message) => return failure("INVALID_MACHINE", &message),
    };
    if selector.trim() != machine.host_id.as_str() {
        return failure(
            "INVALID_MACHINE",
            "Pass the exact selector from list_machines for a paired message. Nothing was sent.",
        );
    }
    let mut params = args.clone();
    let Some(fields) = params.as_object_mut() else {
        return failure("INVALID_MESSAGE", "Message arguments must be an object.");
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
                "The thread's machine does not match the selected machine. Nothing was sent.",
            );
        }
        id
    } else {
        id
    };
    let target = target.to_owned();
    fields.insert("session_id".into(), json!(target));
    let params = match prepare_target(&params) {
        Ok(params) => params,
        Err(message) => {
            return failure("INVALID_MESSAGE", &format!("{message}. Nothing was sent."));
        }
    };
    let mut answer = match send(machine.clone(), params).await {
        Ok(answer) => answer,
        Err(reason) => {
            return failure(
                "REMOTE_ERROR",
                &format!(
                    "Could not confirm delivery on {}: {reason}. The message may have been delivered there; check that thread before retrying. Nothing was sent locally.",
                    machine.display()
                ),
            );
        }
    };
    if answer.get("error").is_some() {
        return CallAnswer::failure(answer.to_string());
    }
    if answer["session_id"].as_str() != Some(target.as_str())
        || answer["return_to"] != "none"
        || !answer["preview"].is_string()
    {
        return failure(
            "INVALID_MESSAGE",
            "The target sent an incomplete delivery result. The message may have been delivered there; check that thread before retrying. Nothing was sent locally.",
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
    channel
        .send(
            json!({"jsonrpc":"2.0", "id":2, "method":"_rustcode/paired/message", "params":params}),
        )
        .await
        .map_err(|error| format!("{error:#}"))?;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(330);
    loop {
        let frame = tokio::time::timeout_at(deadline, channel.next())
            .await
            .map_err(|_| "the target did not answer the message in time".to_owned())?
            .map_err(|error| format!("{error:#}"))?
            .ok_or("the target closed the channel before answering")?;
        if frame.get("id") == Some(&json!(2)) && frame.get("method").is_none() {
            if let Some(error) = frame.get("error") {
                return Err(format!(
                    "the target refused the message: {}",
                    error["message"].as_str().unwrap_or("unknown error")
                ));
            }
            return frame
                .get("result")
                .cloned()
                .ok_or("the target sent no message result".to_owned());
        }
    }
}

pub(super) fn handles(tool: &str, args: &Value) -> bool {
    tool == super::MESSAGE_SESSION && super::local::targets_remote_machine(args)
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
            "RustCode has no configuration directory. Nothing was sent.",
        ));
    };
    let registry = match MachineRegistry::load(&dir) {
        Ok(registry) => registry,
        Err(error) => {
            return Some(failure(
                "NO_ROUTE",
                &format!("Could not read saved machines: {error:#}. Nothing was sent."),
            ));
        }
    };
    Some(tokio::select! {
        _ = cancel.cancelled() => failure("REMOTE_ERROR", "The message was cancelled. It may have been delivered on the remote machine; check the thread before retrying. Nothing was sent locally."),
        answer = route_with(&registry, selector, args, super::local::read_across_projects(), |machine, params| send(&dir, machine, params)) => answer,
    })
}
