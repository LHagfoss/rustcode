//! Project inventory over the paired machine's read-only ACP session list.

use std::collections::HashSet;
use std::future::Future;
use std::path::Path;

use rustcode_client::{ClientKind, Connector, Machine, MachineRegistry};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::tool_socket::CallAnswer;
use crate::threads::inventory::{self, Entry, Execution, Lifecycle};

fn failure(message: impl Into<String>) -> CallAnswer {
    CallAnswer::failure(
        json!({"error":{"code":"unavailable","message":message.into()}}).to_string(),
    )
}

pub(super) fn select<'a>(
    registry: &'a MachineRegistry,
    selector: &str,
) -> Result<&'a Machine, String> {
    let selector = selector.trim();
    if let Some(machine) = registry.get(selector) {
        return Ok(machine);
    }
    let named: Vec<_> = registry
        .machines()
        .iter()
        .filter(|machine| {
            machine.name.eq_ignore_ascii_case(selector)
                || machine
                    .display_name
                    .as_deref()
                    .is_some_and(|name| name.eq_ignore_ascii_case(selector))
        })
        .collect();
    match named.as_slice() {
        [machine] => Ok(machine),
        [] => registry.select(selector).map_err(|error| error.to_string()),
        _ => Err(format!(
            "multiple machines match {selector}; pass the machine id"
        )),
    }
}

pub(super) async fn route_with<F, Fut>(
    registry: &MachineRegistry,
    selector: &str,
    args: &Value,
    fetch: F,
) -> CallAnswer
where
    F: FnOnce(Machine) -> Fut,
    Fut: Future<Output = Result<Vec<Value>, String>>,
{
    let machine = match select(registry, selector) {
        Ok(machine) if !machine.paused => machine.clone(),
        Ok(machine) => {
            return failure(format!(
                "{} is paused; reconnect it before listing projects",
                machine.display()
            ));
        }
        Err(error) => return failure(error),
    };
    let rows = match fetch(machine.clone()).await {
        Ok(rows) => rows,
        Err(error) => {
            return failure(format!(
                "Could not read projects on {}: {error}. Nothing was returned.",
                machine.display()
            ));
        }
    };
    match project_page(&machine, args, &rows) {
        Ok(page) => CallAnswer {
            success: true,
            content: page.to_string(),
        },
        Err(error) => failure(error),
    }
}

fn project_page(machine: &Machine, args: &Value, rows: &[Value]) -> Result<Value, String> {
    let mut entries = Vec::with_capacity(rows.len());
    let mut ids = HashSet::with_capacity(rows.len());
    for row in rows {
        let id = row["sessionId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| "The machine returned an incomplete thread inventory".to_owned())?;
        if !ids.insert(id) {
            return Err("The machine returned a thread twice; retry the inventory".to_owned());
        }
        let cwd = row["cwd"]
            .as_str()
            .ok_or_else(|| "The machine returned a thread without a folder".to_owned())?;
        let meta = &row["_meta"];
        let rc = &meta["rustcode"];
        let unknown = meta["workspaceUnknown"] == true || rc["workspaceUnknown"] == true;
        let worktree = rc["worktree"].is_object();
        let project = if unknown {
            ""
        } else {
            rc["worktree"]["repo"]
                .as_str()
                .or_else(|| rc["repo"].as_str())
                .unwrap_or(cwd)
        };
        let project = super::local::clean_path(project);
        let root = project.trim_end_matches(['/', '\\']);
        let drive_root = root.len() == 2
            && root.as_bytes()[0].is_ascii_alphabetic()
            && root.as_bytes()[1] == b':';
        let project = if root.is_empty() || drive_root {
            String::new()
        } else {
            project
        };
        let status = rc["status"].as_str().unwrap_or("idle");
        entries.push(Entry {
            id: id.to_owned(),
            title: row["title"].as_str().unwrap_or_default().to_owned(),
            project,
            lifecycle: match status {
                "done" => Lifecycle::Settled,
                "review" => Lifecycle::Review,
                _ => Lifecycle::Active,
            },
            execution: match status {
                "running" => Execution::Running,
                "needs_input" => Execution::NeedsInput,
                "stalled" => Execution::Stalled,
                _ => Execution::Idle,
            },
            snoozed: false,
            snoozed_until: None,
            child: rc["parent"]["sessionId"].is_string(),
            worktree,
            harness: String::new(),
            updated_at: row["updatedAt"].as_str().unwrap_or_default().to_owned(),
        });
    }
    let projects = inventory::projects_of(&entries);
    let limit = inventory::limit(args.get("limit").and_then(Value::as_u64))?;
    let page = inventory::page_by(
        &projects.rows,
        |row| row.path.as_str(),
        args.get("after").and_then(Value::as_str),
        limit,
    )?;
    let listed: Vec<Value> = projects.rows[page.start..page.end]
        .iter()
        .map(|row| {
            let name = row
                .path
                .rsplit(['/', '\\'])
                .find(|part| !part.is_empty())
                .unwrap_or(&row.path);
            json!({"path": row.path, "name": name, "threads": row.threads, "working": row.working})
        })
        .collect();
    Ok(json!({
        "machine": machine.display(), "machine_id": machine.host_id,
        "source": "paired_session_list", "freshness": "live",
        "projects": listed, "total": projects.rows.len(), "returned": listed.len(),
        "has_more": page.has_more, "next": page.next, "counts": projects.to_counts(listed.len()),
        "note": "Projects are derived from threads listed by the paired machine; folders without threads are not included."
    }))
}

pub(super) async fn channel(
    dir: &Path,
    machine: &Machine,
) -> Result<rustcode_client::AcpChannel, String> {
    let tokens = rustcode_client::tokens::open_bounded(dir, rustcode_client::tokens::STORE_TIMEOUT)
        .await
        .map_err(|error| format!("{error:#}"))?;
    let connector =
        Connector::new(dir, ClientKind::Desktop).map_err(|error| format!("{error:#}"))?;
    let connected = connector
        .connect_raced(machine, &tokens)
        .await
        .map_err(|error| format!("{error:#}"))?;
    connected
        .session
        .acp()
        .await
        .map_err(|error| format!("{error:#}"))
}

async fn fetch(dir: &Path, machine: Machine) -> Result<Vec<Value>, String> {
    let mut channel = channel(dir, &machine).await?;
    rustcode_client::inventory::sessions(&mut channel)
        .await
        .map_err(|error| format!("{error:#}"))
}

pub(super) fn handles(tool: &str, args: &Value) -> bool {
    tool == super::LIST_PROJECTS && super::local::targets_remote_machine(args)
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
        return Some(failure("RustCode has no configuration directory"));
    };
    let registry = match MachineRegistry::load(&dir) {
        Ok(registry) => registry,
        Err(error) => return Some(failure(format!("Could not read saved machines: {error:#}"))),
    };
    Some(tokio::select! {
        _ = cancel.cancelled() => failure("Project inventory was cancelled"),
        answer = route_with(&registry, selector, args, |machine| fetch(&dir, machine)) => answer,
    })
}
