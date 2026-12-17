//! Bounded thread reads over an authenticated paired machine connection.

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
            "Cross-project reads are disabled here. Ask the owner to review “Let agents read threads in other projects” in Settings › Harnesses on this machine.",
        );
    }
    if let Err(message) = super::validate(super::READ_SESSION, args) {
        return failure("INVALID_READ", &message);
    }
    let machine = match super::direct_projects::select(registry, selector) {
        Ok(machine) if !machine.paused => machine.clone(),
        Ok(machine) => {
            return failure(
                "MACHINE_OFFLINE",
                &format!(
                    "{} is paused; reconnect it before reading threads.",
                    machine.display()
                ),
            );
        }
        Err(error) => return failure("INVALID_MACHINE", &error),
    };
    let id = args["session_id"].as_str().unwrap_or("").trim();
    let target = if let Some((host, id)) = id.split_once('/') {
        if id.is_empty()
            || id.contains('/')
            || !super::direct_projects::select(registry, host)
                .is_ok_and(|selected| selected.host_id == machine.host_id)
        {
            return failure(
                "INVALID_MACHINE",
                "The thread's machine does not match the selected paired machine. Use the machine ID from list_machines.",
            );
        }
        id
    } else {
        id
    };
    let mut params = args.clone();
    let Some(fields) = params.as_object_mut() else {
        return failure("INVALID_READ", "Thread read arguments must be an object.");
    };
    fields.remove("machine");
    fields.insert("session_id".to_owned(), json!(target));
    let mut page = match fetch(machine.clone(), params).await {
        Ok(page) => page,
        Err(error) => {
            return failure(
                "REMOTE_ERROR",
                &format!(
                    "Could not read the thread on {}: {error}. Check the paired connection and the target's RustCode version. Nothing was returned.",
                    machine.display()
                ),
            );
        }
    };
    if page["error"]["code"] == "not_allowed" {
        return failure(
            "PERMISSION_DENIED",
            "Cross-project reads are disabled on the target. Ask its owner to review “Let agents read threads in other projects” in Settings › Harnesses.",
        );
    }
    if page.get("error").is_some() {
        return CallAnswer::failure(page.to_string());
    }
    let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0);
    let text = page["text"].as_str();
    let valid_next = text.is_some_and(|text| {
        let next = offset.checked_add(text.len() as u64);
        match (page.get("next_offset"), page.get("complete")) {
            (Some(value), None) => {
                !text.is_empty() && next.is_some_and(|next| value.as_u64() == Some(next))
            }
            (None, Some(Value::Bool(true))) => true,
            _ => false,
        }
    });
    if page["session_id"].as_str() != Some(target)
        || page["offset"].as_u64() != Some(offset)
        || text.is_none_or(|text| text.len() > 16 * 1024)
        || !["title", "status", "project"]
            .iter()
            .all(|field| page[*field].is_string())
        || !valid_next
    {
        return failure(
            "INVALID_READ",
            "The paired machine returned an incomplete thread page; check its version and retry.",
        );
    }
    page["machine"] = json!(machine.display());
    page["machine_id"] = json!(machine.host_id);
    page["session_id"] = json!(format!("{}/{target}", machine.host_id));
    CallAnswer {
        success: true,
        content: page.to_string(),
    }
}

async fn fetch(dir: &Path, machine: Machine, params: Value) -> Result<Value, String> {
    super::direct_threads::guard_direct(dir, &machine.host_id)?;
    let mut channel = super::direct_projects::channel(dir, &machine).await?;
    rustcode_client::inventory::read_thread(&mut channel, params)
        .await
        .map_err(|error| format!("{error:#}"))
}

