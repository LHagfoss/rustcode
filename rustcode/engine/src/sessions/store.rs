use super::{SessionHolder, hold_primary_session, hold_session_open};
use crate::config::*;
use rustcode_core::ChatMessage;
use rustcode_session::SessionStore;
pub use rustcode_session::{
    HistorySnapshot, MachineOrigin, SessionMeta, SessionMigrationReport, SessionScope,
    SessionSearchHit, SessionWorkspace, WorkspaceDescriptor, WorkspaceManager, WorkspaceRequest,
};
use serde::{Deserialize, Serialize};
use sha2::Digest;
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

const HISTORY_FILE: &str = rustcode_session::HISTORY_FILE;
pub const SESSION_SETTINGS_FILE: &str = "settings.json";
const SESSION_SETTINGS_SCHEMA_VERSION: u32 = 1;
static NEXT_HISTORY_ARCHIVE_TEMP: AtomicU64 = AtomicU64::new(0);

/// Persist an exact JSONL copy of a history prefix before compaction removes
/// it from the canonical session snapshot. Archives live outside the session
/// directory tree pruned by SessionStore.
pub(crate) fn archive_history_prefix(history: &[ChatMessage]) -> Result<String, String> {
    let root = get_config_dir()
        .ok_or_else(|| "configuration directory unavailable for history archive".to_string())?
        .join("history_archive");
    archive_history_prefix_at(&root, history)
}

fn archive_history_prefix_at(root: &Path, history: &[ChatMessage]) -> Result<String, String> {
    fs::create_dir_all(root)
        .map_err(|error| format!("cannot create history archive directory: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(root, fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("cannot secure history archive directory: {error}"))?;
    }

    let mut content = Vec::new();
    for message in history {
        serde_json::to_writer(&mut content, message)
            .map_err(|error| format!("cannot serialize archived history: {error}"))?;
        content.push(b'\n');
    }
    let digest = hex::encode(sha2::Sha256::digest(&content));
    let destination = root.join(format!("{digest}.jsonl"));
    if destination.exists() {
        return validate_history_archive(&destination, &digest, &content);
    }

    let (temporary, mut file) = loop {
        let sequence = NEXT_HISTORY_ARCHIVE_TEMP.fetch_add(1, Ordering::Relaxed);
        let path = root.join(format!(".{digest}-{}-{sequence}.tmp", std::process::id()));
        match crate::daemon::private_files::create_private_new(&path) {
            Ok(file) => break (path, file),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(format!(
                    "cannot create history archive temporary file: {error}"
                ));
            }
        }
    };
    let write_result = file.write_all(&content).and_then(|()| file.sync_all());
    drop(file);
    if let Err(error) = write_result {
        let _ = fs::remove_file(&temporary);
        return Err(format!("cannot write history archive: {error}"));
    }

    let result = match fs::hard_link(&temporary, &destination) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            validate_history_archive(&destination, &digest, &content).map(|_| ())
        }
        Err(error) => Err(format!("cannot publish history archive: {error}")),
    };
    let _ = fs::remove_file(&temporary);
    result?;
    #[cfg(unix)]
    fs::File::open(root)
        .and_then(|directory| directory.sync_all())
        .map_err(|error| format!("cannot sync history archive directory: {error}"))?;
    Ok(destination.to_string_lossy().into_owned())
}

fn validate_history_archive(
    path: &Path,
    expected_digest: &str,
    expected_content: &[u8],
) -> Result<String, String> {
    let stored =
        fs::read(path).map_err(|error| format!("cannot read existing history archive: {error}"))?;
    if hex::encode(sha2::Sha256::digest(&stored)) != expected_digest || stored != expected_content {
        return Err(format!(
            "existing history archive '{}' does not match its content address",
            path.display()
        ));
    }
    let file = fs::File::open(path)
        .map_err(|error| format!("cannot open existing history archive: {error}"))?;
    crate::daemon::private_files::protect_private_file(path, &file)
        .map_err(|error| format!("cannot secure existing history archive: {error}"))?;
    Ok(path.to_string_lossy().into_owned())
}

fn store() -> Option<SessionStore> {
    get_config_dir().map(SessionStore::new)
}

fn ensure_session_dir(session_id: &str) -> Option<PathBuf> {
    store().map(|session_store| session_store.ensure_session(session_id))
}

#[cfg(test)]
pub(crate) fn next_session_id_value(now: u64, previous: u64) -> u64 {
    rustcode_session::next_session_id_value(now, previous)
}

fn next_session_id() -> String {
    rustcode_session::next_session_id()
}

#[cfg(test)]
pub(crate) fn queue_history_write(
    path: PathBuf,
    history: &[ChatMessage],
    revision: Option<u64>,
) -> bool {
    rustcode_session::queue_history_write(path, history, revision)
}

pub(crate) fn write_history_file(path: &Path, history: &[ChatMessage]) {
    rustcode_session::write_history_file(path, history)
}

pub fn flush_history() {
    rustcode_session::flush_history()
}

pub fn flush_history_async() {
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => {
            handle.spawn_blocking(flush_history);
        }
        Err(_) => flush_history(),
    }
}

