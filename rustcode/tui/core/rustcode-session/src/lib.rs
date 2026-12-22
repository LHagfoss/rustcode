//! JSON-backed session persistence for RustCode.
//!
//! The store is parameterized by its root directory so it does not depend on
//! the application's configuration loader. This keeps persistence reusable by
//! future frontends while retaining the existing on-disk format and paths.

use chrono::{DateTime, Datelike, Local, TimeZone, Utc};
use rustcode_core::{ChatMessage, History, rebuild_from_compaction_boundary};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, OnceLock, atomic::AtomicU64, atomic::Ordering};
use std::time::Duration;

pub const HISTORY_FILE: &str = "history.json";
pub const SESSIONS_DIR: &str = "sessions";
pub const IMAGE_CACHE_FILE: &str = "image_cache.json";
/// Durable long-turn segment state for resuming productive continuations
/// after a restart. Written when a turn ends with a pending continuation or
/// background turn, cleared otherwise.
pub const SEGMENT_CHECKPOINT_FILE: &str = "segment.json";
pub const SESSION_METADATA_FILE: &str = "metadata.json";
pub const SESSION_WORKSPACE_FILE: &str = "workspace.json";
pub const SESSION_METADATA_SCHEMA_VERSION: u32 = 1;
const HISTORY_WRITE_DEBOUNCE: Duration = Duration::from_millis(250);
const MAX_SESSIONS: usize = 30;

pub fn valid_session_id(session_id: &str) -> bool {
    !session_id.is_empty()
        && session_id.len() <= 128
        && session_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

mod workspace;
pub use workspace::*;

/// Remove composer paste framing from display titles, including old titles
/// truncated before the closing marker. Conversation/input text stays intact.
pub fn unwrap_title_paste_markers(raw: &str) -> std::borrow::Cow<'_, str> {
    const MARKER: &str = "<!--PASTE:";
    if !raw.contains(MARKER) {
        return std::borrow::Cow::Borrowed(raw);
    }
    let mut text = String::new();
    let mut rest = raw;
    while let Some(index) = rest.find(MARKER) {
        text.push_str(&rest[..index]);
        let after = &rest[index + MARKER.len()..];
        let (payload, remaining) = after.split_once("-->").unwrap_or((after, ""));
        if let Some((_, body)) = payload.split_once(':') {
            text.push_str(body);
        } else {
            text.push_str("Pasted text");
        }
        rest = remaining;
    }
    text.push_str(rest);
    std::borrow::Cow::Owned(text)
}

fn title_from_prompt(content: &str) -> String {
    let text = unwrap_title_paste_markers(content);
    let title = text
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("")
        .trim();
    if title.chars().count() > 48 {
        format!("{}...", title.chars().take(45).collect::<String>())
    } else {
        title.to_string()
    }
}

/// A history input that exposes immutable messages and, when available, a
/// mutation revision for queued-write deduplication.
pub trait HistorySnapshot {
    fn messages(&self) -> &[ChatMessage];
    fn revision(&self) -> Option<u64>;
}

impl HistorySnapshot for History {
    fn messages(&self) -> &[ChatMessage] {
        self.as_slice()
    }

    fn revision(&self) -> Option<u64> {
        Some(History::revision(self))
    }
}

impl HistorySnapshot for Vec<ChatMessage> {
    fn messages(&self) -> &[ChatMessage] {
        self
    }

    fn revision(&self) -> Option<u64> {
        None
    }
}

impl HistorySnapshot for [ChatMessage] {
    fn messages(&self) -> &[ChatMessage] {
        self
    }

    fn revision(&self) -> Option<u64> {
        None
    }
}

struct HistoryWriter {
    pending: Mutex<HashMap<PathBuf, PendingHistoryWrite>>,
    wakeup: Condvar,
    write_slot: Mutex<()>,
}

struct PendingHistoryWrite {
    history: Vec<ChatMessage>,
    revision: Option<u64>,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

/// Test-only read accounting for the store's listing path (#1533).
///
/// Session listing is the only store operation on the interactive hot path, so
/// the benchmark in this module needs to know how many files the store opened
/// and how many bytes it pulled in, not just how long it took. Counters only
/// exist in test builds; the read helpers below are the single point every
/// listing read site goes through, so nothing on that path is uncounted.
///
/// The counters are per thread on purpose. Rust runs the test binary's tests
/// concurrently in one process, and a process-wide counter would let an
/// unrelated test's reads land in a measurement. A listing only ever reads on
/// the thread that called it, so thread-local counts are exact.
#[cfg(test)]
mod read_metrics {
    use std::cell::Cell;

    #[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
    pub struct ReadProfile {
        pub file_reads: usize,
        pub file_bytes: usize,
        pub directory_scans: usize,
        pub transcript_reads: usize,
        pub transcript_bytes: usize,
        pub workspace_record_reads: usize,
        pub workspace_record_bytes: usize,
    }

