use super::cleanup::{ignored_files, worktree_branch};
use super::git::{changed_files, git, git_line, main_checkout, same_path, toplevel};
use super::lifecycle::{CreateRequest, create};
use super::threads::{attach, detach, of_session};
use super::{WorktreeError, record_path};
use serde_json::{Value, json};
use std::path::Path;

/// Where `handoff_worktree` moves a thread's work.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Handoff {
    /// Into the repository's main checkout, for the user to continue there.
    Checkout,
    /// Out of the main checkout into a worktree of its own.
    Worktree,
}

impl Handoff {
    pub(crate) fn parse(text: &str) -> Option<Self> {
        match text {
            "checkout" => Some(Self::Checkout),
            "worktree" => Some(Self::Worktree),
            _ => None,
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Checkout => "checkout",
            Self::Worktree => "worktree",
        }
    }
}

fn unknown(message: String) -> WorktreeError {
    WorktreeError {
        reason: "unknown",
        message,
    }
}

/// The branch the checkout has out and how many files it has changed. A
/// checkout on a detached HEAD is its own refusal: there is no branch to come
/// back to after a switch.
fn checkout_state(repo: &Path) -> Result<(String, u64), WorktreeError> {
    let branch = git_line(repo, &["symbolic-ref", "--quiet", "--short", "HEAD"]).map_err(|_| {
        WorktreeError {
            reason: "detached_checkout",
            message: format!(
                "the checkout {} is not on a branch, so there is nowhere to switch from",
                repo.display()
            ),
        }
    })?;
    let dirty = changed_files(repo).map_err(unknown)?;
    Ok((branch, dirty))
}

/// How many commits the checkout's HEAD has that no remote does.
fn unpushed(repo: &Path) -> Result<u64, WorktreeError> {
    // A repository with no remote at all has nothing to push to: every branch
    // is local by nature, which is not work a switch would put out of sight.
    let remotes = git_line(repo, &["remote"])
        .map_err(|message| unknown(format!("git remote failed: {message}")))?;
    if remotes.trim().is_empty() {
        return Ok(0);
    }
    let line = git_line(repo, &["rev-list", "--count", "HEAD", "--not", "--remotes"])
        .map_err(|message| unknown(format!("git rev-list failed: {message}")))?;
    line.trim()
        .parse::<u64>()
        .map_err(|_| unknown(format!("git rev-list answered '{line}'")))
}

/// Move a worktree thread's work into the repository's main checkout
/// `docs/orchestrator.md` *Worktree handoff*): the user takes over the branch
/// there.
///
/// Refused, never forced: a worktree with uncommitted or ignored files (removing
/// it would drop them), a checkout with uncommitted changes, and a checkout on
/// another branch that holds commits no remote has. Nothing is stashed,
/// rebased or reset, and the branch is never deleted, so every commit stays.
/// The worktree goes first (a branch cannot be checked out in two worktrees),
/// then the checkout switches to it and the thread opens there.
fn to_checkout(session_id: &str) -> Result<Value, WorktreeError> {
    let worktree = of_session(session_id).ok_or_else(|| WorktreeError {
        reason: "no_worktree",
        message: "this thread does not run in a worktree, so there is nothing to hand off"
            .to_owned(),
    })?;
    if !worktree.path.is_dir() {
        return Err(WorktreeError {
            reason: "not_git",
            message: format!("{} is gone", worktree.path.display()),
        });
    }
    let repo = main_checkout(&worktree.path).ok_or_else(|| WorktreeError {
        reason: "not_git",
        message: format!("{} is not a git worktree", worktree.path.display()),
    })?;
    let _source = super::lease::exclusive(&worktree.path)?;
    let _destination = super::lease::exclusive(&repo)?;
    if !super::coordination::sole_owner(&worktree, session_id)
        || worktree.workflow == Some(super::Workflow::FullStop)
    {
        return Err(WorktreeError {
            reason: "protected",
            message: "This worktree is shared or kept by Full Stop.".into(),
        });
    }
    let branch = worktree_branch(&worktree.path)?;
    let changed = changed_files(&worktree.path).map_err(unknown)?;
    if changed > 0 {
        return Err(WorktreeError {
            reason: "dirty",
            message: format!(
                "the worktree has {changed} uncommitted change(s); commit them in {} first, so the handoff moves every one of them",
                worktree.path.display()
            ),
        });
    }
    let ignored = ignored_files(&worktree.path).map_err(unknown)?;
    if !ignored.is_empty() {
        return Err(WorktreeError {
            reason: "ignored_files",
            message: format!(
                "the worktree holds ignored files that removing it would delete: {}",
                ignored.join(", ")
            ),
        });
    }
    // The user's checkout is read before anything moves, so a refusal leaves it
    // exactly as it was.
    let (checkout_branch, checkout_dirty) = checkout_state(&repo)?;
    if checkout_dirty > 0 {
        return Err(WorktreeError {
            reason: "dirty_checkout",
            message: format!(
                "the checkout {} has {checkout_dirty} uncommitted change(s); commit or stash them yourself first",
                repo.display()
            ),
        });
    }
    if checkout_branch != branch {
        let unpushed = unpushed(&repo)?;
        if unpushed > 0 {
            return Err(WorktreeError {
                reason: "unpushed_checkout",
                message: format!(
                    "the checkout is on {checkout_branch}, which has {unpushed} commit(s) no remote has; push them, or switch the checkout to {branch} yourself, first"
                ),
            });
        }
    }
    // A branch cannot be checked out in two worktrees, so the worktree goes
    // first. Only the worktree is removed: the branch and every commit stay.
    let path_text = worktree.path.to_string_lossy().into_owned();
    git(&repo, &["worktree", "remove", &path_text]).map_err(|message| {
        WorktreeError::failed(format!("git worktree remove failed: {message}"))
    })?;
    let _ = git(&repo, &["worktree", "prune"]);
    // The thread's folder is gone, so it opens in the checkout.
    let moved =
        crate::acp::session_move::move_session_unannounced(session_id, repo.clone()).is_ok();
    if moved {
        detach(session_id);
        crate::threads::status::notify_folder(session_id);
    }
    if let Some(record) = record_path(&worktree.path) {
        let _ = std::fs::remove_file(record);
    }
    if checkout_branch != branch
        && let Err(message) = git(&repo, &["switch", &branch])
    {
        // The worktree is gone and the branch is kept, so nothing is lost; the
        // checkout stayed where it was, and the answer says so instead of
        // failing after the move.
        return Ok(json!({
            "session_id": session_id,
            "moved": moved,
            "worktree_removed": true,
            "switched": false,
            "branch": branch,
            "path": repo,
            "detail": format!("the worktree was removed and {branch} kept, but the checkout could not switch to it: {message}"),
        }));
    }
    Ok(json!({
        "session_id": session_id,
        "moved": moved,
        "worktree_removed": true,
        "switched": true,
        "branch": branch,
        "path": repo,
    }))
}

