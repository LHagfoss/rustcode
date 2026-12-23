//! Worktree threads (`docs/orchestrator.md`, *Worktree threads*): a thread
//! can run in its own git worktree, kept under the config directory at
//! `worktrees/<repo-name>/<slug>`, so parallel threads never edit the same
//! checkout. Git is the source of truth for which worktrees exist; a small
//! record beside each one (`worktrees/<repo-name>/.<slug>.json`) keeps the
//! base it started from and the threads that use it.

use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::{Path, PathBuf};

mod cleanup;
mod coordination;
mod git;
mod handoff;
pub(crate) mod include;
pub(crate) mod lease;
mod lifecycle;
pub(crate) mod scripts;
#[cfg(test)]
pub(crate) mod tests;
mod threads;

pub(crate) use cleanup::{clean_merged, cleanup_resolving_rename};
pub(crate) use coordination::{context, protected};
pub(crate) use git::{git, git_timed, git_with, main_checkout, repo_of, toplevel};
pub(crate) use handoff::{Handoff, handoff};
pub(crate) use lifecycle::{
    CreateRequest, HandoffRequest, ListRequest, RemoveRequest, StateRequest, checkout_of_branch,
    create, list, prune_orphan_records, remove, state, states,
};
pub(crate) use threads::{
    detach, finish_load, finish_new, list_meta, merge_rustcode_meta, of_session, prepare_new,
    recorded_repo, recover_missing_worktree,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Workflow {
    FullSend,
    FullStop,
}

/// The file in a thread's directory naming the worktree it runs in.
const THREAD_FILE: &str = "worktree.json";

/// One worktree, as `_rustcode/worktrees/*` answer it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Worktree {
    pub path: PathBuf,
    pub branch: String,
    pub repo: PathBuf,
    /// The commit it branched from.
    pub base: String,
    /// The branch (or ref) `base` was resolved from, for the merged check on
    /// remove.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow: Option<Workflow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Record {
    #[serde(flatten)]
    worktree: Worktree,
    #[serde(default)]
    session_ids: Vec<String>,
}

/// Why a request failed; `reason` goes to `error.data.reason`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WorktreeError {
    pub reason: &'static str,
    pub message: String,
}

impl WorktreeError {
    fn failed(message: impl Into<String>) -> Self {
        Self {
            reason: "failed",
            message: message.into(),
        }
    }

    pub(crate) fn into_acp(self) -> agent_client_protocol::Error {
        agent_client_protocol::Error::invalid_params()
            .data(json!({ "reason": self.reason, "message": self.message }))
    }
}

pub(crate) fn root() -> Option<PathBuf> {
    crate::config::get_config_dir().map(|dir| dir.join("worktrees"))
}

fn repo_name(repo: &Path) -> String {
    let name = repo
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let slug = lifecycle::slugify(&name, 60);
    if slug.is_empty() {
        "repo".to_owned()
    } else {
        slug
    }
}

fn record_path(path: &Path) -> Option<PathBuf> {
    let name = path.file_name()?.to_string_lossy().into_owned();
    Some(path.parent()?.join(format!(".{name}.json")))
}

fn load_record(path: &Path) -> Option<Record> {
    let text = std::fs::read_to_string(record_path(path)?).ok()?;
    serde_json::from_str(&text).ok()
}

fn save_record(record: &Record) {
    let Some(path) = record_path(&record.worktree.path) else {
        return;
    };
    if let Ok(text) = serde_json::to_string_pretty(record) {
        let _ = crate::atomic_file::write_atomic(&path, text.as_bytes());
    }
}
