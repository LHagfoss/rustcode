use super::git::{git, git_line, main_checkout};
use super::lifecycle::status_counts;
use super::threads::{move_threads_to_repo, of_session};
use super::{Record, WorktreeError, load_record, record_path, root, scripts};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

/// A commit `git cherry` marks `+` for the base branch: its sha and subject.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct CherryCommit {
    pub sha: String,
    pub subject: String,
}

/// What the worktree's state says about removing it once its pull request is
/// done (#3153). `safe` is only true when nothing in the worktree would be
/// lost.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct CleanupDecision {
    pub safe: bool,
    /// `dirty` or `unmerged` when it is not safe.
    pub reason: &'static str,
    /// The commits `git cherry` says the base branch does not have.
    pub unique: Vec<CherryCommit>,
}

/// Whether a merged delegate's worktree may go. A dirty worktree never may.
/// The commits `git cherry` marks `+` are unique to the branch, so they need one
/// of two proofs that their content is already on the base: the branch's tree
/// matches it (`git diff --quiet main branch`, which is what a squash merge
/// leaves when nothing else landed), or `merged_safe` says every one of them is
/// part of the merged pull request's head (a squash merge whose local `main`
/// has not caught up). A commit made after the pull request merged is in
/// neither, so it still blocks the cleanup.
pub(super) fn cleanup_decision(
    dirty: bool,
    unique: Vec<CherryCommit>,
    same_content: bool,
    merged_safe: bool,
) -> CleanupDecision {
    if dirty {
        return CleanupDecision {
            safe: false,
            reason: "dirty",
            unique,
        };
    }
    if unique.is_empty() || same_content || merged_safe {
        return CleanupDecision {
            safe: true,
            reason: "",
            unique,
        };
    }
    CleanupDecision {
        safe: false,
        reason: "unmerged",
        unique,
    }
}

/// Whether `branch` is one cleanup must never delete: the base it is compared
/// against, or the repository's default branch. The short forms catch
/// `origin/main` standing for `main`.
pub(super) fn protected_branch(branch: &str, base: &str, default: Option<&str>) -> bool {
    fn short(name: &str) -> &str {
        name.rsplit('/').next().unwrap_or(name)
    }
    branch == base
        || branch == short(base)
        || default.is_some_and(|default| branch == default || branch == short(default))
}

/// Ignored paths that are ordinary build output, which cleanup may delete.
const IGNORED_BUILD_DIRS: [&str; 10] = [
    "target",
    "node_modules",
    "dist",
    "build",
    ".turbo",
    ".next",
    ".cache",
    "coverage",
    ".venv",
    ".expo",
];
/// Files a harness writes into a worktree for itself, not the user's work:
/// Claude Code's per-checkout permission grants.
const HARNESS_LOCAL_FILES: [&str; 1] = [".claude/settings.local.json"];
/// Ignored entries one refusal names; the rest are counted.
const MAX_IGNORED_LISTED: usize = 20;

/// The ref a worktree's branch is compared against for cleanup: the branch it
/// was made from when that still exists, else `main` or `master`, else the base
/// commit it recorded.
fn cleanup_base(repo: &Path, record: Option<&Record>) -> Option<String> {
    let mut candidates: Vec<String> = Vec::new();
    if let Some(record) = record {
        if let Some(base_ref) = record.worktree.base_ref.clone() {
            candidates.push(base_ref);
        }
    }
    candidates.push("main".to_owned());
    candidates.push("master".to_owned());
    if let Some(record) = record {
        candidates.push(record.worktree.base.clone());
    }
    candidates.into_iter().find(|candidate| {
        !candidate.is_empty()
            && git_line(
                repo,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    &format!("{candidate}^{{commit}}"),
                ],
            )
            .is_ok()
    })
}

/// The commits `git cherry -v <base> <branch>` marks `+`: the ones the base
/// branch does not have, with their subjects. A git that cannot answer is an
/// error, never "no unique work".
pub(super) fn cherry_commits(
    repo: &Path,
    base: &str,
    branch: &str,
) -> Result<Vec<CherryCommit>, String> {
    let lines = git(repo, &["cherry", "-v", base, branch])
        .map_err(|message| format!("git cherry failed: {message}"))?;
    let mut unique = Vec::new();
    for line in lines.lines() {
        let Some(rest) = line.strip_prefix("+ ") else {
            continue;
        };
        let mut parts = rest.splitn(2, ' ');
        let sha = parts.next().unwrap_or("");
        if sha.is_empty() {
            return Err(format!("git cherry answered '{line}'"));
        }
        unique.push(CherryCommit {
            sha: sha.to_owned(),
            subject: parts.next().unwrap_or("").trim().to_owned(),
        });
    }
    Ok(unique)
}

