//! `SessionStore` persistence operations, listing, migration, and path/time helpers.

#[cfg(test)]
use crate::history_io::read_metrics;
use crate::history_io::{
    read_store_text, read_transcript, read_workspace_record, write_session_file,
};
use crate::title::{prompt_text, title_from_prompt};
use crate::types::PreparedScope;
use crate::{
    HISTORY_FILE, HistorySnapshot, IMAGE_CACHE_FILE, MachineOrigin, SEGMENT_CHECKPOINT_FILE,
    SESSION_METADATA_FILE, SESSION_WORKSPACE_FILE, SessionCompaction, SessionMeta, SessionMetadata,
    SessionMigrationReport, SessionModel, SessionParent, SessionScope, SessionWorkspace,
    WorkspaceManager, guard_history_file, is_scratch_session_id, is_store_dir_name, metadata_lock,
    next_session_id, queue_history_write, threads_dir, valid_session_id, write_atomic,
};
use chrono::{DateTime, Datelike, Local, TimeZone, Utc};
use rustcode_core::{ChatMessage, rebuild_from_compaction_boundary};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Deserialize)]
pub(crate) struct ChatMessageMetaRef<'a> {
    #[serde(borrow)]
    pub(crate) role: std::borrow::Cow<'a, str>,
    #[serde(borrow, default)]
    pub(crate) content: std::borrow::Cow<'a, str>,
    #[serde(borrow, default)]
    pub(crate) timestamp: std::borrow::Cow<'a, str>,
    /// UI-only idle recap; content search skips it.
    #[serde(default)]
    pub(crate) conversation_recap: bool,
}

#[derive(Clone, Debug)]
pub struct SessionStore {
    root: PathBuf,
}

impl SessionStore {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The folder that holds the threads; see [`threads_dir`].
    pub fn threads_dir(&self) -> PathBuf {
        threads_dir(&self.root)
    }

    /// Return the canonical date-partitioned location for a session ID.
    pub fn canonical_session_dir(&self, session_id: &str) -> PathBuf {
        let (year, month, day) = session_date_parts(session_id).unwrap_or_else(current_date_parts);
        self.threads_dir()
            .join(format!("{year:04}"))
            .join(format!("{month:02}"))
            .join(format!("{day:02}"))
            .join(session_id)
    }

    /// Resolve a session directory while retaining the old direct-directory
    /// layout when it already exists. New IDs therefore use the canonical
    /// date-partitioned layout without moving active legacy workspaces.
    pub fn session_dir(&self, session_id: &str) -> PathBuf {
        let canonical = self.canonical_session_dir(session_id);
        if canonical.is_dir() {
            return canonical;
        }
        let legacy = threads_dir(&self.root).join(session_id);
        if legacy.is_dir() { legacy } else { canonical }
    }

    /// Create a new session directory and its compatibility subdirectories.
    /// A scratch request's id gets its path but nothing on disk (#2562).
    pub fn ensure_session(&self, session_id: &str) -> PathBuf {
        let directory = self.session_dir(session_id);
        if is_scratch_session_id(session_id) {
            return directory;
        }
        let _ = std::fs::create_dir_all(&directory);
        let _ = std::fs::create_dir_all(directory.join("sandbox"));
        let _ = std::fs::create_dir_all(directory.join("artifacts"));
        self.write_metadata_if_missing(&directory, session_id, None);
        directory
    }

    fn write_metadata_if_missing(
        &self,
        directory: &Path,
        session_id: &str,
        migrated_from: Option<String>,
    ) {
        let path = directory.join(SESSION_METADATA_FILE);
        if path.exists() {
            return;
        }
        let Ok(_lock) = metadata_lock::MetadataLock::acquire(directory) else {
            return;
        };
        if path.exists() {
            return;
        }
        let metadata = SessionMetadata::new(
            session_id,
            session_timestamp_ms(session_id).unwrap_or_else(current_time_ms),
            migrated_from,
        );
        let Ok(json) = serde_json::to_string_pretty(&metadata) else {
            return;
        };
        let _ = write_session_file(directory, SESSION_METADATA_FILE, json.as_bytes());
    }

    fn history_path_for_id(&self, session_id: &str) -> PathBuf {
        let canonical = self.canonical_session_dir(session_id).join(HISTORY_FILE);
        if canonical.exists() {
            return canonical;
        }
        let legacy_dir = self.threads_dir().join(session_id).join(HISTORY_FILE);
        if legacy_dir.exists() {
            return legacy_dir;
        }
        let legacy_file = self.threads_dir().join(format!("{session_id}.json"));
        if legacy_file.exists() {
            return legacy_file;
        }
        self.session_dir(session_id).join(HISTORY_FILE)
    }

    pub fn session_has_content(history: &[ChatMessage]) -> bool {
        history
            .iter()
            .any(|message| prompt_text(&message.role, &message.content).is_some())
    }

