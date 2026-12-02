//! Worktree threads (`docs/orchestrator.md`, *Worktree threads*): a thread
//! can run in its own git worktree, kept under the config directory at
//! `worktrees/<repo-name>/<slug>`, so parallel threads never edit the same
//! checkout. Git is the source of truth for which worktrees exist; a small
//! record beside each one (`worktrees/<repo-name>/.<slug>.json`) keeps the
//! base it started from and the threads that use it.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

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

// ---------------------------------------------------------------- git ----

/// Run git in `dir`, with the caller's environment cleared of anything that
/// would point it at another index or repository, and without taking the
/// optional index lock (`git status` would otherwise refresh the user's
/// index). Fails past `timeout`.
pub(crate) fn git_with(
    dir: &Path,
    args: &[&str],
    env: &[(&str, &std::ffi::OsStr)],
    timeout: Duration,
) -> Result<String, String> {
    let mut command = crate::platform::command("git");
    command
        .arg("-C")
        .arg(dir)
        .args(args)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, value) in env {
        command.env(key, value);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("git did not start: {error}"))?;
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    let out = std::thread::spawn(move || {
        let mut text = Vec::new();
        if let Some(pipe) = stdout.as_mut() {
            let _ = std::io::Read::read_to_end(pipe, &mut text);
        }
        text
    });
    let err = std::thread::spawn(move || {
        let mut text = Vec::new();
        if let Some(pipe) = stderr.as_mut() {
            let _ = std::io::Read::read_to_end(pipe, &mut text);
        }
        text
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("git {} timed out", args.first().unwrap_or(&"")));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(3)),
            Err(error) => return Err(error.to_string()),
        }
    };
    let stdout = String::from_utf8_lossy(&out.join().unwrap_or_default()).into_owned();
    let stderr = String::from_utf8_lossy(&err.join().unwrap_or_default()).into_owned();
    if status.success() {
        Ok(stdout)
    } else {
        Err(stderr.trim().to_owned())
    }
}

pub(crate) fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    git_with(dir, args, &[], Duration::from_secs(60))
}

/// A git call with its own wait: `git clone` of a large repository takes
/// minutes, where a status or a rev-parse takes a moment.
pub(crate) fn git_timed(dir: &Path, args: &[&str], timeout: Duration) -> Result<String, String> {
    git_with(dir, args, &[], timeout)
}

/// A lookup that only reads (which repository a folder belongs to) runs off
/// the create/remove path, so it must never hold a caller for long.
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(2);

fn git_line(dir: &Path, args: &[&str]) -> Result<String, String> {
    git_line_within(dir, args, Duration::from_secs(60))
}

fn git_line_within(dir: &Path, args: &[&str], timeout: Duration) -> Result<String, String> {
    git_with(dir, args, &[], timeout).map(|out| out.trim().to_owned())
}

/// The top level of the git work tree holding `dir`.
pub(crate) fn toplevel(dir: &Path) -> Option<PathBuf> {
    toplevel_within(dir, Duration::from_secs(60))
}

fn toplevel_within(dir: &Path, timeout: Duration) -> Option<PathBuf> {
    if !dir.is_dir() {
        return None;
    }
    let top = git_line_within(dir, &["rev-parse", "--show-toplevel"], timeout).ok()?;
    std::fs::canonicalize(top).ok()
}

/// The main checkout of the repository `dir` belongs to, so a worktree of
/// a worktree still files under the repository's name.
pub(crate) fn main_checkout(dir: &Path) -> Option<PathBuf> {
    main_checkout_within(dir, Duration::from_secs(60))
}

fn main_checkout_within(dir: &Path, timeout: Duration) -> Option<PathBuf> {
    // A folder that is gone is not a repository, and must not cost a git
    // process to learn that.
    if !dir.is_dir() {
        return None;
    }
    let common = git_line_within(
        dir,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        timeout,
    )
    .ok()?;
    let common = std::fs::canonicalize(common).ok()?;
    if common.file_name().is_some_and(|name| name == ".git") {
        common.parent().map(Path::to_path_buf)
    } else {
        toplevel_within(dir, timeout)
    }
}

/// How many folders `repo_of` remembers without asking git again.
const REPO_CACHE_LIMIT: usize = 512;

/// The repository a thread's folder belongs to, worktree or main checkout: the
/// one project a main checkout and every worktree of it share (#3150).
///
/// Asked once per folder, not once per thread, with a short timeout: this runs
/// when a thread is created, never from `session/list` (#3162). A folder that
/// is gone (or not a repository) answers `None` and the caller falls back to
/// the path.
pub(crate) fn repo_of(dir: &Path) -> Option<PathBuf> {
    if !dir.is_dir() {
        return None;
    }
    static SEEN: LazyLock<Mutex<HashMap<PathBuf, Option<PathBuf>>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));
    let key = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    if let Ok(seen) = SEEN.lock()
        && let Some(found) = seen.get(&key)
    {
        return found.clone();
    }
    let found = main_checkout_within(&key, LOOKUP_TIMEOUT);
    // A miss is not remembered: the folder may become a repository, and asking
    // again costs one short lookup rather than a permanently wrong answer.
    if found.is_some()
        && let Ok(mut seen) = SEEN.lock()
    {
        if seen.len() >= REPO_CACHE_LIMIT {
            seen.clear();
        }
        seen.insert(key, found.clone());
    }
    found
}

// ------------------------------------------------------------ storage ----

pub(crate) fn root() -> Option<PathBuf> {
    crate::config::get_config_dir().map(|dir| dir.join("worktrees"))
}