/// Whether the branch's tree is already the base's tree.
pub(super) fn same_tree(repo: &Path, base: &str, branch: &str) -> Result<bool, String> {
    let tree = |reference: &str| git_line(repo, &["rev-parse", &format!("{reference}^{{tree}}")]);
    Ok(
        tree(base).map_err(|message| format!("git rev-parse failed: {message}"))?
            == tree(branch).map_err(|message| format!("git rev-parse failed: {message}"))?,
    )
}

/// Whether `sha` is part of `head`. A head git cannot resolve is not proof of
/// anything, so it answers false.
fn commit_reachable(repo: &Path, sha: &str, head: &str) -> bool {
    git_line(
        repo,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{head}^{{commit}}"),
        ],
    )
    .is_ok()
        && git(repo, &["merge-base", "--is-ancestor", sha, head]).is_ok()
}

/// Ignored files in the worktree that are not known build output, which
/// `git worktree remove` would delete silently. `target/`, `node_modules/` and
/// the like are expected; `.env.local`, notes and credentials are not.
pub(super) fn ignored_files(path: &Path) -> Result<Vec<String>, String> {
    let out = git(path, &["status", "--porcelain", "--ignored=matching"])
        .map_err(|message| format!("git status --ignored failed: {message}"))?;
    let mut others = std::collections::BTreeSet::new();
    let mut more = false;
    for line in out.lines() {
        let Some(entry) = line.strip_prefix("!! ") else {
            continue;
        };
        let entry = entry.trim_end_matches('/');
        // Any component counts: `apps/desktop/node_modules` and
        // `apps/desktop/src-tauri/target` are the same build output as the
        // root's, not a user file to refuse.
        if entry == "apps/desktop/src-tauri/gen"
            || entry.starts_with("apps/desktop/src-tauri/gen/")
            || entry
                .split('/')
                .any(|component| IGNORED_BUILD_DIRS.contains(&component))
            || harness_local(path, entry)
        {
            continue;
        }
        if others.len() >= MAX_IGNORED_LISTED {
            more = true;
            continue;
        }
        others.insert(entry.to_owned());
    }
    let mut listed: Vec<String> = others.into_iter().collect();
    if more {
        listed.push("...".to_owned());
    }
    Ok(listed)
}

/// Whether ignored `entry` holds only files a harness keeps for itself
/// ([`HARNESS_LOCAL_FILES`]): the file itself, or a folder (git lists an
/// ignored folder once) with nothing else in it.
fn harness_local(root: &Path, entry: &str) -> bool {
    if HARNESS_LOCAL_FILES.contains(&entry) {
        return true;
    }
    let prefix = format!("{entry}/");
    if !HARNESS_LOCAL_FILES
        .iter()
        .any(|file| file.starts_with(&prefix))
    {
        return false;
    }
    let mut stack = vec![root.join(entry)];
    while let Some(dir) = stack.pop() {
        let Ok(read) = std::fs::read_dir(&dir) else {
            return false;
        };
        for item in read.flatten() {
            let item_path = item.path();
            let Ok(kind) = item.file_type() else {
                return false;
            };
            if kind.is_dir() {
                stack.push(item_path);
                continue;
            }
            let relative = item_path
                .strip_prefix(root)
                .map(|relative| relative.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default();
            if !HARNESS_LOCAL_FILES.contains(&relative.as_str()) {
                return false;
            }
        }
    }
    true
}

/// The branch a worktree is on. A detached HEAD is its own refusal; a git that
/// cannot answer is `unknown`, never "not on a branch".
pub(super) fn worktree_branch(path: &Path) -> Result<String, WorktreeError> {
    match git_line(path, &["symbolic-ref", "--quiet", "--short", "HEAD"]) {
        Ok(branch) if !branch.is_empty() => Ok(branch),
        // `--quiet` exits 1 with no stderr for a detached HEAD.
        Ok(_) => Err(WorktreeError {
            reason: "detached",
            message: "the worktree is on a detached HEAD, so there is no branch to clean up"
                .to_owned(),
        }),
        Err(error) if error.trim().is_empty() => Err(WorktreeError {
            reason: "detached",
            message: "the worktree is on a detached HEAD, so there is no branch to clean up"
                .to_owned(),
        }),
        Err(error) => Err(WorktreeError {
            reason: "unknown",
            message: format!("git symbolic-ref failed: {error}"),
        }),
    }
}

/// The pull request that heads the branch a worktree is on now, when that is
/// not the branch the caller named. A delegate may rename its branch (`git
/// branch -m`) to the name its task asked for, which leaves the caller's
/// recorded branch stale; the caller looks the pull request up for the branch
/// on the worktree, as `thread_status` does, and passes it here.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct RenamedPull {
    /// The branch the worktree is on now, which this pull request heads.
    pub branch: String,
    pub number: Option<u64>,
    /// The commit the pull request is at; empty when gh answered without one.
    pub head_sha: String,
    pub merged: bool,
}

