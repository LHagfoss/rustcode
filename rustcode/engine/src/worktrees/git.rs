use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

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

pub(super) fn git_line(dir: &Path, args: &[&str]) -> Result<String, String> {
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

pub(super) fn branch_exists(repo: &Path, branch: &str) -> bool {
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

pub(super) fn valid_branch(repo: &Path, branch: &str) -> bool {
    !branch.is_empty()
        && !branch.starts_with('-')
        && git(repo, &["check-ref-format", "--branch", branch]).is_ok()
}

pub(super) fn branch_tip(repo: &Path, branch: &str) -> Option<String> {
    git_line(
        repo,
        &["rev-parse", "--verify", &format!("refs/heads/{branch}")],
    )
    .ok()
}

/// Whether two paths name the same place, for a path git printed and one this
/// process built (a worktree git registered may be gone, so canonicalizing can
/// fail for either).
pub(super) fn same_path(left: &Path, right: &Path) -> bool {
    fn canonical(path: &Path) -> PathBuf {
        std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
    }
    canonical(left) == canonical(right)
}

/// Files `path` has uncommitted changes in, untracked ones included.
pub(super) fn changed_files(path: &Path) -> Result<u64, String> {
    git(path, &["status", "--porcelain", "--untracked-files=normal"])
        .map(|out| out.lines().filter(|line| !line.trim().is_empty()).count() as u64)
        .map_err(|message| format!("git status failed: {message}"))
}