    pub fn session_is_resumable(history: &[ChatMessage]) -> bool {
        Self::session_has_content(history)
            && history.iter().any(|message| message.role == "assistant")
    }

    pub fn session_title(history: &[ChatMessage]) -> String {
        history
            .iter()
            .find_map(|message| prompt_text(&message.role, &message.content))
            .map(title_from_prompt)
            .unwrap_or_else(|| "(no prompt)".to_string())
    }

    pub fn session_id_from_path(path: &Path) -> Option<String> {
        if path.file_name().is_some_and(|name| name == HISTORY_FILE) {
            let parent = path.parent()?;
            let is_legacy_directory = parent
                .parent()
                .and_then(|parent| parent.file_name())
                .is_some_and(is_store_dir_name);
            let is_partitioned_directory = parent
                .parent()
                .and_then(|day| day.parent())
                .and_then(|month| month.parent())
                .and_then(|year| year.parent())
                .and_then(|sessions| sessions.file_name())
                .is_some_and(is_store_dir_name);
            if is_legacy_directory || is_partitioned_directory {
                return parent
                    .file_name()
                    .and_then(|name| name.to_str())
                    .map(str::to_owned);
            }
        } else if path
            .parent()
            .and_then(|parent| parent.file_name())
            .is_some_and(is_store_dir_name)
        {
            return path
                .file_stem()
                .and_then(|name| name.to_str())
                .map(str::to_owned);
        }
        None
    }

    /// The session's recorded workspace, read from the workspace record alone.
    /// `None` marks a legacy session that predates workspace persistence.
    /// Cheaper than `load_session_meta` by a whole transcript, which is what
    /// lets a scoped listing reject a session before opening it.
    pub(crate) fn session_workspace_cwd(&self, path: &Path) -> Option<PathBuf> {
        Self::session_id_from_path(path)
            .as_deref()
            .and_then(|id| self.load_session_workspace(id))
            .map(|workspace| workspace.cwd)
    }

    /// Build a session's meta under a prepared scope. Scoped listings test the
    /// scope against the workspace record *before* the transcript is opened, so
    /// the picker reads at most one transcript per row it shows instead of one
    /// per candidate the store walk passes (#1533).
    fn meta_in_scope(&self, path: &Path, scope: &PreparedScope) -> Option<SessionMeta> {
        if matches!(scope, PreparedScope::All) {
            return self.load_session_meta(path);
        }
        let recorded = self.session_workspace_cwd(path);
        if !scope.accepts(recorded.as_deref()) {
            return None;
        }
        self.meta_from_session(path, recorded)
    }

    pub fn load_session_meta(&self, path: &Path) -> Option<SessionMeta> {
        self.meta_from_session(path, self.session_workspace_cwd(path))
    }

    /// Transcript plus title for one session, given its already-resolved
    /// workspace. `None` when the transcript is missing or holds no real
    /// user/assistant exchange.
    fn meta_from_session(
        &self,
        path: &Path,
        workspace_cwd: Option<PathBuf>,
    ) -> Option<SessionMeta> {
        let read_path = self.session_read_path(path)?;
        let content = read_transcript(&read_path).ok()?;
        let messages: Vec<ChatMessageMetaRef<'_>> = serde_json::from_str(&content).ok()?;
        self.meta_from_messages(path, workspace_cwd, &messages)
    }

    /// Meta and history for one session from a single transcript read.
    pub fn load_session_at(&self, path: &Path) -> Option<(SessionMeta, Vec<ChatMessage>)> {
        let read_path = self.session_read_path(path)?;
        let content = read_transcript(&read_path).ok()?;
        let messages: Vec<ChatMessage> = serde_json::from_str(&content).ok()?;
        let meta = self.build_session_meta(
            path,
            self.session_workspace_cwd(path),
            &messages,
            |message| {
                (
                    message.role.as_str(),
                    message.content.as_str(),
                    message.timestamp.as_str(),
                )
            },
        )?;
        let history = rebuild_from_compaction_boundary(messages);
        (!history.is_empty()).then_some((meta, history))
    }

