use super::git::{
    branch_exists, branch_tip, changed_files, git, git_line, main_checkout, same_path, valid_branch,
};
use super::threads::move_threads_to_repo;
use super::{
    Record, Worktree, WorktreeError, include, load_record, record_path, repo_name, root,
    save_record, scripts,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

/// Lowercase ASCII words joined by `-`, at most `limit` bytes, cut at a word.
pub(super) fn slugify(text: &str, limit: usize) -> String {
    let mut slug = String::new();
    for word in text
        .split(|character: char| !character.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
    {
        let word = word.to_ascii_lowercase();
        let extra = word.len() + usize::from(!slug.is_empty());
        if slug.len() + extra > limit {
            if slug.is_empty() {
                slug.push_str(&word[..limit.min(word.len())]);
            }
            break;
        }
        if !slug.is_empty() {
            slug.push('-');
        }
        slug.push_str(&word);
    }
    slug
}

/// `<type>/<slug>` for a thread titled `title`: the type from the title's
/// leading verb, the slug from its other words, short filler dropped.
pub(super) fn branch_from_title(title: &str) -> String {
    const FILLER: &[&str] = &[
        "a", "an", "the", "to", "of", "for", "and", "in", "on", "with", "into", "from", "by", "at",
        "please", "some",
    ];
    let words: Vec<String> = title
        .split(|character: char| !character.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(str::to_ascii_lowercase)
        .collect();
    let (kind, skip) = match words.first().map(String::as_str) {
        Some("fix" | "fixes" | "fixed" | "repair" | "resolve" | "bug") => ("fix", 1),
        Some("doc" | "docs" | "document" | "documentation") => ("docs", 1),
        Some("refactor" | "clean" | "cleanup" | "simplify" | "rename" | "move") => ("refactor", 1),
        Some("test" | "tests") => ("test", 1),
        Some("perf" | "speed" | "optimize" | "optimise") => ("perf", 1),
        Some("chore" | "bump" | "update" | "upgrade") => ("chore", 1),
        Some("add" | "adds" | "implement" | "create" | "make" | "build" | "support" | "feat") => {
            ("feat", 1)
        }
        _ => ("feat", 0),
    };
    let rest: Vec<&str> = words
        .iter()
        .skip(skip)
        .map(String::as_str)
        .filter(|word| !FILLER.contains(word))
        .collect();
    let mut slug = slugify(&rest.join(" "), 40);
    if slug.is_empty() {
        slug = "thread".to_owned();
    }
    format!("{kind}/{slug}")
}

/// `base`, else `base-2`, `base-3`, … the first that `taken` refuses.
fn deduplicate(base: &str, taken: impl Fn(&str) -> bool) -> String {
    if !taken(base) {
        return base.to_owned();
    }
    (2..1000)
        .map(|n| format!("{base}-{n}"))
        .find(|candidate| !taken(candidate))
        .unwrap_or_else(|| format!("{base}-{}", chrono::Utc::now().timestamp()))
}

/// The branch a new worktree of `repo` titled `title` gets.
fn suggest_branch(repo: &Path, title: &str) -> String {
    deduplicate(&branch_from_title(title), |name| branch_exists(repo, name))
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, agent_client_protocol::JsonRpcRequest)]
#[request(method = "_rustcode/worktrees/create", response = serde_json::Value)]
pub(crate) struct CreateRequest {
    pub repo: PathBuf,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub base: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, agent_client_protocol::JsonRpcRequest)]
#[request(method = "_rustcode/worktrees/list", response = serde_json::Value)]
pub(crate) struct ListRequest {
    pub repo: PathBuf,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, agent_client_protocol::JsonRpcRequest)]
#[request(method = "_rustcode/worktrees/remove", response = serde_json::Value)]
pub(crate) struct RemoveRequest {
    pub path: PathBuf,
    #[serde(default)]
    pub force: bool,
}

/// Read the local git state of these worktrees: branch, ahead/behind the
/// ref each one tracks, changed files and last commit. Answers `{ worktrees }`,
/// one row per path, with `exists: false` for one that is gone.
#[derive(Debug, Clone, Default, Serialize, Deserialize, agent_client_protocol::JsonRpcRequest)]
#[serde(rename_all = "camelCase")]
#[request(method = "_rustcode/worktrees/state", response = serde_json::Value)]
pub(crate) struct StateRequest {
    pub paths: Vec<PathBuf>,
}