    /// Which file a read belongs to. Only the two listing costs are broken
    /// out; every other read lands in the totals.
    #[derive(Debug, Clone, Copy)]
    pub enum Kind {
        Other,
        Transcript,
        WorkspaceRecord,
    }

    #[derive(Default)]
    struct Counters {
        file_reads: Cell<usize>,
        file_bytes: Cell<usize>,
        directory_scans: Cell<usize>,
        transcript_reads: Cell<usize>,
        transcript_bytes: Cell<usize>,
        workspace_record_reads: Cell<usize>,
        workspace_record_bytes: Cell<usize>,
    }

    thread_local! {
        static COUNTERS: Counters = const { Counters::new() };
    }

    impl Counters {
        const fn new() -> Self {
            Self {
                file_reads: Cell::new(0),
                file_bytes: Cell::new(0),
                directory_scans: Cell::new(0),
                transcript_reads: Cell::new(0),
                transcript_bytes: Cell::new(0),
                workspace_record_reads: Cell::new(0),
                workspace_record_bytes: Cell::new(0),
            }
        }

        fn record(&self, bytes: usize, kind: Kind) {
            self.file_reads.set(self.file_reads.get() + 1);
            self.file_bytes.set(self.file_bytes.get() + bytes);
            match kind {
                Kind::Other => {}
                Kind::Transcript => {
                    self.transcript_reads.set(self.transcript_reads.get() + 1);
                    self.transcript_bytes
                        .set(self.transcript_bytes.get() + bytes);
                }
                Kind::WorkspaceRecord => {
                    self.workspace_record_reads
                        .set(self.workspace_record_reads.get() + 1);
                    self.workspace_record_bytes
                        .set(self.workspace_record_bytes.get() + bytes);
                }
            }
        }

        fn record_directory_scan(&self) {
            self.directory_scans.set(self.directory_scans.get() + 1);
        }

        fn reset(&self) {
            self.file_reads.set(0);
            self.file_bytes.set(0);
            self.directory_scans.set(0);
            self.transcript_reads.set(0);
            self.transcript_bytes.set(0);
            self.workspace_record_reads.set(0);
            self.workspace_record_bytes.set(0);
        }

        fn profile(&self) -> ReadProfile {
            ReadProfile {
                file_reads: self.file_reads.get(),
                file_bytes: self.file_bytes.get(),
                directory_scans: self.directory_scans.get(),
                transcript_reads: self.transcript_reads.get(),
                transcript_bytes: self.transcript_bytes.get(),
                workspace_record_reads: self.workspace_record_reads.get(),
                workspace_record_bytes: self.workspace_record_bytes.get(),
            }
        }
    }

    pub fn record(bytes: usize, kind: Kind) {
        COUNTERS.with(|counters| counters.record(bytes, kind));
    }

    pub fn record_directory_scan() {
        COUNTERS.with(Counters::record_directory_scan);
    }

    pub fn reset() {
        COUNTERS.with(Counters::reset);
    }

    pub fn snapshot() -> ReadProfile {
        COUNTERS.with(|counters| counters.profile())
    }
}

/// Read a session transcript. Tagged so the benchmark can attribute the read
/// to the transcript cost rather than the store walk.
fn read_transcript(path: &Path) -> std::io::Result<String> {
    let outcome = std::fs::read_to_string(path);
    #[cfg(test)]
    read_metrics::record(
        outcome.as_ref().map(|content| content.len()).unwrap_or(0),
        read_metrics::Kind::Transcript,
    );
    outcome
}

/// Read a session workspace record. Records are tens of bytes, which is what
/// makes reading one per candidate session affordable on the picker path.
fn read_workspace_record(path: &Path) -> std::io::Result<Vec<u8>> {
    let outcome = std::fs::read(path);
    #[cfg(test)]
    read_metrics::record(
        outcome.as_ref().map(|bytes| bytes.len()).unwrap_or(0),
        read_metrics::Kind::WorkspaceRecord,
    );
    outcome
}

/// Read a UTF-8 store file (titles, segment checkpoints, image cache). Counted
/// so the totals cover every file the listing path opens, not just the two
/// costs broken out above.
fn read_store_text(path: &Path) -> std::io::Result<String> {
    let outcome = std::fs::read_to_string(path);
    #[cfg(test)]
    read_metrics::record(
        outcome.as_ref().map(|text| text.len()).unwrap_or(0),
        read_metrics::Kind::Other,
    );
    outcome
}

/// Read a store file that is deserialized straight from bytes (workspace and
/// session metadata records).
fn read_store_file(path: &Path) -> std::io::Result<Vec<u8>> {
    let outcome = std::fs::read(path);
    #[cfg(test)]
    read_metrics::record(
        outcome.as_ref().map(|bytes| bytes.len()).unwrap_or(0),
        read_metrics::Kind::Other,
    );
    outcome
}

fn history_writer() -> &'static HistoryWriter {
    static WRITER: OnceLock<&'static HistoryWriter> = OnceLock::new();
    WRITER.get_or_init(|| {
        let writer: &'static HistoryWriter = Box::leak(Box::new(HistoryWriter {
            pending: Mutex::new(HashMap::new()),
            wakeup: Condvar::new(),
            write_slot: Mutex::new(()),
        }));
        let _ = std::thread::Builder::new()
            .name("history-writer".to_string())
            .spawn(move || {
                loop {
                    {
                        let mut pending = lock(&writer.pending);
                        while pending.is_empty() {
                            pending = writer
                                .wakeup
                                .wait(pending)
                                .unwrap_or_else(|error| error.into_inner());
                        }
                    }
                    std::thread::sleep(HISTORY_WRITE_DEBOUNCE);
                    drain_history_writes(writer);
                }
            });
        writer
    })
}