/// Point the process-wide debug log at `session_id`. History is never saved
/// through a process-wide pointer: every writer names its own session, since
/// one process (an ACP server) can hold several sessions at once.
///
/// It also marks the session open in this process (see `session_open`): an
/// ACP session for its server, any other as this frontend's one session.
pub fn set_active_session_id(session_id: &str) {
    crate::logger::set_active_session_id(Some(session_id).filter(|id| !id.is_empty()));
    if let Some(config_dir) = get_config_dir() {
        if crate::acp::is_acp_session(session_id) {
            hold_session_open(&config_dir, session_id, SessionHolder::App);
        } else {
            hold_primary_session(&config_dir, session_id);
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

pub fn session_has_content(history: &[ChatMessage]) -> bool {
    SessionStore::session_has_content(history)
}

pub fn session_is_resumable(history: &[ChatMessage]) -> bool {
    SessionStore::session_is_resumable(history)
}

pub fn session_title(history: &[ChatMessage]) -> String {
    SessionStore::session_title(history)
}

pub fn session_id_from_path(path: &Path) -> Option<String> {
    SessionStore::session_id_from_path(path)
}

pub fn load_session_meta(path: &Path) -> Option<SessionMeta> {
    store()?.load_session_meta(path)
}

pub fn session_id_has_content(session_id: &str) -> bool {
    store().is_some_and(|session_store| session_store.session_id_has_content(session_id))
}

pub fn save_session_history<H: HistorySnapshot + ?Sized>(session_id: &str, history: &H) {
    if let Some(session_store) = store() {
        session_store.save_session_history(session_id, history);
    }
}

/// A redacted configuration snapshot used to explain how a session behaved.
/// API keys and MCP environment values are never persisted here.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionSettingsSnapshot {
    pub captured_at_ms: u64,
    pub active_profile: String,
    pub config: serde_json::Value,
}

/// Configuration snapshots are appended only when the effective settings
/// change. Keeping this separate from history avoids polluting the model
/// transcript while preserving the settings used across model switches.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SessionSettingsLog {
    pub schema_version: u32,
    #[serde(default)]
    pub snapshots: Vec<SessionSettingsSnapshot>,
}

pub fn load_session_settings(session_id: &str) -> Option<SessionSettingsSnapshot> {
    let path = store()?.session_dir(session_id).join(SESSION_SETTINGS_FILE);
    let log: SessionSettingsLog = serde_json::from_str(&fs::read_to_string(path).ok()?).ok()?;
    log.snapshots.last().cloned()
}

fn session_settings_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn current_time_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64
}

fn redact_session_config(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(object) => {
            if let Some(api_key) = object.remove("api_key")
                && api_key.as_str().is_some_and(|value| !value.is_empty())
            {
                object.insert(
                    "api_key_configured".to_string(),
                    serde_json::Value::Bool(true),
                );
            }
            // Per-server secrets (`env` for stdio, `headers` for remote HTTP)
            // must never reach the session log in cleartext.
            for key in ["env", "headers"] {
                if let Some(map) = object
                    .get_mut(key)
                    .and_then(serde_json::Value::as_object_mut)
                {
                    for value in map.values_mut() {
                        *value = serde_json::Value::String("<redacted>".to_string());
                    }
                }
            }
            for child in object.values_mut() {
                redact_session_config(child);
            }
        }
        serde_json::Value::Array(values) => {
            for child in values {
                redact_session_config(child);
            }
        }
        _ => {}
    }
}

fn session_settings_snapshot(
    config: &AppConfig,
    active_profile: Option<&str>,
) -> Option<SessionSettingsSnapshot> {
    let active_profile = active_profile
        .unwrap_or_else(|| config.default.big())
        .to_owned();
    let mut serialized = serde_json::to_value(config).ok()?;
    if let Some(object) = serialized.as_object_mut() {
        // These are process/session pointers, not settings used by the model.
        object.remove("last_active_session_id");
        object.remove("start_time");
        object.remove("is_valid");
    }
    redact_session_config(&mut serialized);
    Some(SessionSettingsSnapshot {
        captured_at_ms: current_time_ms(),
        active_profile,
        config: serialized,
    })
}

/// Record the current redacted runtime configuration for a session. Repeated
/// saves of an unchanged configuration do not create duplicate entries.
pub fn record_session_settings(session_id: &str, config: &AppConfig) {
    record_session_settings_inner(session_id, config, None);
}

pub(crate) fn record_session_settings_for_profile(
    session_id: &str,
    config: &AppConfig,
    active_profile: &str,
) {
    record_session_settings_inner(session_id, config, Some(active_profile));
}

