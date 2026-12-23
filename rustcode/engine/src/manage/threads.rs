//! `rc threads move|configure|rename|pin|unpin` and `rc worktree …`
//! (#3821): the thread and worktree operations the app's own controls use,
//! from a terminal. Moving a thread needs the running server, which owns the
//! thread's harness process; the rest change the files the app watches.

use serde_json::{Value, json};
use std::path::Path;

/// Move a thread to another harness (and account or model) through the
/// running server, as the app's harness picker does.
pub async fn move_thread(
    session_id: &str,
    harness: &str,
    account: Option<&str>,
    model: Option<&str>,
) -> Result<Value, String> {
    let params = json!({
        "sessionId": session_id,
        "harness": harness,
        "account": account,
        "model": model,
    });
    match crate::server::ask_running("_rustcode/session/harness", params).await {
        crate::server::Asked::Answer(answer) => Ok(answer),
        crate::server::Asked::Refused(message) => Err(message),
        crate::server::Asked::NoServer(_) => Err(
            "no RustCode server is running, and a thread moves in the server that runs it; start the app or `rc server install`, then retry".to_owned(),
        ),
    }
}

/// Read a thread's harness, access, model and effort, or change its model or
/// effort on the same harness through the running server, as the app's
/// pickers do. A value the thread's harness does not list is refused.
pub async fn configure_thread(
    session_id: &str,
    model: Option<&str>,
    effort: Option<&str>,
) -> Result<Value, String> {
    crate::orchestration::local_threads::configure_from_shell(session_id, model, effort).await
}

/// Pin or unpin a thread in the app's list.
pub fn set_pinned(session_id: &str, pinned: bool) -> Result<(), String> {
    crate::threads::status::set_pinned(session_id, pinned)
}

/// The RustCode-managed worktrees of the repository at `repo`.
pub fn worktrees(repo: &Path) -> Result<Value, String> {
    crate::worktrees::list(repo)
        .map(|rows| json!({ "worktrees": rows }))
        .map_err(|error| error.message)
}

/// One worktree's branch, distance from what it tracks, changed files and
/// last commit.
pub fn worktree_state(path: &Path) -> Value {
    crate::worktrees::state(path)
}

/// Remove a RustCode-managed worktree. Without `force`, a worktree with
/// uncommitted or unpushed work is refused and kept.
pub fn remove_worktree(path: &Path, force: bool) -> Result<Value, String> {
    crate::worktrees::remove(path, force).map_err(|error| error.message)
}

/// Prune stale git worktree registrations (`git worktree prune --verbose`) and
/// any orphan RustCode sidecar records (`worktrees/<repo>/.<slug>.json`) whose
/// worktree folders are gone. Existing worktrees and unrelated files are never
/// touched.
pub fn prune_worktrees(repo: &Path) -> Result<String, String> {
    let output = crate::platform::command("git")
        .arg("-C")
        .arg(repo)
        .args(["worktree", "prune", "--verbose"])
        .output()
        .map_err(|error| format!("could not run git: {error}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
    }
    let mut lines: Vec<String> = Vec::new();
    let git_said = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let git_said = git_said.trim();
    if !git_said.is_empty() {
        lines.push(git_said.to_owned());
    }
    for name in crate::worktrees::prune_orphan_records(repo) {
        lines.push(format!("Removing orphan worktree record: {name}"));
    }
    Ok(lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prune_worktrees_surfaces_git_errors_from_non_repo() {
        let dir = tempfile::tempdir().expect("tempdir");
        let error = prune_worktrees(dir.path()).unwrap_err();
        assert!(!error.is_empty());
    }
}