    /// Meta for a session whose transcript is already parsed, so content
    /// search builds its row from the same read it searches.
    pub(crate) fn meta_from_messages(
        &self,
        path: &Path,
        workspace_cwd: Option<PathBuf>,
        messages: &[ChatMessageMetaRef<'_>],
    ) -> Option<SessionMeta> {
        self.build_session_meta(path, workspace_cwd, messages, |message| {
            (
                message.role.as_ref(),
                message.content.as_ref(),
                message.timestamp.as_ref(),
            )
        })
    }

    fn build_session_meta<'a, M>(
        &self,
        path: &Path,
        workspace_cwd: Option<PathBuf>,
        messages: &'a [M],
        parts: impl Fn(&'a M) -> (&'a str, &'a str, &'a str),
    ) -> Option<SessionMeta> {
        let has_user = messages.iter().any(|message| {
            let (role, content, _) = parts(message);
            prompt_text(role, content).is_some()
        });
        let has_assistant = messages
            .iter()
            .any(|message| parts(message).0 == "assistant");
        // External harnesses can be interrupted before their first reply. Their
        // record still makes them reopenable, and their children need the parent
        // in the list to retain their placement after a restart.
        let external = path
            .parent()
            .is_some_and(|dir| dir.join("harness.json").is_file());
        if !has_user || (!has_assistant && !external) {
            return None;
        }

        let session_id = Self::session_id_from_path(path);
        let title = session_id
            .as_deref()
            .and_then(|id| self.load_session_title(id))
            .unwrap_or_else(|| {
                let title = messages
                    .iter()
                    .find_map(|message| {
                        let (role, content, _) = parts(message);
                        prompt_text(role, content)
                    })
                    .map(title_from_prompt)
                    .unwrap_or_else(|| "(no prompt)".to_string());
                if title.is_empty() {
                    "(no prompt)".to_string()
                } else {
                    title
                }
            });

        Some(SessionMeta {
            title,
            when: messages
                .last()
                .map(|message| parts(message).2.to_string())
                .unwrap_or_default(),
            message_count: messages.len(),
            path: path.to_path_buf(),
            workspace_cwd,
        })
    }