fn record_session_settings_inner(
    session_id: &str,
    config: &AppConfig,
    active_profile: Option<&str>,
) {
    if session_id.is_empty() || !config.is_valid {
        return;
    }
    let Some(store) = store() else {
        return;
    };
    let Some(snapshot) = session_settings_snapshot(config, active_profile) else {
        return;
    };

    let _guard = lock(session_settings_lock());
    let session_dir = store.session_dir(session_id);
    if fs::create_dir_all(&session_dir).is_err() {
        return;
    }
    let path = session_dir.join(SESSION_SETTINGS_FILE);
    let mut log = fs::read_to_string(&path)
        .ok()
        .and_then(|content| serde_json::from_str::<SessionSettingsLog>(&content).ok())
        .unwrap_or_default();
    log.schema_version = SESSION_SETTINGS_SCHEMA_VERSION;

    let unchanged = log.snapshots.last().is_some_and(|previous| {
        previous.active_profile == snapshot.active_profile && previous.config == snapshot.config
    });
    if unchanged {
        return;
    }
    log.snapshots.push(snapshot);

    let Ok(json) = serde_json::to_string_pretty(&log) else {
        return;
    };
    let _ = crate::atomic_file::write_atomic(&path, json.as_bytes());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_ids_is_sorted_and_lists_a_legacy_copy_once() {
        let root = get_config_dir().expect("config dir");
        let store = rustcode_session::SessionStore::new(&root);
        let threads = store.threads_dir();
        let older = "018f0000-0000-7000-8000-000000000001";
        let newer = "018f0000-0000-7000-8000-000000000002";

        // `newer` is kept the old way and the canonical way, as a thread that
        // moved leaves it; `older` only canonically.
        let legacy = threads.join(newer);
        fs::create_dir_all(&legacy).expect("legacy thread dir");
        fs::write(legacy.join("history.json"), "[]").expect("legacy transcript");
        for id in [older, newer] {
            let canonical = store.canonical_session_dir(id);
            fs::create_dir_all(&canonical).expect("canonical thread dir");
            fs::write(canonical.join("history.json"), "[]").expect("canonical transcript");
        }

        let ids = session_ids();
        assert_eq!(ids, [older.to_owned(), newer.to_owned()]);
        // Sorted neighbours, so a prefix of either picks exactly one thread.
        assert!(ids.windows(2).all(|pair| pair[0] < pair[1]));
    }

    #[test]
    fn history_prefix_archive_is_exact_content_addressed_and_collision_safe() {
        let root = tempfile::tempdir().expect("archive root");
        let history = vec![
            ChatMessage::new("user", "inspect src/lib.rs"),
            ChatMessage::new("tool", "view_file: original source text")
                .answering(Some("call-read-1".to_string())),
        ];
        let first = archive_history_prefix_at(root.path(), &history).expect("archive history");
        let second = archive_history_prefix_at(root.path(), &history).expect("reuse archive");
        assert_eq!(first, second);
        let archived = fs::read_to_string(&first).expect("read archive");
        let expected = history
            .iter()
            .map(serde_json::to_string)
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join("\n")
            + "\n";
        assert_eq!(archived, expected);
        assert!(archived.contains("call-read-1"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&first).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }

    #[test]
    fn history_prefix_archive_fails_closed_on_corrupt_address_or_unwritable_root() {
        let root = tempfile::tempdir().expect("archive root");
        let history = vec![ChatMessage::new("tool", "old read evidence")];
        let path = archive_history_prefix_at(root.path(), &history).expect("archive history");
        fs::write(&path, "corrupt").expect("corrupt archive fixture");
        assert!(
            archive_history_prefix_at(root.path(), &history)
                .unwrap_err()
                .contains("does not match its content address")
        );

        let file_root = root.path().join("not-a-directory");
        fs::write(&file_root, "occupied").expect("create occupied path");
        assert!(archive_history_prefix_at(&file_root, &history).is_err());
    }

    #[test]
    fn session_settings_snapshot_redacts_credentials() {
        let mut config = AppConfig::default();
        config.models[0].api_key = Some("model-secret".to_string());
        config.mcp_servers.push(McpServerConfig {
            name: "mail".to_string(),
            command: "mail-mcp".to_string(),
            args: Vec::new(),
            env: std::collections::HashMap::from([(
                "PASSWORD".to_string(),
                "mcp-secret".to_string(),
            )]),
            url: None,
            headers: std::collections::HashMap::new(),
            client_id: Some("public-client-id".into()),
            enabled: true,
            always_include: false,
            timeout_secs: None,
        });

        let snapshot = session_settings_snapshot(&config, Some("selected-profile"))
            .expect("config should serialize");
        assert_eq!(snapshot.active_profile, "selected-profile");
        let default_snapshot =
            session_settings_snapshot(&config, None).expect("default config should serialize");
        assert_eq!(default_snapshot.active_profile, config.default.big());
        let json = snapshot.config.to_string();
        assert!(json.contains("api_key_configured"), "snapshot: {json}");
        assert!(json.contains("<redacted>"));
        assert!(!json.contains("model-secret"));
        assert!(!json.contains("mcp-secret"));
        assert!(json.contains("public-client-id"));
        assert!(!json.contains("last_active_session_id"));
    }
}

pub fn save_session_title(session_id: &str, title: &str) {
    if let Some(session_store) = store() {
        session_store.save_session_title(session_id, title);
    }
}

/// Save a title the user typed (`/change_title`), and record that they chose
/// it so an agent leaves it alone (issue 3599).
pub fn save_user_session_title(session_id: &str, title: &str) {
    if !rustcode_session::valid_session_id(session_id) {
        return;
    }
    if let Some(session_store) = store()
        && let Err(error) = session_store.save_user_session_title(session_id, title)
    {
        crate::dbg_log!("failed to record the user's title for {session_id}: {error}");
    }
}

pub(crate) fn save_session_status(session_id: &str, status: Option<&str>) -> Result<(), String> {
    store()
        .ok_or_else(|| "session storage is unavailable".to_owned())?
        .save_session_status(session_id, status)
        .map_err(|error| error.to_string())
}

pub(crate) fn load_session_status(session_id: &str) -> Option<String> {
    store()?.load_session_status(session_id)
}

pub(crate) fn save_session_pinned(session_id: &str, pinned: bool) -> Result<(), String> {
    store()
        .ok_or_else(|| "session storage is unavailable".to_owned())?
        .save_session_pinned(session_id, pinned)
        .map_err(|error| error.to_string())
}

pub(crate) fn load_session_pinned(session_id: &str) -> bool {
    store().is_some_and(|session_store| session_store.load_session_pinned(session_id))
}

pub(crate) fn save_session_shown_on(
    session_id: &str,
    machine: &str,
    shown: bool,
) -> Result<std::collections::BTreeMap<String, bool>, String> {
    store()
        .ok_or_else(|| "session storage is unavailable".to_owned())?
        .save_session_shown_on(session_id, machine, shown)
        .map_err(|error| error.to_string())
}

pub(crate) fn save_session_snoozed_until(
    session_id: &str,
    until: Option<u64>,
) -> Result<(), String> {
    store()
        .ok_or_else(|| "thread storage is unavailable".to_owned())?
        .save_session_snoozed_until(session_id, until)
        .map_err(|error| error.to_string())
}

pub(crate) fn load_session_snoozed_until(session_id: &str) -> Option<u64> {
    store()?.load_session_snoozed_until(session_id)
}

pub(crate) fn restore_session_state(
    session_id: &str,
    status: Option<&str>,
    pinned: bool,
    snoozed_until: Option<u64>,
) -> Result<(), String> {
    store()
        .ok_or_else(|| "session storage is unavailable".to_owned())?
        .restore_session_state(session_id, status, pinned, snoozed_until)
        .map_err(|error| error.to_string())
}

/// Whether the user named the session themselves (`/change_title`), so an
/// agent leaves the title alone (issue 3599).
pub fn session_user_titled(session_id: &str) -> bool {
    rustcode_session::valid_session_id(session_id)
        && store().is_some_and(|session_store| session_store.session_user_titled(session_id))
}

/// The most a title a `session/new` asked for may be: the app's own titles are
/// short, and a request is trimmed to this rather than trusted whole.
pub const MAX_REQUESTED_TITLE_CHARS: usize = 200;

/// The title a `session/new` asked for, from its `_meta.rustcode.title`.
///
/// A thread another machine started is named where it runs: the app's
/// `thread_rename` is this computer's shell, so without this the thread keeps
/// the first message it was sent (`From thread “…”`) as its name (issue 3524).
pub(crate) fn requested_title(
    meta: Option<&serde_json::Map<String, serde_json::Value>>,
) -> Option<String> {
    let title = meta?.get("rustcode")?.get("title")?.as_str()?.trim();
    (!title.is_empty()).then(|| title.chars().take(MAX_REQUESTED_TITLE_CHARS).collect())
}

/// Name a thread the `session/new` that made it asked for, before its first
/// turn would name it from the message it was sent.
pub(crate) fn save_requested_title(
    session_id: &str,
    meta: Option<&serde_json::Map<String, serde_json::Value>>,
) {
    if session_id.is_empty() {
        return;
    }
    if let Some(title) = requested_title(meta) {
        save_session_title(session_id, &title);
    }
}

pub(crate) fn save_session_title_if_absent(session_id: &str, history: &[ChatMessage]) {
    if session_id.is_empty() {
        return;
    }
    if let Some(session_store) = store() {
        session_store.save_session_title_if_absent(session_id, history);
    }
}

pub fn load_session_title(session_id: &str) -> Option<String> {
    store()?.load_session_title(session_id)
}

pub(crate) fn read_session_history(id: &str) -> std::io::Result<Vec<ChatMessage>> {
    store()
        .ok_or_else(|| std::io::Error::other("session storage is unavailable"))?
        .read_session_history(id)
}

pub fn load_session_history_direct(session_id: &str) -> Vec<ChatMessage> {
    store().map_or_else(Vec::new, |session_store| {
        session_store.load_session_history_direct(session_id)
    })
}

pub fn save_session_image_cache(session_id: &str, cache: &HashMap<String, String>) {
    if let Some(session_store) = store() {
        session_store.save_session_image_cache(session_id, cache);
    }
}

pub fn load_session_image_cache(session_id: &str) -> HashMap<String, String> {
    store().map_or_else(HashMap::new, |session_store| {
        session_store.load_session_image_cache(session_id)
    })
}

pub fn save_segment_checkpoint(session_id: &str, checkpoint: &crate::network::SegmentCheckpoint) {
    if let Some(session_store) = store() {
        session_store.save_segment_checkpoint(session_id, checkpoint);
    }
}

pub fn load_segment_checkpoint(session_id: &str) -> Option<crate::network::SegmentCheckpoint> {
    store()?.load_segment_checkpoint(session_id)
}

pub fn clear_segment_checkpoint(session_id: &str) {
    if let Some(session_store) = store() {
        session_store.clear_segment_checkpoint(session_id);
    }
}

pub fn get_active_session_dir(session_id: &str) -> Option<PathBuf> {
    store().map(|session_store| session_store.get_active_session_dir(session_id))
}

pub fn get_active_session_sandbox_dir(session_id: &str) -> Option<PathBuf> {
    store().map(|session_store| session_store.get_active_session_sandbox_dir(session_id))
}

pub fn get_active_session_artifacts_dir(session_id: &str) -> Option<PathBuf> {
    store().map(|session_store| session_store.get_active_session_artifacts_dir(session_id))
}

pub fn workspace_manager() -> Option<WorkspaceManager> {
    store().map(|session_store| session_store.workspace_manager())
}

pub fn create_subagent_workspace(
    session_id: &str,
    agent_id: u32,
    repo: &Path,
) -> Result<PathBuf, String> {
    store()
        .ok_or_else(|| "active session directory unavailable".to_string())?
        .create_subagent_workspace(session_id, agent_id, repo)
}

pub fn is_git_work_tree(path: &Path) -> bool {
    SessionStore::is_git_work_tree(path)
}

/// Migrate only the configured RustCode session store. Callers can inspect the
/// report in dry-run mode before allowing the filesystem changes.
pub fn migrate_legacy_sessions(dry_run: bool) -> Option<SessionMigrationReport> {
    store().map(|session_store| session_store.migrate_legacy_sessions(dry_run))
}

pub fn write_subagent_review_manifest(workspace: &Path, agent_id: u32) -> Option<PathBuf> {
    SessionStore::write_subagent_review_manifest(workspace, agent_id)
}

pub fn init_active_session(config: &mut AppConfig) -> String {
    let Some(dir) = get_config_dir() else {
        return String::new();
    };

    if let Some(ref session_id) = config.last_active_session_id {
        let session_dir = SessionStore::new(&dir).session_dir(session_id);
        if session_dir.exists() {
            let _ = fs::create_dir_all(session_dir.join("sandbox"));
            let _ = fs::create_dir_all(session_dir.join("artifacts"));
            set_active_session_id(session_id);
            return session_id.clone();
        }
    }

    let legacy_history_path = dir.join(HISTORY_FILE);
    let legacy_history = load_session_file(&legacy_history_path);
    if session_has_content(&legacy_history) {
        let session_id = next_session_id();
        let Some(session_dir) = ensure_session_dir(&session_id) else {
            return String::new();
        };
        write_history_file(&session_dir.join(HISTORY_FILE), &legacy_history);
        let _ = fs::remove_file(&legacy_history_path);
        config.last_active_session_id = Some(session_id.clone());
        save_entire_config(config);
        set_active_session_id(&session_id);
        return session_id;
    }

    let session_id = next_session_id();
    let _ = ensure_session_dir(&session_id);
    config.last_active_session_id = Some(session_id.clone());
    save_entire_config(config);
    set_active_session_id(&session_id);
    session_id
}

pub fn create_new_session(config: &mut AppConfig) -> String {
    let Some(_dir) = get_config_dir() else {
        return String::new();
    };
    let session_id = next_session_id();
    let _ = ensure_session_dir(&session_id);
    config.last_active_session_id = Some(session_id.clone());
    save_entire_config(config);
    flush_history();
    set_active_session_id(&session_id);
    session_id
}

/// Mint a fresh, empty session for a client that holds several sessions at
/// once (ACP). Unlike [`start_session`] it never reuses the shared
/// `last_active_session_id`, which another process may be writing to, and it
/// leaves that pointer and the process-wide log session untouched.
pub fn create_detached_session() -> String {
    if get_config_dir().is_none() {
        return String::new();
    }
    let session_id = next_session_id();
    let _ = ensure_session_dir(&session_id);
    session_id
}

pub fn start_session(config: &mut AppConfig) -> String {
    let last = init_active_session(config);
    if last.is_empty() {
        return last;
    }
    if session_id_has_content(&last) {
        create_new_session(config)
    } else {
        last
    }
}

pub fn archive_session(history: &[ChatMessage]) -> Option<PathBuf> {
    store()?.archive_session(history)
}

/// Most recent resumable session under `scope`. The scope rule lives in the
/// store (`rustcode_session::SessionScope`); callers only name the variant they
/// need, so bare `--resume` cannot drift from the picker.
pub fn latest_resumable_session_meta_in_scope(scope: &SessionScope) -> Option<SessionMeta> {
    store()?.latest_resumable_session_meta_in_scope(scope)
}

pub fn session_meta_by_id(id: &str) -> Option<SessionMeta> {
    store()?.session_meta_by_id(id)
}

/// Sessions to offer for resume, capped at `limit`, and whether the store holds
/// more. `scope` is the store's shared workspace rule: `SessionScope::All` is
/// the `--all` escape hatch, `SessionScope::WorkspaceTree` the picker and bare
/// `--resume` default (parent/child match, legacy sessions included as "no
/// workspace recorded").
pub fn list_sessions_in_scope(limit: usize, scope: &SessionScope) -> (Vec<SessionMeta>, bool) {
    store().map_or_else(
        || (Vec::new(), false),
        |session_store| session_store.list_sessions_in_scope(limit, scope),
    )
}

/// Store a thread's status the way the desktop app's
/// `_rustcode/session/status` does (`done` = Settled, `review`, or `idle` =
/// Active), for a caller outside the engine such as `rc threads
/// settle` (#3151). The app reads the same `status.json` from `session/list`,
/// so it shows the change without a second writer.
pub fn set_session_status(session_id: &str, status: &str) -> Result<(), String> {
    get_active_session_dir(session_id)
        .filter(|dir| dir.is_dir())
        .ok_or_else(|| format!("no saved thread has id `{session_id}`"))?;
    crate::threads::status::set(session_id, status)
}

/// The status stored for a thread (`done`, `review`, or `idle` when it has
/// none), for a caller outside the engine such as `rc threads unsettle`,
/// which leaves a `review` thread alone.
pub fn session_status(session_id: &str) -> String {
    crate::threads::status::current(session_id)
        .as_str()
        .to_owned()
}

/// Ids of every saved thread, deduped and sorted, without reading a transcript
/// (`SessionStore::session_history_paths`). `rc threads` resolves an id
/// prefix against these instead of scanning for a directory that a typo would
/// create.
///
/// One thread can be listed twice, once in the legacy `threads/<id>/` layout
/// and once canonical (`threads/YYYY/MM/DD/<id>/`), so the same id would
/// otherwise make every prefix of itself ambiguous. Sorted, the two copies are
/// neighbours and dedup keeps one; ids sort by their leading timestamp, so the
/// order is the store's.
pub fn session_ids() -> Vec<String> {
    let mut ids: Vec<String> = session_history_paths()
        .iter()
        .filter_map(|path| session_id_from_path(path))
        .collect();
    ids.sort_unstable();
    ids.dedup();
    ids
}

/// Sessions under `scope` whose user or assistant messages contain `query`
/// (case-insensitive), newest first, at most `limit`.
pub fn search_sessions(
    query: &str,
    limit: usize,
    scope: &SessionScope,
) -> Vec<rustcode_session::SessionSearchHit> {
    store().map_or_else(Vec::new, |session_store| {
        session_store.search_sessions(query, limit, scope)
    })
}

/// One page of sessions in stable cursor order. `scope` is the store's shared
/// workspace rule; `require` is a separate, non-workspace narrowing for paths
/// and ids the caller will not accept.
pub fn list_sessions_page(
    after_id: Option<&str>,
    limit: usize,
    scope: &SessionScope,
    require: impl FnMut(&SessionMeta) -> bool,
) -> Result<(Vec<SessionMeta>, Option<String>), ()> {
    store()
        .map(|session_store| session_store.list_sessions_page(after_id, limit, scope, require))
        .unwrap_or(Ok((Vec::new(), None)))
}

/// Whether `path` resolves inside the session store of `config_dir`. Session
/// listings that a remote client can act on (ACP, remote devices) refuse any
/// other file, even one the store itself would follow.
pub fn session_file_in_store(config_dir: &Path, path: &Path) -> bool {
    let Ok(root) = std::fs::canonicalize(rustcode_session::threads_dir(config_dir)) else {
        return false;
    };
    std::fs::canonicalize(path).is_ok_and(|path| path.starts_with(root))
}

pub fn load_session_by_id(session_id: &str) -> Option<(SessionMeta, Vec<ChatMessage>)> {
    let session_store = store()?;
    let path = session_store
        .sorted_session_paths()
        .into_iter()
        .find(|path| SessionStore::session_id_from_path(path).as_deref() == Some(session_id))?;
    session_store.load_session_at(&path)
}

pub fn load_session_workspace(session_id: &str) -> Option<SessionWorkspace> {
    store()?.load_session_workspace(session_id)
}

/// Record a session's YOLO setting. Sessions without a valid ID (tests,
/// transient states) are skipped.
pub fn save_session_yolo(session_id: &str, enabled: bool) {
    if !rustcode_session::valid_session_id(session_id) {
        return;
    }
    if let Some(session_store) = store()
        && let Err(error) = session_store.save_session_yolo(session_id, enabled)
    {
        crate::dbg_log!("failed to record YOLO for session {session_id}: {error}");
    }
}

/// The access a client last ran a thread at (`ask`, `edits` or `full`), kept
/// beside the thread so the engine can read it with no app attached: the app
/// narrows a thread to Ask under a Full default in its own store, and the only
/// place the engine hears of it is the `_meta.rustcode.access` of each prompt.
const ACCESS_FILE: &str = "access";

pub(crate) fn save_session_access(session_id: &str, access: &str) {
    if !rustcode_session::valid_session_id(session_id)
        || !matches!(access, "ask" | "edits" | "full")
    {
        return;
    }
    let Some(dir) = get_active_session_dir(session_id).filter(|dir| dir.is_dir()) else {
        return;
    };
    let path = dir.join(ACCESS_FILE);
    if std::fs::read_to_string(&path).is_ok_and(|text| text.trim() == access) {
        return;
    }
    if let Err(error) = std::fs::write(&path, access) {
        crate::dbg_log!("failed to record access for session {session_id}: {error}");
    }
}

pub(crate) fn load_session_access(session_id: &str) -> Option<String> {
    if !rustcode_session::valid_session_id(session_id) {
        return None;
    }
    let text =
        std::fs::read_to_string(get_active_session_dir(session_id)?.join(ACCESS_FILE)).ok()?;
    let access = text.trim();
    matches!(access, "ask" | "edits" | "full").then(|| access.to_owned())
}

/// Record a session's model profile and reasoning effort. Sessions without a
/// valid ID are skipped.
pub fn save_session_model(session_id: &str, model: rustcode_session::SessionModel) {
    if !rustcode_session::valid_session_id(session_id) {
        return;
    }
    if let Some(session_store) = store()
        && let Err(error) = session_store.save_session_model(session_id, model)
    {
        crate::dbg_log!("failed to record the model for session {session_id}: {error}");
    }
}

/// Record a session's last compaction. Sessions without a valid ID are
/// skipped.
pub fn save_session_compaction(session_id: &str, compaction: rustcode_session::SessionCompaction) {
    if !rustcode_session::valid_session_id(session_id) {
        return;
    }
    if let Some(session_store) = store()
        && let Err(error) = session_store.save_session_compaction(session_id, compaction)
    {
        crate::dbg_log!("failed to record the compaction for session {session_id}: {error}");
    }
}

pub fn load_session_compaction(session_id: &str) -> Option<rustcode_session::SessionCompaction> {
    store()?.load_session_compaction(session_id)
}

/// Record the thread an agent started this one from. Sessions without a valid
/// ID are skipped, as every other session-metadata write does.
pub fn save_session_parent(session_id: &str, parent: &rustcode_session::SessionParent) {
    if !rustcode_session::valid_session_id(session_id) {
        return;
    }
    if let Some(session_store) = store()
        && let Err(error) = session_store.save_session_parent(session_id, parent.clone())
    {
        crate::dbg_log!("failed to record the parent of session {session_id}: {error}");
    }
}

/// Record that a run of the scheduled job `job` started this thread, so the
/// thread list leaves it to the job's own view.
pub fn save_session_scheduled_job(session_id: &str, job: &str) {
    let job = job.trim();
    if !rustcode_session::valid_session_id(session_id) || job.is_empty() {
        return;
    }
    if let Some(session_store) = store()
        && let Err(error) = session_store.save_session_scheduled_job(session_id, job)
    {
        crate::dbg_log!("failed to record the scheduled job of session {session_id}: {error}");
    }
}

/// The scheduled job `_meta.rustcode.scheduledJob` names on `session/new`.
pub(crate) fn requested_scheduled_job(
    meta: Option<&serde_json::Map<String, serde_json::Value>>,
) -> Option<String> {
    meta?
        .get("rustcode")?
        .get("scheduledJob")?
        .as_str()
        .map(str::trim)
        .filter(|job| !job.is_empty())
        .map(str::to_owned)
}

pub fn load_session_parent(session_id: &str) -> Option<rustcode_session::SessionParent> {
    store()?.load_session_parent(session_id)
}

/// The scheduled job whose run started this thread, if one did.
pub fn load_session_scheduled_job(session_id: &str) -> Option<String> {
    store()?.load_session_metadata(session_id)?.scheduled_job
}

/// Record the repository a thread's folder belongs to (`None` forgets it), so
/// `session/list` can report it without running git per thread (#3162).
pub fn save_session_repo(session_id: &str, repo: Option<&Path>) {
    if !rustcode_session::valid_session_id(session_id) {
        return;
    }
    if let Some(session_store) = store()
        && let Err(error) = session_store.save_session_repo(session_id, repo.map(Path::to_path_buf))
    {
        crate::dbg_log!("failed to record the repository for session {session_id}: {error}");
    }
}

pub fn load_session_repo(session_id: &str) -> Option<PathBuf> {
    store()?.load_session_repo(session_id)
}

pub fn load_session_model(session_id: &str) -> Option<rustcode_session::SessionModel> {
    store()?.load_session_model(session_id)
}

pub fn load_session_yolo(session_id: &str) -> Option<bool> {
    store()?.load_session_yolo(session_id)
}

pub fn load_session_metadata(session_id: &str) -> Option<rustcode_session::SessionMetadata> {
    store()?.load_session_metadata(session_id)
}

pub fn save_session_workspace(
    session_id: &str,
    workspace: &SessionWorkspace,
) -> std::io::Result<()> {
    store()
        .ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::NotFound, "session store unavailable")
        })?
        .save_session_workspace(session_id, workspace)
}