fn drain_history_writes(writer: &HistoryWriter) {
    let _slot = lock(&writer.write_slot);
    let batch = std::mem::take(&mut *lock(&writer.pending));
    for (path, pending) in batch {
        write_history_file(&path, &pending.history);
    }
}

pub fn flush_history() {
    drain_history_writes(history_writer());
}

pub fn next_session_id_value(now: u64, previous: u64) -> u64 {
    now.max(previous.saturating_add(1))
}

pub fn next_session_id() -> String {
    static LAST_SESSION_MILLIS: AtomicU64 = AtomicU64::new(0);
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_millis()
        .min(u64::MAX as u128) as u64;
    let mut previous = LAST_SESSION_MILLIS.load(Ordering::Relaxed);
    loop {
        let candidate = next_session_id_value(now, previous);
        match LAST_SESSION_MILLIS.compare_exchange_weak(
            previous,
            candidate,
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            Ok(_) => {
                let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
                let process = std::process::id() as u64;
                let entropy = sequence
                    .wrapping_mul(0x9e37_79b9_7f4a_7c15)
                    .wrapping_add(process.rotate_left(17))
                    .wrapping_add(candidate.rotate_left(29));
                return format!(
                    "{:012x}-7{:03x}-{:04x}-{:04x}-{:012x}",
                    candidate & 0x0000_ffff_ffff_ffff,
                    sequence & 0xfff,
                    0x8000 | ((entropy >> 48) as u16 & 0x3fff),
                    (entropy >> 32) as u16,
                    entropy & 0x0000_ffff_ffff_ffff,
                );
            }
            Err(actual) => previous = actual,
        }
    }
}

pub fn queue_history_write(path: PathBuf, history: &[ChatMessage], revision: Option<u64>) -> bool {
    let writer = history_writer();
    let mut pending = lock(&writer.pending);
    if revision.is_some() && pending.get(&path).and_then(|write| write.revision) == revision {
        return false;
    }
    pending.insert(
        path,
        PendingHistoryWrite {
            history: history.to_vec(),
            revision,
        },
    );
    writer.wakeup.notify_all();
    true
}

pub fn write_history_file(path: &Path, history: &[ChatMessage]) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let Ok(json_str) = serde_json::to_string(history) else {
        return;
    };
    let tmp = path.with_extension(format!("json.tmp{}", std::process::id()));
    if std::fs::write(&tmp, json_str).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return;
    }
    if std::fs::rename(&tmp, path).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}

/// A saved chat session on disk, listed by `/history` and `/resume`.
/// `workspace_cwd` is the recorded session cwd when a workspace record
/// exists; `None` marks legacy sessions with no workspace recorded.
#[derive(Debug, Clone)]
pub struct SessionMeta {
    pub path: PathBuf,
    pub title: String,
    pub when: String,
    pub message_count: usize,
    pub workspace_cwd: Option<PathBuf>,
}

/// Best-effort canonicalization for workspace matching: canonicalize when
/// possible, otherwise fall back to the raw path so non-existent or
/// removed directories still compare deterministically.
pub fn canonicalize_best_effort(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Parent/child workspace match: equal, recorded inside current, or current
/// inside recorded. Used to scope the session picker and bare `--resume`
/// to the active project while keeping nested checkouts visible.
pub fn workspaces_match(recorded: &Path, current: &Path) -> bool {
    matches_canonical(recorded, &canonicalize_best_effort(current))
}

/// The parent/child rule against an already canonicalized `current`. Matching a
/// whole store canonicalizes `current` once and then reuses it, so the
/// per-session cost is one `starts_with` rather than a `canonicalize` pair.
fn matches_canonical(recorded: &Path, canonical_current: &Path) -> bool {
    let recorded = canonicalize_best_effort(recorded);
    recorded == *canonical_current
        || recorded.starts_with(canonical_current)
        || canonical_current.starts_with(&recorded)
}

/// Which sessions a listing may show.
///
/// This enum is the single shared definition of workspace membership for every
/// frontend (#1533): the TUI picker, ACP `session/list` and the desktop shell
/// all list through the store and differ only in the variant they pass, so the
/// matching rule cannot drift between them. `None` for a session's recorded
/// workspace means a legacy session that predates workspace persistence; each
/// variant below states what it does with those.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum SessionScope {
    /// Every session in the store, each carrying its own recorded workspace
    /// for the caller to display. The `--all` escape hatch, and the listing the
    /// desktop shell renders as a cross-project browser.
    #[default]
    All,
    /// Sessions whose recorded workspace is `cwd`, an ancestor of it, or a
    /// descendant of it, so a nested checkout does not hide the project it
    /// belongs to. Legacy sessions with no recorded workspace are included and
    /// must be labelled "no workspace recorded" by the caller. Used by the TUI
    /// picker, bare `--resume` and `rustcode sessions list`.
    WorkspaceTree(PathBuf),
    /// Sessions recorded for exactly `cwd`, and only while that directory still
    /// exists. Deliberately separate from [`SessionScope::WorkspaceTree`]
    /// (#1533): ACP `session/list` is a per-project API whose client passes an
    /// explicit cwd, so nesting must not pull a nested project's sessions into
    /// the parent's list and a removed project must drop out instead of
    /// resurfacing as a stale entry. The TUI and the desktop never use it.
    WorkspaceExact(PathBuf),
}