/// Move a thread's work between the repository's main checkout and a worktree
/// of its own. `to` is `checkout` or `worktree`; `title` and `branch`
/// name the worktree a `worktree` handoff creates. Answers the move, or a
/// refusal with `error.data.reason`; nothing is stashed, rebased or reset.
#[derive(Debug, Clone, Default, Serialize, Deserialize, agent_client_protocol::JsonRpcRequest)]
#[serde(rename_all = "camelCase")]
#[request(method = "_rustcode/worktrees/handoff", response = serde_json::Value)]
pub(crate) struct HandoffRequest {
    pub session_id: String,
    pub to: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
}

/// Create a worktree of `repo` on a new branch (or an existing one that no
/// worktree has checked out).
pub(crate) fn create(request: &CreateRequest) -> Result<Worktree, WorktreeError> {
    let repo = std::fs::canonicalize(&request.repo)
        .map_err(|error| WorktreeError::failed(format!("invalid repo: {error}")))?;
    let repo = main_checkout(&repo).ok_or_else(|| WorktreeError {
        reason: "not_git",
        message: format!("{} is not in a git repository", repo.display()),
    })?;
    let base_ref = request
        .base
        .clone()
        .filter(|base| !base.trim().is_empty())
        .unwrap_or_else(|| "HEAD".to_owned());
    if base_ref.starts_with('-') {
        return Err(WorktreeError::failed("invalid base"));
    }
    let base = git_line(
        &repo,
        &["rev-parse", "--verify", &format!("{base_ref}^{{commit}}")],
    )
    .map_err(|_| WorktreeError {
        reason: "no_base",
        message: format!("{base_ref} does not name a commit"),
    })?;
    // `HEAD` is remembered as the branch it pointed at, so remove can tell
    // whether the thread's branch landed there since.
    let named_base = if base_ref == "HEAD" {
        git_line(&repo, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok()
    } else {
        Some(base_ref.clone())
    };
    let (branch, existing) = match request.branch.as_deref().map(str::trim) {
        Some(branch) if !branch.is_empty() => {
            if !valid_branch(&repo, branch) {
                return Err(WorktreeError::failed(format!(
                    "'{branch}' is not a valid branch name"
                )));
            }
            (branch.to_owned(), branch_exists(&repo, branch))
        }
        _ => (
            suggest_branch(&repo, request.title.as_deref().unwrap_or("")),
            false,
        ),
    };
    let parent = root()
        .ok_or_else(|| WorktreeError::failed("no config directory"))?
        .join(repo_name(&repo));
    std::fs::create_dir_all(&parent).map_err(|error| WorktreeError::failed(error.to_string()))?;
    let slug = deduplicate(&slugify(&branch, 80), |slug| {
        parent.join(slug).exists() || parent.join(format!(".{slug}.json")).exists()
    });
    let path = parent.join(&slug);
    let path_text = path.to_string_lossy().into_owned();
    // Remembered so a failed add undoes only what it made itself.
    let path_existed = path.exists();
    if !existing && let Err(message) = git(&repo, &["branch", "--no-track", &branch, &base]) {
        return Err(WorktreeError::failed(format!(
            "git branch failed: {message}"
        )));
    }
    if let Err(message) = git(&repo, &["worktree", "add", &path_text, &branch]) {
        // A failed add can leave its new branch and a half-made checkout
        // behind; clearing them keeps the name free for the retry.
        abandon_create(&repo, &path, path_existed, &branch, !existing, &base);
        return Err(WorktreeError::failed(format!(
            "git worktree add failed: {message}"
        )));
    }
    let path = std::fs::canonicalize(&path).unwrap_or(path);
    let worktree = Worktree {
        path,
        branch,
        repo,
        base,
        base_ref: named_base,
        workflow: None,
        created_at: chrono::Utc::now().to_rfc3339(),
    };
    save_record(&Record {
        worktree: worktree.clone(),
        session_ids: Vec::new(),
    });
    match include::copy_included_files(&worktree.repo, &worktree.path) {
        Ok(summary) if !summary.copied.is_empty() || !summary.skipped.is_empty() => {
            crate::dbg_log!(
                "[worktrees] .worktreeinclude copied {} file(s) ({} skipped) into {}",
                summary.copied.len(),
                summary.skipped.len(),
                worktree.path.display()
            );
        }
        Ok(_) => {}
        Err(error) => {
            crate::dbg_log!(
                "[worktrees] .worktreeinclude copy skipped for {}: {error}",
                worktree.path.display()
            );
        }
    }
    scripts::on_worktree_created(&worktree.repo, &worktree.path);
    Ok(worktree)
}

/// Undo what a failed `git worktree add` made, so the next attempt gets the
/// same branch name and leaves no half-made checkout behind.
///
/// `git worktree add` registers the worktree and checks it out before the step
/// that can fail (a failing post-checkout hook, say), so a failure can leave a
/// live worktree holding the branch. Only what this call made is touched:
/// `path_existed` says whether the path was there before the add, `branch` is
/// the one the add asked for, and `created_branch` whether this call made it.
fn abandon_create(
    repo: &Path,
    path: &Path,
    path_existed: bool,
    branch: &str,
    created_branch: bool,
    base: &str,
) {
    if !path_existed && let Err(error) = remove_leftover_worktree(repo, path, branch) {
        crate::dbg_log!(
            "[worktrees] a failed add left {} and it could not be removed: {error}",
            path.display()
        );
    }
    // The worktree has to be gone first: git refuses to delete a branch that
    // one still has checked out.
    if created_branch && let Err(error) = delete_created_branch(repo, branch, base) {
        crate::dbg_log!(
            "[worktrees] a failed add left the branch {branch} and it could not be deleted: {error}"
        );
    }
}

/// The checkout of `dir`'s repository that has `branch` checked out: the main
/// checkout or any of its worktrees.
pub(crate) fn checkout_of_branch(dir: &Path, branch: &str) -> Option<PathBuf> {
    let listed = git(dir, &["worktree", "list", "--porcelain"]).ok()?;
    checkout_in_porcelain(&listed, branch)
}

pub(super) fn checkout_in_porcelain(porcelain: &str, branch: &str) -> Option<PathBuf> {
    let expected = format!("branch refs/heads/{branch}");
    porcelain.split("\n\n").find_map(|block| {
        block.lines().any(|line| line == expected).then(|| {
            block
                .lines()
                .find_map(|line| line.strip_prefix("worktree "))
                .map(PathBuf::from)
        })?
    })
}

/// Remove the worktree a failed add registered at `path`, if git registered
/// one there for `branch`. Nothing else at that path is touched: a worktree on
/// another branch is someone else's, however the paths came to collide.
pub(super) fn remove_leftover_worktree(
    repo: &Path,
    path: &Path,
    branch: &str,
) -> Result<(), String> {
    let listed = git(repo, &["worktree", "list", "--porcelain"])?;
    let expected = format!("refs/heads/{branch}");
    let field = |block: &str, prefix: &str| {
        block
            .lines()
            .find_map(|line| line.strip_prefix(prefix))
            .map(str::to_owned)
    };
    let ours = listed.split("\n\n").any(|block| {
        field(block, "worktree ").is_some_and(|listed| same_path(Path::new(&listed), path))
            && field(block, "branch ").as_deref() == Some(expected.as_str())
    });
    if !ours {
        return Ok(());
    }
    let path_text = path.to_string_lossy();
    // Plain first, then `--force` for a half-made checkout git would otherwise
    // keep: its files are this call's checkout of a branch nothing has
    // committed to, so there is nothing of anyone's in them to lose.
    for force in [false, true] {
        let mut args = vec!["worktree", "remove"];
        if force {
            args.push("--force");
        }
        args.push(path_text.as_ref());
        if git(repo, &args).is_ok() {
            return Ok(());
        }
    }
    // A worktree `worktree remove` will not take still holds a registration;
    // drop the directory and prune that entry.
    if let Err(error) = std::fs::remove_dir_all(path)
        && path.exists()
    {
        return Err(format!("could not remove {}: {error}", path.display()));
    }
    git(repo, &["worktree", "prune"]).map(|_| ())
}

/// Delete `branch`, which this call made, once its failed add is undone.
/// It still points at `base`, so no commit can be lost; a branch whose tip
/// moved is left alone, since something else is working on it.
pub(super) fn delete_created_branch(repo: &Path, branch: &str, base: &str) -> Result<(), String> {
    // A branch that is already gone is nothing to undo.
    let Some(tip) = branch_tip(repo, branch) else {
        return Ok(());
    };
    if tip != base {
        return Err("its tip is no longer the base commit".to_owned());
    }
    // `-d` refuses a branch `HEAD` does not contain, which a base that is not
    // an ancestor of `HEAD` legitimately is; the tip is still `base`,
    // checked again below, so forcing the delete loses nothing.
    if git(repo, &["branch", "-d", branch]).is_ok() {
        return Ok(());
    }
    if branch_tip(repo, branch).as_deref() != Some(base) {
        return Err("its tip is no longer the base commit".to_owned());
    }
    git(repo, &["branch", "-D", branch]).map(|_| ())
}

/// A worktree's local state: how many files it has changed, and how far HEAD is
/// from the ref it tracks.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Status {
    pub dirty_files: u64,
    /// Commits HEAD has that `against` does not, and the reverse: `None` when
    /// there is nothing to compare against.
    pub ahead: Option<u64>,
    pub behind: Option<u64>,
    pub against: Option<String>,
}

