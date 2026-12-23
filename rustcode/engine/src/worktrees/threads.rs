use super::git::repo_of;
use super::lifecycle::{CreateRequest, create};
use super::{Record, THREAD_FILE, Worktree, WorktreeError, load_record, save_record};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

/// `_meta.rustcode.worktree` of a `session/new`, when it asks for one.
pub(super) fn requested(meta: Option<&serde_json::Map<String, Value>>) -> Option<CreateRequest> {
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
pub(super) fn attach(session_id: &str, worktree: &Worktree) {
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
        record.worktree.workflow = worktree.workflow.or(record.worktree.workflow);
        record.session_ids.push(session_id.to_owned());
        save_record(&record);
    }
}

/// Move the threads of a removed worktree back to its repository and forget
/// the worktree on them, so each still opens.
pub(super) fn move_threads_to_repo(session_ids: &[String], repo: &Path) {
    for session_id in session_ids {
        if crate::acp::session_move::move_session_unannounced(session_id, repo.to_path_buf())
            .is_ok()
        {
            detach(session_id);
            crate::threads::status::notify_folder(session_id);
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
    crate::acp::session_move::move_session_unannounced(session_id, worktree.repo.clone()).ok()?;
    detach(session_id);
    crate::threads::status::notify_folder(session_id);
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
            "workflow": worktree.workflow,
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
fn session_repo(session_id: &str) -> Option<PathBuf> {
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
    let Some(mut asked) = requested(request.meta.as_ref()) else {
        return Ok((request, None));
    };
    let workflow = request
        .meta
        .as_ref()
        .and_then(|meta| meta.get("rustcode"))
        .and_then(|meta| meta.get("worktree"))
        .and_then(|w| w.get("workflow"))
        .map(|w| serde_json::from_value(w.clone()))
        .transpose()
        .map_err(|_| WorktreeError::failed("unknown worktree workflow").into_acp())?;
    if workflow.is_some() && asked.base.is_none() {
        asked.base = super::git::git_line(
            &asked.repo,
            &[
                "symbolic-ref",
                "--quiet",
                "--short",
                "refs/remotes/origin/HEAD",
            ],
        )
        .ok();
    }
    let mut worktree = create(&asked).map_err(WorktreeError::into_acp)?;
    worktree.workflow = workflow;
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
    let status = crate::threads::status::current(session_id).as_str();
    let mut meta = merge_rustcode_meta(meta, "status", json!(status));
    let pinned = crate::threads::status::pinned(session_id);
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