    pub fn session_id_has_content(&self, session_id: &str) -> bool {
        let path = self.history_path_for_id(session_id);
        let Ok(content) = std::fs::read_to_string(path) else {
            return false;
        };
        let Ok(messages) = serde_json::from_str::<Vec<ChatMessageMetaRef<'_>>>(&content) else {
            return false;
        };
        messages
            .iter()
            .any(|message| prompt_text(&message.role, &message.content).is_some())
    }

    pub fn save_history<H: HistorySnapshot + ?Sized>(
        &self,
        active_session_id: Option<&str>,
        history: &H,
    ) {
        match active_session_id.filter(|id| !id.is_empty()) {
            Some(session_id) => self.save_session_history(session_id, history),
            None => {
                queue_history_write(
                    self.root.join(HISTORY_FILE),
                    history.messages(),
                    history.revision(),
                );
            }
        }
    }

    /// Guard the session's history file (see [`guard_history_file`]).
    pub fn guard_session_history(&self, session_id: &str) {
        guard_history_file(&self.history_path_for_id(session_id));
    }

    pub fn save_session_history<H: HistorySnapshot + ?Sized>(&self, session_id: &str, history: &H) {
        let path = self.history_path_for_id(session_id);
        if path == self.session_dir(session_id).join(HISTORY_FILE) {
            self.ensure_session(session_id);
        }
        queue_history_write(path, history.messages(), history.revision());
    }

    /// Persist the deterministic title derived from the first user prompt only
    /// when no explicit title has already been saved.
    pub fn save_session_title_if_absent(&self, session_id: &str, history: &[ChatMessage]) {
        if self.load_session_title(session_id).is_some() {
            return;
        }

        let title = Self::session_title(history);
        if title.is_empty() || title == "(no prompt)" {
            return;
        }
        self.save_session_title(session_id, &title);
    }

    /// Raw history for handoff or restore. Only an absent file means a new thread.
    pub fn read_session_history(&self, id: &str) -> std::io::Result<Vec<ChatMessage>> {
        use std::io::{Error, ErrorKind};
        if !valid_session_id(id) {
            return Err(Error::new(ErrorKind::InvalidInput, "invalid session id"));
        }
        let path = self.history_path_for_id(id);
        match path.symlink_metadata() {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            result => {
                result?;
            }
        }
        let path = self
            .session_read_path(&path)
            .ok_or_else(|| Error::new(ErrorKind::PermissionDenied, "unavailable transcript"))?;
        serde_json::from_str(&read_transcript(&path)?)
            .map_err(|error| Error::new(ErrorKind::InvalidData, error))
    }

    pub fn load_session_history_direct(&self, session_id: &str) -> Vec<ChatMessage> {
        self.load_session_file(&self.history_path_for_id(session_id))
    }

    pub fn save_session_image_cache(&self, session_id: &str, cache: &HashMap<String, String>) {
        if cache.is_empty() {
            return;
        }
        let session_dir = self.ensure_session(session_id);
        if let Ok(json) = serde_json::to_string_pretty(cache) {
            let _ = write_session_file(&session_dir, IMAGE_CACHE_FILE, json.as_bytes());
        }
    }

    pub fn load_session_image_cache(&self, session_id: &str) -> HashMap<String, String> {
        read_store_text(&self.session_dir(session_id).join(IMAGE_CACHE_FILE))
            .ok()
            .and_then(|content| serde_json::from_str(&content).ok())
            .unwrap_or_default()
    }

    pub fn save_segment_checkpoint<T: Serialize>(&self, session_id: &str, checkpoint: &T) {
        let session_dir = self.ensure_session(session_id);
        if let Ok(json) = serde_json::to_string_pretty(checkpoint) {
            let _ = write_session_file(&session_dir, SEGMENT_CHECKPOINT_FILE, json.as_bytes());
        }
    }

    pub fn load_segment_checkpoint<T: for<'de> Deserialize<'de>>(
        &self,
        session_id: &str,
    ) -> Option<T> {
        read_store_text(&self.session_dir(session_id).join(SEGMENT_CHECKPOINT_FILE))
            .ok()
            .and_then(|content| serde_json::from_str(&content).ok())
    }

    pub fn clear_segment_checkpoint(&self, session_id: &str) {
        let _ = std::fs::remove_file(self.session_dir(session_id).join(SEGMENT_CHECKPOINT_FILE));
    }

    pub fn get_active_session_dir(&self, session_id: &str) -> PathBuf {
        self.session_dir(session_id)
    }

    pub fn get_active_session_sandbox_dir(&self, session_id: &str) -> PathBuf {
        self.session_dir(session_id).join("sandbox")
    }

    pub fn get_active_session_artifacts_dir(&self, session_id: &str) -> PathBuf {
        self.session_dir(session_id).join("artifacts")
    }

    pub fn workspace_manager(&self) -> WorkspaceManager {
        WorkspaceManager::new(&self.root)
    }

    /// A detached git worktree of `repo` at its `HEAD`, for one subagent.
    /// `repo` is the thread's workspace, not the engine's own directory.
    pub fn create_subagent_workspace(
        &self,
        session_id: &str,
        agent_id: u32,
        repo: &Path,
    ) -> Result<PathBuf, String> {
        let root = self
            .session_dir(session_id)
            .join("subagents")
            .join(format!("agent-{agent_id}"));
        if root.exists() {
            return Ok(root);
        }
        if let Some(parent) = root.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| format!("create subagent directory: {error}"))?;
        }
        let output = rustcode_command::hidden_command("git")
            .args(["worktree", "add", "--detach"])
            .arg(&root)
            .arg("HEAD")
            .current_dir(repo)
            .output()
            .map_err(|error| format!("create git worktree: {error}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!(
                "git worktree add in {} exited with {}: {}",
                repo.display(),
                output.status,
                stderr.trim()
            ));
        }
        Ok(root)
    }

    /// Whether `path` lies inside a git work tree.
    pub fn is_git_work_tree(path: &Path) -> bool {
        rustcode_command::hidden_command("git")
            .args(["rev-parse", "--is-inside-work-tree"])
            .current_dir(path)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .output()
            .is_ok_and(|output| {
                output.status.success() && String::from_utf8_lossy(&output.stdout).trim() == "true"
            })
    }

    pub fn write_subagent_review_manifest(workspace: &Path, agent_id: u32) -> Option<PathBuf> {
        let output = rustcode_command::hidden_command("git")
            .args(["status", "--short"])
            .current_dir(workspace)
            .output()
            .ok()?;
        let manifest = workspace
            .parent()
            .unwrap_or(workspace)
            .join(format!("agent-{agent_id}-review.txt"));
        let mut content = format!("Subagent {agent_id} workspace review manifest\n\n");
        content.push_str("Changed paths (git status --short):\n");
        content.push_str(&String::from_utf8_lossy(&output.stdout));
        std::fs::write(&manifest, content).ok()?;
        Some(manifest)
    }

    pub fn archive_session(&self, history: &[ChatMessage]) -> Option<PathBuf> {
        if !Self::session_has_content(history) {
            return None;
        }
        let session_dir = self.ensure_session(&next_session_id());
        let path = session_dir.join(HISTORY_FILE);
        let json = serde_json::to_string_pretty(history).ok()?;
        write_atomic(&path, json.as_bytes()).ok()?;
        Some(path)
    }

    /// Remove the folders that title and compaction requests left in the
    /// store before they stopped writing there (#2562). Only folders named
    /// exactly like a scratch id and holding no transcript are removed.
    /// Returns how many were removed.
    pub fn prune_scratch_session_dirs(&self) -> usize {
        let sessions = threads_dir(&self.root);
        let mut removed = 0;
        for year in read_directories(&sessions) {
            for month in read_directories(&year) {
                for day in read_directories(&month) {
                    for session in read_directories(&day) {
                        let scratch = session
                            .file_name()
                            .and_then(|name| name.to_str())
                            .is_some_and(is_scratch_session_id);
                        if scratch
                            && !session.join(HISTORY_FILE).exists()
                            && std::fs::remove_dir_all(&session).is_ok()
                        {
                            removed += 1;
                        }
                    }
                }
            }
        }
        removed
    }

    pub fn sorted_session_paths(&self) -> Vec<PathBuf> {
        let mut paths = self.session_history_paths();
        paths.sort_by(|left, right| {
            session_sort_key(right)
                .cmp(&session_sort_key(left))
                .then_with(|| right.cmp(left))
        });
        paths
    }

    /// Most recent resumable session under `scope`, using the same shared
    /// definition as the listings below. Bare `--resume` passes
    /// [`SessionScope::WorkspaceTree`] so the last chat of the current project
    /// wins; `--all` and an explicit `--resume <id>` pass
    /// [`SessionScope::All`], which is how they bypass scoping.
    pub fn latest_resumable_session_meta_in_scope(
        &self,
        scope: &SessionScope,
    ) -> Option<SessionMeta> {
        let scope = scope.prepare();
        self.sorted_session_paths()
            .into_iter()
            .find_map(|path| self.meta_in_scope(&path, &scope))
    }

    pub fn session_meta_by_id(&self, id: &str) -> Option<SessionMeta> {
        self.sorted_session_paths()
            .into_iter()
            .find(|path| Self::session_id_from_path(path).as_deref() == Some(id))
            .and_then(|path| self.load_session_meta(&path))
    }

    /// Sessions available to resume, most recent first, capped at `limit`.
    /// `scope` is the single shared definition of workspace membership: the TUI
    /// picker, `rustcode sessions list` and the desktop shell all come through
    /// here and differ only in the variant they pass. Returns whether the store
    /// holds more matching sessions than `limit`.
    ///
    /// The scope is applied to each session's workspace record before its
    /// transcript is opened, so a filtered listing reads one small record per
    /// candidate and at most one transcript per row it returns (#1533).
    pub fn list_sessions_in_scope(
        &self,
        limit: usize,
        scope: &SessionScope,
    ) -> (Vec<SessionMeta>, bool) {
        let scope = scope.prepare();
        let mut list = Vec::new();
        let mut truncated = false;
        for path in self.sorted_session_paths() {
            let Some(meta) = self.meta_in_scope(&path, &scope) else {
                continue;
            };
            if list.len() < limit {
                list.push(meta);
            } else {
                truncated = true;
                break;
            }
        }
        (list, truncated)
    }

    /// Every session in the store, most recent first.
    pub fn list_sessions(&self) -> Vec<SessionMeta> {
        self.list_sessions_in_scope(usize::MAX, &SessionScope::All)
            .0
    }

    pub fn load_session_file(&self, path: &Path) -> Vec<ChatMessage> {
        // The global legacy history file lives outside sessions/ and remains
        // readable. Any session transcript path must resolve inside the
        // canonical session store before its contents are opened.
        let Some(read_path) = self.session_read_path(path) else {
            return Vec::new();
        };
        read_transcript(&read_path)
            .ok()
            .and_then(|content| serde_json::from_str::<Vec<ChatMessage>>(&content).ok())
            .map(rebuild_from_compaction_boundary)
            .unwrap_or_default()
    }

    pub(crate) fn session_read_path(&self, path: &Path) -> Option<PathBuf> {
        if !path.starts_with(threads_dir(&self.root)) {
            // Preserve callers that explicitly read a non-session legacy file.
            return Some(path.to_path_buf());
        }
        let sessions_root = std::fs::canonicalize(threads_dir(&self.root)).ok()?;
        let canonical = std::fs::canonicalize(path).ok()?;
        canonical.starts_with(sessions_root).then_some(canonical)
    }

    pub fn save_session_workspace(
        &self,
        session_id: &str,
        workspace: &SessionWorkspace,
    ) -> std::io::Result<()> {
        if !valid_session_id(session_id) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "invalid session id",
            ));
        }
        let directory = self.ensure_session(session_id);
        let contents = serde_json::to_vec(workspace).map_err(std::io::Error::other)?;
        write_session_file(&directory, SESSION_WORKSPACE_FILE, &contents)
    }

    pub fn load_session_workspace(&self, session_id: &str) -> Option<SessionWorkspace> {
        if !valid_session_id(session_id) {
            return None;
        }
        serde_json::from_slice(
            &read_workspace_record(&self.session_dir(session_id).join(SESSION_WORKSPACE_FILE))
                .ok()?,
        )
        .ok()
    }

    /// Record the session's YOLO setting in its metadata, so a process that
    /// later owns the session starts with the same approval behavior.
    pub fn save_session_yolo(&self, session_id: &str, enabled: bool) -> std::io::Result<()> {
        self.update_session_metadata(session_id, |metadata| {
            let changed = metadata.yolo != Some(enabled);
            metadata.yolo = Some(enabled);
            changed
        })
    }

    /// Record the session's model profile and reasoning effort, so reopening
    /// or resuming it continues with the same settings.
    pub fn save_session_model(&self, session_id: &str, model: SessionModel) -> std::io::Result<()> {
        self.update_session_metadata(session_id, |metadata| {
            let changed = metadata.model.as_ref() != Some(&model);
            metadata.model = Some(model);
            changed
        })
    }

    /// Record the thread an agent started this one from. Written once, at
    /// `session/new`, and kept for as long as the thread exists: the link book
    /// prunes old links, this does not.
    pub fn save_session_parent(
        &self,
        session_id: &str,
        parent: SessionParent,
    ) -> std::io::Result<()> {
        self.update_session_metadata(session_id, |metadata| {
            let changed = metadata.parent.as_ref() != Some(&parent);
            metadata.parent = Some(parent);
            changed
        })
    }

    /// Record the scheduled job whose run started this thread.
    pub fn save_session_scheduled_job(&self, session_id: &str, job: &str) -> std::io::Result<()> {
        self.update_session_metadata(session_id, |metadata| {
            let changed = metadata.scheduled_job.as_deref() != Some(job);
            metadata.scheduled_job = Some(job.to_owned());
            changed
        })
    }

    /// The thread that started this one, if it was ever recorded.
    pub fn load_session_parent(&self, session_id: &str) -> Option<SessionParent> {
        self.load_session_metadata(session_id)?.parent
    }

    /// Record the repository the session's folder belongs to (or forget it,
    /// with `None`). Written when the thread is created, attached to a
    /// worktree or moved, so listing threads never runs git per folder
    /// (#3162).
    pub fn save_session_repo(
        &self,
        session_id: &str,
        repo: Option<PathBuf>,
    ) -> std::io::Result<()> {
        self.update_session_metadata(session_id, |metadata| {
            let changed = metadata.repo != repo;
            metadata.repo = repo;
            changed
        })
    }

    /// The repository recorded for a session, if one was ever recorded.
    pub fn load_session_repo(&self, session_id: &str) -> Option<PathBuf> {
        self.load_session_metadata(session_id)?.repo
    }

    /// Record the session's last compaction.
    pub fn save_session_compaction(
        &self,
        session_id: &str,
        compaction: SessionCompaction,
    ) -> std::io::Result<()> {
        self.update_session_metadata(session_id, |metadata| {
            let changed = metadata.compaction.as_ref() != Some(&compaction);
            metadata.compaction = Some(compaction);
            changed
        })
    }

    /// The session's last recorded compaction, if it ever compacted.
    pub fn load_session_compaction(&self, session_id: &str) -> Option<SessionCompaction> {
        self.load_session_metadata(session_id)?.compaction
    }

    /// The session's recorded model profile and effort, if they were ever set.
    pub fn load_session_model(&self, session_id: &str) -> Option<SessionModel> {
        self.load_session_metadata(session_id)?.model
    }

    /// Record the machines this thread previously ran on so moving it back
    /// restores its folder, harness login, and untouched native session.
    pub fn save_session_machine_origins(
        &self,
        session_id: &str,
        origins: std::collections::BTreeMap<String, MachineOrigin>,
    ) -> std::io::Result<()> {
        self.update_session_metadata(session_id, |metadata| {
            let changed = metadata.machine_origins != origins;
            metadata.machine_origins = origins;
            changed
        })
    }

    /// The machines this thread previously ran on, keyed by machine id.
    pub fn load_session_machine_origins(
        &self,
        session_id: &str,
    ) -> std::collections::BTreeMap<String, MachineOrigin> {
        self.load_session_metadata(session_id)
            .map(|metadata| metadata.machine_origins)
            .unwrap_or_default()
    }

    /// Remove a session's directory or legacy file inside this store.
    pub fn delete_session_by_id(&self, session_id: &str) -> bool {
        if !valid_session_id(session_id) {
            return false;
        }
        let dir = self.session_dir(session_id);
        if dir.is_dir() && is_session_directory(&dir) {
            return std::fs::remove_dir_all(&dir).is_ok();
        }
        let legacy = threads_dir(&self.root).join(format!("{session_id}.json"));
        if legacy.is_file() {
            return std::fs::remove_file(&legacy).is_ok();
        }
        false
    }

    /// Apply `update` to the session's metadata and write it atomically when
    /// `update` reports a change.
    fn update_session_metadata(
        &self,
        session_id: &str,
        update: impl FnOnce(&mut SessionMetadata) -> bool,
    ) -> std::io::Result<()> {
        self.update_session_metadata_with_cleanup(session_id, true, update, &[])
    }

    /// The session's recorded YOLO setting, if it was ever set.
    pub fn load_session_yolo(&self, session_id: &str) -> Option<bool> {
        self.load_session_metadata(session_id)?.yolo
    }

    pub fn load_session_metadata(&self, session_id: &str) -> Option<SessionMetadata> {
        self.load_session_metadata_counted(session_id)
    }

    /// Return a stable page ordered by session timestamp and ID. The cursor
    /// must identify a currently discoverable session; filtering happens
    /// before the page cap. Unlike the UI ordering, this pagination order does
    /// not use mutable file modification times.
    ///
    /// `scope` is the shared workspace definition, applied before the page cap
    /// exactly as in [`SessionStore::list_sessions_in_scope`]. `require` is
    /// deliberately *not* a workspace filter: it narrows a page to sessions
    /// whose file and id are acceptable to the caller (ACP refuses paths
    /// outside the store root and ids it would not accept on resume), which is
    /// a separate concern from workspace membership (#1533).
    pub fn list_sessions_page(
        &self,
        after_id: Option<&str>,
        limit: usize,
        scope: &SessionScope,
        mut require: impl FnMut(&SessionMeta) -> bool,
    ) -> Result<(Vec<SessionMeta>, Option<String>), ()> {
        let mut paths = self.session_history_paths();
        paths.sort_by(|left, right| {
            stable_session_sort_key(right).cmp(&stable_session_sort_key(left))
        });
        let start = if let Some(after_id) = after_id {
            if !valid_session_id(after_id) {
                return Err(());
            }
            let anchor = paths
                .iter()
                .position(|path| Self::session_id_from_path(path).as_deref() == Some(after_id))
                .ok_or(())?;
            anchor + 1
        } else {
            0
        };
        let scope = scope.prepare();
        let mut sessions = Vec::new();
        for path in paths.into_iter().skip(start) {
            let Some(meta) = self.meta_in_scope(&path, &scope) else {
                continue;
            };
            if !require(&meta) {
                continue;
            }
            if sessions.len() == limit {
                let next = sessions
                    .last()
                    .and_then(|previous: &SessionMeta| Self::session_id_from_path(&previous.path));
                return Ok((sessions, next));
            }
            sessions.push(meta);
        }
        Ok((sessions, None))
    }

    pub fn delete_session_file(path: &Path) {
        if path.file_name().is_some_and(|name| name == HISTORY_FILE) {
            if let Some(parent) = path.parent()
                && is_session_directory(parent)
            {
                let _ = std::fs::remove_dir_all(parent);
            }
        } else if path
            .parent()
            .is_some_and(|parent| parent.file_name().is_some_and(is_store_dir_name))
        {
            let _ = std::fs::remove_file(path);
        }
    }

    /// Every transcript file the store holds, in a stable order: the canonical
    /// `threads/YYYY/MM/DD/<id>/history.json` layout, legacy `sessions/<id>/`
    /// folders and legacy `sessions/<id>.json` files. A cheap listing for a pass
    /// that reads only some of them, instead of `list_sessions` parsing all.
    pub fn session_history_paths(&self) -> Vec<PathBuf> {
        let sessions = threads_dir(&self.root);
        #[cfg(test)]
        read_metrics::record_directory_scan();
        let Ok(entries) = std::fs::read_dir(&sessions) else {
            return Vec::new();
        };

        let mut paths = Vec::new();
        for entry in entries.filter_map(Result::ok) {
            let path = entry.path();
            if path.is_dir() && path.join(HISTORY_FILE).is_file() {
                // Legacy sessions/<id>/history.json.
                paths.push(path.join(HISTORY_FILE));
                continue;
            }
            if path.is_file()
                && path
                    .extension()
                    .is_some_and(|extension| extension == "json")
            {
                // Legacy sessions/<id>.json.
                paths.push(path);
                continue;
            }
            if !path.is_dir() {
                continue;
            }

            // Canonical sessions/YYYY/MM/DD/<id>/history.json. Walk exactly
            // these four levels so unrelated files below sessions/ are not
            // accidentally treated as transcripts.
            for month in read_directories(&path) {
                for day in read_directories(&month) {
                    for session in read_directories(&day) {
                        let history = session.join(HISTORY_FILE);
                        if history.is_file() {
                            paths.push(history);
                        }
                    }
                }
            }
        }
        paths.sort();
        paths.dedup();
        paths
    }

    fn legacy_session_sources(&self) -> Vec<(String, PathBuf)> {
        let sessions = threads_dir(&self.root);
        let Ok(entries) = std::fs::read_dir(&sessions) else {
            return Vec::new();
        };

        let mut sources = Vec::new();
        for entry in entries.filter_map(Result::ok) {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            if !is_legacy_session_id(name) {
                continue;
            }
            if path.is_dir() {
                // Include artifact-only and otherwise empty legacy session
                // directories. History discovery intentionally omits those,
                // but migration must preserve their complete subtree.
                sources.push((name.to_owned(), path));
            } else if path.is_file() && path.extension().is_some_and(|ext| ext == "json") {
                sources.push((name.trim_end_matches(".json").to_owned(), path));
            }
        }
        sources.sort_by(|left, right| left.0.cmp(&right.0));
        sources
    }

    /// Migrate legacy direct session directories and `sessions/*.json` files
    /// into the canonical date-partitioned layout. The operation is safe to
    /// repeat: a source is removed only after its destination is complete.
    pub fn migrate_legacy_sessions(&self, dry_run: bool) -> SessionMigrationReport {
        let sources = self.legacy_session_sources();
        let mut report = SessionMigrationReport {
            dry_run,
            found: sources.len(),
            ..Default::default()
        };

        for (id, source) in sources {
            let destination = self.canonical_session_dir(&id);
            if destination.exists() {
                report.skipped += 1;
                continue;
            }
            if dry_run {
                report.migrated += 1;
                continue;
            }

            let source_root = session_storage_root(&source);
            let temporary =
                destination.with_file_name(format!(".{}.migrating-{}", id, std::process::id()));
            if let Some(parent) = destination.parent()
                && let Err(error) = std::fs::create_dir_all(parent)
            {
                report.errors.push(format!("{}: {error}", source.display()));
                continue;
            }
            let _ = std::fs::remove_dir_all(&temporary);
            let result = if source_root.is_dir() {
                copy_directory(&source_root, &temporary)
            } else {
                std::fs::create_dir_all(&temporary)
                    .and_then(|()| std::fs::copy(&source_root, temporary.join(HISTORY_FILE)))
                    .map(|_| ())
            }
            .and_then(|()| {
                std::fs::create_dir_all(temporary.join("logs"))?;
                self.write_metadata_if_missing(
                    &temporary,
                    &id,
                    Some(relative_session_path(&self.root, &source)),
                );
                if destination.exists() {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::AlreadyExists,
                        "destination appeared during migration",
                    ));
                }
                std::fs::rename(&temporary, &destination)
            });
            if let Err(error) = result {
                let _ = std::fs::remove_dir_all(&temporary);
                report.errors.push(format!("{}: {error}", source.display()));
                continue;
            }
            let remove_result = if source_root.is_dir() {
                std::fs::remove_dir_all(&source_root)
            } else {
                std::fs::remove_file(&source_root)
            };
            if let Err(error) = remove_result {
                report.errors.push(format!("{}: {error}", source.display()));
                continue;
            }
            report.migrated += 1;
        }
        report
    }
}