/// Move a thread out of the repository's main checkout into a worktree of its
/// own: the user keeps their checkout, and the next delegate that runs there
/// does not edit it.
///
/// The worktree starts from the checkout's `HEAD` commit, so what the checkout
/// has committed comes with it. A checkout with uncommitted changes is refused:
/// they would stay behind, and the worktree would not have them.
fn to_worktree(
    session_id: &str,
    title: Option<&str>,
    branch: Option<&str>,
) -> Result<Value, WorktreeError> {
    if of_session(session_id).is_some() {
        return Err(WorktreeError {
            reason: "has_worktree",
            message: "this thread already runs in a worktree".to_owned(),
        });
    }
    let cwd = crate::checkpoints::thread_cwd(session_id).ok_or_else(|| WorktreeError {
        reason: "no_folder",
        message: "the thread has no folder to move".to_owned(),
    })?;
    let repo = main_checkout(&cwd).ok_or_else(|| WorktreeError {
        reason: "not_git",
        message: format!("{} is not in a git repository", cwd.display()),
    })?;
    let top = toplevel(&cwd).unwrap_or_else(|| cwd.clone());
    if !same_path(&top, &repo) {
        return Err(WorktreeError {
            reason: "not_checkout",
            message: format!(
                "the thread runs in {}, not in the repository's main checkout {}",
                top.display(),
                repo.display()
            ),
        });
    }
    let _source = super::lease::exclusive(&repo)?;
    let (checkout_branch, dirty) = checkout_state(&repo)?;
    if dirty > 0 {
        return Err(WorktreeError {
            reason: "dirty_checkout",
            message: format!(
                "the checkout has {dirty} uncommitted change(s); commit or discard them yourself first, so the worktree starts from what is committed"
            ),
        });
    }
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        branch: branch.map(str::to_owned),
        title: title.map(str::to_owned),
        base: Some("HEAD".to_owned()),
    })?;
    if crate::acp::session_move::move_session_unannounced(session_id, worktree.path.clone())
        .is_err()
    {
        // Nothing moved: the new worktree goes again, so the thread is where it
        // was and no empty checkout is left behind.
        let path_text = worktree.path.to_string_lossy().into_owned();
        let _ = git(&repo, &["worktree", "remove", &path_text]);
        let _ = git(&repo, &["worktree", "prune"]);
        if let Some(record) = record_path(&worktree.path) {
            let _ = std::fs::remove_file(record);
        }
        return Err(WorktreeError::failed(
            "the thread's folder could not be moved into the worktree, so nothing changed"
                .to_owned(),
        ));
    }
    attach(session_id, &worktree);
    crate::threads::status::notify_folder(session_id);
    Ok(json!({
        "session_id": session_id,
        "moved": true,
        "path": worktree.path,
        "branch": worktree.branch,
        "repo": repo,
        "base": worktree.base,
        "checkout_branch": checkout_branch,
    }))
}

/// `_rustcode/worktrees/handoff`: move a thread's work between the repository's
/// main checkout and a worktree of its own, refusing rather than forcing.
pub(crate) fn handoff(
    session_id: &str,
    to: Handoff,
    title: Option<&str>,
    branch: Option<&str>,
) -> Result<Value, WorktreeError> {
    match to {
        Handoff::Checkout => to_checkout(session_id),
        Handoff::Worktree => to_worktree(session_id, title, branch),
    }
    .map(|mut answer| {
        // The answer says which direction moved, so a caller reading two of
        // them never has to guess.
        if let Some(object) = answer.as_object_mut() {
            object.insert("to".into(), serde_json::json!(to.as_str()));
        }
        answer
    })
}