impl SessionScope {
    /// The scope a listing of the current working directory should use:
    /// parent/child matching, falling back to `All` when the working directory
    /// cannot be determined rather than hiding every session.
    pub fn for_current_dir() -> Self {
        match std::env::current_dir() {
            Ok(cwd) => SessionScope::WorkspaceTree(canonicalize_best_effort(&cwd)),
            Err(_) => SessionScope::All,
        }
    }

    /// Canonicalize the scope's directory once so matching N sessions does not
    /// re-canonicalize it N times.
    fn prepare(&self) -> PreparedScope {
        match self {
            SessionScope::All => PreparedScope::All,
            SessionScope::WorkspaceTree(cwd) => PreparedScope::Tree(canonicalize_best_effort(cwd)),
            SessionScope::WorkspaceExact(cwd) => {
                PreparedScope::Exact(canonicalize_best_effort(cwd))
            }
        }
    }
}

enum PreparedScope {
    All,
    Tree(PathBuf),
    Exact(PathBuf),
}

impl PreparedScope {
    /// The one definition of "this session belongs in this listing", shared by
    /// every listing entry point in this crate.
    fn accepts(&self, recorded: Option<&Path>) -> bool {
        match self {
            PreparedScope::All => true,
            PreparedScope::Tree(canonical_current) => {
                recorded.is_none_or(|recorded| matches_canonical(recorded, canonical_current))
            }
            PreparedScope::Exact(canonical_current) => recorded.is_some_and(|recorded| {
                std::fs::canonicalize(recorded)
                    .ok()
                    .filter(|path| path.is_dir())
                    .as_deref()
                    == Some(canonical_current.as_path())
            }),
        }
    }
}

/// Workspace roots associated with an ACP session. Older sessions may not
/// have a workspace record because the previous format did not persist it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionWorkspace {
    pub cwd: PathBuf,
    #[serde(default)]
    pub additional_directories: Vec<PathBuf>,
    /// Id of the isolated task worktree this session created, if any. Resuming
    /// the session reattaches to this worktree instead of creating a new one
    /// (#1496). Sessions without a task worktree leave this `None`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_workspace_id: Option<String>,
}

/// Versioned information stored alongside a canonical session transcript.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionMetadata {
    pub schema_version: u32,
    pub id: String,
    pub created_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub migrated_from: Option<String>,
}