pub(crate) fn current_time_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_millis()
        .min(u64::MAX as u128) as u64
}

fn current_date_parts() -> (i32, u32, u32) {
    let now = DateTime::<Local>::from(std::time::SystemTime::now());
    (now.year(), now.month(), now.day())
}

pub(crate) fn session_timestamp_ms(session_id: &str) -> Option<u64> {
    if session_id
        .chars()
        .all(|character| character.is_ascii_digit())
    {
        return session_id.parse().ok();
    }
    let compact = session_id.replace('-', "");
    (compact.len() >= 12
        && compact[..12]
            .chars()
            .all(|character| character.is_ascii_hexdigit()))
    .then(|| u64::from_str_radix(&compact[..12], 16).ok())
    .flatten()
}

pub(crate) fn session_date_parts(session_id: &str) -> Option<(i32, u32, u32)> {
    let timestamp = session_timestamp_ms(session_id)?;
    let date = Utc
        .timestamp_millis_opt(timestamp as i64)
        .single()?
        .with_timezone(&Local);
    Some((date.year(), date.month(), date.day()))
}

fn read_directories(path: &Path) -> Vec<PathBuf> {
    #[cfg(test)]
    read_metrics::record_directory_scan();
    std::fs::read_dir(path)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect()
}

fn is_session_directory(path: &Path) -> bool {
    let Some(name) = path.file_name() else {
        return false;
    };
    if path
        .parent()
        .and_then(|parent| parent.file_name())
        .is_some_and(is_store_dir_name)
    {
        return true;
    }
    path.parent()
        .and_then(|day| day.parent())
        .and_then(|month| month.parent())
        .and_then(|year| year.parent())
        .and_then(|sessions| sessions.file_name())
        .is_some_and(is_store_dir_name)
        && !name.is_empty()
}

