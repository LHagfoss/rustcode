//! `_rustcode/machine/memory`: where RustCode's memory goes on this computer,
//! for Settings › Diagnostics › Memory. The engine's own resident memory, each
//! harness it runs with its whole process tree, and whatever else it started.
//! A process belongs to the nearest harness above it, or to the harness whose
//! process group it is in when its parent has exited. One that left both (a
//! detached daemon) is nobody's and is not counted.

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use crate::harness::process::Owner;

/// `_rustcode/machine/memory`.
#[derive(
    Debug,
    Clone,
    Default,
    serde::Serialize,
    serde::Deserialize,
    agent_client_protocol::JsonRpcRequest,
)]
#[request(method = "_rustcode/machine/memory", response = serde_json::Value)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MachineMemoryRequest {}

/// One process, as the system lists it.
#[derive(Debug, Clone)]
struct Proc {
    pid: u32,
    parent: Option<u32>,
    group: Option<u32>,
    name: String,
    bytes: u64,
}

/// The processes of one name in a tree.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Named {
    name: String,
    count: usize,
    bytes: u64,
}

/// A process tree's memory, largest process name first.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Tree {
    bytes: u64,
    processes: Vec<Named>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct HarnessMemory {
    pid: u32,
    harness: String,
    thread: Option<String>,
    #[serde(flatten)]
    tree: Tree,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Breakdown {
    engine_bytes: u64,
    harnesses: Vec<HarnessMemory>,
    /// What the engine started that is no harness: MCP servers, terminals.
    other: Tree,
}

fn tree_of(procs: &[&Proc]) -> Tree {
    let mut named: HashMap<&str, (usize, u64)> = HashMap::new();
    for proc in procs {
        let entry = named.entry(&proc.name).or_default();
        entry.0 += 1;
        entry.1 += proc.bytes;
    }
    let mut processes: Vec<Named> = named
        .into_iter()
        .map(|(name, (count, bytes))| Named {
            name: name.to_owned(),
            count,
            bytes,
        })
        .collect();
    processes.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.name.cmp(&b.name)));
    Tree {
        bytes: processes.iter().map(|named| named.bytes).sum(),
        processes,
    }
}

/// Split `procs` between `engine`, the harnesses in `leaders` and the rest of
/// what the engine started.
fn attribute(procs: &[Proc], engine: u32, leaders: &HashMap<u32, Owner>) -> Breakdown {
    let parents: HashMap<u32, Option<u32>> =
        procs.iter().map(|proc| (proc.pid, proc.parent)).collect();
    let mut trees: HashMap<u32, Vec<&Proc>> = HashMap::new();
    for proc in procs {
        let mut seen = HashSet::new();
        let mut current = Some(proc.pid);
        let mut root = None;
        while let Some(pid) = current.filter(|pid| seen.insert(*pid)) {
            if pid == engine || leaders.contains_key(&pid) {
                root = Some(pid);
                break;
            }
            current = parents.get(&pid).copied().flatten();
        }
        let root = root
            .filter(|root| *root != engine)
            .or_else(|| proc.group.filter(|group| leaders.contains_key(group)))
            .or(root);
        if let Some(root) = root {
            trees.entry(root).or_default().push(proc);
        }
    }
    let mut harnesses: Vec<HarnessMemory> = leaders
        .iter()
        .filter_map(|(pid, owner)| {
            Some(HarnessMemory {
                pid: *pid,
                harness: owner.harness.clone(),
                thread: owner.thread.clone(),
                tree: tree_of(trees.get(pid)?),
            })
        })
        .collect();
    harnesses.sort_by(|a, b| b.tree.bytes.cmp(&a.tree.bytes).then(a.pid.cmp(&b.pid)));
    let (own, other): (Vec<&Proc>, Vec<&Proc>) = trees
        .remove(&engine)
        .unwrap_or_default()
        .into_iter()
        .partition(|proc| proc.pid == engine);
    Breakdown {
        engine_bytes: own.iter().map(|proc| proc.bytes).sum(),
        harnesses,
        other: tree_of(&other),
    }
}

#[cfg(unix)]
fn group_of(pid: u32) -> Option<u32> {
    let pid = i32::try_from(pid).ok()?;
    // SAFETY: getpgid(2) reads a process's group and changes nothing.
    let group = unsafe { libc::getpgid(pid) };
    u32::try_from(group).ok()
}

#[cfg(not(unix))]
fn group_of(_pid: u32) -> Option<u32> {
    None
}