pub fn list_sessions() -> Vec<SessionMeta> {
    store().map_or_else(Vec::new, |session_store| session_store.list_sessions())
}

/// Every transcript file in the store, in a stable order, without reading them
/// (`SessionStore::session_history_paths`).
pub fn session_history_paths() -> Vec<PathBuf> {
    store().map_or_else(Vec::new, |session_store| {
        session_store.session_history_paths()
    })
}

pub fn archive_live_history() {}

pub fn live_session_meta() -> Option<SessionMeta> {
    let (_, _, config) = load_config();
    let session_id = config.last_active_session_id?;
    let path = store()?.session_dir(&session_id).join(HISTORY_FILE);
    path.exists().then(|| load_session_meta(&path)).flatten()
}

pub fn load_session_file(path: &Path) -> Vec<ChatMessage> {
    store().map_or_else(Vec::new, |session_store| {
        session_store.load_session_file(path)
    })
}

pub fn delete_session_file(path: &Path) {
    // The thread's checkpoint refs go with it (`docs/orchestrator.md`).
    if let Some(session_id) = session_id_from_path(path)
        && let Some(cwd) = crate::checkpoints::thread_cwd(&session_id)
    {
        crate::checkpoints::delete_session(&cwd, &session_id);
    }
    SessionStore::delete_session_file(path);
}