fn is_legacy_session_id(id: &str) -> bool {
    !id.is_empty()
        && !id.starts_with('.')
        && !id.contains('/')
        && !(id.len() == 4 && id.chars().all(|character| character.is_ascii_digit()))
}

fn session_storage_root(history_path: &Path) -> PathBuf {
    if history_path
        .file_name()
        .is_some_and(|name| name == HISTORY_FILE)
    {
        history_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| history_path.to_path_buf())
    } else {
        history_path.to_path_buf()
    }
}

fn relative_session_path(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .into_owned()
}

fn session_sort_key(path: &Path) -> (u64, String) {
    let id = SessionStore::session_id_from_path(path).unwrap_or_default();
    let timestamp = session_timestamp_ms(&id)
        .or_else(|| {
            std::fs::metadata(path)
                .ok()?
                .modified()
                .ok()?
                .duration_since(std::time::UNIX_EPOCH)
                .ok()
                .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64)
        })
        .unwrap_or(0);
    (timestamp, path.to_string_lossy().into_owned())
}

fn stable_session_sort_key(path: &Path) -> (u64, String) {
    let id = SessionStore::session_id_from_path(path).unwrap_or_default();
    (session_timestamp_ms(&id).unwrap_or(0), id)
}

fn copy_directory(source: &Path, destination: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(destination)?;
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        let from = entry.path();
        let to = destination.join(entry.file_name());
        if from.is_dir() {
            copy_directory(&from, &to)?;
        } else {
            std::fs::copy(from, to)?;
        }
    }
    Ok(())
}