fn snapshot() -> Vec<Proc> {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing().with_memory().without_tasks(),
    );
    system
        .processes()
        .iter()
        .map(|(pid, process)| Proc {
            pid: pid.as_u32(),
            parent: process.parent().map(sysinfo::Pid::as_u32),
            group: group_of(pid.as_u32()),
            name: process.name().to_string_lossy().into_owned(),
            bytes: process.memory(),
        })
        .collect()
}

fn breakdown() -> Breakdown {
    attribute(
        &snapshot(),
        std::process::id(),
        &crate::harness::process::live_owners(),
    )
}

/// Answer `_rustcode/machine/memory`, forwarding anything else to `config_files::dispatch`.
pub(super) fn dispatch(
    method: String,
    params: Value,
    responder: agent_client_protocol::Responder,
    connection: agent_client_protocol::ConnectionTo<agent_client_protocol::Client>,
    unhandled: &mut Option<agent_client_protocol::Dispatch>,
) -> Result<(), agent_client_protocol::Error> {
    if method != "_rustcode/machine/memory" {
        return super::config_files::dispatch(method, params, responder, connection, unhandled);
    }
    let _: MachineMemoryRequest = super::parse_params(params)?;
    connection.spawn(async move {
        let answer = match tokio::task::spawn_blocking(breakdown).await {
            Ok(breakdown) => serde_json::json!(breakdown),
            Err(error) => serde_json::json!({ "error": error.to_string() }),
        };
        responder.respond(answer)?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const ENGINE: u32 = 5;

    fn proc(pid: u32, parent: u32, group: u32, name: &str, bytes: u64) -> Proc {
        Proc {
            pid,
            parent: Some(parent),
            group: Some(group),
            name: name.to_owned(),
            bytes,
        }
    }

    fn owner(harness: &str, thread: &str) -> Owner {
        Owner {
            harness: harness.to_owned(),
            thread: Some(thread.to_owned()),
        }
    }

    fn named(name: &str, count: usize, bytes: u64) -> Named {
        Named {
            name: name.to_owned(),
            count,
            bytes,
        }
    }

    #[test]
    fn each_process_counts_once_under_the_harness_that_started_it() {
        let leaders = HashMap::from([
            (10, owner("claude-code", "one")),
            (20, owner("codex", "two")),
            (30, owner("pi", "gone")),
        ]);
        let procs = [
            proc(ENGINE, 1, ENGINE, "rustcode", 100),
            proc(6, ENGINE, ENGINE, "mcp-server", 7),
            proc(10, ENGINE, 10, "npm", 10),
            proc(11, 10, 10, "node", 20),
            proc(12, 11, 12, "claude", 300),
            proc(13, 12, 12, "node", 40),
            proc(14, 1, 10, "orphaned-viewer", 5),
            proc(20, ENGINE, 20, "codex", 50),
            proc(99, 1, 99, "browser", 9_000),
        ];

        let breakdown = attribute(&procs, ENGINE, &leaders);

        assert_eq!(breakdown.engine_bytes, 100);
        assert_eq!(breakdown.other.processes, [named("mcp-server", 1, 7)]);
        assert_eq!(
            breakdown
                .harnesses
                .iter()
                .map(|harness| (harness.pid, harness.tree.bytes))
                .collect::<Vec<_>>(),
            [(10, 375), (20, 50)]
        );
        assert_eq!(
            breakdown.harnesses[0].tree.processes,
            [
                named("claude", 1, 300),
                named("node", 2, 60),
                named("npm", 1, 10),
                named("orphaned-viewer", 1, 5),
            ]
        );
    }

    #[test]
    fn a_loop_of_reused_parent_ids_ends() {
        let procs = [proc(40, 41, 40, "a", 1), proc(41, 40, 41, "b", 1)];
        let breakdown = attribute(&procs, ENGINE, &HashMap::new());
        assert!(breakdown.harnesses.is_empty());
        assert_eq!(breakdown.other, Tree::default());
    }

    #[test]
    fn the_answer_is_flat_per_harness() {
        let leaders = HashMap::from([(10, owner("codex", "one"))]);
        let procs = [proc(10, ENGINE, 10, "codex", 50)];
        let answer = serde_json::json!(attribute(&procs, ENGINE, &leaders));
        assert_eq!(
            answer,
            serde_json::json!({
                "engineBytes": 0,
                "harnesses": [{
                    "pid": 10,
                    "harness": "codex",
                    "thread": "one",
                    "bytes": 50,
                    "processes": [{ "name": "codex", "count": 1, "bytes": 50 }],
                }],
                "other": { "bytes": 0, "processes": [] },
            })
        );
    }

    #[test]
    fn this_process_is_measured() {
        assert!(breakdown().engine_bytes > 0);
    }
}