pub(super) fn local_preflight(
    dir: &Path,
    args: &Value,
    is_local: &impl Fn(&str) -> bool,
) -> Option<CallAnswer> {
    let machine = args
        .get("machine")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty());
    let host = args
        .get("session_id")
        .and_then(Value::as_str)
        .and_then(|id| id.trim().split_once('/').map(|(host, _)| host));
    if machine.is_some_and(is_local) && host.is_some_and(|host| !is_local(host)) {
        return Some(failure(
            "INVALID_MACHINE",
            "The thread's machine does not match the selected local machine.",
        ));
    }
    let selector = machine.or(host)?;
    if !is_local(selector) {
        return None;
    }
    let own = crate::fleet::own_id(dir);
    if selector.eq_ignore_ascii_case("local")
        || (!own.is_empty() && selector.eq_ignore_ascii_case(&own))
    {
        return None;
    }
    let registry = match MachineRegistry::load(dir) {
        Ok(registry) => registry,
        Err(error) => {
            return Some(failure(
                "NO_ROUTE",
                &format!("Could not read saved machines: {error:#}"),
            ));
        }
    };
    let name_matches =
        |id: &str, name: &str| id != own.as_str() && name.trim().eq_ignore_ascii_case(selector);
    let paired = registry.machines().iter().any(|peer| {
        name_matches(&peer.host_id, &peer.name)
            || peer
                .display_name
                .as_deref()
                .is_some_and(|name| name_matches(&peer.host_id, name))
    });
    let fleet = crate::fleet::Fleet::load(dir)
        .entries
        .iter()
        .any(|peer| name_matches(&peer.host_id, &peer.name));
    let members = crate::remote_gateway::hub_link::Members::new(dir)
        .list()
        .iter()
        .any(|peer| name_matches(&peer.host_id, &peer.name));
    (paired || fleet || members).then(|| {
        failure(
            "AMBIGUOUS_MACHINE",
            "Multiple machines match this name. Pass the exact selector from list_machines.",
        )
    })
}

pub(super) fn preflight(tool: &str, args: &Value) -> Option<CallAnswer> {
    if !matches!(
        tool,
        super::READ_SESSION
            | super::THREAD_USAGE
            | super::QUERY_DATA
            | super::INTERRUPT_SESSION
            | super::START_SESSION
            | super::MESSAGE_SESSION
            | super::UPDATE_SESSION
    ) {
        return None;
    }
    if matches!(
        tool,
        super::INTERRUPT_SESSION
            | super::START_SESSION
            | super::MESSAGE_SESSION
            | super::UPDATE_SESSION
    ) && args.get("machine").is_some_and(|value| {
        !value.is_null()
            && value
                .as_str()
                .is_none_or(|name| name.trim().is_empty() || name.len() > 200)
    }) {
        return Some(failure(
            "INVALID_MACHINE",
            if tool == super::START_SESSION {
                "Pass a valid machine selector. Nothing was started."
            } else if tool == super::INTERRUPT_SESSION {
                "Pass a valid machine selector. Nothing was stopped."
            } else if tool == super::UPDATE_SESSION {
                "Pass a valid machine selector. Nothing was changed."
            } else {
                "Pass a valid machine selector. Nothing was sent."
            },
        ));
    }
    if tool == super::UPDATE_SESSION
        && let Some(machine) = args.get("machine").and_then(Value::as_str)
        && super::local::is_local_machine_name(machine)
        && let Some(host) = args
            .get("session_id")
            .and_then(Value::as_str)
            .and_then(|id| id.trim().split_once('/').map(|(host, _)| host))
        && !super::local::is_local_machine_name(host)
    {
        return Some(failure(
            "INVALID_MACHINE",
            "The thread's machine does not match the selected local machine. Nothing was changed.",
        ));
    }
    let dir = crate::config::get_config_dir()?;
    local_preflight(&dir, args, &super::local::is_local_machine_name)
}

pub(super) fn handles(tool: &str, args: &Value) -> bool {
    tool == super::READ_SESSION && super::local::targets_remote_machine(args)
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
        .filter(|value| !value.is_empty())
        .or_else(|| {
            args.get("session_id")
                .and_then(Value::as_str)
                .and_then(|id| id.trim().split_once('/').map(|(host, _)| host))
        })?;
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
        _ = cancel.cancelled() => failure("REMOTE_ERROR", "Thread read was cancelled."),
        answer = route_with(&registry, selector, args, super::local::read_across_projects(), |machine, params| fetch(&dir, machine, params)) => answer,
    })
}
