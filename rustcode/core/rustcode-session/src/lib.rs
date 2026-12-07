//! JSON-backed session persistence for RustCode.
//!
//! The store is parameterized by its root directory so it does not depend on
//! the application's configuration loader. This keeps persistence reusable by
//! future frontends while retaining the existing on-disk format and paths.

use std::path::{Path, PathBuf};

pub const HISTORY_FILE: &str = "history.json";
/// Folder under the config directory that holds one folder per thread.
pub const THREADS_DIR: &str = "threads";
/// The folder's name before threads were called threads. The startup
/// migration renames it to [`THREADS_DIR`] and leaves a link under this name
/// for older RustCode versions.
pub const LEGACY_SESSIONS_DIR: &str = "sessions";
pub const IMAGE_CACHE_FILE: &str = "image_cache.json";
/// Durable long-turn segment state for resuming productive continuations
/// after a restart. Written when a turn ends with a pending continuation or
/// background turn, cleared otherwise.
pub const SEGMENT_CHECKPOINT_FILE: &str = "segment.json";
pub const SESSION_METADATA_FILE: &str = "metadata.json";
pub const SESSION_WORKSPACE_FILE: &str = "workspace.json";
pub const SESSION_METADATA_SCHEMA_VERSION: u32 = 1;

/// The thread store under `config_dir`: `threads/`, or the legacy
/// `sessions/` while only that exists (the migration has not run yet).
pub fn threads_dir(config_dir: &Path) -> PathBuf {
    let threads = config_dir.join(THREADS_DIR);
    if threads.is_dir() {
        return threads;
    }
    let legacy = config_dir.join(LEGACY_SESSIONS_DIR);
    if legacy.is_dir() { legacy } else { threads }
}

fn is_store_dir_name(name: &std::ffi::OsStr) -> bool {
    name == THREADS_DIR || name == LEGACY_SESSIONS_DIR
}

pub fn valid_session_id(session_id: &str) -> bool {
    !session_id.is_empty()
        && session_id.len() <= 128
        && session_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

/// Prefixes of the temporary ids a session-title, compaction-summary or
/// recap request runs under. Those requests never become sessions (#2562,
/// #2571).
const SCRATCH_SESSION_PREFIXES: [&str; 3] = ["session-title-", "compaction-summary-", "recap-"];

/// Whether `session_id` is a title, compaction or recap request's temporary
/// id (`session-title-<nanos>`, `compaction-summary-<nanos>`,
/// `recap-<nanos>`) rather than a session. Nothing is stored for it.
pub fn is_scratch_session_id(session_id: &str) -> bool {
    SCRATCH_SESSION_PREFIXES.iter().any(|prefix| {
        session_id
            .strip_prefix(prefix)
            .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|byte| byte.is_ascii_digit()))
    })
}

pub mod atomic_file;
mod history_io;
#[cfg(test)]
mod history_write_tests;
mod metadata;
mod metadata_lock;
#[cfg(test)]
mod picker_bench;
mod search;
mod store;
#[cfg(test)]
mod tests;
mod title;
mod types;
mod workspace;

pub use atomic_file::{replace_file, write_atomic, write_atomic_new};
pub use history_io::{
    HistorySnapshot, HistoryWriteFailureHook, flush_history, guard_history_file,
    history_write_failing, next_session_id, next_session_id_value, on_history_write_failure,
    queue_history_write, write_history_file,
};
pub use metadata::{
    LEGACY_PIN_FILE, LEGACY_SNOOZE_FILE, LEGACY_STATUS_FILE, LEGACY_TITLE_FILE,
    LEGACY_USER_TITLED_FILE, SessionStatusRecord, load_session_metadata_in,
};
pub use metadata_lock::SESSION_METADATA_LOCK_FILE;
pub use search::SessionSearchHit;
pub use store::SessionStore;
pub use title::{MAX_AUTOMATIC_TITLE_CHARS, ORIGINAL_TASK_MARKER, unwrap_title_paste_markers};
pub use types::{
    MachineOrigin, SessionCompaction, SessionMeta, SessionMetadata, SessionMigrationReport,
    SessionModel, SessionParent, SessionRelationship, SessionScope, SessionWorkspace,
    canonicalize_best_effort, strip_verbatim, workspaces_match,
};
pub use workspace::*;

use history_io::{read_store_file, read_store_text, read_transcript, write_session_file};
use store::{ChatMessageMetaRef, current_time_ms, session_timestamp_ms};