/// Whether `branch` holds nothing of its own: `git cherry` finds no commit, or
/// every one it finds is part of `head` (the merged pull request, whose commits
/// a renamed branch keeps). A branch git cannot read is kept.
fn branch_is_covered(repo: &Path, base: &str, branch: &str, head: Option<&str>) -> bool {
    let Ok(unique) = cherry_commits(repo, base, branch) else {
        return false;
    };
    unique.is_empty()
        || head
            .filter(|head| !head.trim().is_empty())
            .is_some_and(|head| {
                unique
                    .iter()
                    .all(|commit| commit_reachable(repo, &commit.sha, head))
            })
}

/// [`cleanup`] for a caller that read its pull request earlier: a delegate may
/// have renamed its branch since, leaving the recorded name stale. The
/// worktree's branch now is the one cleanup compares against, so its pull
/// request is read here, as `thread_status` reads it, and cleanup accepts the
/// rename only when that pull request merged and nothing would be lost. Runs
/// on a blocking thread. This is the body of `_rustcode/worktrees/cleanup` and
/// of an outside agent's `cleanup_worktree`.
pub(crate) async fn cleanup_resolving_rename(
    path: PathBuf,
    branch: Option<String>,
    head_sha: Option<String>,
    merged: bool,
) -> Result<Result<Value, WorktreeError>, tokio::task::JoinError> {
    resolve_and_clean(path, branch, head_sha, merged, None).await
}

async fn resolve_and_clean(
    path: PathBuf,
    branch: Option<String>,
    head_sha: Option<String>,
    merged: bool,
    automatic: Option<(String, super::Worktree)>,
) -> Result<Result<Value, WorktreeError>, tokio::task::JoinError> {
    let probe = path.clone();
    let renamed =
        match tokio::task::spawn_blocking(move || crate::pull::requests::current_branch(&probe))
            .await
        {
            Ok(Some(now))
                if branch
                    .as_deref()
                    .is_some_and(|asked| !asked.trim().is_empty() && asked != now) =>
            {
                match crate::pull::requests::for_branch(&path, &now).await {
                    Ok(Some(pull)) => Some(RenamedPull {
                        branch: now,
                        number: Some(pull.number),
                        head_sha: pull.head_sha,
                        merged: pull.merged,
                    }),
                    // No pull request on it, or gh could not answer: cleanup
                    // refuses the changed branch instead of guessing what it is.
                    Ok(None) | Err(_) => None,
                }
            }
            _ => None,
        };
    tokio::task::spawn_blocking(move || {
        if let Some((id, tree)) = automatic {
            let _lease = super::lease::exclusive(&path)?;
            if !super::coordination::sole_owner(&tree, &id)
                || scripts::in_use(&path)
                || git_line(&path, &["rev-parse", "HEAD"]).ok().as_deref() != head_sha.as_deref()
            {
                return Err(WorktreeError {
                    reason: "active",
                    message: "Worktree changed or is still in use".into(),
                });
            }
            return cleanup_present(
                &path,
                branch.as_deref(),
                head_sha.as_deref(),
                merged,
                renamed.as_ref(),
            );
        }
        cleanup(
            &path,
            branch.as_deref(),
            head_sha.as_deref(),
            merged,
            renamed.as_ref(),
        )
    })
    .await
}