fn repo_name(repo: &Path) -> String {
    let name = repo
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let slug = slugify(&name, 60);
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

// ------------------------------------------------------------ naming -----

/// Lowercase ASCII words joined by `-`, at most `limit` bytes, cut at a word.
fn slugify(text: &str, limit: usize) -> String {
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
pub(crate) fn branch_from_title(title: &str) -> String {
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

fn branch_exists(repo: &Path, branch: &str) -> bool {
    git(
        repo,
        &[
            "show-ref",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ],
    )
    .is_ok()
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
pub(crate) fn suggest_branch(repo: &Path, title: &str) -> String {
    deduplicate(&branch_from_title(title), |name| branch_exists(repo, name))
}

fn valid_branch(repo: &Path, branch: &str) -> bool {
    !branch.is_empty()
        && !branch.starts_with('-')
        && git(repo, &["check-ref-format", "--branch", branch]).is_ok()
}

// ---------------------------------------------------------- requests -----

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
        created_at: chrono::Utc::now().to_rfc3339(),
    };
    save_record(&Record {
        worktree: worktree.clone(),
        session_ids: Vec::new(),
    });
    match crate::worktree_include::copy_included_files(&worktree.repo, &worktree.path) {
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
    crate::worktree_scripts::on_worktree_created(&worktree.repo, &worktree.path);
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

fn checkout_in_porcelain(porcelain: &str, branch: &str) -> Option<PathBuf> {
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
fn remove_leftover_worktree(repo: &Path, path: &Path, branch: &str) -> Result<(), String> {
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
fn delete_created_branch(repo: &Path, branch: &str, base: &str) -> Result<(), String> {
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

fn branch_tip(repo: &Path, branch: &str) -> Option<String> {
    git_line(
        repo,
        &["rev-parse", "--verify", &format!("refs/heads/{branch}")],
    )
    .ok()
}

/// Whether two paths name the same place, for a path git printed and one this
/// process built (a worktree git registered may be gone, so canonicalizing can
/// fail for either).
fn same_path(left: &Path, right: &Path) -> bool {
    fn canonical(path: &Path) -> PathBuf {
        std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
    }
    canonical(left) == canonical(right)
}

/// Files `path` has uncommitted changes in, untracked ones included.
fn changed_files(path: &Path) -> Result<u64, String> {
    git(path, &["status", "--porcelain", "--untracked-files=normal"])
        .map(|out| out.lines().filter(|line| !line.trim().is_empty()).count() as u64)
        .map_err(|message| format!("git status failed: {message}"))
}

/// A worktree's local state: how many files it has changed, and how far HEAD is
/// from the ref it tracks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Status {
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
fn status_counts(path: &Path, base: &str) -> Result<(bool, u64, u64), String> {
    let status = status_detail(path, base)?;
    Ok((
        status.dirty_files > 0,
        status.ahead.unwrap_or(0),
        status.behind.unwrap_or(0),
    ))
}

/// Paths `_rustcode/worktrees/state` reads in one call: a user's worktrees, not
/// a sweep of the disk.
pub(crate) const MAX_STATES: usize = 64;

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
            .unwrap_or(0);
        if unpushed > 0 {
            return Err(WorktreeError {
                reason: "unpushed",
                message: format!("{unpushed} commit(s) are not on any remote branch"),
            });
        }
    }
    crate::worktree_scripts::on_worktree_removing(&repo, &path);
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

// ---------------------------------------------------------- cleanup ----

/// A commit `git cherry` marks `+` for the base branch: its sha and subject.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CherryCommit {
    pub sha: String,
    pub subject: String,
}

/// What the worktree's state says about removing it once its pull request is
/// done (#3153). `safe` is only true when nothing in the worktree would be
/// lost.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CleanupDecision {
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
pub(crate) fn cleanup_decision(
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
pub(crate) fn protected_branch(branch: &str, base: &str, default: Option<&str>) -> bool {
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
fn cherry_commits(repo: &Path, base: &str, branch: &str) -> Result<Vec<CherryCommit>, String> {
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
fn same_tree(repo: &Path, base: &str, branch: &str) -> Result<bool, String> {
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
fn ignored_files(path: &Path) -> Result<Vec<String>, String> {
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
fn worktree_branch(path: &Path) -> Result<String, WorktreeError> {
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
pub(crate) struct RenamedPull {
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
pub(crate) fn merged_cleanup_due(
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
/// every other thread is tried once per engine, so a refusal is not retried
/// every 30 seconds.
pub(crate) async fn clean_merged(
    watches: &[crate::pull::watch::Watch],
    tried: &mut std::collections::HashSet<String>,
) {
    use crate::thread_status::Status;
    for watch in watches {
        let Some(snapshot) = watch.snapshot.as_ref() else {
            continue;
        };
        if snapshot.state != "merged" || tried.contains(&watch.session_id) {
            continue;
        }
        let Some(worktree) = of_session(&watch.session_id) else {
            continue;
        };
        if matches!(
            crate::thread_status::current(&watch.session_id),
            Status::Running | Status::NeedsInput
        ) {
            continue;
        }
        tried.insert(watch.session_id.clone());
        let probe = worktree.path.clone();
        let head = tokio::task::spawn_blocking(move || git_line(&probe, &["rev-parse", "HEAD"]))
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default();
        if !merged_cleanup_due(snapshot, &head) {
            continue;
        }
        let cleaned = cleanup_resolving_rename(
            worktree.path.clone(),
            Some(worktree.branch.clone()),
            Some(snapshot.head.clone()),
            true,
        )
        .await;
        let outcome = match &cleaned {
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
/// not build output. Unlike [`remove`], a squash merge is not mistaken for lost
/// work: the pull request's merged state (read by the caller) counts only for
/// the commits that are part of its head. The branch is deleted with `-D`,
/// which the decision above makes safe.
///
/// A branch the delegate renamed after the caller read its pull request is
/// accepted when `renamed` names the branch the worktree is on now, its pull
/// request merged, and the worktree is clean with every commit part of that
/// pull request's head. The branch it was recorded on goes too when it still
/// exists and holds nothing unique.
pub(crate) fn cleanup(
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
    let record = load_record(&path);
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
    // The code stays in git; record where, on every thread that ran here,
    // before the checkout goes.
    if let (Some(record), Ok(head)) = (record.as_ref(), git_line(&path, &["rev-parse", "HEAD"])) {
        for session_id in &record.session_ids {
            crate::data_store::record_thread_outcome(session_id, &branch, &head);
        }
    }
    let path_text = path.to_string_lossy().into_owned();
    if path.exists() {
        crate::worktree_scripts::on_worktree_removing(&repo, &path);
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

// ------------------------------------------------------------ handoff ----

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
pub(crate) fn to_checkout(session_id: &str) -> Result<Value, WorktreeError> {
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
    let moved = crate::acp::session_move::move_session(session_id, repo.clone()).is_ok();
    if moved {
        detach(session_id);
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
pub(crate) fn to_worktree(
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
    if crate::acp::session_move::move_session(session_id, worktree.path.clone()).is_err() {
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

// ------------------------------------------------------------ threads ----

/// `_meta.rustcode.worktree` of a `session/new`, when it asks for one.
pub(crate) fn requested(meta: Option<&serde_json::Map<String, Value>>) -> Option<CreateRequest> {
    let asked = meta?.get("rustcode")?.get("worktree")?;
    let repo = asked.get("repo")?.as_str()?;
    let text = |key: &str| asked.get(key).and_then(Value::as_str).map(str::to_owned);
    Some(CreateRequest {
        repo: PathBuf::from(repo),
        branch: text("branch"),
        title: text("title"),
        base: text("base"),
    })
}

/// Record that `session_id` runs in `worktree`, on both sides.
pub(crate) fn attach(session_id: &str, worktree: &Worktree) {
    if let Some(dir) = crate::sessions::get_active_session_dir(session_id)
        && let Ok(text) = serde_json::to_string_pretty(worktree)
    {
        let _ = std::fs::create_dir_all(&dir);
        let _ = crate::atomic_file::write_atomic(&dir.join(THREAD_FILE), text.as_bytes());
    }
    // The worktree knows its repository without asking git, so record it on
    // the thread now: `session/list` reads it later (#3162).
    crate::sessions::save_session_repo(session_id, Some(&worktree.repo));
    let mut record = load_record(&worktree.path).unwrap_or_else(|| Record {
        worktree: worktree.clone(),
        session_ids: Vec::new(),
    });
    if !record.session_ids.iter().any(|id| id == session_id) {
        record.session_ids.push(session_id.to_owned());
        save_record(&record);
    }
}

/// Move the threads of a removed worktree back to its repository and forget
/// the worktree on them, so each still opens.
fn move_threads_to_repo(session_ids: &[String], repo: &Path) {
    for session_id in session_ids {
        if crate::acp::session_move::move_session(session_id, repo.to_path_buf()).is_ok() {
            detach(session_id);
        }
    }
}

/// Forget the worktree `session_id` ran in: its folder is gone, or the thread
/// moved to the repository it came from.
pub(crate) fn detach(session_id: &str) {
    if let Some(dir) = crate::sessions::get_active_session_dir(session_id) {
        let _ = std::fs::remove_file(dir.join(THREAD_FILE));
    }
}

/// A thread may still point at a worktree an older release removed without
/// moving it. When the folder is gone and the worktree's repository is still
/// there, move the thread back to it and answer the folder to open instead.
/// Nothing else is guessed: a missing folder with no living repository stays
/// the error it was.
pub(crate) fn recover_missing_worktree(session_id: &str, cwd: &Path) -> Option<std::path::PathBuf> {
    let worktree = of_session(session_id)?;
    if worktree.path.exists() {
        return None;
    }
    let canonical = rustcode_session::canonicalize_best_effort;
    let recorded = crate::sessions::load_session_workspace(session_id)?;
    // A refreshed thread list may already offer the repository. Recover only
    // the exact removed workspace, and accept only it or its recorded repo.
    if canonical(&recorded.cwd) != canonical(&worktree.path)
        || (canonical(cwd) != canonical(&worktree.path)
            && canonical(cwd) != canonical(&worktree.repo))
        || !worktree.repo.is_dir()
    {
        return None;
    }
    crate::acp::session_move::move_session(session_id, worktree.repo.clone()).ok()?;
    detach(session_id);
    Some(worktree.repo)
}

/// The worktree `session_id` runs in, if it was started in one.
pub(crate) fn of_session(session_id: &str) -> Option<Worktree> {
    if !rustcode_session::valid_session_id(session_id) {
        return None;
    }
    let dir = crate::sessions::get_active_session_dir(session_id)?;
    let text = std::fs::read_to_string(dir.join(THREAD_FILE)).ok()?;
    serde_json::from_str(&text).ok()
}

/// `{path, branch, repo}` of a thread's worktree, for `session/list`. Every
/// path here is a project path, so it is reported without Windows' verbatim
/// prefix: keeping it made one folder two projects (#3425).
pub(crate) fn list_meta(session_id: &str) -> Option<Value> {
    of_session(session_id).map(|worktree| {
        json!({
            "path": rustcode_session::strip_verbatim(&worktree.path),
            "branch": worktree.branch,
            "repo": rustcode_session::strip_verbatim(&worktree.repo),
        })
    })
}

/// The repository recorded on a thread, without asking git: its session
/// metadata, else the worktree record beside it. `session/list` calls this for
/// every listed thread, so it must stay a file read (#3162).
pub(crate) fn recorded_repo(
    session_id: &str,
    metadata: Option<&rustcode_session::SessionMetadata>,
) -> Option<PathBuf> {
    // A project path, reported as people write it: no `\\?\` prefix (#3425).
    if let Some(repo) = metadata.and_then(|metadata| metadata.repo.as_deref()) {
        return Some(rustcode_session::strip_verbatim(repo));
    }
    of_session(session_id).map(|worktree| rustcode_session::strip_verbatim(&worktree.repo))
}

/// The repository recorded on a thread, resolving and recording it once when it
/// is missing: at creation, or the first load of a thread older than this
/// record. `session/list` never calls this.
pub(crate) fn session_repo(session_id: &str) -> Option<PathBuf> {
    if let Some(repo) = crate::sessions::load_session_repo(session_id) {
        return Some(repo);
    }
    if let Some(worktree) = of_session(session_id) {
        crate::sessions::save_session_repo(session_id, Some(&worktree.repo));
        return Some(worktree.repo);
    }
    let repo = repo_of(&crate::checkpoints::thread_cwd(session_id)?)?;
    crate::sessions::save_session_repo(session_id, Some(&repo));
    Some(repo)
}

/// `session/new` with `_meta.rustcode.worktree`: create the worktree and
/// make its path the session's cwd. Other requests pass through.
pub(crate) fn prepare_new(
    mut request: agent_client_protocol::schema::v1::NewSessionRequest,
) -> Result<
    (
        agent_client_protocol::schema::v1::NewSessionRequest,
        Option<Worktree>,
    ),
    agent_client_protocol::Error,
> {
    let Some(asked) = requested(request.meta.as_ref()) else {
        return Ok((request, None));
    };
    let worktree = create(&asked).map_err(WorktreeError::into_acp)?;
    request.cwd = worktree.path.clone();
    Ok((request, Some(worktree)))
}

/// The thread metadata v2 adds to `session/new` and `session/load`
/// answers: `worktree`, `status`, `checkpoints` (whether the cwd is in a git
/// repository), the last also in the harness capabilities.
fn thread_meta(
    session_id: &str,
    meta: Option<serde_json::Map<String, Value>>,
) -> serde_json::Map<String, Value> {
    let mut meta = meta;
    if let Some(worktree) = of_session(session_id) {
        meta = Some(merge_rustcode_meta(meta, "worktree", json!(worktree)));
    }
    let status = crate::thread_status::current(session_id).as_str();
    let mut meta = merge_rustcode_meta(meta, "status", json!(status));
    let pinned = crate::thread_status::pinned(session_id);
    meta = merge_rustcode_meta(Some(meta), "pinned", json!(pinned));
    // The repository the thread's folder belongs to: a main checkout and every
    // worktree of it are one project for the orchestration tools (#3150). It
    // is recorded once here, so `session/list` reads it instead of running git
    // per thread (#3162).
    if let Some(repo) = session_repo(session_id) {
        meta = merge_rustcode_meta(Some(meta), "repo", json!(repo));
    }
    if let Some(cwd) = crate::checkpoints::thread_cwd(session_id) {
        let available = crate::checkpoints::available(&cwd);
        meta = merge_rustcode_meta(Some(meta), "checkpoints", json!(available));
        if let Some(capabilities) = meta
            .get_mut("rustcode")
            .and_then(|rustcode| rustcode.get_mut("harness"))
            .and_then(|harness| harness.get_mut("capabilities"))
            .and_then(Value::as_object_mut)
        {
            capabilities.insert("checkpoints".into(), json!(available));
        }
    }
    meta
}

/// The `session/new` answer, with the worktree recorded on the thread.
pub(crate) fn finish_new(
    mut response: agent_client_protocol::schema::v1::NewSessionResponse,
    worktree: Option<&Worktree>,
) -> agent_client_protocol::schema::v1::NewSessionResponse {
    let session_id = response.session_id.to_string();
    if let Some(worktree) = worktree {
        attach(&session_id, worktree);
    }
    response.meta = Some(thread_meta(&session_id, response.meta.take()));
    response
}

/// The `session/load` answer, with the thread's worktree and status.
pub(crate) fn finish_load(
    mut response: agent_client_protocol::schema::v1::LoadSessionResponse,
    session_id: &str,
) -> agent_client_protocol::schema::v1::LoadSessionResponse {
    response.meta = Some(thread_meta(session_id, response.meta.take()));
    response
}

/// Put `key: value` under `_meta.rustcode` of `meta`.
pub(crate) fn merge_rustcode_meta(
    meta: Option<serde_json::Map<String, Value>>,
    key: &str,
    value: Value,
) -> serde_json::Map<String, Value> {
    let mut meta = meta.unwrap_or_default();
    let rustcode = meta
        .entry("rustcode".to_owned())
        .or_insert_with(|| json!({}));
    if !rustcode.is_object() {
        *rustcode = json!({});
    }
    if let Some(object) = rustcode.as_object_mut() {
        object.insert(key.to_owned(), value);
    }
    meta
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn finds_the_worktree_on_a_branch() {
        let porcelain = "worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /wt/fix\nHEAD def\nbranch refs/heads/fix/engine-x\n\nworktree /wt/detached\nHEAD 123\ndetached\n";
        assert_eq!(
            checkout_in_porcelain(porcelain, "fix/engine-x"),
            Some(PathBuf::from("/wt/fix"))
        );
        assert_eq!(
            checkout_in_porcelain(porcelain, "main"),
            Some(PathBuf::from("/repo"))
        );
        assert_eq!(checkout_in_porcelain(porcelain, "fix/engine"), None);
    }

    /// A repository with one commit, in a fresh temporary directory.
    pub(crate) fn repo() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join(format!(
            "repo-{}",
            std::process::id() as u64 * 1000 + rand_suffix()
        ));
        std::fs::create_dir_all(&repo).unwrap();
        let repo = std::fs::canonicalize(&repo).unwrap();
        for args in [
            vec!["init", "-q", "-b", "main"],
            vec!["config", "user.email", "test@example.com"],
            vec!["config", "user.name", "Test"],
            vec!["config", "commit.gpgsign", "false"],
        ] {
            git(&repo, &args).unwrap();
        }
        std::fs::write(repo.join("README.md"), "hello\n").unwrap();
        std::fs::write(repo.join(".gitignore"), "ignored.txt\n").unwrap();
        git(&repo, &["add", "-A"]).unwrap();
        git(&repo, &["commit", "-q", "-m", "init"]).unwrap();
        (dir, repo)
    }

    #[test]
    fn only_a_worktree_at_its_merged_head_is_cleaned_up() {
        let snapshot = |state: &str, head: &str| crate::pull::watch::Snapshot {
            state: state.to_owned(),
            head: head.to_owned(),
            ..Default::default()
        };
        assert!(merged_cleanup_due(
            &snapshot("merged", "abc123"),
            "abc123\n"
        ));
        // Still open or closed unmerged: the work is not on the base.
        assert!(!merged_cleanup_due(&snapshot("open", "abc123"), "abc123"));
        assert!(!merged_cleanup_due(&snapshot("closed", "abc123"), "abc123"));
        // Another thread's pull request, or a commit made after the merge.
        assert!(!merged_cleanup_due(&snapshot("merged", "abc123"), "def456"));
        // A head that could not be read never matches.
        assert!(!merged_cleanup_due(&snapshot("merged", ""), ""));
    }

    fn rand_suffix() -> u64 {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        NEXT.fetch_add(1, Ordering::Relaxed)
            + std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .subsec_nanos() as u64
    }

    fn cherry(subject: &str) -> CherryCommit {
        CherryCommit {
            sha: format!("{:040x}", subject.len()),
            subject: subject.to_owned(),
        }
    }

    fn tip_of(repo: &Path, branch: &str) -> String {
        git_line(repo, &["rev-parse", &format!("refs/heads/{branch}")]).unwrap()
    }

    #[test]
    fn a_cleanup_refuses_dirty_or_unmerged_work_and_allows_a_squash_merge() {
        let unique = || vec![cherry("feat(mcp): add the tool")];
        // Nothing to lose: nothing unique, an identical tree, or a merged PR.
        assert!(cleanup_decision(false, Vec::new(), false, false).safe);
        assert!(cleanup_decision(false, unique(), true, false).safe);
        let squash = cleanup_decision(false, unique(), false, true);
        assert!(squash.safe, "{squash:?}");
        assert_eq!(squash.unique, unique());
        // Uncommitted work never goes, whatever the PR says.
        let dirty = cleanup_decision(true, unique(), true, true);
        assert!(!dirty.safe);
        assert_eq!(dirty.reason, "dirty");
        // Unique commits, no matching content and no merged PR: refused, and it says which.
        let unmerged = cleanup_decision(false, unique(), false, false);
        assert!(!unmerged.safe);
        assert_eq!(unmerged.reason, "unmerged");
        assert_eq!(unmerged.unique.len(), 1);
    }

    #[test]
    fn a_cleanup_refuses_the_base_and_default_branches() {
        assert!(protected_branch("main", "main", None));
        assert!(protected_branch("main", "origin/main", Some("main")));
        assert!(protected_branch("trunk", "origin/main", Some("trunk")));
        assert!(!protected_branch("feat/login", "origin/main", Some("main")));
        assert!(!protected_branch("feat/main", "main", Some("main")));
    }

    #[test]
    fn a_cleanup_refuses_what_it_cannot_read_and_says_unknown() {
        let (_dir, repo) = repo();
        // A git that cannot answer is an error, never "no unique work".
        let error = cherry_commits(&repo, "no-such-base", "main").unwrap_err();
        assert!(error.contains("git cherry failed"), "{error}");
        assert!(same_tree(&repo, "no-such-base", "main").is_err());
    }

    #[test]
    fn a_cleanup_takes_the_worktree_it_was_asked_for_or_none() {
        let (_dir, repo) = repo();
        let worktree = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the login form".into()),
            ..Default::default()
        })
        .unwrap();
        let refused = cleanup(
            &worktree.path,
            Some("feat/somewhere-else"),
            None,
            false,
            None,
        )
        .unwrap_err();
        assert_eq!(refused.reason, "branch_changed");
        assert!(worktree.path.exists());
        // The branch it is on is fine.
        cleanup(
            &worktree.path,
            Some(&worktree.branch),
            Some(&tip_of(&repo, &worktree.branch)),
            false,
            None,
        )
        .unwrap();
    }

    /// A pull request for the branch a worktree is on now, as the app reads it
    /// with `gh` before cleanup.
    fn renamed(branch: &str, head: &str, merged: bool) -> RenamedPull {
        RenamedPull {
            branch: branch.to_owned(),
            number: Some(42),
            head_sha: head.to_owned(),
            merged,
        }
    }

    #[test]
    fn a_cleanup_accepts_a_renamed_branch_whose_pull_request_merged() {
        let (_dir, repo) = repo();
        let worktree = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the login form".into()),
            ..Default::default()
        })
        .unwrap();
        // A delegate asked for a branch name renames the worktree's branch
        // (`git branch -m` or `checkout -b`), so the recorded one is stale. It
        // still exists here, at the commit the new branch started from.
        git(
            &worktree.path,
            &["checkout", "-q", "-b", "feat/asked-for-name"],
        )
        .unwrap();
        std::fs::write(worktree.path.join("login.txt"), "login\n").unwrap();
        git(&worktree.path, &["add", "-A"]).unwrap();
        git(&worktree.path, &["commit", "-q", "-m", "add login"]).unwrap();
        let head = tip_of(&repo, "feat/asked-for-name");
        let answer = cleanup(
            &worktree.path,
            Some(&worktree.branch),
            None,
            false,
            Some(&renamed("feat/asked-for-name", &head, true)),
        )
        .unwrap();
        assert_eq!(answer["removed"], true);
        assert_eq!(answer["branch"], json!("feat/asked-for-name"));
        assert_eq!(answer["branch_removed"], true);
        assert_eq!(answer["recorded_branch"], json!(worktree.branch));
        assert_eq!(answer["recorded_branch_removed"], true);
        assert!(!worktree.path.exists());
        // Neither branch is left behind.
        for branch in [worktree.branch.as_str(), "feat/asked-for-name"] {
            assert!(
                git(
                    &repo,
                    &[
                        "rev-parse",
                        "--verify",
                        "--quiet",
                        &format!("refs/heads/{branch}")
                    ]
                )
                .is_err(),
                "{branch} is still there"
            );
        }
    }

    #[test]
    fn a_cleanup_refuses_a_renamed_branch_that_is_not_provably_merged() {
        let (_dir, repo) = repo();
        let worktree = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the login form".into()),
            ..Default::default()
        })
        .unwrap();
        git(
            &worktree.path,
            &["checkout", "-q", "-b", "feat/asked-for-name"],
        )
        .unwrap();
        std::fs::write(worktree.path.join("login.txt"), "login\n").unwrap();
        git(&worktree.path, &["add", "-A"]).unwrap();
        git(&worktree.path, &["commit", "-q", "-m", "add login"]).unwrap();
        let head = tip_of(&repo, "feat/asked-for-name");
        // Its pull request is still open.
        let refused = cleanup(
            &worktree.path,
            Some(&worktree.branch),
            None,
            false,
            Some(&renamed("feat/asked-for-name", &head, false)),
        )
        .unwrap_err();
        assert_eq!(refused.reason, "branch_changed");
        assert!(
            refused.message.contains("not merged"),
            "{}",
            refused.message
        );
        // No pull request was found for the branch it is on now.
        let refused =
            cleanup(&worktree.path, Some(&worktree.branch), None, false, None).unwrap_err();
        assert_eq!(refused.reason, "branch_changed");
        assert!(
            refused.message.contains("no pull request"),
            "{}",
            refused.message
        );
        // It merged, but a commit was made after its head.
        std::fs::write(worktree.path.join("after.txt"), "after\n").unwrap();
        git(&worktree.path, &["add", "-A"]).unwrap();
        git(&worktree.path, &["commit", "-q", "-m", "after the merge"]).unwrap();
        let refused = cleanup(
            &worktree.path,
            Some(&worktree.branch),
            None,
            false,
            Some(&renamed("feat/asked-for-name", &head, true)),
        )
        .unwrap_err();
        assert_eq!(refused.reason, "branch_changed");
        assert!(
            refused.message.contains("after the merge"),
            "{}",
            refused.message
        );
        // A dirty worktree never goes, even when its merged head is HEAD.
        std::fs::write(worktree.path.join("notes.txt"), "wip\n").unwrap();
        let tip = tip_of(&repo, "feat/asked-for-name");
        let refused = cleanup(
            &worktree.path,
            Some(&worktree.branch),
            None,
            false,
            Some(&renamed("feat/asked-for-name", &tip, true)),
        )
        .unwrap_err();
        assert_eq!(refused.reason, "branch_changed");
        assert!(
            refused.message.contains("uncommitted"),
            "{}",
            refused.message
        );
        // Nothing was removed: the worktree and both branches are still there.
        assert!(worktree.path.exists());
        for branch in [worktree.branch.as_str(), "feat/asked-for-name"] {
            assert!(
                git(
                    &repo,
                    &[
                        "rev-parse",
                        "--verify",
                        "--quiet",
                        &format!("refs/heads/{branch}")
                    ]
                )
                .is_ok(),
                "{branch} was deleted"
            );
        }
    }

    #[test]
    fn a_cleanup_needs_the_pull_request_head_not_an_empty_cherry_against_the_base() {
        let (_dir, repo) = repo();
        let worktree = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the login form".into()),
            ..Default::default()
        })
        .unwrap();
        git(
            &worktree.path,
            &["checkout", "-q", "-b", "feat/asked-for-name"],
        )
        .unwrap();
        // The branch has nothing of its own against main, but the merged pull
        // request is another history entirely: an empty `git cherry main
        // <branch>` says nothing about it, so it is not proof.
        git(&repo, &["checkout", "-q", "--orphan", "elsewhere"]).unwrap();
        std::fs::write(repo.join("other.txt"), "other\n").unwrap();
        git(&repo, &["add", "-A"]).unwrap();
        git(&repo, &["commit", "-q", "-m", "an unrelated pull request"]).unwrap();
        let pr_head = tip_of(&repo, "elsewhere");
        git(&repo, &["checkout", "-q", "main"]).unwrap();
        let refused = cleanup(
            &worktree.path,
            Some(&worktree.branch),
            None,
            false,
            Some(&renamed("feat/asked-for-name", &pr_head, true)),
        )
        .unwrap_err();
        assert_eq!(refused.reason, "branch_changed");
        assert!(
            refused.message.contains("not provably"),
            "{}",
            refused.message
        );
        assert!(worktree.path.exists());
    }

    #[test]
    fn a_cleanup_refuses_a_pull_request_head_it_cannot_read() {
        let (_dir, repo) = repo();
        let worktree = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the login form".into()),
            ..Default::default()
        })
        .unwrap();
        git(
            &worktree.path,
            &["checkout", "-q", "-b", "feat/asked-for-name"],
        )
        .unwrap();
        // gh reported a head this repository does not have: no proof, and a git
        // that cannot read it is `unknown` rather than "nothing unique".
        let refused = cleanup(
            &worktree.path,
            Some(&worktree.branch),
            None,
            false,
            Some(&renamed(
                "feat/asked-for-name",
                "0123456789abcdef0123456789abcdef01234567",
                true,
            )),
        )
        .unwrap_err();
        assert_eq!(refused.reason, "unknown");
        assert!(worktree.path.exists());
    }

    #[test]
    fn a_cleanup_allows_a_squash_merge_only_for_commits_in_the_pr_head() {
        let (_dir, repo) = repo();
        let worktree = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the login form".into()),
            ..Default::default()
        })
        .unwrap();
        std::fs::write(worktree.path.join("login.txt"), "login\n").unwrap();
        git(&worktree.path, &["add", "-A"]).unwrap();
        git(&worktree.path, &["commit", "-q", "-m", "add login"]).unwrap();
        let head = tip_of(&repo, &worktree.branch);
        // The PR merged at this head, and its commit is part of it: the squash
        // merge GitHub did is enough, even with a stale local main.
        let answer = cleanup(
            &worktree.path,
            Some(&worktree.branch),
            Some(&head),
            true,
            None,
        )
        .unwrap();
        assert_eq!(answer["removed"], true);
        assert_eq!(answer["branch_removed"], true);
        assert_eq!(answer["commit_count"], 1);
        assert!(!worktree.path.exists());
        assert!(
            git(
                &repo,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    &format!("refs/heads/{}", worktree.branch)
                ]
            )
            .is_err()
        );
    }

    #[test]
    fn a_cleanup_refuses_a_commit_made_after_the_pull_request_merged() {
        let (_dir, repo) = repo();
        let worktree = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the login form".into()),
            ..Default::default()
        })
        .unwrap();
        std::fs::write(worktree.path.join("login.txt"), "login\n").unwrap();
        git(&worktree.path, &["add", "-A"]).unwrap();
        git(&worktree.path, &["commit", "-q", "-m", "add login"]).unwrap();
        let head = tip_of(&repo, &worktree.branch);
        std::fs::write(worktree.path.join("after.txt"), "after\n").unwrap();
        git(&worktree.path, &["add", "-A"]).unwrap();
        git(&worktree.path, &["commit", "-q", "-m", "after the merge"]).unwrap();
        // The PR merged at `head`; the newer commit is not part of it.
        let refused = cleanup(
            &worktree.path,
            Some(&worktree.branch),
            Some(&head),
            true,
            None,
        )
        .unwrap_err();
        assert_eq!(refused.reason, "unmerged");
        assert!(
            refused.message.contains("after the merge"),
            "{}",
            refused.message
        );
        assert!(worktree.path.exists());
    }

    #[test]
    fn a_cleanup_refuses_ignored_files_that_are_not_build_output() {
        let (_dir, repo) = repo();
        // Build output is ignored too, but cleanup may delete it.
        let gitignore = std::fs::read_to_string(repo.join(".gitignore")).unwrap();
        std::fs::write(
            repo.join(".gitignore"),
            format!("{gitignore}target/\nnode_modules/\ndist/\napps/desktop/src-tauri/gen/\n.expo/\n.claude/\n"),
        )
        .unwrap();
        git(&repo, &["add", "-A"]).unwrap();
        git(&repo, &["commit", "-q", "-m", "ignore target"]).unwrap();
        let worktree = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the login form".into()),
            ..Default::default()
        })
        .unwrap();
        // A local secret is not build output and would be deleted silently.
        std::fs::write(worktree.path.join("ignored.txt"), "secret\n").unwrap();
        let refused =
            cleanup(&worktree.path, Some(&worktree.branch), None, false, None).unwrap_err();
        assert_eq!(refused.reason, "ignored_files");
        assert!(
            refused.message.contains("ignored.txt"),
            "{}",
            refused.message
        );
        assert!(worktree.path.exists());
        // Remove it and leave only build output: that may go.
        std::fs::remove_file(worktree.path.join("ignored.txt")).unwrap();
        for (dir, file) in [
            ("target/debug", "app"),
            ("apps/desktop/node_modules/left-pad", "index.js"),
            ("apps/desktop/dist/assets", "app.js"),
            ("apps/desktop/src-tauri/target/debug", "build"),
            ("apps/desktop/src-tauri/gen/schemas", "desktop-schema.json"),
            ("apps/mobile/.expo/web", "cache.json"),
            (".claude", "settings.local.json"),
        ] {
            std::fs::create_dir_all(worktree.path.join(dir)).unwrap();
            std::fs::write(worktree.path.join(dir).join(file), "built\n").unwrap();
        }
        let answer = cleanup(
            &worktree.path,
            Some(&worktree.branch),
            Some(&tip_of(&repo, &worktree.branch)),
            false,
            None,
        )
        .unwrap();
        assert_eq!(answer["removed"], true);
    }

    #[test]
    fn a_cleanup_keeps_a_claude_folder_that_holds_more_than_its_settings() {
        let (_dir, repo) = repo();
        let gitignore = std::fs::read_to_string(repo.join(".gitignore")).unwrap();
        std::fs::write(repo.join(".gitignore"), format!("{gitignore}.claude/\n")).unwrap();
        git(&repo, &["add", "-A"]).unwrap();
        git(&repo, &["commit", "-q", "-m", "ignore claude"]).unwrap();
        let worktree = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the login form".into()),
            ..Default::default()
        })
        .unwrap();
        std::fs::create_dir_all(worktree.path.join(".claude/skills")).unwrap();
        std::fs::write(worktree.path.join(".claude/settings.local.json"), "{}\n").unwrap();
        std::fs::write(worktree.path.join(".claude/skills/mine.md"), "mine\n").unwrap();
        let refused =
            cleanup(&worktree.path, Some(&worktree.branch), None, false, None).unwrap_err();
        assert_eq!(refused.reason, "ignored_files");
        assert!(worktree.path.exists());
    }

    #[test]
    fn a_cleanup_of_a_gone_worktree_prunes_it_and_deletes_a_merged_branch() {
        let (_dir, repo) = repo();
        let worktree = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the login form".into()),
            ..Default::default()
        })
        .unwrap();
        std::fs::remove_dir_all(&worktree.path).unwrap();
        let answer = cleanup(&worktree.path, Some(&worktree.branch), None, false, None).unwrap();
        assert_eq!(answer["removed"], true);
        assert_eq!(answer["already_gone"], true);
        assert_eq!(answer["branch_removed"], true);
        assert!(!branch_exists(&repo, &worktree.branch));
        assert_eq!(worktree_count(&repo), 1);
    }

    #[test]
    fn a_cleanup_of_a_gone_worktree_keeps_a_branch_with_unmerged_work() {
        let (_dir, repo) = repo();
        let worktree = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the login form".into()),
            ..Default::default()
        })
        .unwrap();
        std::fs::write(worktree.path.join("login.txt"), "login\n").unwrap();
        git(&worktree.path, &["add", "-A"]).unwrap();
        git(&worktree.path, &["commit", "-q", "-m", "add login"]).unwrap();
        std::fs::remove_dir_all(&worktree.path).unwrap();
        let refused =
            cleanup(&worktree.path, Some(&worktree.branch), None, false, None).unwrap_err();
        assert_eq!(refused.reason, "unmerged");
        assert!(refused.message.contains("add login"), "{}", refused.message);
        assert!(branch_exists(&repo, &worktree.branch));
        assert_eq!(worktree_count(&repo), 1);
    }

    #[test]
    fn a_list_keeps_a_worktree_whose_state_cannot_be_read() {
        let (_dir, repo) = repo();
        let worktree = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the login form".into()),
            ..Default::default()
        })
        .unwrap();
        // A prunable checkout: git still knows the worktree, but its state
        // cannot be read. It is listed with null state rather than failing
        // the whole list; removal is where it refuses.
        std::fs::remove_dir_all(&worktree.path).unwrap();
        let rows = list(&repo).unwrap();
        let row = rows
            .iter()
            .find(|row| row["branch"] == worktree.branch.as_str())
            .unwrap_or_else(|| panic!("{} is still listed: {rows:?}", worktree.branch));
        assert_eq!(row["dirty"], Value::Null);
        assert_eq!(row["ahead"], Value::Null);
        assert_eq!(row["behind"], Value::Null);
    }

    #[test]
    fn a_cleanup_tells_a_detached_head_from_a_git_error() {
        let (_dir, repo) = repo();
        let worktree = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the login form".into()),
            ..Default::default()
        })
        .unwrap();
        git(&worktree.path, &["checkout", "--detach", "-q"]).unwrap();
        let refused =
            cleanup(&worktree.path, Some(&worktree.branch), None, false, None).unwrap_err();
        assert_eq!(refused.reason, "detached");
        // A folder git cannot read is an unknown state, not a detached HEAD.
        let other = tempfile::tempdir().unwrap();
        assert_eq!(worktree_branch(other.path()).unwrap_err().reason, "unknown");
    }

    #[test]
    fn a_cleanup_refuses_unmerged_commits_and_a_dirty_worktree() {
        let (_dir, repo) = repo();
        let worktree = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the logout form".into()),
            ..Default::default()
        })
        .unwrap();
        std::fs::write(worktree.path.join("logout.txt"), "logout\n").unwrap();
        git(&worktree.path, &["add", "-A"]).unwrap();
        git(&worktree.path, &["commit", "-q", "-m", "add logout"]).unwrap();
        let refused =
            cleanup(&worktree.path, Some(&worktree.branch), None, false, None).unwrap_err();
        assert_eq!(refused.reason, "unmerged");
        assert!(
            refused.message.contains("add logout"),
            "{}",
            refused.message
        );
        // A dirty worktree is refused even when the PR merged.
        std::fs::write(worktree.path.join("notes.txt"), "wip\n").unwrap();
        let refused = cleanup(
            &worktree.path,
            Some(&worktree.branch),
            Some(&tip_of(&repo, &worktree.branch)),
            true,
            None,
        )
        .unwrap_err();
        assert_eq!(refused.reason, "dirty");
        // Nothing was removed: the worktree and its branch are still there.
        assert!(worktree.path.exists());
        assert!(
            git(
                &repo,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    &format!("refs/heads/{}", worktree.branch)
                ]
            )
            .is_ok()
        );
    }

    #[test]
    fn branch_names_come_from_the_title() {
        assert_eq!(branch_from_title("Add the login form"), "feat/login-form");
        assert_eq!(branch_from_title("Fix crash on save!"), "fix/crash-save");
        assert_eq!(branch_from_title("Docs for the API"), "docs/api");
        assert_eq!(branch_from_title("login form"), "feat/login-form");
        assert_eq!(branch_from_title(""), "feat/thread");
        assert_eq!(branch_from_title("Ärger über 💥"), "feat/rger-ber");
        assert!(branch_from_title(&"word ".repeat(40)).len() <= 45);
    }

    /// A repository's main checkout and every worktree of it are one project: a
    /// thread in a worktree has to reach the repository's other threads (#3150).
    #[test]
    fn a_worktree_and_its_main_checkout_are_one_repository() {
        let (_dir, repo) = repo();
        let worktree = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the login form".into()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(repo_of(&repo), Some(repo.clone()));
        assert_eq!(repo_of(&worktree.path), Some(repo.clone()));
        // A folder inside either is the same repository, and git resolves it again
        // for a nested directory.
        std::fs::create_dir_all(worktree.path.join("src")).unwrap();
        assert_eq!(repo_of(&worktree.path.join("src")), Some(repo.clone()));
        // Two worktrees of one repository meet here too.
        let sibling = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Fix the logout form".into()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(repo_of(&sibling.path), Some(repo.clone()));
        // A folder that is not a repository, or is gone, has none: the caller
        // falls back to comparing the paths.
        assert_eq!(repo_of(_dir.path()), None);
        assert_eq!(repo_of(&_dir.path().join("absent")), None);
    }

    #[test]
    fn a_folder_that_becomes_a_repository_is_asked_again() {
        // A miss is not cached for good: the folder may become a repository.
        let dir = tempfile::tempdir().unwrap();
        let path = std::fs::canonicalize(dir.path()).unwrap();
        assert_eq!(repo_of(&path), None);
        git(&path, &["init", "-q", "-b", "main"]).unwrap();
        assert_eq!(repo_of(&path), Some(path.clone()));
    }

    #[test]
    fn a_new_thread_records_its_repository_so_listing_needs_no_git() {
        let (_dir, repo) = repo();
        let id = crate::sessions::create_detached_session();
        assert!(!id.is_empty(), "a test config dir holds sessions");
        crate::sessions::save_session_workspace(
            &id,
            &rustcode_session::SessionWorkspace {
                cwd: repo.clone(),
                ..Default::default()
            },
        )
        .unwrap();
        let answer = finish_new(
            agent_client_protocol::schema::v1::NewSessionResponse::new(id.clone()),
            None,
        );
        assert_eq!(crate::sessions::load_session_repo(&id), Some(repo.clone()));
        let meta = answer.meta.expect("thread meta");
        assert_eq!(meta["rustcode"]["repo"], json!(repo));
        // The record answers on its own, when the repository is gone and git
        // has nothing left to ask.
        std::fs::remove_dir_all(&repo).unwrap();
        assert_eq!(
            recorded_repo(&id, crate::sessions::load_session_metadata(&id).as_ref()),
            Some(repo)
        );
    }

    #[test]
    fn attaching_a_worktree_records_its_repository_on_the_thread() {
        let (_dir, repo) = repo();
        let worktree = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the login form".into()),
            ..Default::default()
        })
        .unwrap();
        let id = crate::sessions::create_detached_session();
        assert!(!id.is_empty(), "a test config dir holds sessions");
        attach(&id, &worktree);
        assert_eq!(crate::sessions::load_session_repo(&id), Some(repo));
    }

    #[test]
    fn create_list_and_deduplicate() {
        let (_dir, repo) = repo();
        let first = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the login form".into()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(first.branch, "feat/login-form");
        assert!(first.path.join("README.md").is_file());
        assert!(
            first
                .path
                .starts_with(std::fs::canonicalize(root().unwrap()).unwrap())
        );
        assert_eq!(first.base_ref.as_deref(), Some("main"));
        let second = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the login form".into()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(second.branch, "feat/login-form-2");
        assert_ne!(first.path, second.path);

        attach("worktree-test-session", &first);
        assert_eq!(of_session("worktree-test-session"), Some(first.clone()));
        std::fs::write(first.path.join("new.txt"), "x").unwrap();
        let rows = list(&repo).unwrap();
        assert_eq!(rows.len(), 2);
        let row = rows
            .iter()
            .find(|row| row["branch"] == "feat/login-form")
            .unwrap();
        assert_eq!(row["dirty"], true);
        assert_eq!(row["session_ids"], json!(["worktree-test-session"]));
        // Listing from inside a worktree finds the same repository.
        assert_eq!(list(&first.path).unwrap().len(), 2);
    }

    /// How many worktrees git has registered for `repo`: the main checkout
    /// counts as one.
    fn worktree_count(repo: &Path) -> usize {
        git(repo, &["worktree", "list", "--porcelain"])
            .unwrap()
            .split("\n\n")
            .filter(|block| !block.trim().is_empty())
            .count()
    }

    /// Make the checkout step of `git worktree add` fail in `repo`: git
    /// registers the worktree and checks it out, then the hook exits 1. A real
    /// setup failure (a hook, a checkout that cannot finish) leaves the same
    /// pieces behind: the new branch, the registration and the directory.
    #[cfg(unix)]
    fn fail_checkout(repo: &Path) {
        use std::os::unix::fs::PermissionsExt;
        let hook = repo.join(".git/hooks/post-checkout");
        std::fs::write(&hook, "#!/bin/sh\nexit 1\n").unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_add_removes_the_branch_and_worktree_it_made() {
        let (_dir, repo) = repo();
        fail_checkout(&repo);
        let error = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the login form".into()),
            ..Default::default()
        })
        .unwrap_err();
        // git's own failure text, not the cleanup's.
        assert!(
            error.message.starts_with("git worktree add failed: "),
            "{}",
            error.message
        );
        assert!(
            error.message.contains("Preparing worktree"),
            "{}",
            error.message
        );
        // Both the branch and the worktree its failed checkout held are gone.
        assert!(!branch_exists(&repo, "feat/login-form"));
        assert_eq!(worktree_count(&repo), 1);
        let parent = root().unwrap().join(repo_name(&repo));
        let leftovers: Vec<String> = std::fs::read_dir(&parent)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");

        // The failed attempt freed the name, so the retry is not `-2`.
        std::fs::remove_file(repo.join(".git/hooks/post-checkout")).unwrap();
        let retried = create(&CreateRequest {
            repo: repo.clone(),
            title: Some("Add the login form".into()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(retried.branch, "feat/login-form");
        assert!(retried.path.join("README.md").is_file());
    }

    #[cfg(unix)]
    #[test]
    fn a_branch_that_existed_before_survives_a_failed_add() {
        let (_dir, repo) = repo();
        git(&repo, &["branch", "feat/taken"]).unwrap();
        let tip = git_line(&repo, &["rev-parse", "feat/taken"]).unwrap();
        fail_checkout(&repo);
        let error = create(&CreateRequest {
            repo: repo.clone(),
            branch: Some("feat/taken".into()),
            ..Default::default()
        })
        .unwrap_err();
        assert!(error.message.starts_with("git worktree add failed: "));
        assert!(branch_exists(&repo, "feat/taken"));
        assert_eq!(git_line(&repo, &["rev-parse", "feat/taken"]).unwrap(), tip);
        assert_eq!(worktree_count(&repo), 1);
    }

    #[cfg(unix)]
    #[test]
    fn a_branch_with_a_commit_survives_a_failed_add() {
        let (_dir, repo) = repo();
        git(&repo, &["switch", "-q", "-c", "feat/keep"]).unwrap();
        std::fs::write(repo.join("keep.txt"), "keep\n").unwrap();
        git(&repo, &["add", "-A"]).unwrap();
        git(&repo, &["commit", "-q", "-m", "keep"]).unwrap();
        git(&repo, &["switch", "-q", "main"]).unwrap();
        let tip = git_line(&repo, &["rev-parse", "feat/keep"]).unwrap();
        assert_ne!(tip, git_line(&repo, &["rev-parse", "main"]).unwrap());
        fail_checkout(&repo);
        create(&CreateRequest {
            repo: repo.clone(),
            branch: Some("feat/keep".into()),
            ..Default::default()
        })
        .unwrap_err();
        assert!(branch_exists(&repo, "feat/keep"));
        assert_eq!(git_line(&repo, &["rev-parse", "feat/keep"]).unwrap(), tip);
        assert_eq!(worktree_count(&repo), 1);
    }

    #[test]
    fn cleanup_leaves_another_branch_worktree_at_the_path() {
        let (dir, repo) = repo();
        let path = dir.path().join("shared-path");
        git(&repo, &["branch", "feat/other"]).unwrap();
        git(
            &repo,
            &["worktree", "add", path.to_str().unwrap(), "feat/other"],
        )
        .unwrap();
        // A colliding slug is not enough: the worktree has to be on our
        // branch to be ours.
        remove_leftover_worktree(&repo, &path, "feat/mine").unwrap();
        assert!(path.exists());
        assert_eq!(worktree_count(&repo), 2);
        remove_leftover_worktree(&repo, &path, "feat/other").unwrap();
        assert!(!path.exists());
        assert_eq!(worktree_count(&repo), 1);
        assert!(branch_exists(&repo, "feat/other"));
    }

    #[test]
    fn cleanup_never_deletes_a_branch_that_moved() {
        let (_dir, repo) = repo();
        let base = git_line(&repo, &["rev-parse", "HEAD"]).unwrap();
        git(&repo, &["switch", "-q", "-c", "feat/moved"]).unwrap();
        std::fs::write(repo.join("moved.txt"), "m\n").unwrap();
        git(&repo, &["add", "-A"]).unwrap();
        git(&repo, &["commit", "-q", "-m", "moved"]).unwrap();
        git(&repo, &["switch", "-q", "main"]).unwrap();
        let moved = git_line(&repo, &["rev-parse", "feat/moved"]).unwrap();
        assert!(delete_created_branch(&repo, "feat/moved", &base).is_err());
        assert_eq!(
            git_line(&repo, &["rev-parse", "feat/moved"]).unwrap(),
            moved
        );
        // A branch that is not there is nothing to undo.
        assert!(delete_created_branch(&repo, "feat/absent", &base).is_ok());
    }

    #[test]
    fn cleanup_deletes_a_base_head_does_not_contain() {
        let (_dir, repo) = repo();
        // A commit on a branch `main` does not contain: `git branch -d`
        // refuses it, and the forced delete has to be safe by the base check.
        git(&repo, &["switch", "-q", "-c", "side"]).unwrap();
        std::fs::write(repo.join("side.txt"), "s\n").unwrap();
        git(&repo, &["add", "-A"]).unwrap();
        git(&repo, &["commit", "-q", "-m", "side"]).unwrap();
        let base = git_line(&repo, &["rev-parse", "HEAD"]).unwrap();
        git(&repo, &["switch", "-q", "main"]).unwrap();
        git(&repo, &["branch", "feat/side", &base]).unwrap();
        assert!(git(&repo, &["branch", "-d", "feat/side"]).is_err());
        delete_created_branch(&repo, "feat/side", &base).unwrap();
        assert!(!branch_exists(&repo, "feat/side"));
        assert!(branch_exists(&repo, "side"));
    }

    #[test]
    fn remove_is_guarded() {
        let (_dir, repo) = repo();
        let worktree = create(&CreateRequest {
            repo: repo.clone(),
            branch: Some("feat/guarded".into()),
            ..Default::default()
        })
        .unwrap();
        std::fs::write(worktree.path.join("wip.txt"), "x").unwrap();
        assert_eq!(remove(&worktree.path, false).unwrap_err().reason, "dirty");
        git(&worktree.path, &["add", "-A"]).unwrap();
        git(&worktree.path, &["commit", "-q", "-m", "wip"]).unwrap();
        assert_eq!(
            remove(&worktree.path, false).unwrap_err().reason,
            "unpushed"
        );
        // Forced: gone, and the unmerged branch is kept.
        assert_eq!(
            remove(&worktree.path, true).unwrap()["branch_removed"],
            false
        );
        assert!(!worktree.path.exists());
        assert!(branch_exists(&repo, "feat/guarded"));

        // A clean worktree with nothing new goes, and so does its branch.
        let clean = create(&CreateRequest {
            repo: repo.clone(),
            branch: Some("feat/clean".into()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(remove(&clean.path, false).unwrap()["branch_removed"], true);
        assert!(!branch_exists(&repo, "feat/clean"));
        // Never something RustCode did not make.
        assert_eq!(remove(&repo, true).unwrap_err().reason, "not_managed");
    }

    /// A history for `id`, so it is a thread the store knows, as every real
    /// one is before it can run in a worktree.
    fn seed_thread(id: &str) {
        let store = rustcode_session::SessionStore::new(crate::config::get_config_dir().unwrap());
        store.save_session_history(
            id,
            &vec![
                rustcode_core::ChatMessage::new("user", "Run in a worktree"),
                rustcode_core::ChatMessage::new("assistant", "Done"),
            ],
        );
        rustcode_session::flush_history();
    }

    #[test]
    fn removing_a_worktree_moves_its_threads_to_the_repository() {
        let (_dir, repo) = repo();
        let worktree = create(&CreateRequest {
            repo: repo.clone(),
            branch: Some("feat/moved-threads".into()),
            ..Default::default()
        })
        .unwrap();
        let session_id = crate::sessions::create_detached_session();
        seed_thread(&session_id);
        crate::sessions::save_session_workspace(
            &session_id,
            &rustcode_session::SessionWorkspace {
                cwd: worktree.path.clone(),
                additional_directories: Vec::new(),
                task_workspace_id: None,
            },
        )
        .unwrap();
        attach(&session_id, &worktree);

        assert_eq!(remove(&worktree.path, false).unwrap()["removed"], true);

        // The thread moved to the repository and no longer names the worktree.
        let moved = crate::sessions::load_session_workspace(&session_id).unwrap();
        assert_eq!(moved.cwd, repo);
        assert_eq!(of_session(&session_id), None);
        let dir = crate::sessions::get_active_session_dir(&session_id).unwrap();
        assert!(!dir.join(THREAD_FILE).exists());
    }

    #[test]
    fn a_thread_whose_worktree_is_gone_falls_back_to_its_repository() {
        let (dir, repo) = repo();
        let worktree = create(&CreateRequest {
            repo: repo.clone(),
            branch: Some("feat/broken-thread".into()),
            ..Default::default()
        })
        .unwrap();
        let session_id = crate::sessions::create_detached_session();
        seed_thread(&session_id);
        crate::sessions::save_session_workspace(
            &session_id,
            &rustcode_session::SessionWorkspace {
                cwd: worktree.path.clone(),
                additional_directories: Vec::new(),
                task_workspace_id: None,
            },
        )
        .unwrap();
        attach(&session_id, &worktree);
        // A worktree removed before this release: the folder is gone, the
        // thread still points at it.
        std::fs::remove_dir_all(&worktree.path).unwrap();

        // Only the worktree's own folder falls back, not any missing folder.
        assert!(recover_missing_worktree(&session_id, &dir.path().join("elsewhere")).is_none());
        assert_eq!(
            recover_missing_worktree(&session_id, &repo),
            Some(repo.clone())
        );
        assert_eq!(
            crate::sessions::load_session_workspace(&session_id)
                .unwrap()
                .cwd,
            repo
        );
        assert_eq!(of_session(&session_id), None);
        // A folder that is still there is opened as it is.
        assert!(recover_missing_worktree(&session_id, &repo).is_none());
    }

    #[test]
    fn session_new_starts_in_a_worktree_and_answers_it() {
        use agent_client_protocol::schema::v1::{NewSessionRequest, NewSessionResponse};
        let (_dir, repo) = repo();
        let request = NewSessionRequest::new(repo.clone()).meta(serde_json::Map::from_iter([(
            "rustcode".to_owned(),
            json!({ "worktree": { "repo": repo, "title": "Fix the flaky test" } }),
        )]));
        let (request, worktree) = prepare_new(request).unwrap();
        let worktree = worktree.unwrap();
        assert_eq!(request.cwd, worktree.path);
        assert_eq!(worktree.branch, "fix/flaky-test");
        let session_id = crate::sessions::create_detached_session();
        let _ = crate::sessions::save_session_workspace(
            &session_id,
            &rustcode_session::SessionWorkspace {
                cwd: worktree.path.clone(),
                additional_directories: Vec::new(),
                task_workspace_id: None,
            },
        );
        let response = finish_new(NewSessionResponse::new(session_id.clone()), Some(&worktree));
        let meta = response.meta.unwrap();
        assert_eq!(meta["rustcode"]["worktree"]["branch"], "fix/flaky-test");
        assert_eq!(meta["rustcode"]["status"], "idle");
        assert_eq!(meta["rustcode"]["checkpoints"], true);
        assert_eq!(
            list_meta(&session_id).unwrap()["path"],
            json!(worktree.path)
        );
        // A plain session/new is left alone.
        let (_, none) = prepare_new(NewSessionRequest::new(repo)).unwrap();
        assert!(none.is_none());
    }

    /// A worktree of `repo` with a seeded thread that runs in it.
    fn worktree_thread(repo: &Path, branch: &str) -> (String, Worktree) {
        let worktree = create(&CreateRequest {
            repo: repo.to_path_buf(),
            branch: Some(branch.into()),
            ..Default::default()
        })
        .unwrap();
        let session_id = thread_in(&worktree.path);
        attach(&session_id, &worktree);
        (session_id, worktree)
    }

    /// A seeded thread that runs in `cwd`, as one started there is.
    fn thread_in(cwd: &Path) -> String {
        let session_id = crate::sessions::create_detached_session();
        seed_thread(&session_id);
        crate::sessions::save_session_workspace(
            &session_id,
            &rustcode_session::SessionWorkspace {
                cwd: cwd.to_path_buf(),
                ..Default::default()
            },
        )
        .unwrap();
        session_id
    }

    #[test]
    fn a_handoff_to_the_checkout_moves_the_branch_there_and_keeps_every_commit() {
        let (_dir, repo) = repo();
        let (session_id, worktree) = worktree_thread(&repo, "feat/handoff");
        std::fs::write(worktree.path.join("login.txt"), "login\n").unwrap();
        git(&worktree.path, &["add", "-A"]).unwrap();
        git(&worktree.path, &["commit", "-q", "-m", "add login"]).unwrap();
        let tip = tip_of(&repo, "feat/handoff");

        let answer = handoff(&session_id, Handoff::Checkout, None, None).unwrap();
        assert_eq!(answer["to"], json!("checkout"));
        assert_eq!(answer["switched"], true);
        assert_eq!(answer["branch"], json!("feat/handoff"));
        // The worktree is gone; the branch and its commit are not.
        assert!(!worktree.path.exists());
        assert_eq!(tip_of(&repo, "feat/handoff"), tip);
        assert_eq!(
            git_line(&repo, &["symbolic-ref", "--quiet", "--short", "HEAD"]).unwrap(),
            "feat/handoff"
        );
        // The thread opens in the checkout, on the branch it handed over, and
        // the checkout really has the work.
        assert_eq!(
            crate::sessions::load_session_workspace(&session_id)
                .unwrap()
                .cwd,
            repo
        );
        assert_eq!(of_session(&session_id), None);
        assert!(repo.join("login.txt").is_file());
        // A thread that runs in the checkout has nothing to hand over that way.
        let refused = handoff(&session_id, Handoff::Checkout, None, None).unwrap_err();
        assert_eq!(refused.reason, "no_worktree");
    }

    #[test]
    fn a_handoff_refuses_user_work_instead_of_hiding_it() {
        let (_dir, repo) = repo();
        let (session_id, worktree) = worktree_thread(&repo, "feat/handoff");
        // Uncommitted work in the worktree: removing it would drop it.
        std::fs::write(worktree.path.join("wip.txt"), "wip\n").unwrap();
        let refused = handoff(&session_id, Handoff::Checkout, None, None).unwrap_err();
        assert_eq!(refused.reason, "dirty");
        assert!(worktree.path.is_dir(), "nothing moved");
        std::fs::remove_file(worktree.path.join("wip.txt")).unwrap();
        // Uncommitted work in the checkout: the switch would put it out of sight.
        std::fs::write(repo.join("mine.txt"), "mine\n").unwrap();
        let refused = handoff(&session_id, Handoff::Checkout, None, None).unwrap_err();
        assert_eq!(refused.reason, "dirty_checkout");
        assert!(worktree.path.is_dir());
        std::fs::remove_file(repo.join("mine.txt")).unwrap();
        // A checkout branch with commits no remote has.
        git(
            &repo,
            &[
                "remote",
                "add",
                "origin",
                "https://example.invalid/repo.git",
            ],
        )
        .unwrap();
        git(
            &repo,
            &["commit", "-q", "--allow-empty", "-m", "local only"],
        )
        .unwrap();
        let refused = handoff(&session_id, Handoff::Checkout, None, None).unwrap_err();
        assert_eq!(refused.reason, "unpushed_checkout");
        assert!(
            refused.message.contains("no remote has"),
            "{}",
            refused.message
        );
        assert!(worktree.path.is_dir());
        // Nothing left to hide: the switch is safe again.
        git(&repo, &["remote", "remove", "origin"]).unwrap();
        let answer = handoff(&session_id, Handoff::Checkout, None, None).unwrap();
        assert_eq!(answer["switched"], true);
    }

    #[test]
    fn a_handoff_refuses_ignored_files_it_would_delete() {
        let (_dir, repo) = repo();
        let (session_id, worktree) = worktree_thread(&repo, "feat/handoff");
        std::fs::write(repo.join(".git/info/exclude"), "secret.txt\n").unwrap();
        std::fs::write(worktree.path.join("secret.txt"), "token\n").unwrap();
        let refused = handoff(&session_id, Handoff::Checkout, None, None).unwrap_err();
        assert_eq!(refused.reason, "ignored_files");
        assert!(
            refused.message.contains("secret.txt"),
            "{}",
            refused.message
        );
        assert!(worktree.path.join("secret.txt").is_file());
        // Build output is not the user's work: it does not block the handoff.
        std::fs::create_dir_all(worktree.path.join("target")).unwrap();
        std::fs::write(worktree.path.join(".gitignore"), "target/\n").unwrap();
        git(&worktree.path, &["add", ".gitignore"]).unwrap();
        git(&worktree.path, &["commit", "-q", "-m", "ignore target"]).unwrap();
        std::fs::remove_file(worktree.path.join("secret.txt")).unwrap();
        std::fs::remove_file(repo.join(".git/info/exclude")).unwrap();
        let answer = handoff(&session_id, Handoff::Checkout, None, None).unwrap();
        assert_eq!(answer["switched"], true);
    }

    #[test]
    fn a_worktrees_state_names_its_branch_distance_files_and_last_commit() {
        let (_dir, repo) = repo();
        let (_, worktree) = worktree_thread(&repo, "feat/state");
        std::fs::write(worktree.path.join("a.txt"), "a\n").unwrap();
        git(&worktree.path, &["add", "-A"]).unwrap();
        git(&worktree.path, &["commit", "-q", "-m", "add a"]).unwrap();
        std::fs::write(worktree.path.join("b.txt"), "b\n").unwrap();
        // No upstream and no origin branch: the recorded base is what it counts against.
        let row = state(&worktree.path);
        assert_eq!(row["exists"], true);
        assert_eq!(row["branch"], json!("feat/state"));
        assert_eq!(row["ahead"], json!(1));
        assert_eq!(row["behind"], json!(0));
        assert_eq!(row["dirty"], json!(1));
        assert_eq!(row["last_commit_subject"], json!("add a"));
        assert!(
            row["last_commit"]
                .as_str()
                .is_some_and(|at| at.contains('T')),
            "{row:?}"
        );
        // With an `origin/<branch>` to track, that is what it is compared to.
        let base = tip_of(&repo, "main");
        git(
            &repo,
            &["update-ref", "refs/remotes/origin/feat/state", &base],
        )
        .unwrap();
        let row = state(&worktree.path);
        assert_eq!(row["against"], json!("origin/feat/state"));
        assert_eq!(row["ahead"], json!(1));
        // Several at once, and a path that is gone is a row, not a failure.
        let gone = repo.join("no-such-worktree");
        let rows = states(&[worktree.path.clone(), gone]);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1]["exists"], false);
        assert_eq!(rows[0]["path"], json!(worktree.path));
    }

    #[test]
    fn a_handoff_to_a_worktree_moves_a_checkout_thread_out_without_touching_it() {
        let (_dir, repo) = repo();
        let session_id = thread_in(&repo);
        let head = tip_of(&repo, "main");
        let answer = handoff(
            &session_id,
            Handoff::Worktree,
            Some("Add the login form"),
            None,
        )
        .unwrap();
        assert_eq!(answer["to"], json!("worktree"));
        assert_eq!(answer["moved"], true);
        assert_eq!(answer["branch"], json!("feat/login-form"));
        let worktree = of_session(&session_id).expect("the thread runs in a worktree");
        assert_eq!(
            crate::sessions::load_session_workspace(&session_id)
                .unwrap()
                .cwd,
            worktree.path
        );
        // The checkout is where it was: same branch, same commit.
        assert_eq!(
            git_line(&repo, &["symbolic-ref", "--quiet", "--short", "HEAD"]).unwrap(),
            "main"
        );
        assert_eq!(tip_of(&repo, "main"), head);
        // The new worktree starts from what the checkout had committed.
        assert_eq!(tip_of(&repo, "feat/login-form"), head);
        // A second handoff has nothing to move: it is in a worktree already.
        let refused = handoff(&session_id, Handoff::Worktree, None, None).unwrap_err();
        assert_eq!(refused.reason, "has_worktree");
    }

    #[test]
    fn a_handoff_to_a_worktree_refuses_a_dirty_checkout() {
        let (_dir, repo) = repo();
        let session_id = thread_in(&repo);
        std::fs::write(repo.join("mine.txt"), "mine\n").unwrap();
        let refused = handoff(&session_id, Handoff::Worktree, Some("T"), None).unwrap_err();
        assert_eq!(refused.reason, "dirty_checkout");
        assert!(of_session(&session_id).is_none());
        // Nothing was made: no worktree of this repository is left behind.
        assert!(list(&repo).unwrap().is_empty());
    }

    #[test]
    fn session_new_meta_and_merge() {
        let meta = serde_json::Map::from_iter([(
            "rustcode".to_owned(),
            json!({ "worktree": { "repo": "/r", "title": "T" }, "harness": "codex" }),
        )]);
        let asked = requested(Some(&meta)).unwrap();
        assert_eq!(asked.repo, PathBuf::from("/r"));
        assert_eq!(asked.title.as_deref(), Some("T"));
        assert!(requested(None).is_none());
        let merged = merge_rustcode_meta(Some(meta), "status", json!("idle"));
        assert_eq!(merged["rustcode"]["harness"], "codex");
        assert_eq!(merged["rustcode"]["status"], "idle");
    }
}
