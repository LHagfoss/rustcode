//! Session metadata, scope matching, workspace records, and migration report types.

use crate::{SESSION_METADATA_SCHEMA_VERSION, SessionStatusRecord};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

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

/// Windows' extended-length prefix, which `std::fs::canonicalize` returns on
/// that platform: `\\?\C:\code\app`.
const VERBATIM: &str = "\\\\?\\";

/// The marker a verbatim UNC path carries after the prefix, `\\?\UNC\server`.
const VERBATIM_UNC: &str = "UNC\\";

/// A path without Windows' extended-length prefix, which is a Win32 API detail
/// rather than part of the folder: `\\?\C:\code\app` is `C:\code\app`, and
/// `\\?\UNC\server\share` is `\\server\share`. A path that keeps the prefix
/// counts as another folder, so one project was listed twice and a thread
/// started in an install folder that was already a project (#3425). Every
/// other path, POSIX ones included, is returned unchanged.
pub fn strip_verbatim(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    let Some(rest) = text.strip_prefix(VERBATIM) else {
        return path.to_path_buf();
    };
    // `std::fs::canonicalize` writes the marker in capitals, a hand-written path
    // may not; Windows compares the prefix case-insensitively either way.
    if let Some(marker) = rest
        .get(..VERBATIM_UNC.len())
        .filter(|marker| marker.eq_ignore_ascii_case(VERBATIM_UNC))
    {
        let share = &rest[marker.len()..];
        // With no share after the marker there is no folder to unwrap.
        if share.is_empty() {
            return path.to_path_buf();
        }
        return PathBuf::from(format!("\\\\{share}"));
    }
    // Only a drive path unwraps: `\\?\Volume{…}\` and `\\?\GLOBALROOT\…` have no
    // spelling without the prefix, so they stay as they are.
    let bytes = rest.as_bytes();
    if bytes.len() < 2 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' {
        return path.to_path_buf();
    }
    PathBuf::from(rest)
}

/// Best-effort canonicalization for workspace matching: canonicalize when
/// possible, otherwise fall back to the raw path so non-existent or
/// removed directories still compare deterministically. The verbatim prefix a
/// canonical Windows path carries is dropped, so a recorded and a requested
/// spelling of one folder are one workspace.
pub fn canonicalize_best_effort(path: &Path) -> PathBuf {
    strip_verbatim(&std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()))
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
    pub(crate) fn prepare(&self) -> PreparedScope {
        match self {
            SessionScope::All => PreparedScope::All,
            SessionScope::WorkspaceTree(cwd) => PreparedScope::Tree(canonicalize_best_effort(cwd)),
            SessionScope::WorkspaceExact(cwd) => {
                PreparedScope::Exact(canonicalize_best_effort(cwd))
            }
        }
    }
}

pub(crate) enum PreparedScope {
    All,
    Tree(PathBuf),
    Exact(PathBuf),
}