/// Whether a thread's worktree is due for cleanup after its linked pull
/// request merged: only when the worktree sits exactly at the merged head, so
/// a pull request the thread merely linked (another thread's, or one it
/// reviews) never removes its own work, and neither does a commit made after
/// the merge.
pub(super) fn merged_cleanup_due(
    snapshot: &crate::pull::watch::Snapshot,
    worktree_head: &str,
) -> bool {
    snapshot.state == "merged"
        && !snapshot.head.trim().is_empty()
        && snapshot.head.trim() == worktree_head.trim()
}

/// Clean up the worktrees of threads whose own pull request merged, without
/// waiting for an agent to call `cleanup_worktree`: threads forgot to, and
/// merged worktrees piled up. It runs the same [`cleanup`], so a dirty
/// worktree, unpushed commits or ignored files that are not build output
/// still refuse it, and the thread moves back to its repository. A thread
/// with a turn running or waiting on the user is left for a later round;
/// each merged head is tried once per thread and engine, so a refusal is not retried
/// every 30 seconds.
pub(crate) async fn clean_merged(
    watches: &[crate::pull::watch::Watch],
    tried: &mut std::collections::HashSet<(String, String)>,
) {
    use crate::threads::status::is_active;
    for watch in watches {
        let Some(snapshot) = watch.snapshot.as_ref() else {
            continue;
        };
        let key = (watch.session_id.clone(), snapshot.head.clone());
        if snapshot.state != "merged" || tried.contains(&key) {
            continue;
        }
        let Some(worktree) = of_session(&watch.session_id) else {
            continue;
        };
        if is_active(&watch.session_id) {
            continue;
        }
        if worktree.workflow == Some(super::Workflow::FullStop)
            || !super::coordination::sole_owner(&worktree, &watch.session_id)
        {
            continue;
        }
        let probe = worktree.path.clone();
        let head = tokio::task::spawn_blocking(move || git_line(&probe, &["rev-parse", "HEAD"]))
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default();
        if !merged_cleanup_due(snapshot, &head) {
            tried.insert(key);
            continue;
        }
        if is_active(&watch.session_id) || checkout_active(&worktree.path) {
            continue;
        }
        let cleaned = resolve_and_clean(
            worktree.path.clone(),
            Some(worktree.branch.clone()),
            Some(snapshot.head.clone()),
            true,
            Some((watch.session_id.clone(), worktree.clone())),
        )
        .await;
        if matches!(&cleaned, Ok(Err(error)) if error.reason == "active") {
            continue;
        }
        tried.insert(key);
        let outcome = match &cleaned {
            Ok(Ok(answer)) if worktree.workflow == Some(super::Workflow::FullSend) => {
                if answer["branch_removed"] != true || of_session(&watch.session_id).is_some() {
                    let _ = crate::threads::status::set(&watch.session_id, "review");
                    "incomplete"
                } else if crate::threads::status::set(&watch.session_id, "done").is_err() {
                    "settlement_failed"
                } else {
                    "removed"
                }
            }
            Ok(Ok(_)) => "removed",
            Ok(Err(refusal)) => refusal.reason,
            Err(_) => "failed",
        };
        crate::logger::operational_event(
            "worktree.auto_cleanup",
            json!({
                "session_id": watch.session_id,
                "pull_request": watch.number,
                "branch": worktree.branch,
                "outcome": outcome,
            }),
        );
    }
}

pub(super) fn checkout_active(path: &Path) -> bool {
    load_record(path).is_some_and(|record| {
        record.session_ids.iter().any(|id| {
            crate::threads::status::is_active(id) || crate::tools::has_background_tasks(id)
        })
    })
}

fn managed(path: &Path) -> bool {
    root()
        .and_then(|root| std::fs::canonicalize(root).ok())
        .is_some_and(|root| path.starts_with(&root) && path != root)
}

fn not_managed() -> WorktreeError {
    WorktreeError {
        reason: "not_managed",
        message: "only worktrees under RustCode's worktrees folder can be cleaned up".to_owned(),
    }
}