/// The ref a worktree's HEAD is counted against: the branch it tracks, else the
/// `origin/<branch>` of the same name, else the `base` it branched from.
fn tracking_ref(path: &Path, base: &str) -> Option<String> {
    if let Ok(name) = git_line(path, &["rev-parse", "--abbrev-ref", "@{upstream}"]) {
        let name = name.trim();
        // A branch with no upstream answers `@{upstream}` on stderr and this
        // string on stdout in some git versions, so it is not a ref.
        if !name.is_empty() && name != "@{upstream}" {
            return Some(name.to_owned());
        }
    }
    if let Ok(branch) = git_line(path, &["symbolic-ref", "--quiet", "--short", "HEAD"]) {
        let origin = format!("origin/{branch}");
        if git_line(
            path,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{origin}^{{commit}}"),
            ],
        )
        .is_ok()
        {
            return Some(origin);
        }
    }
    (!base.trim().is_empty()).then(|| base.to_owned())
}

/// The worktree's state. A git that cannot answer is an error, never
/// "clean": removal must not proceed on an unknown state.
fn status_detail(path: &Path, base: &str) -> Result<Status, String> {
    let dirty_files = changed_files(path)?;
    let against = tracking_ref(path, base);
    let (ahead, behind) = match against.as_deref() {
        Some(against) => {
            let counts = git_line(
                path,
                &[
                    "rev-list",
                    "--left-right",
                    "--count",
                    &format!("HEAD...{against}"),
                ],
            )
            .map_err(|message| format!("git rev-list failed: {message}"))
            .and_then(|line| {
                let mut parts = line.split_whitespace();
                match (parts.next(), parts.next()) {
                    (Some(ahead), Some(behind)) => {
                        match (ahead.parse::<u64>(), behind.parse::<u64>()) {
                            (Ok(ahead), Ok(behind)) => Ok((ahead, behind)),
                            _ => Err(format!("git rev-list answered '{line}'")),
                        }
                    }
                    _ => Err(format!("git rev-list answered '{line}'")),
                }
            })?;
            (Some(counts.0), Some(counts.1))
        }
        None => (None, None),
    };
    Ok(Status {
        dirty_files,
        ahead,
        behind,
        against,
    })
}