/// Remove a thread's directory (and any checkpoint refs) inside the session store.
pub fn delete_session_by_id(session_id: &str) -> bool {
    if !rustcode_session::valid_session_id(session_id) {
        return false;
    }
    if let Some(cwd) = crate::checkpoints::thread_cwd(session_id) {
        crate::checkpoints::delete_session(&cwd, session_id);
    }
    crate::computer_use::unregister(session_id);
    store().is_some_and(|session_store| session_store.delete_session_by_id(session_id))
}

/// Record the machines this thread previously ran on so moving it back
/// restores its folder, harness login, and untouched native session.
pub fn save_session_machine_origins(
    session_id: &str,
    origins: std::collections::BTreeMap<String, MachineOrigin>,
) {
    if !rustcode_session::valid_session_id(session_id) {
        return;
    }
    if let Some(session_store) = store()
        && let Err(error) = session_store.save_session_machine_origins(session_id, origins)
    {
        crate::dbg_log!("failed to record machine origins for session {session_id}: {error}");
    }
}

pub fn load_session_machine_origins(
    session_id: &str,
) -> std::collections::BTreeMap<String, MachineOrigin> {
    store()
        .map(|session_store| session_store.load_session_machine_origins(session_id))
        .unwrap_or_default()
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct MonthlyUsage {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
    pub calls: u64,
}

pub fn track_usage(prompt_tokens: u64, completion_tokens: u64) {
    let dir = match get_config_dir() {
        Some(d) => d,
        None => return,
    };
    let path = dir.join("usage_stats.json");
    let mut stats: std::collections::BTreeMap<String, MonthlyUsage> = if path.exists() {
        if let Ok(content) = fs::read_to_string(&path) {
            serde_json::from_str(&content).unwrap_or_default()
        } else {
            std::collections::BTreeMap::new()
        }
    } else {
        std::collections::BTreeMap::new()
    };

    let month_str = chrono::Local::now().format("%Y-%m").to_string();
    let entry = stats.entry(month_str).or_default();
    entry.prompt_tokens += prompt_tokens;
    entry.completion_tokens += completion_tokens;
    entry.total_tokens += prompt_tokens + completion_tokens;
    entry.calls += 1;

    if let Ok(json_str) = serde_json::to_string_pretty(&stats) {
        let _ = fs::write(&path, json_str);
    }
}

pub fn get_usage_history() -> std::collections::BTreeMap<String, MonthlyUsage> {
    let dir = match get_config_dir() {
        Some(d) => d,
        None => return std::collections::BTreeMap::new(),
    };
    let path = dir.join("usage_stats.json");
    if path.exists()
        && let Ok(content) = fs::read_to_string(&path)
    {
        return serde_json::from_str(&content).unwrap_or_default();
    }
    std::collections::BTreeMap::new()
}

pub const DEFAULT_SYNC_GITIGNORE: &str = r#"debug.log
debug.log.*
*.log
*.bak
symbols.db
tool_output/
attachments/
backups/
threads/
sessions/
usage_stats.json
# Legacy configuration files are read-only migration inputs, not sync state.
models.json
config.json
threads/*/sandbox/
threads/*/artifacts/
threads/*/subagents/
threads/*/image_cache.json
sessions/*/sandbox/
sessions/*/artifacts/
sessions/*/subagents/
sessions/*/image_cache.json
.DS_Store
*.tmp
"#;

pub fn ensure_sync_gitignore(dir: &Path) -> Result<(), String> {
    let gitignore_path = dir.join(".gitignore");
    if !gitignore_path.exists() {
        return fs::write(&gitignore_path, DEFAULT_SYNC_GITIGNORE)
            .map_err(|e| format!("Failed to write .gitignore: {e}"));
    }

    let current = fs::read_to_string(&gitignore_path).unwrap_or_default();
    let mut missing = Vec::new();
    for line in DEFAULT_SYNC_GITIGNORE.lines() {
        let trimmed = line.trim();
        if !trimmed.is_empty() && !current.lines().any(|l| l.trim() == trimmed) {
            missing.push(trimmed);
        }
    }

    if !missing.is_empty() {
        let mut updated = current;
        if !updated.ends_with('\n') && !updated.is_empty() {
            updated.push('\n');
        }
        for item in missing {
            updated.push_str(item);
            updated.push('\n');
        }
        fs::write(&gitignore_path, updated)
            .map_err(|e| format!("Failed to update .gitignore: {e}"))?;
    }
    Ok(())
}

pub fn get_sync_branch(dir: &Path) -> String {
    let output = crate::platform::command("git")
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .current_dir(dir)
        .output();
    if let Ok(out) = output
        && out.status.success()
    {
        let branch = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !branch.is_empty() && branch != "HEAD" {
            return branch;
        }
    }
    "main".to_string()
}

fn sync_path_is_allowed(path: &str) -> bool {
    matches!(path, ".gitignore" | "config.toml")
        || path.starts_with("skills/")
        || path.starts_with("themes/")
        || path.starts_with("commands/")
}

/// Remove already tracked runtime files from the sync index without deleting
/// their local copies. This makes the allowlist safe for repositories that
/// were initialized before the narrower sync scope existed.
pub(crate) fn untrack_non_sync_files(dir: &Path) -> Result<usize, String> {
    let listed = crate::platform::command("git")
        .args(["ls-files", "-z"])
        .current_dir(dir)
        .output()
        .map_err(|e| format!("Failed to inspect sync index: {e}"))?;
    if !listed.status.success() {
        return Err("Failed to inspect sync index".to_string());
    }

    let mut unwanted = Vec::new();
    for path in listed
        .stdout
        .split(|byte| *byte == 0)
        .filter(|path| !path.is_empty())
    {
        let path_text = String::from_utf8_lossy(path);
        if !sync_path_is_allowed(&path_text) {
            unwanted.extend_from_slice(path);
            unwanted.push(0);
        }
    }

    if unwanted.is_empty() {
        return Ok(0);
    }

    let mut child = crate::platform::command("git")
        .args(["update-index", "--force-remove", "-z", "--stdin"])
        .current_dir(dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to clean sync index: {e}"))?;
    child
        .stdin
        .take()
        .ok_or_else(|| "Failed to open sync index input".to_string())?
        .write_all(&unwanted)
        .map_err(|e| format!("Failed to clean sync index: {e}"))?;
    let result = child
        .wait_with_output()
        .map_err(|e| format!("Failed to finish sync index cleanup: {e}"))?;
    if !result.status.success() {
        let error = String::from_utf8_lossy(&result.stderr);
        return Err(format!("Failed to clean sync index: {}", error.trim()));
    }

    Ok(unwanted.iter().filter(|byte| **byte == 0).count())
}

fn stage_sync_files(dir: &Path) -> Result<(), String> {
    let mut args = vec!["add", "-A", "--"];
    for path in [".gitignore", "config.toml", "skills", "themes", "commands"] {
        if dir.join(path).exists() {
            args.push(path);
        }
    }

    if args.len() == 2 {
        return Ok(());
    }

    let status = crate::platform::command("git")
        .args(args)
        .current_dir(dir)
        .status()
        .map_err(|e| format!("Failed to stage sync files: {e}"))?;
    if !status.success() {
        return Err("git add failed".to_string());
    }
    Ok(())
}

pub fn init_sync_repo(remote_url: &str) -> Result<(), String> {
    let dir = get_config_dir().ok_or("Failed to get config directory")?;
    if !dir.exists() {
        fs::create_dir_all(&dir).map_err(|e| format!("Failed to create config dir: {e}"))?;
    }

    ensure_sync_gitignore(&dir)?;

    let git_dir = dir.join(".git");
    if !git_dir.exists() {
        let init_status = crate::platform::command("git")
            .args(["init"])
            .current_dir(&dir)
            .status()
            .map_err(|e| format!("Failed to run git init: {e}"))?;
        if !init_status.success() {
            return Err("git init failed".to_string());
        }
    }

    // Set remote origin
    let _ = crate::platform::command("git")
        .args(["remote", "remove", "origin"])
        .current_dir(&dir)
        .status();

    let remote_status = crate::platform::command("git")
        .args(["remote", "add", "origin", remote_url])
        .current_dir(&dir)
        .status()
        .map_err(|e| format!("Failed to add git remote: {e}"))?;

    if !remote_status.success() {
        return Err("git remote add origin failed".to_string());
    }

    Ok(())
}

pub fn sync_config_pull() -> Result<(), String> {
    let dir = get_config_dir().ok_or("Failed to get config directory")?;
    let git_dir = dir.join(".git");
    if !git_dir.exists() {
        return Err(
            "Sync repo not initialized. Please run: rc config sync init <remote-git-url>"
                .to_string(),
        );
    }

    ensure_sync_gitignore(&dir)?;
    let branch = get_sync_branch(&dir);

    // A config directory can have a .git directory and a remote configured
    // without having a local commit yet (for example after `sync init`). Git
    // refuses to pull in that state when remote files would overwrite the
    // existing untracked config. Record the local snapshot first so the
    // normal rebase pull can merge it with the remote history.
    let has_head = crate::platform::command("git")
        .args(["rev-parse", "--verify", "HEAD"])
        .current_dir(&dir)
        .output()
        .map(|out| out.status.success())
        .unwrap_or(false);
    if !has_head {
        untrack_non_sync_files(&dir)?;
        stage_sync_files(&dir)?;

        let commit_out = crate::platform::command("git")
            .args([
                "-c",
                "user.name=rustcode",
                "-c",
                "user.email=rustcode@localhost",
                "commit",
                "-m",
                "Initialize local config snapshot",
            ])
            .current_dir(&dir)
            .output()
            .map_err(|e| format!("Failed to create initial config snapshot: {e}"))?;
        if !commit_out.status.success() {
            let err = String::from_utf8_lossy(&commit_out.stderr);
            return Err(format!(
                "Failed to create initial config snapshot: {}",
                err.trim()
            ));
        }
    }

    let pull_out = crate::platform::command("git")
        .args(["pull", "--rebase", "--autostash", "origin", &branch])
        .current_dir(&dir)
        .output()
        .map_err(|e| format!("Failed to pull updates: {e}"))?;

    if pull_out.status.success() {
        let msg = String::from_utf8_lossy(&pull_out.stdout);
        if !msg.contains("Already up to date") && !msg.contains("Current branch") {
            println!("Pull result: {}", msg.trim());
        }
        Ok(())
    } else {
        // Abort rebase if in progress to keep the repo clean and usable
        let _ = crate::platform::command("git")
            .args(["rebase", "--abort"])
            .current_dir(&dir)
            .status();

        let err = String::from_utf8_lossy(&pull_out.stderr);
        let out = String::from_utf8_lossy(&pull_out.stdout);
        let combined = if !err.trim().is_empty() {
            err.trim()
        } else {
            out.trim()
        };
        Err(format!("Pull failed (rebase aborted): {combined}"))
    }
}

pub fn sync_config_push() -> Result<(), String> {
    let dir = get_config_dir().ok_or("Failed to get config directory")?;
    let git_dir = dir.join(".git");
    if !git_dir.exists() {
        return Err(
            "Sync repo not initialized. Please run: rc config sync init <remote-git-url>"
                .to_string(),
        );
    }

    ensure_sync_gitignore(&dir)?;
    let branch = get_sync_branch(&dir);

    let host = std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("HOST"))
        .unwrap_or_else(|_| {
            crate::platform::command("hostname")
                .output()
                .ok()
                .and_then(|o| String::from_utf8(o.stdout).ok())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "device".to_string())
        });

    // 1. Keep runtime state local and stage only the sync allowlist.
    let removed = untrack_non_sync_files(&dir)?;
    if removed > 0 {
        println!(
            "Removed {removed} local-only file(s) from the sync index; local copies were preserved."
        );
    }
    stage_sync_files(&dir)?;

    // 2. Commit changes if any
    let commit_msg = format!(
        "sync: {} ({})",
        chrono::Local::now().format("%Y-%m-%d %H:%M:%S"),
        host
    );
    let commit_status = crate::platform::command("git")
        .args(["commit", "-m", &commit_msg])
        .current_dir(&dir)
        .status();

    let mut committed = false;
    if let Ok(st) = commit_status {
        if st.success() {
            println!("Committed local changes: {}", commit_msg);
            committed = true;
        } else {
            println!("No new local changes to commit.");
        }
    }

    // 3. Push to remote
    if committed {
        let push_out = crate::platform::command("git")
            .args(["push", "-u", "origin", &branch])
            .current_dir(&dir)
            .output()
            .map_err(|e| format!("Failed to push to remote: {e}"))?;

        if push_out.status.success() {
            println!("Successfully pushed config to remote origin/{branch}! 🚀");
            Ok(())
        } else {
            let err = String::from_utf8_lossy(&push_out.stderr);
            Err(format!("Push failed: {}", err.trim()))
        }
    } else {
        Ok(()) // Nothing to push if nothing was committed
    }
}
