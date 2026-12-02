//! A folder's uncommitted changes against HEAD, untracked files included: what
//! the desktop's Changes panel and the thread details read for a thread on a
//! paired computer, whose folder that app cannot run git in. The shape is the
//! desktop shell's own `git_changes` answer (`apps/desktop/src-tauri/src/native.rs`).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::worktrees::git;

/// The diff body an answer carries, so it fits the remote relay's 1 MiB frame
/// even when escaping as JSON doubles it.
pub(crate) const MAX_DIFF_BYTES: usize = 400 * 1024;
/// An untracked file past this size is counted as binary and left out of the diff.
const MAX_COUNTED_BYTES: u64 = 1024 * 1024;

/// Read the uncommitted changes in `path`. With `summary`, only the branch and
/// the per-file counts.
#[derive(Debug, Clone, Default, Serialize, Deserialize, agent_client_protocol::JsonRpcRequest)]
#[serde(rename_all = "camelCase")]
#[request(method = "_rustcode/git/changes", response = serde_json::Value)]
pub(crate) struct ChangesRequest {
    pub path: PathBuf,
    #[serde(default)]
    pub summary: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct FileChange {
    path: String,
    status: String,
    #[serde(rename = "oldPath", skip_serializing_if = "Option::is_none")]
    old_path: Option<String>,
    added: u64,
    removed: u64,
    binary: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Changes {
    #[serde(skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
    files: Vec<FileChange>,
    diff: String,
    /// The diff body was cut at [`MAX_DIFF_BYTES`].
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    truncated: bool,
}

fn quiet(dir: &Path, args: &[&str]) -> Result<String, String> {
    git(dir, &[&["-c", "core.quotepath=off"], args].concat())
}

fn diff_files(dir: &Path, range: &[&str]) -> Result<Vec<FileChange>, String> {
    let status = quiet(dir, &[&["diff", "--name-status", "-M"], range].concat())?;
    let numstat = quiet(dir, &[&["diff", "--numstat", "-M"], range].concat())?;
    let counts: Vec<(Option<u64>, Option<u64>)> = numstat
        .lines()
        .map(|line| {
            let mut parts = line.split('\t');
            (
                parts.next().and_then(|a| a.parse().ok()),
                parts.next().and_then(|r| r.parse().ok()),
            )
        })
        .collect();
    let mut files = Vec::new();
    for (index, line) in status.lines().enumerate() {
        let parts: Vec<&str> = line.split('\t').collect();
        let code = parts.first().and_then(|c| c.chars().next()).unwrap_or('M');
        let (path, old_path) = match parts.as_slice() {
            [_, old, new] => (new.to_string(), Some(old.to_string())),
            [_, path] => (path.to_string(), None),
            _ => continue,
        };
        let (added, removed) = counts.get(index).copied().unwrap_or((None, None));
        files.push(FileChange {
            path,
            status: code.to_string(),
            old_path,
            added: added.unwrap_or(0),
            removed: removed.unwrap_or(0),
            binary: added.is_none(),
        });
    }
    Ok(files)
}

fn untracked_text(path: &Path) -> Option<String> {
    if std::fs::metadata(path).ok()?.len() > MAX_COUNTED_BYTES {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    (!bytes.contains(&0)).then(|| String::from_utf8_lossy(&bytes).into_owned())
}

fn added_file_patch(path: &str, text: &str) -> String {
    let mut out = format!(
        "diff --git a/{path} b/{path}\nnew file mode 100644\n--- /dev/null\n+++ b/{path}\n"
    );
    let lines: Vec<&str> = text.lines().collect();
    if lines.is_empty() {
        return out;
    }
    out.push_str(&format!("@@ -0,0 +1,{} @@\n", lines.len()));
    for line in lines {
        out.push('+');
        out.push_str(line);
        out.push('\n');
    }
    if !text.ends_with('\n') {
        out.push_str("\\ No newline at end of file\n");
    }
    out
}

fn cut(text: &mut String, max: usize) -> bool {
    if text.len() <= max {
        return false;
    }
    let mut at = max;
    while !text.is_char_boundary(at) {
        at -= 1;
    }
    text.truncate(at);
    true
}

pub(crate) fn changes(request: &ChangesRequest) -> Result<Changes, String> {
    let dir = request.path.as_path();
    if !dir.is_absolute() || !dir.is_dir() {
        return Err(format!(
            "{} is not a folder on this computer.",
            dir.display()
        ));
    }
    quiet(dir, &["rev-parse", "--is-inside-work-tree"])
        .map_err(|_| "This folder is not a git repository.".to_owned())?;
    let branch = quiet(dir, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .map(|b| b.trim().to_owned())
        .filter(|b| !b.is_empty());
    let range: &[&str] = if quiet(dir, &["rev-parse", "--verify", "HEAD"]).is_ok() {
        &["HEAD"]
    } else {
        &[]
    };
    let mut files = diff_files(dir, range)?;
    let mut added_patches = Vec::new();
    for path in quiet(dir, &["ls-files", "--others", "--exclude-standard"])?.lines() {
        let text = untracked_text(&dir.join(path));
        let lines = text
            .as_deref()
            .map(|t| t.bytes().filter(|b| *b == b'\n').count() as u64);
        if let (Some(text), false) = (&text, request.summary) {
            added_patches.push(added_file_patch(path, text));
        }
        files.push(FileChange {
            path: path.to_owned(),
            status: "U".into(),
            old_path: None,
            added: lines.unwrap_or(0),
            removed: 0,
            binary: lines.is_none(),
        });
    }
    if request.summary {
        return Ok(Changes {
            branch,
            files,
            diff: String::new(),
            truncated: false,
        });
    }
    let mut diff = quiet(dir, &[&["diff", "--no-color", "-M"], range].concat())?;
    let mut truncated = cut(&mut diff, MAX_DIFF_BYTES);
    for patch in added_patches {
        if diff.len() + patch.len() + 1 > MAX_DIFF_BYTES {
            truncated = true;
            break;
        }
        if !diff.is_empty() && !diff.ends_with('\n') {
            diff.push('\n');
        }
        diff.push_str(&patch);
    }
    Ok(Changes {
        branch,
        files,
        diff,
        truncated,
    })
}

/// Answer `_rustcode/git/changes`, forwarding anything else to `ports::dispatch`.
pub(super) fn dispatch(
    method: String,
    params: Value,
    responder: agent_client_protocol::Responder,
    connection: agent_client_protocol::ConnectionTo<agent_client_protocol::Client>,
    unhandled: &mut Option<agent_client_protocol::Dispatch>,
) -> Result<(), agent_client_protocol::Error> {
    if method != "_rustcode/git/changes" {
        return super::ports::dispatch(method, params, responder, connection, unhandled);
    }
    let request: ChangesRequest = super::parse_params(params)?;
    connection.spawn(async move {
        match tokio::task::spawn_blocking(move || changes(&request)).await {
            Ok(Ok(answer)) => {
                responder.respond(serde_json::to_value(answer).unwrap_or_default())?
            }
            Ok(Err(error)) => responder
                .respond_with_error(agent_client_protocol::Error::invalid_params().data(error))?,
            Err(error) => responder.respond_with_error(
                agent_client_protocol::Error::internal_error().data(error.to_string()),
            )?,
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(dir: &Path, args: &[&str]) {
        git(dir, args).unwrap();
    }

    fn repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        run(path, &["init", "-q", "-b", "main"]);
        run(path, &["config", "user.email", "t@example.com"]);
        run(path, &["config", "user.name", "T"]);
        std::fs::write(path.join("a.txt"), "one\n").unwrap();
        run(path, &["add", "."]);
        run(path, &["commit", "-q", "-m", "init"]);
        dir
    }

    #[test]
    fn reports_edits_and_untracked_files_with_their_diff() {
        let dir = repo();
        std::fs::write(dir.path().join("a.txt"), "one\ntwo\n").unwrap();
        std::fs::write(dir.path().join("b.txt"), "new\n").unwrap();
        let answer = changes(&ChangesRequest {
            path: dir.path().to_path_buf(),
            summary: false,
        })
        .unwrap();
        assert_eq!(answer.branch.as_deref(), Some("main"));
        let paths: Vec<_> = answer
            .files
            .iter()
            .map(|f| (f.path.as_str(), f.status.as_str(), f.added))
            .collect();
        assert_eq!(paths, vec![("a.txt", "M", 1), ("b.txt", "U", 1)]);
        assert!(answer.diff.contains("+two"));
        assert!(answer.diff.contains("+++ b/b.txt"));
        assert!(!answer.truncated);
    }

    #[test]
    fn summary_leaves_the_diff_out() {
        let dir = repo();
        std::fs::write(dir.path().join("a.txt"), "changed\n").unwrap();
        let answer = changes(&ChangesRequest {
            path: dir.path().to_path_buf(),
            summary: true,
        })
        .unwrap();
        assert_eq!(answer.files.len(), 1);
        assert!(answer.diff.is_empty());
    }

    #[test]
    fn a_missing_folder_is_an_error_not_a_diff() {
        let error = changes(&ChangesRequest {
            path: PathBuf::from("/nowhere/rustcode-missing"),
            summary: false,
        })
        .unwrap_err();
        assert!(error.contains("not a folder"));
    }

    #[test]
    fn cut_keeps_whole_characters() {
        let mut text = "aé".repeat(4);
        assert!(cut(&mut text, 2));
        assert_eq!(text, "a");
    }
}
