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
        .ok_or("Start arguments must be an object")?;
    if fields.keys().any(|key| {
        ![
            "prompt",
            "title",
            "project",
            "harness",
            "model",
            "effort",
            "account",
            "worktree",
            "standalone",
            "access",
        ]
        .contains(&key.as_str())
    }) {
        return Err("Unsupported start argument; retry keys and presets are not supported for paired starts".into());
    }
    if fields
        .get("standalone")
        .is_some_and(|value| !value.is_null() && !value.is_boolean())
    {
        return Err("standalone must be true or false".into());
    }
    if fields
        .get("project")
        .and_then(Value::as_str)
        .is_none_or(|project| project.trim().is_empty())
    {
        return Err("Name a project on the target machine".into());
    }
    if fields.get("access").and_then(Value::as_str) == Some("full") {
        return Err("Paired starts support Auto-edit or Ask access, not Full access".into());
    }
    fields.insert("standalone".into(), json!(true));
    super::validate(super::START_SESSION, &args)?;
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
            "Cross-project access is disabled here. Nothing was started.",
        );
    }
    if let Err(message) = super::validate(super::START_SESSION, args) {
        return failure("INVALID_START", &message);
    }
    let mut params = args.clone();
    let Some(fields) = params.as_object_mut() else {
        return failure("INVALID_START", "Start arguments must be an object.");
    };
    fields.remove("machine");
    fields.remove("chosen_by_user");
    if fields
        .get("client_request_id")
        .is_some_and(|value| !value.is_null())
    {
        return failure(
            "INVALID_START",
            "Retry keys are not supported for paired starts. Nothing was started.",
        );
    }
    fields.remove("client_request_id");
    if fields.get("preset").is_some_and(|value| !value.is_null()) {
        return failure(
            "INVALID_START",
            "Pass the target harness and model instead of a preset for a paired start. Nothing was started.",
        );
    }
    fields.remove("preset");
    let params = match prepare_target(&params) {
        Ok(params) => params,
        Err(message) => {
            return failure("INVALID_START", &format!("{message}. Nothing was started."));
        }
    };
    let machine = match super::direct_projects::select(registry, selector) {
        Ok(machine) if !machine.paused => machine.clone(),
        Ok(machine) => {
            return failure(
                "MACHINE_OFFLINE",
                &format!("{} is paused; nothing was started.", machine.display()),
            );
        }
        Err(message) => return failure("INVALID_MACHINE", &message),
    };
    if selector.trim() != machine.host_id.as_str() {
        return failure(
            "INVALID_MACHINE",
            "Pass the exact selector from list_machines for a paired start. Nothing was started.",
        );
    }
    let mut answer = match send(machine.clone(), params.clone()).await {
        Ok(answer) => answer,
        Err(reason) => {
            return failure(
                "REMOTE_ERROR",
                &format!(
                    "Could not confirm the start on {}: {reason}. A thread may have started there; check the target project before retrying. Nothing was started locally.",
                    machine.display()
                ),
            );
        }
    };
    if answer.get("error").is_some() {
        return CallAnswer::failure(answer.to_string());
    }
    let Some(id) = answer["session_id"]
        .as_str()
        .filter(|id| rustcode_session::valid_session_id(id))
    else {
        return failure(
            "INVALID_START",
            "The target sent an incomplete start result. A thread may have started there; check the target project before retrying. Nothing was started locally.",
        );
    };
    let id = id.to_owned();
    let access = answer["access"].as_str();
    let valid_access = matches!(access, Some("ask" | "edits"))
        && (params["access"] != "ask" || access == Some("ask"));
    if answer["receipt"] != "started" || answer["standalone"] != true || !valid_access {
        return failure(
            "INVALID_START",
            "The target sent an incomplete or invalid start result. A thread may have started there; check the target project before retrying. Nothing was started locally.",
        );
    }
    answer["session_id"] = json!(format!("{}/{id}", machine.host_id));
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
        .send(json!({"jsonrpc":"2.0", "id":2, "method":"_rustcode/paired/start", "params":params}))
        .await
        .map_err(|error| format!("{error:#}"))?;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(330);
    loop {
        let frame = tokio::time::timeout_at(deadline, channel.next())
            .await
            .map_err(|_| "the target did not answer the start in time".to_owned())?
            .map_err(|error| format!("{error:#}"))?
            .ok_or("the target closed the channel before answering")?;
        if frame.get("id") == Some(&json!(2)) && frame.get("method").is_none() {
            if let Some(error) = frame.get("error") {
                return Err(format!(
                    "the target refused the start: {}",
                    error["message"].as_str().unwrap_or("unknown error")
                ));
            }
            return frame
                .get("result")
                .cloned()
                .ok_or("the target sent no start result".to_owned());
        }
    }
}

pub(super) fn handles(tool: &str, args: &Value) -> bool {
    tool == super::START_SESSION && super::local::targets_remote_machine(args)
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
            "RustCode has no configuration directory. Nothing was started.",
        ));
    };
    let registry = match MachineRegistry::load(&dir) {
        Ok(registry) => registry,
        Err(error) => {
            return Some(failure(
                "NO_ROUTE",
                &format!("Could not read saved machines: {error:#}. Nothing was started."),
            ));
        }
    };
    Some(tokio::select! {
        _ = cancel.cancelled() => failure("REMOTE_ERROR", "The start was cancelled. A thread may have started on the remote machine; check the target project before retrying. Nothing was started locally."),
        answer = route_with(&registry, selector, args, super::local::read_across_projects(), |machine, params| send(&dir, machine, params)) => answer,
    })
}