/// [`cleanup`] for a worktree whose folder is already gone: nothing
/// uncommitted is left to lose, so git's record of it is pruned and its branch
/// deleted under the same proofs, read in the repository its record names.
fn cleanup_gone(
    path: &Path,
    expected_branch: Option<&str>,
    pr_head: Option<&str>,
    pr_merged: bool,
) -> Result<Value, WorktreeError> {
    let parent = path
        .parent()
        .and_then(|parent| std::fs::canonicalize(parent).ok());
    let Some(path) = parent
        .zip(path.file_name())
        .map(|(parent, name)| parent.join(name))
    else {
        return Err(WorktreeError::failed(format!(
            "invalid path: {} does not exist",
            path.display()
        )));
    };
    if !managed(&path) {
        return Err(not_managed());
    }
    let record = load_record(&path).ok_or_else(|| {
        WorktreeError::failed(format!(
            "{} is already gone and RustCode has no record of its repository",
            path.display()
        ))
    })?;
    let repo = record.worktree.repo.clone();
    if !repo.is_dir() {
        return Err(WorktreeError::failed(format!(
            "the repository {} is gone",
            repo.display()
        )));
    }
    let branch = expected_branch
        .filter(|branch| !branch.trim().is_empty())
        .unwrap_or(&record.worktree.branch)
        .to_owned();
    let _ = git(&repo, &["worktree", "prune"]);
    let forget = || {
        move_threads_to_repo(&record.session_ids, &repo);
        if let Some(file) = record_path(&path) {
            let _ = std::fs::remove_file(file);
        }
    };
    let branch_ref = format!("refs/heads/{branch}");
    if git(&repo, &["rev-parse", "--verify", "--quiet", &branch_ref]).is_err() {
        forget();
        return Ok(
            json!({ "removed": true, "already_gone": true, "branch": branch, "branch_removed": false }),
        );
    }
    let Some(base) = cleanup_base(&repo, Some(&record)) else {
        return Err(WorktreeError {
            reason: "no_base",
            message: "no base branch to compare the worktree against".to_owned(),
        });
    };
    let default_branch = git_line(&repo, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok();
    if protected_branch(&branch, &base, default_branch.as_deref()) {
        forget();
        return Ok(
            json!({ "removed": true, "already_gone": true, "branch": branch, "branch_removed": false }),
        );
    }
    let unknown = |message: String| WorktreeError {
        reason: "unknown",
        message,
    };
    let unique = cherry_commits(&repo, &base, &branch).map_err(unknown)?;
    let same_content = same_tree(&repo, &base, &branch).map_err(unknown)?;
    let merged_safe = pr_merged
        && match pr_head.filter(|head| !head.trim().is_empty()) {
            Some(head) => unique
                .iter()
                .all(|commit| commit_reachable(&repo, &commit.sha, head)),
            None => unique.is_empty(),
        };
    let decision = cleanup_decision(false, unique, same_content, merged_safe);
    if !decision.safe {
        return Err(WorktreeError {
            reason: decision.reason,
            message: format!(
                "the worktree folder is already gone, but {branch} has {} commit(s) that are not on {base} and are not part of the merged pull request: {}; the branch was kept",
                decision.unique.len(),
                decision
                    .unique
                    .iter()
                    .map(|commit| commit.subject.as_str())
                    .collect::<Vec<_>>()
                    .join("; ")
            ),
        });
    }
    if let Ok(head) = git_line(&repo, &["rev-parse", &branch_ref]) {
        for session_id in &record.session_ids {
            crate::data_store::record_thread_outcome(session_id, &branch, &head);
        }
    }
    forget();
    let branch_removed = git(&repo, &["branch", "-D", &branch]).is_ok();
    Ok(json!({
        "removed": true,
        "already_gone": true,
        "branch": branch,
        "branch_removed": branch_removed,
        "base": base,
        "commit_count": decision.unique.len(),
    }))
}

/// Remove a merged delegate's worktree and branch (#3153), refusing when the
/// worktree is dirty, its commits are not on the base branch, it is on a
/// different branch than the caller named, or it holds ignored files that are
/// not build output. Unlike [`super::remove`], a squash merge is not mistaken for lost
/// work: the pull request's merged state (read by the caller) counts only for
/// the commits that are part of its head. The branch is deleted with `-D`,
/// which the decision above makes safe.
///
/// A branch the delegate renamed after the caller read its pull request is
/// accepted when `renamed` names the branch the worktree is on now, its pull
/// request merged, and the worktree is clean with every commit part of that
/// pull request's head. The branch it was recorded on goes too when it still
/// exists and holds nothing unique.
pub(super) fn cleanup(
    path: &Path,
    expected_branch: Option<&str>,
    pr_head: Option<&str>,
    pr_merged: bool,
    renamed: Option<&RenamedPull>,
) -> Result<Value, WorktreeError> {
    if !path.exists() {
        return cleanup_gone(path, expected_branch, pr_head, pr_merged);
    }
    let path = std::fs::canonicalize(path)
        .map_err(|error| WorktreeError::failed(format!("invalid path: {error}")))?;
    if !managed(&path) {
        return Err(not_managed());
    }
    let _lease = super::lease::exclusive(&path)?;
    cleanup_present(&path, expected_branch, pr_head, pr_merged, renamed)
}

fn cleanup_present(
    path: &Path,
    expected_branch: Option<&str>,
    pr_head: Option<&str>,
    pr_merged: bool,
    renamed: Option<&RenamedPull>,
) -> Result<Value, WorktreeError> {
    let path = std::fs::canonicalize(path).map_err(|e| WorktreeError::failed(e.to_string()))?;
    if !managed(&path) {
        return Err(not_managed());
    }
    let record = load_record(&path);
    if record.as_ref().is_some_and(|r| {
        r.worktree.workflow == Some(super::Workflow::FullStop)
            || r.session_ids.iter().any(|id| super::protected(id))
    }) {
        return Err(WorktreeError {
            reason: "protected",
            message: "Full Stop keeps this worktree. Remove it manually when ready.".into(),
        });
    }
    let repo = main_checkout(&path).ok_or_else(|| WorktreeError {
        reason: "not_git",
        message: format!("{} is not a git worktree", path.display()),
    })?;
    let branch = worktree_branch(&path)?;
    let Some(base) = cleanup_base(&repo, record.as_ref()) else {
        return Err(WorktreeError {
            reason: "no_base",
            message: "no base branch to compare the worktree against".to_owned(),
        });
    };
    let default_branch = git_line(&repo, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok();
    if protected_branch(&branch, &base, default_branch.as_deref()) {
        return Err(WorktreeError {
            reason: "protected_branch",
            message: format!("{branch} is the base or default branch; it is never deleted"),
        });
    }
    let unknown = |message: String| WorktreeError {
        reason: "unknown",
        message,
    };
    let (dirty, _, _) = status_counts(&path, &base).map_err(unknown)?;
    let unique = cherry_commits(&repo, &base, &branch).map_err(unknown)?;
    let same_content = same_tree(&repo, &base, &branch).map_err(unknown)?;
    // The caller cleaned up the worktree it read the pull request for. A
    // delegate that renamed or switched its branch must not take the new one
    // down with it, unless the branch it is on now is the head of a merged pull
    // request and nothing here would be lost.
    let recorded_branch = match expected_branch.filter(|expected| !expected.trim().is_empty()) {
        Some(expected) if expected != branch => {
            let refusal = |hint: String| WorktreeError {
                reason: "branch_changed",
                message: format!(
                    "the worktree is on {branch}, not {expected}; nothing was removed ({hint})"
                ),
            };
            let Some(pull) = renamed.filter(|pull| pull.branch == branch) else {
                return Err(refusal(format!(
                    "no pull request was found for {branch}, so it is not known to be merged"
                )));
            };
            if !pull.merged {
                return Err(refusal(match pull.number {
                    Some(number) => format!("pull request #{number} for {branch} is not merged"),
                    None => format!("the pull request for {branch} is not merged"),
                }));
            }
            if dirty {
                return Err(refusal(
                    "the worktree has uncommitted changes; commit or discard them first".to_owned(),
                ));
            }
            // The branch↔pull request proof: HEAD is the merged head, or every
            // local commit is already in it (an ancestor, or the same patch,
            // which `git cherry <head> <branch>` reports as absent). An empty
            // `git cherry <base> <branch>` alone is no proof: it says nothing
            // about the pull request, and a head that cannot be read is no
            // proof either, so both fail closed.
            let pr_head = pull.head_sha.trim();
            let head_matches = !pr_head.is_empty()
                && git_line(&path, &["rev-parse", "HEAD"]).is_ok_and(|head| head == pr_head);
            let missing = if pr_head.is_empty() {
                None
            } else {
                Some(cherry_commits(&repo, pr_head, &branch).map_err(unknown)?)
            };
            let covered =
                head_matches || missing.as_ref().is_some_and(|missing| missing.is_empty());
            if !covered {
                let hint = match missing.as_deref() {
                    Some(commits) if !commits.is_empty() => format!(
                        "{} commit(s) are not part of it: {}",
                        commits.len(),
                        commits
                            .iter()
                            .map(|commit| commit.subject.as_str())
                            .collect::<Vec<_>>()
                            .join("; ")
                    ),
                    _ => "no merged head is known for it".to_owned(),
                };
                return Err(refusal(format!(
                    "{branch} is not provably its merged pull request's branch: {hint}"
                )));
            }
            Some(expected.to_owned())
        }
        _ => None,
    };
    // The PR merged proves its content is on the base, not that a commit made
    // after its head is. Without a head to check against, only the other proofs count.
    let merged_safe = if recorded_branch.is_some() {
        true
    } else {
        pr_merged
            && match pr_head.filter(|head| !head.trim().is_empty()) {
                Some(head) => unique
                    .iter()
                    .all(|commit| commit_reachable(&repo, &commit.sha, head)),
                None => unique.is_empty(),
            }
    };
    let decision = cleanup_decision(dirty, unique, same_content, merged_safe);
    if !decision.safe {
        let message = match decision.reason {
            "dirty" => {
                "the worktree has uncommitted changes; commit or discard them first".to_owned()
            }
            _ => format!(
                "{} commit(s) are not on {base} and are not part of the merged pull request: {}",
                decision.unique.len(),
                decision
                    .unique
                    .iter()
                    .map(|commit| commit.subject.as_str())
                    .collect::<Vec<_>>()
                    .join("; ")
            ),
        };
        return Err(WorktreeError {
            reason: decision.reason,
            message,
        });
    }
    let ignored = ignored_files(&path).map_err(unknown)?;
    if !ignored.is_empty() {
        return Err(WorktreeError {
            reason: "ignored_files",
            message: format!(
                "the worktree holds ignored files that removing it would delete: {}",
                ignored.join(", ")
            ),
        });
    }
    if checkout_active(&path) {
        return Err(WorktreeError {
            reason: "active",
            message: "A thread is still using this checkout. Wait for its turn to finish.".into(),
        });
    }
    // The code stays in git; record where, on every thread that ran here,
    // before the checkout goes.
    if let (Some(record), Ok(head)) = (record.as_ref(), git_line(&path, &["rev-parse", "HEAD"])) {
        for session_id in &record.session_ids {
            crate::data_store::record_thread_outcome(session_id, &branch, &head);
        }
    }
    let path_text = path.to_string_lossy().into_owned();
    if path.exists() {
        scripts::on_worktree_removing(&repo, &path);
        git(&repo, &["worktree", "remove", &path_text]).map_err(|message| {
            WorktreeError::failed(format!("git worktree remove failed: {message}"))
        })?;
    }
    let _ = git(&repo, &["worktree", "prune"]);
    // The threads that ran here move back to the repository before the branch goes.
    if let Some(record) = record.as_ref() {
        move_threads_to_repo(&record.session_ids, &repo);
    }
    let branch_removed = git(&repo, &["branch", "-D", &branch]).is_ok();
    // The branch the worktree was recorded on can still point at the same
    // commits after a rename. Remove it too when it holds nothing unique, so a
    // delegate that renamed leaves neither branch behind.
    let recorded_branch_removed = recorded_branch.as_deref().is_some_and(|expected| {
        !protected_branch(expected, &base, default_branch.as_deref())
            && git(
                &repo,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    &format!("refs/heads/{expected}"),
                ],
            )
            .is_ok()
            && branch_is_covered(
                &repo,
                &base,
                expected,
                renamed.map(|pull| pull.head_sha.as_str()),
            )
            && git(&repo, &["branch", "-D", expected]).is_ok()
    });
    if let Some(record) = record_path(&path) {
        let _ = std::fs::remove_file(record);
    }
    let mut answer = json!({
        "removed": true,
        "branch": branch,
        "branch_removed": branch_removed,
        "base": base,
        "commit_count": decision.unique.len(),
    });
    if let Some(expected) = recorded_branch {
        answer["recorded_branch"] = json!(expected);
        answer["recorded_branch_removed"] = json!(recorded_branch_removed);
    }
    Ok(answer)
}