impl SessionMetadata {
    fn new(id: &str, created_at_ms: u64, migrated_from: Option<String>) -> Self {
        Self {
            schema_version: SESSION_METADATA_SCHEMA_VERSION,
            id: id.to_string(),
            created_at_ms,
            migrated_from,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionMigrationReport {
    pub dry_run: bool,
    pub found: usize,
    pub migrated: usize,
    pub skipped: usize,
    pub errors: Vec<String>,
}

impl SessionMigrationReport {
    pub fn changed(&self) -> bool {
        self.migrated > 0
    }
}

#[derive(Deserialize)]
struct ChatMessageMetaRef<'a> {
    #[serde(borrow)]
    role: std::borrow::Cow<'a, str>,
    #[serde(borrow, default)]
    content: std::borrow::Cow<'a, str>,
    #[serde(borrow, default)]
    timestamp: std::borrow::Cow<'a, str>,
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

    /// Return the canonical date-partitioned location for a session ID.
    pub fn canonical_session_dir(&self, session_id: &str) -> PathBuf {
        let (year, month, day) = session_date_parts(session_id).unwrap_or_else(current_date_parts);
        self.root
            .join(SESSIONS_DIR)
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
        let legacy = self.root.join(SESSIONS_DIR).join(session_id);
        if legacy.is_dir() { legacy } else { canonical }
    }

    /// Create a new session directory and its compatibility subdirectories.
    pub fn ensure_session(&self, session_id: &str) -> PathBuf {
        let directory = self.session_dir(session_id);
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
        let metadata = SessionMetadata::new(
            session_id,
            session_timestamp_ms(session_id).unwrap_or_else(current_time_ms),
            migrated_from,
        );
        let Ok(json) = serde_json::to_string_pretty(&metadata) else {
            return;
        };
        let _ = std::fs::write(path, json);
    }

    fn history_path_for_id(&self, session_id: &str) -> PathBuf {
        let canonical = self.canonical_session_dir(session_id).join(HISTORY_FILE);
        if canonical.exists() {
            return canonical;
        }
        let legacy_dir = self
            .root
            .join(SESSIONS_DIR)
            .join(session_id)
            .join(HISTORY_FILE);
        if legacy_dir.exists() {
            return legacy_dir;
        }
        let legacy_file = self
            .root
            .join(SESSIONS_DIR)
            .join(format!("{session_id}.json"));
        if legacy_file.exists() {
            return legacy_file;
        }
        self.session_dir(session_id).join(HISTORY_FILE)
    }

    pub fn session_has_content(history: &[ChatMessage]) -> bool {
        history
            .iter()
            .any(|message| message.role == "user" && !message.content.starts_with('/'))
    }

    pub fn session_is_resumable(history: &[ChatMessage]) -> bool {
        Self::session_has_content(history)
            && history.iter().any(|message| message.role == "assistant")
    }

    pub fn session_title(history: &[ChatMessage]) -> String {
        history
            .iter()
            .find(|message| message.role == "user" && !message.content.starts_with('/'))
            .map(|message| title_from_prompt(&message.content))
            .unwrap_or_else(|| "(no prompt)".to_string())
    }

    pub fn session_id_from_path(path: &Path) -> Option<String> {
        if path.file_name().is_some_and(|name| name == HISTORY_FILE) {
            let parent = path.parent()?;
            let is_legacy_directory = parent
                .parent()
                .and_then(|parent| parent.file_name())
                .is_some_and(|component| component == SESSIONS_DIR);
            let is_partitioned_directory = parent
                .parent()
                .and_then(|day| day.parent())
                .and_then(|month| month.parent())
                .and_then(|year| year.parent())
                .and_then(|sessions| sessions.file_name())
                .is_some_and(|component| component == SESSIONS_DIR);
            if is_legacy_directory || is_partitioned_directory {
                return parent
                    .file_name()
                    .and_then(|name| name.to_str())
                    .map(str::to_owned);
            }
        } else if path
            .parent()
            .and_then(|parent| parent.file_name())
            .is_some_and(|component| component == SESSIONS_DIR)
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
    fn session_workspace_cwd(&self, path: &Path) -> Option<PathBuf> {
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
        let has_user = messages
            .iter()
            .any(|message| message.role == "user" && !message.content.starts_with('/'));
        let has_assistant = messages.iter().any(|message| message.role == "assistant");
        if !has_user || !has_assistant {
            return None;
        }

        let session_id = Self::session_id_from_path(path);
        let title = session_id
            .as_deref()
            .and_then(|id| self.load_session_title(id))
            .unwrap_or_else(|| {
                let title = messages
                    .iter()
                    .find(|message| message.role == "user" && !message.content.starts_with('/'))
                    .map(|message| title_from_prompt(&message.content))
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
                .map(|message| message.timestamp.to_string())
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
            .any(|message| message.role == "user" && !message.content.starts_with('/'))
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

    pub fn save_session_history<H: HistorySnapshot + ?Sized>(&self, session_id: &str, history: &H) {
        let path = self.history_path_for_id(session_id);
        if path == self.session_dir(session_id).join(HISTORY_FILE) {
            self.ensure_session(session_id);
        }
        queue_history_write(path, history.messages(), history.revision());
    }

    pub fn save_session_title(&self, session_id: &str, title: &str) {
        let session_dir = self.ensure_session(session_id);
        let _ = std::fs::create_dir_all(&session_dir);
        let _ = std::fs::write(session_dir.join("title.txt"), title);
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

    pub fn load_session_title(&self, session_id: &str) -> Option<String> {
        let path = self.session_dir(session_id).join("title.txt");
        path.exists()
            .then(|| {
                read_store_text(&path)
                    .ok()
                    .map(|value| unwrap_title_paste_markers(value.trim()).into_owned())
            })
            .flatten()
    }

    pub fn load_session_history_direct(&self, session_id: &str) -> Vec<ChatMessage> {
        self.load_session_file(&self.history_path_for_id(session_id))
    }

    pub fn save_session_image_cache(&self, session_id: &str, cache: &HashMap<String, String>) {
        if cache.is_empty() {
            return;
        }
        let session_dir = self.ensure_session(session_id);
        let _ = std::fs::create_dir_all(&session_dir);
        if let Ok(json) = serde_json::to_string_pretty(cache) {
            let _ = std::fs::write(session_dir.join(IMAGE_CACHE_FILE), json);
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
        let _ = std::fs::create_dir_all(&session_dir);
        if let Ok(json) = serde_json::to_string_pretty(checkpoint) {
            let _ = std::fs::write(session_dir.join(SEGMENT_CHECKPOINT_FILE), json);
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

    pub fn create_subagent_workspace(
        &self,
        session_id: &str,
        agent_id: u32,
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
        let repo =
            std::env::current_dir().map_err(|error| format!("resolve repository: {error}"))?;
        let status = std::process::Command::new("git")
            .args(["worktree", "add", "--detach"])
            .arg(&root)
            .arg("HEAD")
            .current_dir(repo)
            .status()
            .map_err(|error| format!("create git worktree: {error}"))?;
        if !status.success() {
            return Err(format!("git worktree add exited with {status}"));
        }
        Ok(root)
    }

    pub fn write_subagent_review_manifest(workspace: &Path, agent_id: u32) -> Option<PathBuf> {
        let output = std::process::Command::new("git")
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
        std::fs::write(&path, json).ok()?;
        self.prune_sessions();
        Some(path)
    }

    fn prune_sessions(&self) {
        let mut targets = self
            .discovered_session_paths()
            .into_iter()
            .map(|path| session_storage_root(&path))
            .collect::<Vec<_>>();
        targets.sort();
        targets.dedup();
        if targets.len() <= MAX_SESSIONS {
            return;
        }
        targets.sort_by(|left, right| {
            session_sort_key(left)
                .cmp(&session_sort_key(right))
                .then_with(|| left.cmp(right))
        });
        for old in &targets[..targets.len() - MAX_SESSIONS] {
            if old.is_dir() {
                let _ = std::fs::remove_dir_all(old);
            } else {
                let _ = std::fs::remove_file(old);
            }
        }
    }

    pub fn sorted_session_paths(&self) -> Vec<PathBuf> {
        let mut paths = self.discovered_session_paths();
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
        let Some(read_path) = self.session_read_path(path) else {
            return Vec::new();
        };
        read_transcript(&read_path)
            .ok()
            .and_then(|content| serde_json::from_str::<Vec<ChatMessage>>(&content).ok())
            .map(rebuild_from_compaction_boundary)
            .unwrap_or_default()
    }

    fn session_read_path(&self, path: &Path) -> Option<PathBuf> {
        if !path.starts_with(self.root.join(SESSIONS_DIR)) {
            return Some(path.to_path_buf());
        }
        let sessions_root = std::fs::canonicalize(self.root.join(SESSIONS_DIR)).ok()?;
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
        let path = directory.join(SESSION_WORKSPACE_FILE);
        let temporary = path.with_extension(format!("json.tmp{}", std::process::id()));
        let contents = serde_json::to_vec(workspace).map_err(std::io::Error::other)?;
        std::fs::write(&temporary, contents)?;
        std::fs::rename(temporary, path)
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

    pub fn load_session_metadata(&self, session_id: &str) -> Option<SessionMetadata> {
        if !valid_session_id(session_id) {
            return None;
        }
        let metadata: SessionMetadata = serde_json::from_slice(
            &read_store_file(&self.session_dir(session_id).join(SESSION_METADATA_FILE)).ok()?,
        )
        .ok()?;
        (metadata.id == session_id && metadata.schema_version == SESSION_METADATA_SCHEMA_VERSION)
            .then_some(metadata)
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
        let mut paths = self.discovered_session_paths();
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
            .is_some_and(|parent| parent.ends_with(SESSIONS_DIR))
        {
            let _ = std::fs::remove_file(path);
        }
    }

    fn discovered_session_paths(&self) -> Vec<PathBuf> {
        let sessions = self.root.join(SESSIONS_DIR);
        #[cfg(test)]
        read_metrics::record_directory_scan();
        let Ok(entries) = std::fs::read_dir(&sessions) else {
            return Vec::new();
        };

        let mut paths = Vec::new();
        for entry in entries.filter_map(Result::ok) {
            let path = entry.path();
            if path.is_dir() && path.join(HISTORY_FILE).is_file() {
                paths.push(path.join(HISTORY_FILE));
                continue;
            }
            if path.is_file()
                && path
                    .extension()
                    .is_some_and(|extension| extension == "json")
            {
                paths.push(path);
                continue;
            }
            if !path.is_dir() {
                continue;
            }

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
        let sessions = self.root.join(SESSIONS_DIR);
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

fn current_time_ms() -> u64 {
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

fn session_timestamp_ms(session_id: &str) -> Option<u64> {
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

fn session_date_parts(session_id: &str) -> Option<(i32, u32, u32)> {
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
        .is_some_and(|component| component == SESSIONS_DIR)
    {
        return true;
    }
    path.parent()
        .and_then(|day| day.parent())
        .and_then(|month| month.parent())
        .and_then(|year| year.parent())
        .and_then(|sessions| sessions.file_name())
        .is_some_and(|component| component == SESSIONS_DIR)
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

#[cfg(test)]
#[path = "lib_tests.rs"]
mod tests;

/// Picker-open measurement for issue #1533.
///
/// Opening the session picker is the one store operation on an interactive hot
/// path, and #1518 asked for numbers rather than a claim. The harness below
/// builds a store with a realistic shape (hundreds of sessions spread over
/// several project directories, plus legacy sessions with no workspace record)
/// and reports, per listing strategy, how many files the store opened, how
/// many of those were transcripts, how many bytes came back and how long it
/// took. Read counts come from `read_metrics`, which every store read site goes
/// through, so the totals are the store's real I/O and not an estimate.
#[cfg(test)]
mod picker_bench {
    use super::*;
    use crate::tests::message;
    use std::time::{Duration, Instant};

    const PROJECTS: usize = 6;
    const LEGACY_SESSIONS: usize = 12;
    const PAGE: usize = 50;
    const SAMPLES: usize = 5;
    /// ~7 KiB of transcript per session, in the range of a real working
    /// session's `history.json`.
    const TRANSCRIPT_MESSAGES: usize = 24;

    struct Bench {
        _root: tempfile::TempDir,
        store: SessionStore,
        projects: Vec<PathBuf>,
    }

    impl Bench {
        /// `sessions` workspace-recorded sessions round-robin over `PROJECTS`
        /// projects, plus legacy sessions with no workspace record at all.
        fn new(sessions: usize) -> Self {
            let root = tempfile::tempdir().expect("temp root");
            let store = SessionStore::new(root.path());
            let work = tempfile::tempdir().expect("work root");
            let projects = (0..PROJECTS)
                .map(|index| {
                    let project = work.path().join(format!("project-{index}"));
                    std::fs::create_dir_all(&project).expect("project directory");
                    project
                })
                .collect::<Vec<_>>();
            let newest = Utc::now().timestamp_millis() as u64;
            let history = (0..TRANSCRIPT_MESSAGES)
                .map(|index| {
                    let content = format!("{index}-{}", "bench transcript body ".repeat(12));
                    if index % 2 == 0 {
                        message("user", &content)
                    } else {
                        message("assistant", &content)
                    }
                })
                .collect::<Vec<_>>();
            for index in 0..sessions {
                let id = format!("{:012x}{:04x}", newest - index as u64 * 3_600_000, index);
                store.save_session_history(&id, &history);
                store.save_session_title(&id, &format!("bench session {index}"));
                store
                    .save_session_workspace(
                        &id,
                        &SessionWorkspace {
                            cwd: projects[index % PROJECTS].clone(),
                            additional_directories: Vec::new(),
                            task_workspace_id: None,
                        },
                    )
                    .expect("workspace record");
            }
            for index in 0..LEGACY_SESSIONS {
                let id = format!("{:012x}{:04x}", newest, 9_000 + index);
                store.save_session_history(&id, &history);
                store.save_session_title(&id, &format!("legacy session {index}"));
            }
            flush_history();
            Self {
                _root: root,
                store,
                projects,
            }
        }

        fn project(&self, index: usize) -> &Path {
            &self.projects[index % self.projects.len()]
        }
    }

    /// The scoped listing exactly as it stood before #1533: every candidate
    /// session's transcript is opened to build its meta, and the workspace rule
    /// is applied to the meta afterwards. Kept here as the benchmark's "before"
    /// column so the table stays reproducible now that the store owns the
    /// scope; it is the body of `list_sessions_limited_scoped` as merged in
    /// #1521, unchanged.
    fn listing_before_unification(
        store: &SessionStore,
        limit: usize,
        cwd: &Path,
    ) -> (Vec<SessionMeta>, bool) {
        let mut list = Vec::new();
        let mut truncated = false;
        for path in store.sorted_session_paths() {
            let Some(meta) = store.load_session_meta(&path) else {
                continue;
            };
            if let Some(recorded) = meta.workspace_cwd.as_deref()
                && !workspaces_match(recorded, cwd)
            {
                continue;
            }
            if list.len() < limit {
                list.push(meta);
            } else {
                truncated = true;
                break;
            }
        }
        (list, truncated)
    }

    #[derive(Debug, Clone, Copy)]
    struct Measurement {
        profile: read_metrics::ReadProfile,
        rows: usize,
        median: Duration,
    }

    fn measure(label: &str, list: impl Fn() -> Vec<SessionMeta>) -> Measurement {
        let rows = list().len();
        let mut samples = Vec::with_capacity(SAMPLES);
        let mut profile = read_metrics::ReadProfile::default();
        for _ in 0..SAMPLES {
            read_metrics::reset();
            let started = Instant::now();
            let listed = list();
            let elapsed = started.elapsed();
            assert_eq!(listed.len(), rows, "{label} returned an unstable row count");
            profile = read_metrics::snapshot();
            samples.push(elapsed);
        }
        samples.sort();
        Measurement {
            profile,
            rows,
            median: samples[samples.len() / 2],
        }
    }

    fn kib(bytes: usize) -> String {
        format!("{:.1} KiB", bytes as f64 / 1024.0)
    }

    fn report(label: &str, measurement: &Measurement) -> String {
        format!(
            "{label:<34} rows {:>3}  reads {:>5}  transcripts {:>5}  records {:>5}  \
             bytes {:>11}  scans {:>4}  median {:>7.2} ms",
            measurement.rows,
            measurement.profile.file_reads,
            measurement.profile.transcript_reads,
            measurement.profile.workspace_record_reads,
            kib(measurement.profile.file_bytes),
            measurement.profile.directory_scans,
            measurement.median.as_secs_f64() * 1000.0,
        )
    }

    /// The gate behind #1533's "the picker does no per-session file read": a
    /// scoped listing must open a transcript per row it returns, never per
    /// candidate the store walk passes, so its read profile is a function of
    /// the page and not of how many sessions the store holds. Deliberately not
    /// `#[ignore]`d — this is the claim the benchmark measures, so CI holds it
    /// to it.
    #[test]
    fn scoped_picker_reads_a_transcript_per_row_never_per_candidate() {
        let mut transcript_bytes = Vec::new();
        for sessions in [240usize, 480] {
            let bench = Bench::new(sessions);
            let scope = bench
                .project(0)
                .parent()
                .expect("project parent")
                .to_path_buf();
            read_metrics::reset();
            let (rows, truncated) = bench
                .store
                .list_sessions_in_scope(PAGE, &SessionScope::WorkspaceTree(scope.clone()));
            let profile = read_metrics::snapshot();
            assert_eq!(rows.len(), PAGE);
            assert!(
                truncated,
                "{sessions} sessions must overflow a {PAGE} row page"
            );
            assert_eq!(profile.transcript_reads, PAGE + 1, "at {sessions} sessions");
            assert_eq!(
                profile.workspace_record_reads,
                PAGE + 1,
                "at {sessions} sessions"
            );
            assert_eq!(profile.file_reads, (PAGE + 1) * 3, "at {sessions} sessions");
            transcript_bytes.push(profile.transcript_bytes);
        }
        assert_eq!(
            transcript_bytes[0], transcript_bytes[1],
            "transcript bytes must track the page, not the store size"
        );

        let bench = Bench::new(240);
        let sparse = bench.project(0).to_path_buf();
        read_metrics::reset();
        let (rows, truncated) = bench
            .store
            .list_sessions_in_scope(PAGE, &SessionScope::WorkspaceTree(sparse));
        let profile = read_metrics::snapshot();
        assert_eq!(rows.len(), PAGE);
        assert!(truncated);
        assert!(
            profile.workspace_record_reads > 200,
            "sparse scope walks the store: {} records",
            profile.workspace_record_reads
        );
        assert_eq!(profile.transcript_reads, PAGE + 1);
        assert_eq!(
            profile.transcript_bytes, transcript_bytes[0],
            "the same page costs the same transcript bytes"
        );
    }

    /// Prints the before/after table quoted in the #1533 PR. Run with
    /// `cargo test -p rustcode-session -- --ignored --nocapture picker_open`.
    #[test]
    #[ignore = "measurement, not a correctness gate"]
    fn picker_open_before_and_after() {
        println!("\n== rustcode-session picker open (#1533) ==");
        for sessions in [240usize, 480] {
            let bench = Bench::new(sessions);
            let scope = bench.project(0).to_path_buf();
            println!(
                "\nstore: {sessions} sessions over {PROJECTS} projects \
                 (+{LEGACY_SESSIONS} legacy), ~{} KiB per transcript, page {PAGE}, \
                 {} samples, warm",
                TRANSCRIPT_MESSAGES * 320 / 1024,
                SAMPLES
            );

            let before = measure("scoped listing, pre-#1533 body", || {
                listing_before_unification(&bench.store, PAGE, &scope).0
            });
            println!("{}", report("before (#1521 scoped listing)", &before));
            let unified = measure("unified store scoped listing", || {
                bench
                    .store
                    .list_sessions_in_scope(PAGE, &SessionScope::WorkspaceTree(scope.clone()))
                    .0
            });
            println!("{}", report("after  (shared store scope)", &unified));
            let all = measure("unified store unscoped", || {
                bench
                    .store
                    .list_sessions_in_scope(PAGE, &SessionScope::All)
                    .0
            });
            println!("{}", report("after  (--all / desktop)", &all));
            println!(
                "  transcripts avoided: {} of {} candidates ({:.0}% fewer transcript reads)",
                before
                    .profile
                    .transcript_reads
                    .saturating_sub(unified.profile.transcript_reads),
                before.profile.transcript_reads,
                100.0
                    * before
                        .profile
                        .transcript_reads
                        .saturating_sub(unified.profile.transcript_reads)
                        as f64
                    / before.profile.transcript_reads.max(1) as f64
            );
            println!(
                "  wall clock: {:.2} ms -> {:.2} ms ({:.0}% faster)",
                before.median.as_secs_f64() * 1000.0,
                unified.median.as_secs_f64() * 1000.0,
                100.0 * (before.median.as_secs_f64() - unified.median.as_secs_f64())
                    / before.median.as_secs_f64().max(f64::MIN_POSITIVE)
            );
        }
        println!();
    }
}