/// Whether the worktree has uncommitted changes, and how far it is ahead of and
/// behind its upstream (or `base`).
pub(super) fn status_counts(path: &Path, base: &str) -> Result<(bool, u64, u64), String> {
    let status = status_detail(path, base)?;
    Ok((
        status.dirty_files > 0,
        status.ahead.unwrap_or(0),
        status.behind.unwrap_or(0),
    ))
}

/// Paths `_rustcode/worktrees/state` reads in one call: a user's worktrees, not
/// a sweep of the disk.
const MAX_STATES: usize = 64;

/// The last commit `path` has, as its committer time and subject.
fn last_commit(path: &Path) -> Option<(String, String)> {
    let line = git_line(path, &["log", "-1", "--format=%cI%x09%s"]).ok()?;
    let (at, subject) = line.split_once('\t')?;
    Some((at.trim().to_owned(), subject.trim().to_owned()))
}

/// One worktree's state, as `_rustcode/worktrees/state` answers it: the branch
/// it is on now, how far it is from the ref it tracks, how many files it has
/// changed, its last commit, and `error` when git could not answer. A worktree
/// whose folder is gone answers `exists: false` instead.
pub(crate) fn state(path: &Path) -> Value {
    let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut row = json!({ "path": path, "exists": path.is_dir() });
    if !path.is_dir() {
        return row;
    }
    let Some(object) = row.as_object_mut() else {
        return row;
    };
    if let Ok(branch) = git_line(&path, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        && !branch.is_empty()
    {
        object.insert("branch".into(), json!(branch));
    }
    if let Some((at, subject)) = last_commit(&path) {
        object.insert("last_commit".into(), json!(at));
        object.insert("last_commit_subject".into(), json!(subject));
    }
    let base = load_record(&path)
        .map(|record| record.worktree.base)
        .unwrap_or_default();
    match status_detail(&path, &base) {
        Ok(status) => {
            object.insert("dirty".into(), json!(status.dirty_files));
            if let Some(against) = status.against {
                object.insert("against".into(), json!(against));
            }
            if let Some(ahead) = status.ahead {
                object.insert("ahead".into(), json!(ahead));
            }
            if let Some(behind) = status.behind {
                object.insert("behind".into(), json!(behind));
            }
        }
        Err(message) => {
            crate::dbg_log!(
                "[worktrees] {} has no readable state: {message}",
                path.display()
            );
            // Not a failure of the whole read: the row says what is unknown.
            object.insert("error".into(), json!(message));
        }
    }
    row
}

/// The state of each path, in order, at most [`MAX_STATES`]. A gone path is a
/// row with `exists: false`, not an error: it may have been removed between the
/// app's list and this read.
pub(crate) fn states(paths: &[PathBuf]) -> Vec<Value> {
    paths
        .iter()
        .take(MAX_STATES)
        .map(|path| state(path))
        .collect()
}

/// The worktrees RustCode made for `repo`, with their state.
pub(crate) fn list(repo: &Path) -> Result<Vec<Value>, WorktreeError> {
    let repo = std::fs::canonicalize(repo)
        .ok()
        .and_then(|repo| main_checkout(&repo))
        .ok_or_else(|| WorktreeError {
            reason: "not_git",
            message: format!("{} is not in a git repository", repo.display()),
        })?;
    let Some(root) = root().and_then(|root| std::fs::canonicalize(root).ok()) else {
        return Ok(Vec::new());
    };
    let porcelain =
        git(&repo, &["worktree", "list", "--porcelain"]).map_err(WorktreeError::failed)?;
    let mut rows = Vec::new();
    for block in porcelain.split("\n\n") {
        let Some(path) = block
            .lines()
            .find_map(|line| line.strip_prefix("worktree "))
            .map(PathBuf::from)
        else {
            continue;
        };
        let path = std::fs::canonicalize(&path).unwrap_or(path);
        if !path.starts_with(&root) {
            continue;
        }
        let branch = block
            .lines()
            .find_map(|line| line.strip_prefix("branch refs/heads/"))
            .unwrap_or_default()
            .to_owned();
        let record = load_record(&path);
        let worktree = record
            .as_ref()
            .map(|record| record.worktree.clone())
            .unwrap_or_else(|| Worktree {
                path: path.clone(),
                branch: branch.clone(),
                repo: repo.clone(),
                base: String::new(),
                base_ref: None,
                workflow: None,
                created_at: String::new(),
            });
        // A worktree whose git state cannot be read (a prunable folder, a
        // broken checkout) still exists and still lists: the row says its
        // state is unknown. Removal is where unknown refuses.
        let counts = status_detail(&path, &worktree.base);
        let (dirty, ahead, behind) = match &counts {
            Ok(status) => (
                json!(status.dirty_files > 0),
                json!(status.ahead),
                json!(status.behind),
            ),
            Err(message) => {
                crate::dbg_log!(
                    "[worktrees] {} has no readable state: {message}",
                    path.display()
                );
                (Value::Null, Value::Null, Value::Null)
            }
        };
        let mut row = serde_json::to_value(Worktree {
            branch: if branch.is_empty() {
                worktree.branch.clone()
            } else {
                branch
            },
            ..worktree
        })
        .unwrap_or_default();
        if let Some(object) = row.as_object_mut() {
            if let Some(record) = &record {
                object.insert(
                    "retention".into(),
                    json!(super::coordination::retention(record, dirty.as_bool())),
                );
            }
            object.insert("dirty".into(), dirty);
            object.insert("ahead".into(), ahead);
            object.insert("behind".into(), behind);
            object.insert(
                "session_ids".into(),
                json!(record.map(|record| record.session_ids).unwrap_or_default()),
            );
        }
        rows.push(row);
    }
    if rows.len() > 1 {
        super::coordination::overlaps(&mut rows);
    }
    Ok(rows)
}

/// Remove a worktree RustCode made. Refuses one with uncommitted changes
/// (`dirty`) or commits no remote branch has (`unpushed`) unless `force`;
/// deletes its branch only when the branch is merged into its base.
pub(crate) fn remove(path: &Path, force: bool) -> Result<Value, WorktreeError> {
    let path = std::fs::canonicalize(path)
        .map_err(|error| WorktreeError::failed(format!("invalid path: {error}")))?;
    let inside = root()
        .and_then(|root| std::fs::canonicalize(root).ok())
        .is_some_and(|root| path.starts_with(&root) && path != root);
    if !inside {
        return Err(WorktreeError {
            reason: "not_managed",
            message: "only worktrees RustCode created can be removed".to_owned(),
        });
    }
    let _lease = super::lease::exclusive(&path)?;
    if super::cleanup::checkout_active(&path) {
        return Err(WorktreeError {
            reason: "active",
            message: "A thread is still using this checkout.".into(),
        });
    }
    let record = load_record(&path);
    let repo = main_checkout(&path).ok_or_else(|| WorktreeError {
        reason: "not_git",
        message: format!("{} is not a git worktree", path.display()),
    })?;
    let branch = git_line(&path, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok();
    let base = record
        .as_ref()
        .map(|record| record.worktree.base.clone())
        .filter(|base| !base.is_empty());
    if !force {
        let (dirty, _, _) =
            status_counts(&path, base.as_deref().unwrap_or("HEAD")).map_err(|message| {
                WorktreeError {
                    reason: "unknown",
                    message,
                }
            })?;
        if dirty {
            return Err(WorktreeError {
                reason: "dirty",
                message: "the worktree has uncommitted changes".to_owned(),
            });
        }
        let mut args = vec!["rev-list", "--count", "HEAD", "--not", "--remotes"];
        if let Some(base) = base.as_deref() {
            args.push(base);
        }
        let unpushed = git_line(&path, &args)
            .ok()
            .and_then(|count| count.parse::<u64>().ok())
            .ok_or_else(|| WorktreeError::failed("cannot verify unpushed commits"))?;
        if unpushed > 0 {
            return Err(WorktreeError {
                reason: "unpushed",
                message: format!("{unpushed} commit(s) are not on any remote branch"),
            });
        }
    }
    scripts::on_worktree_removing(&repo, &path);
    let path_text = path.to_string_lossy().into_owned();
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.push(&path_text);
    git(&repo, &args).map_err(|message| {
        WorktreeError::failed(format!("git worktree remove failed: {message}"))
    })?;
    let _ = git(&repo, &["worktree", "prune"]);
    // A thread whose folder is gone cannot be opened again, so every thread
    // that ran here moves to the repository the worktree came from.
    if let Some(record) = record.as_ref() {
        move_threads_to_repo(&record.session_ids, &repo);
    }
    let mut branch_removed = false;
    if let Some(branch) = branch {
        let into = record
            .as_ref()
            .and_then(|record| record.worktree.base_ref.clone())
            .or(base);
        let merged = into.is_some_and(|into| {
            git(&repo, &["merge-base", "--is-ancestor", &branch, &into]).is_ok()
        });
        if merged {
            branch_removed = git(&repo, &["branch", "-D", &branch]).is_ok();
        }
    }
    if let Some(record) = record_path(&path) {
        let _ = std::fs::remove_file(record);
    }
    Ok(json!({ "removed": true, "branch_removed": branch_removed }))
}

/// Remove orphan sidecar records (`worktrees/<repo>/.<slug>.json`) for `repo`
/// whose worktree directories no longer exist, moving any attached threads
/// back to `repo` first. Unrelated dotfiles and records belonging to another
/// repository are left untouched.
pub(crate) fn prune_orphan_records(repo: &Path) -> Vec<String> {
    let Some(repo) = std::fs::canonicalize(repo)
        .ok()
        .and_then(|canonical| main_checkout(&canonical))
    else {
        return Vec::new();
    };
    let Some(parent) = root().map(|root| root.join(repo_name(&repo))) else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(&parent) else {
        return Vec::new();
    };
    let mut removed = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Some(slug) = name.strip_prefix('.').and_then(|s| s.strip_suffix(".json")) else {
            continue;
        };
        if slug.is_empty() || parent.join(slug).exists() {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(record) = serde_json::from_str::<Record>(&text) else {
            continue;
        };
        if !same_path(&record.worktree.repo, &repo) || record.worktree.path.exists() {
            continue;
        }
        move_threads_to_repo(&record.session_ids, &repo);
        if std::fs::remove_file(&path).is_ok() {
            removed.push(name);
        }
    }
    removed.sort();
    removed
}