impl PreparedScope {
    /// The one definition of "this session belongs in this listing", shared by
    /// every listing entry point in this crate.
    pub(crate) fn accepts(&self, recorded: Option<&Path>) -> bool {
        match self {
            PreparedScope::All => true,
            PreparedScope::Tree(canonical_current) => {
                recorded.is_none_or(|recorded| matches_canonical(recorded, canonical_current))
            }
            PreparedScope::Exact(canonical_current) => recorded.is_some_and(|recorded| {
                // Keep the pre-#1533 ACP rule verbatim: a session whose
                // recorded workspace no longer resolves to a live directory is
                // not listed, and a session with no record at all is not
                // listed either.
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

/// What a thread left behind on a computer when it moved to another machine, so
/// moving it back returns to the same folder, login, and (when no turn ran
/// elsewhere) native harness session.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MachineOrigin {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "is_zero_usize")]
    pub turn_count: usize,
}

fn is_zero_usize(value: &usize) -> bool {
    *value == 0
}

/// Versioned information stored alongside a canonical session transcript.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionMetadata {
    pub schema_version: u32,
    pub id: String,
    pub created_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub migrated_from: Option<String>,
    /// YOLO (auto-approve) as last set for this session; absent until it is
    /// set, so the user's configured default applies.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub yolo: Option<bool>,
    /// Model profile and reasoning effort as last set for this session;
    /// absent until set, so the configured defaults apply.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<SessionModel>,
    /// The session's last compaction; absent until it first compacts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compaction: Option<SessionCompaction>,
    /// The thread an agent started this one from, kept here so pruning the
    /// link book never forgets it (`docs/orchestrator.md`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<SessionParent>,
    /// The repository the session's folder belongs to, recorded when the
    /// thread is created or attached to a worktree, so `session/list` reports
    /// it without running git per thread (#3162). Absent for older threads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<PathBuf>,
    /// Whether the user named the thread themselves (the app's rename, or
    /// `/change_title`). An agent leaves such a title alone instead of
    /// renaming its own thread (issue 3599). False for older threads.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub user_titled: bool,
    /// Saved title for this thread; replaces the legacy `title.txt` sidecar.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Stored thread status (`review`, `done`, or `stalled`; `idle` is absent).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<SessionStatusRecord>,
    #[serde(default)]
    pub status_version: u64,
    /// Whether the thread is pinned; replaces the legacy `pin.json` sidecar.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pinned: bool,
    /// Persisted snooze deadline in Unix milliseconds; replaces `snooze.json`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_until: Option<u64>,
    /// The scheduled job whose run started this thread (`docs/daemon.md` ›
    /// Scheduled jobs). Such a thread belongs to the job's own view, never to
    /// the thread list. Absent for every other thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheduled_job: Option<String>,
    /// Where this thread ran on other machines, keyed by machine id, so moving
    /// it back restores its folder, harness login, and native session when
    /// untouched.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub machine_origins: std::collections::BTreeMap<String, MachineOrigin>,
    /// Whether each computer lists this thread, keyed by fleet id. A computer
    /// with no entry lists the threads that run on it and no others.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub shown_on: std::collections::BTreeMap<String, bool>,
}

/// The thread above a related one. `id` is absent for a thread an older
/// release started, where a one-time pass could only recover the parent's
/// title from the first message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionParent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// How the thread relates to the parent. Absent in a record written
    /// before this field existed, which was always a delegate: read it with
    /// [`SessionParent::relationship`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relationship: Option<SessionRelationship>,
}

impl SessionParent {
    /// How the thread relates to its parent; a record without one is a delegate.
    pub fn relationship(&self) -> SessionRelationship {
        self.relationship.unwrap_or(SessionRelationship::Delegate)
    }
}

/// Why a thread has a parent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionRelationship {
    /// An agent handed the parent's task to it (`start_session`, `fan_out`).
    Delegate,
    /// The user copied the parent's conversation (`/fork`, "Fork from here").
    Fork,
    /// A short question asked beside the parent, seeded from one of its messages.
    SideChat,
    /// A relationship a later release wrote. It is kept as a child of its
    /// parent and never counted as a delegate.
    #[serde(other)]
    Other,
}

impl SessionRelationship {
    /// The name `session/list` and `session/new` carry in `_meta.rustcode`.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Delegate => "delegate",
            Self::Fork => "fork",
            Self::SideChat => "side_chat",
            Self::Other => "other",
        }
    }

    /// The relationship a `_meta` name stands for; `None` for an unknown one.
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "delegate" => Some(Self::Delegate),
            "fork" => Some(Self::Fork),
            "side_chat" => Some(Self::SideChat),
            _ => None,
        }
    }
}

/// What the session's last compaction did and how many it has run, so the
/// count and the chat's compaction card survive a reload. `trigger` and
/// `mode` are the engine's snake_case names (`auto`/`manual`,
/// `ai_summary`/`deterministic_record`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionCompaction {
    pub count: u32,
    pub trigger: String,
    pub mode: String,
    pub before_tokens: u64,
    pub after_tokens: u64,
    #[serde(default)]
    pub messages_considered: u64,
    /// When it ran, in milliseconds since the Unix epoch.
    pub at_ms: u64,
}

/// The model profile a session uses and its reasoning effort (`None` leaves
/// it to the provider, shown as "default").
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionModel {
    pub profile: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    /// Fast mode (the ChatGPT plan's priority tier) for this session.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub fast: bool,
}

impl SessionMetadata {
    pub(crate) fn new(id: &str, created_at_ms: u64, migrated_from: Option<String>) -> Self {
        Self {
            schema_version: SESSION_METADATA_SCHEMA_VERSION,
            id: id.to_string(),
            created_at_ms,
            migrated_from,
            yolo: None,
            model: None,
            compaction: None,
            parent: None,
            repo: None,
            user_titled: false,
            title: None,
            status: None,
            status_version: 0,
            pinned: false,
            snoozed_until: None,
            scheduled_job: None,
            machine_origins: std::collections::BTreeMap::new(),
            shown_on: std::collections::BTreeMap::new(),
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
