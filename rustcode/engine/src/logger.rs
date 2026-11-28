use serde_json::Value;
use std::path::Path;
use std::sync::{
    LazyLock, Mutex, OnceLock,
    atomic::{AtomicU64, Ordering},
};
use std::time::{SystemTime, UNIX_EPOCH};
use std::{
    fs::OpenOptions,
    io::{Read, Seek, SeekFrom, Write},
    path::PathBuf,
};

/// Keep each active debug log bounded. The current and previous files are
/// retained (`debug.log` and `debug.log.1`).
const MAX_DEBUG_LOG_BYTES: u64 = 50 * 1024 * 1024;
/// Plain-text per-session debug logs of inactive threads are gzipped, oldest
/// first, once they total more than this. Compressing keeps the evidence; a
/// log is never deleted to make room.
const MAX_SESSION_LOGS_BYTES: u64 = 240 * 1024 * 1024;
/// Recheck the aggregate budget after each 16 MiB written in this process.
const SESSION_LOG_COMPRESS_INTERVAL_BYTES: u64 = 16 * 1024 * 1024;
const OVERSIZED_LINE_MARKER: &str = "[logger] dropped oversized line";
const DEBUG_LOG_LOCK_NAME: &str = "debug.log.lock";
const ACTIVE_LOG_MARKERS_DIR: &str = ".active-log-locks";
/// Keep cleanup bounded so one prune pass cannot monopolize the logger lock.
const MAX_STALE_ACTIVE_MARKERS_PER_PRUNE: usize = 32;
const ROTATION_STAGE_NAME: &str = "debug.log.rotate.tmp";
const ROTATION_BACKUP_NAME: &str = "debug.log.1.rotate.bak";

pub(crate) fn set_active_session_id(session_id: Option<&str>) {
    let next = session_id.map(str::to_owned).filter(|id| !id.is_empty());
    let _guard = log_write_lock()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let changed = active_session_id() != next;
    if let Some(config_dir) = crate::config::get_config_dir()
        && let Some(_file_lock) = acquire_log_file_lock(&config_dir)
    {
        let marker_registered = update_active_session_marker(&config_dir, next.as_deref());
        set_active_session_id_memory(next.clone());
        if changed && (next.is_none() || marker_registered) {
            compress_session_logs(&config_dir, next.as_deref(), MAX_SESSION_LOGS_BYTES);
        }
        return;
    }

    set_active_session_id_memory(next);
    if active_session_id().is_none() {
        *active_session_marker_lock()
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = None;
    }
}

tokio::task_local! {
    /// The session whose turn the current task is running. One engine process
    /// can run turns for several ACP sessions at once, so the process-wide
    /// active session is only a fallback for lines logged outside a turn.
    static SCOPED_SESSION_ID: String;
}

/// Run `future` with its unscoped log lines and operational events attributed
/// to `session_id`, whichever session last became the process's active one.
pub(crate) async fn scope_session<F: std::future::Future>(
    session_id: String,
    future: F,
) -> F::Output {
    SCOPED_SESSION_ID.scope(session_id, future).await
}

/// [`scope_session`] for synchronous work, such as a tool on a blocking thread.
pub(crate) fn sync_scope_session<R>(session_id: String, work: impl FnOnce() -> R) -> R {
    SCOPED_SESSION_ID.sync_scope(session_id, work)
}

/// The session a log line belongs to: the running turn's, else the process's.
fn log_session_id() -> Option<String> {
    SCOPED_SESSION_ID
        .try_with(Clone::clone)
        .ok()
        .filter(|id| !id.is_empty())
        .or_else(active_session_id)
}

fn active_session_id() -> Option<String> {
    active_session_lock()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone()
}

fn active_session_lock() -> &'static Mutex<Option<String>> {
    static ACTIVE: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(None))
}

fn set_active_session_id_memory(session_id: Option<String>) {
    *active_session_lock()
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = session_id;
}

struct ActiveSessionMarker {
    config_dir: PathBuf,
    path: PathBuf,
    session_id: String,
    file: std::fs::File,
}

fn active_session_marker_lock() -> &'static Mutex<Option<ActiveSessionMarker>> {
    static MARKER: OnceLock<Mutex<Option<ActiveSessionMarker>>> = OnceLock::new();
    MARKER.get_or_init(|| Mutex::new(None))
}

fn active_log_markers_dir(config_dir: &Path) -> PathBuf {
    rustcode_session::threads_dir(config_dir).join(ACTIVE_LOG_MARKERS_DIR)
}

fn active_log_marker_path(config_dir: &Path, process_id: u32) -> PathBuf {
    active_log_markers_dir(config_dir).join(format!("{process_id}.lock"))
}

fn update_active_session_marker(config_dir: &Path, session_id: Option<&str>) -> bool {
    let marker_path = active_log_marker_path(config_dir, std::process::id());
    let mut active_marker = active_session_marker_lock()
        .lock()
        .unwrap_or_else(|error| error.into_inner());

    if let Some(session_id) = session_id {
        let sessions_dir = rustcode_session::threads_dir(config_dir);
        if std::fs::create_dir_all(&sessions_dir).is_err() || !is_real_directory(&sessions_dir) {
            return false;
        }
        let markers_dir = active_log_markers_dir(config_dir);
        if std::fs::create_dir_all(&markers_dir).is_err() || !is_real_directory(&markers_dir) {
            return false;
        }
        if let Some(marker) = active_marker.as_mut()
            && marker.config_dir == config_dir
            && marker.path == marker_path
            && is_real_file(&marker.path)
        {
            if marker.session_id == session_id {
                return true;
            }
            if write_active_session_marker(&mut marker.file, session_id).is_err() {
                return false;
            }
            marker.session_id = session_id.to_owned();
            return true;
        }

        let Some(file) = acquire_active_session_marker(config_dir, std::process::id(), session_id)
        else {
            return false;
        };
        *active_marker = Some(ActiveSessionMarker {
            config_dir: config_dir.to_path_buf(),
            path: marker_path,
            session_id: session_id.to_owned(),
            file,
        });
        true
    } else {
        if let Some(marker) = active_marker.as_mut()
            && marker.config_dir == config_dir
        {
            if write_active_session_marker(&mut marker.file, "").is_err() {
                return false;
            }
        }
        *active_marker = None;
        true
    }
}

fn acquire_active_session_marker(
    config_dir: &Path,
    process_id: u32,
    session_id: &str,
) -> Option<std::fs::File> {
    let markers_dir = active_log_markers_dir(config_dir);
    if std::fs::create_dir_all(&markers_dir).is_err()
        || !is_real_directory(&rustcode_session::threads_dir(config_dir))
        || !is_real_directory(&markers_dir)
    {
        return None;
    }
    let mut file = open_active_marker_file(&active_log_marker_path(config_dir, process_id)).ok()?;
    // Shared locks let independent RustCode processes protect the same
    // session concurrently. The exclusive fallback still gives this process
    // a visible lock on filesystems that do not support shared locks.
    if file.try_lock_shared().is_err() && file.try_lock().is_err() {
        return None;
    }
    write_active_session_marker(&mut file, session_id).ok()?;
    Some(file)
}

fn open_active_marker_file(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = OpenOptions::new();
    options.create(true).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let file = options.open(path)?;
    if !std::fs::symlink_metadata(path)?.file_type().is_file() {
        return Err(std::io::Error::other(
            "active session marker is not a regular file",
        ));
    }
    Ok(file)
}

fn is_real_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|metadata| metadata.file_type().is_file())
}

fn write_active_session_marker(file: &mut std::fs::File, session_id: &str) -> std::io::Result<()> {
    file.set_len(0)?;
    file.seek(SeekFrom::Start(0))?;
    file.write_all(encode_session_id(session_id).as_bytes())?;
    file.flush()
}

fn encode_session_id(session_id: &str) -> String {
    let mut encoded = String::with_capacity(session_id.len().saturating_mul(2));
    for byte in session_id.as_bytes() {
        use std::fmt::Write as _;
        let _ = write!(encoded, "{byte:02x}");
    }
    encoded
}

fn decode_session_id(encoded: &str) -> Option<String> {
    if encoded.is_empty() || encoded.len() % 2 != 0 {
        return None;
    }
    let bytes = encoded
        .as_bytes()
        .chunks_exact(2)
        .map(|chunk| {
            let pair = std::str::from_utf8(chunk).ok()?;
            u8::from_str_radix(pair, 16).ok()
        })
        .collect::<Option<Vec<_>>>()?;
    String::from_utf8(bytes).ok()
}

/// Rotate `debug.log` out of the way if it has grown past the size cap.
/// Also called before writes so a long-lived process cannot grow the global
/// or session log beyond the cap by accumulating lines between restarts.
pub fn rotate_if_oversized() {
    let _guard = log_write_lock()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if let Some(config_dir) = crate::config::get_config_dir() {
        let Some(_file_lock) = acquire_log_file_lock(&config_dir) else {
            return;
        };
        let active_session_id = active_session_id();
        let marker_registered =
            update_active_session_marker(&config_dir, active_session_id.as_deref());
        rotate_log_dir_if_oversized(&config_dir, MAX_DEBUG_LOG_BYTES);
        if let Some(session_id) = active_session_id.as_deref() {
            let session_dir =
                rustcode_session::SessionStore::new(&config_dir).session_dir(session_id);
            rotate_log_dir_if_oversized(&session_dir.join("logs"), MAX_DEBUG_LOG_BYTES);
        }
        if active_session_id.is_none() || marker_registered {
            compress_session_logs(
                &config_dir,
                active_session_id.as_deref(),
                MAX_SESSION_LOGS_BYTES,
            );
        }
    }
}

fn log_write_lock() -> &'static Mutex<()> {
    // The persistent sibling lock file serializes processes; this mutex also
    // serializes threads before they contend for that OS-level lock.
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn acquire_log_file_lock(config_dir: &Path) -> Option<std::fs::File> {
    use std::fs::OpenOptions;

    std::fs::create_dir_all(config_dir).ok()?;
    let lock = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(config_dir.join(DEBUG_LOG_LOCK_NAME))
        .ok()?;
    lock.lock().ok()?;
    Some(lock)
}

fn try_acquire_log_file_lock(config_dir: &Path) -> Option<std::fs::File> {
    use std::fs::OpenOptions;

    std::fs::create_dir_all(config_dir).ok()?;
    let lock = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(config_dir.join(DEBUG_LOG_LOCK_NAME))
        .ok()?;
    lock.try_lock().ok()?;
    Some(lock)
}

fn rotate_log_dir_if_oversized(log_dir: &std::path::Path, limit_bytes: u64) {
    let log_path = log_dir.join("debug.log");
    let rotated_path = log_dir.join("debug.log.1");
    if recover_rotation(log_dir).is_err() {
        return;
    }
    let _ = bound_log_file(&rotated_path, limit_bytes);
    let Ok(meta) = std::fs::metadata(&log_path) else {
        return;
    };
    if meta.len() > limit_bytes {
        // The rotation replaces `debug.log.1`; keep what it held, compressed.
        if rotated_path.exists() {
            let _ = gzip_log_file_keeping_original(&rotated_path);
        }
        let _ = replace_rotated_log(&log_path, &rotated_path, limit_bytes);
    }
}

fn bound_log_file(path: &Path, limit_bytes: u64) -> std::io::Result<()> {
    use std::io::{Read, Seek, SeekFrom, Write};

    let Ok(metadata) = std::fs::metadata(path) else {
        return Ok(());
    };
    if metadata.len() <= limit_bytes {
        return Ok(());
    }

    let marker = format!("[logger] earlier log bytes discarded to fit {limit_bytes}-byte cap\n");
    let marker_bytes = marker
        .len()
        .min(usize::try_from(limit_bytes).unwrap_or(usize::MAX));
    let tail_bytes = limit_bytes.saturating_sub(marker_bytes as u64);
    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)?;
    let mut tail_bytes_buffer = Vec::with_capacity(tail_bytes as usize);
    if tail_bytes > 0 {
        file.seek(SeekFrom::End(-(tail_bytes as i64)))?;
        file.read_to_end(&mut tail_bytes_buffer)?;
        if let Some(line_end) = tail_bytes_buffer.iter().position(|byte| *byte == b'\n')
            && line_end + 1 < tail_bytes_buffer.len()
        {
            tail_bytes_buffer.drain(..=line_end);
        }
    }
    let tail = valid_utf8_tail(&tail_bytes_buffer, tail_bytes as usize);

    file.set_len(0)?;
    file.seek(SeekFrom::Start(0))?;
    file.write_all(&marker.as_bytes()[..marker_bytes])?;
    file.write_all(tail.as_bytes())?;
    file.flush()
}

fn valid_utf8_tail(bytes: &[u8], max_bytes: usize) -> String {
    let decoded = String::from_utf8_lossy(bytes);
    let mut start = decoded.len().saturating_sub(max_bytes);
    while !decoded.is_char_boundary(start) {
        start += 1;
    }
    decoded[start..].to_owned()
}

fn replace_rotated_log(
    log_path: &Path,
    rotated_path: &Path,
    limit_bytes: u64,
) -> std::io::Result<()> {
    let Some(log_dir) = log_path.parent() else {
        return Err(std::io::Error::other("debug log has no parent directory"));
    };
    recover_rotation(log_dir)?;
    replace_rotated_log_with(
        log_path,
        rotated_path,
        &log_dir.join(ROTATION_STAGE_NAME),
        &log_dir.join(ROTATION_BACKUP_NAME),
        limit_bytes,
        |from, to| std::fs::copy(from, to),
        |from, to| std::fs::rename(from, to),
        |path| std::fs::remove_file(path),
    )
}

fn recover_rotation(log_dir: &Path) -> std::io::Result<()> {
    recover_rotation_with(
        log_dir,
        |from, to| std::fs::rename(from, to),
        |path| std::fs::remove_file(path),
    )
}

fn recover_rotation_with<R, D>(
    log_dir: &Path,
    rename_file: R,
    remove_file: D,
) -> std::io::Result<()>
where
    R: Fn(&Path, &Path) -> std::io::Result<()>,
    D: Fn(&Path) -> std::io::Result<()>,
{
    let rotated_path = log_dir.join("debug.log.1");
    let log_path = log_dir.join("debug.log");
    let staged_path = log_dir.join(ROTATION_STAGE_NAME);
    let backup_path = log_dir.join(ROTATION_BACKUP_NAME);
    if backup_path.exists() {
        if !backup_path.is_file() {
            return Err(std::io::Error::other(
                "debug log rotation backup is not a regular file",
            ));
        }
        if rotated_path.exists() {
            if log_path.exists() {
                // The new archive is installed, but the source may still be
                // present if rotation was interrupted. Complete that step
                // before discarding the previous archive.
                remove_file_if_exists_with(&log_path, &remove_file)?;
            }
            remove_file_if_exists_with(&backup_path, &remove_file)?;
        } else {
            rename_file(&backup_path, &rotated_path)?;
        }
    }
    let _ = remove_file_if_exists_with(&staged_path, &remove_file);
    Ok(())
}

fn remove_file_if_exists_with<D>(path: &Path, remove_file: &D) -> std::io::Result<()>
where
    D: Fn(&Path) -> std::io::Result<()>,
{
    match remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn replace_rotated_log_with<C, R, D>(
    log_path: &Path,
    rotated_path: &Path,
    staged_path: &Path,
    backup_path: &Path,
    limit_bytes: u64,
    copy_file: C,
    rename_file: R,
    remove_file: D,
) -> std::io::Result<()>
where
    C: Fn(&Path, &Path) -> std::io::Result<u64>,
    R: Fn(&Path, &Path) -> std::io::Result<()>,
    D: Fn(&Path) -> std::io::Result<()>,
{
    remove_file_if_exists_with(staged_path, &remove_file)?;
    if let Err(error) = copy_file(log_path, staged_path) {
        let _ = remove_file(staged_path);
        return Err(error);
    }
    if let Err(error) = bound_log_file(staged_path, limit_bytes) {
        let _ = remove_file(staged_path);
        return Err(error);
    }

    let had_archive = rotated_path.exists();
    if had_archive {
        remove_file_if_exists_with(backup_path, &remove_file)?;
        // Both renames target absent paths, which works on Windows where
        // std::fs::rename cannot replace an existing destination.
        rename_file(rotated_path, backup_path)?;
    }
    if let Err(error) = rename_file(staged_path, rotated_path) {
        if had_archive {
            let _ = rename_file(backup_path, rotated_path);
        }
        let _ = remove_file(staged_path);
        return Err(error);
    }

    if let Err(error) = remove_file(log_path) {
        // Keep the active segment unchanged and retain the old archive backup.
        return Err(error);
    }
    if had_archive {
        let _ = remove_file(backup_path);
    }
    Ok(())
}

#[doc(hidden)]
pub fn append_line(line: &str) {
    append_line_with_session(line, None);
}

fn append_line_with_session(line: &str, session_id: Option<&str>) {
    if let Some(log_dir) = crate::config::get_config_dir() {
        let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
        let session_id = session_id.map(str::to_owned).or_else(log_session_id);
        if let Some(header) = session_start_header(session_id.as_deref()) {
            append_line_to_logs(
                &log_dir,
                session_id.as_deref(),
                &format!("[{now}] {header}"),
            );
        }
        let formatted = format!("[{now}] {line}");
        append_line_to_logs(&log_dir, session_id.as_deref(), &formatted);
        append_server_log(&log_dir, &formatted);
    }
}

/// Keep the server's log bounded: the current and previous files
/// (`server.log` and `server.log.1`) are kept.
const MAX_SERVER_LOG_BYTES: u64 = 20 * 1024 * 1024;

static SERVER_LOG: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Where the RustCode server's log is: `<config dir>/logs/server.log`.
pub fn server_log_path() -> Option<PathBuf> {
    crate::config::get_config_dir().map(|dir| dir.join("logs").join("server.log"))
}

/// From now on every line this process logs is also written to the server's
/// log, which `rc server logs` reads. Called by the server only: a
/// service manager's own capture of standard output (a crash's trace) goes to
/// the same file, but cannot be rotated from here.
pub fn mirror_to_server_log() {
    SERVER_LOG.store(true, Ordering::Release);
}

fn append_server_log(config_dir: &Path, line: &str) {
    if !SERVER_LOG.load(Ordering::Acquire) {
        return;
    }
    append_server_log_bounded(
        &config_dir.join("logs").join("server.log"),
        line,
        MAX_SERVER_LOG_BYTES,
    );
}

fn append_server_log_bounded(path: &Path, line: &str, limit_bytes: u64) {
    let _guard = log_write_lock()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    append_server_log_locked(path, line, limit_bytes);
}

/// [`append_server_log_bounded`] for a caller that already holds
/// [`log_write_lock`] (the panic hook, which must never wait for it).
fn append_server_log_locked(path: &Path, line: &str, limit_bytes: u64) {
    let line = capped_log_line(line, limit_bytes);
    let append_bytes = line.len().saturating_add(1) as u64;
    let current_bytes = std::fs::metadata(path).map_or(0, |metadata| metadata.len());
    if current_bytes.saturating_add(append_bytes) > limit_bytes && current_bytes > 0 {
        let mut rotated = path.as_os_str().to_owned();
        rotated.push(".1");
        let rotated = PathBuf::from(rotated);
        // Renaming over a file fails on Windows.
        let _ = std::fs::remove_file(&rotated);
        let _ = std::fs::rename(path, &rotated);
    }
    use std::io::Write;
    if let Ok(mut file) = open_private_log(path) {
        let _ = writeln!(file, "{line}");
    }
}

/// Open the server's log for appending, readable by this user only: it holds
/// prompts and tool output. A new file is created `0600`, and an older one
/// (from before this, or made by a service manager under its own umask) is
/// narrowed to `0600`. The directory is created if needed.
pub(crate) fn open_private_log(path: &Path) -> std::io::Result<std::fs::File> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    crate::daemon::private_files::open_private(
        path,
        std::fs::OpenOptions::new().create(true).append(true),
    )
}

/// The line that opens this process's writes to a session's log, naming the
/// engine version so a log can be tied to a release (#2504). It is returned
/// once per session and process, and once for the unscoped log.
fn session_start_header(session_id: Option<&str>) -> Option<String> {
    static STARTED: LazyLock<Mutex<std::collections::HashSet<String>>> =
        LazyLock::new(Default::default);
    let key = session_id.unwrap_or_default().to_owned();
    if !STARTED
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .insert(key)
    {
        return None;
    }
    let mut fields = serde_json::json!({ "engine_version": env!("CARGO_PKG_VERSION") });
    if let Some(session_id) = session_id {
        fields["session_id"] = Value::String(session_id.to_owned());
    }
    let payload = serde_json::json!({"event": "log.session_start", "fields": fields});
    Some(format!("[op] {payload}"))
}

/// Write every line to the bounded config-level log, and duplicate it under
/// its owning session when the logger has an explicit or active session id.
fn append_line_to_logs(config_dir: &Path, session_id: Option<&str>, line: &str) {
    append_line_to_logs_with_limit(config_dir, session_id, line, MAX_DEBUG_LOG_BYTES);
}

fn append_line_to_logs_with_limit(
    config_dir: &Path,
    session_id: Option<&str>,
    line: &str,
    limit_bytes: u64,
) {
    if limit_bytes == 0 {
        return;
    }

    let _guard = log_write_lock()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let Some(_file_lock) = acquire_log_file_lock(config_dir) else {
        return;
    };
    let active_session_id = active_session_id();
    let marker_registered = if session_id.is_some() {
        update_active_session_marker(config_dir, active_session_id.as_deref())
    } else {
        true
    };
    let line = capped_log_line(line, limit_bytes);
    let append_bytes = line.len().saturating_add(1) as u64;
    append_bounded_line(config_dir, &line, append_bytes, limit_bytes);

    // A title, compaction or recap request's scratch id is not a session: its lines
    // stay in the global log instead of creating a session folder (#2562).
    if let Some(session_id) = session_id.filter(|id| !rustcode_session::is_scratch_session_id(id)) {
        let session_dir = rustcode_session::SessionStore::new(config_dir).session_dir(session_id);
        let logs_dir = session_dir.join("logs");
        append_bounded_line(&logs_dir, &line, append_bytes, limit_bytes);
        if marker_registered {
            maybe_compress_session_logs(config_dir, append_bytes);
        }
    }
}

fn maybe_compress_session_logs(config_dir: &Path, bytes_written: u64) {
    maybe_compress_session_logs_with_limit(
        config_dir,
        active_session_id().as_deref(),
        bytes_written,
        MAX_SESSION_LOGS_BYTES,
    );
}

fn maybe_compress_session_logs_with_limit(
    config_dir: &Path,
    active_session_id: Option<&str>,
    bytes_written: u64,
    limit_bytes: u64,
) {
    // `append_line_to_logs_with_limit` holds the process and file locks, so a
    // small process-local counter avoids walking thousands of session folders
    // for every individual log event while still checking after bounded
    // amounts of new log data.
    static BYTES_SINCE_PRUNE: AtomicU64 = AtomicU64::new(0);
    let bytes_since_prune = BYTES_SINCE_PRUNE.fetch_add(bytes_written, Ordering::Relaxed);
    if bytes_since_prune.saturating_add(bytes_written) < SESSION_LOG_COMPRESS_INTERVAL_BYTES {
        return;
    }
    BYTES_SINCE_PRUNE.store(0, Ordering::Relaxed);
    compress_session_logs(config_dir, active_session_id, limit_bytes);
}

#[derive(Debug, Clone)]
struct SessionLogFile {
    path: std::path::PathBuf,
    session_id: String,
    size: u64,
    rotated: bool,
    modified: SystemTime,
}

fn compress_session_logs(config_dir: &Path, active_session_id: Option<&str>, limit_bytes: u64) {
    let Some(protected_sessions) = active_session_ids(config_dir, active_session_id) else {
        // If a live marker cannot be inspected reliably, retain all session
        // logs instead of risking deletion from an active session.
        return;
    };
    let mut log_files = collect_session_log_files(config_dir);
    let mut total_bytes = log_files
        .iter()
        .fold(0_u64, |total, log| total.saturating_add(log.size));
    if total_bytes <= limit_bytes {
        return;
    }

    log_files.retain(|log| !protected_sessions.contains(&log.session_id));
    order_session_logs_for_pruning(&mut log_files);

    for log in log_files {
        if total_bytes <= limit_bytes {
            break;
        }
        if gzip_log_file(&log.path).is_ok() {
            total_bytes = total_bytes.saturating_sub(log.size);
        }
    }
}

/// [`gzip_log_file`] for a file the caller is about to replace itself.
fn gzip_log_file_keeping_original(path: &Path) -> std::io::Result<PathBuf> {
    let target = gzip_target(path);
    let mut input = std::fs::File::open(path)?;
    let output = std::fs::File::create(&target)?;
    let mut encoder = flate2::write::GzEncoder::new(output, flate2::Compression::default());
    std::io::copy(&mut input, &mut encoder)?;
    encoder.finish()?.sync_all()?;
    Ok(target)
}

/// Where `path` is compressed to: `<path>.gz`, or `<path>.<n>.gz` when an
/// earlier compression of the same log is already there, so a log that grew
/// again after being compressed never overwrites older evidence.
fn gzip_target(path: &Path) -> PathBuf {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned());
    let name = name.unwrap_or_default();
    let first = path.with_file_name(format!("{name}.gz"));
    if !first.exists() {
        return first;
    }
    (1_u32..)
        .map(|n| path.with_file_name(format!("{name}.{n}.gz")))
        .find(|candidate| !candidate.exists())
        .unwrap_or(first)
}

/// Compress `path` into [`gzip_target`] and remove the plain file only after
/// the compressed copy is flushed. On any error the plain file stays.
fn gzip_log_file(path: &Path) -> std::io::Result<PathBuf> {
    let target = gzip_target(path);
    let staged = target.with_extension("gz.partial");
    let result = (|| {
        let mut input = std::fs::File::open(path)?;
        let output = std::fs::File::create(&staged)?;
        let mut encoder = flate2::write::GzEncoder::new(output, flate2::Compression::default());
        std::io::copy(&mut input, &mut encoder)?;
        encoder.finish()?.sync_all()?;
        std::fs::rename(&staged, &target)?;
        std::fs::remove_file(path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&staged);
        return result.map(|()| target);
    }
    Ok(target)
}

fn active_session_ids(
    config_dir: &Path,
    local_active_session_id: Option<&str>,
) -> Option<std::collections::HashSet<String>> {
    let mut protected = std::collections::HashSet::new();
    if let Some(session_id) = local_active_session_id {
        protected.insert(session_id.to_owned());
    }

    let marker_dir = active_log_markers_dir(config_dir);
    match std::fs::symlink_metadata(&marker_dir) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(protected),
        Err(_) => return None,
        Ok(metadata) if !metadata.file_type().is_dir() => return None,
        Ok(_) => {}
    }
    let entries = match std::fs::read_dir(&marker_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(protected),
        Err(_) => return None,
    };
    let mut stale_markers_removed = 0;
    for entry in entries {
        let Ok(entry) = entry else {
            return None;
        };
        let Ok(file_type) = entry.file_type() else {
            return None;
        };
        if !file_type.is_file()
            || !entry
                .path()
                .extension()
                .is_some_and(|extension| extension == "lock")
        {
            continue;
        }

        let Ok(mut file) = OpenOptions::new().read(true).write(true).open(entry.path()) else {
            return None;
        };
        if file.try_lock().is_ok() {
            // Marker registration and pruning both happen under the global
            // logger lock, so no cooperating process can start using this
            // marker between the lock probe and removal. Bound deletions per
            // pass to keep the global critical section short.
            drop(file);
            if stale_markers_removed < MAX_STALE_ACTIVE_MARKERS_PER_PRUNE
                && std::fs::remove_file(entry.path()).is_ok()
            {
                stale_markers_removed += 1;
            }
            continue;
        }

        let mut encoded_session_id = String::new();
        if file.seek(SeekFrom::Start(0)).is_err()
            || file.read_to_string(&mut encoded_session_id).is_err()
        {
            return None;
        }
        let Some(session_id) = decode_session_id(&encoded_session_id) else {
            return None;
        };
        protected.insert(session_id);
    }
    Some(protected)
}

fn order_session_logs_for_pruning(log_files: &mut [SessionLogFile]) {
    // Rotated segments contain older evidence than each session's current
    // segment, so discard those first. Within each class, age is primary and
    // the full path makes equal timestamps deterministic.
    log_files.sort_by(|left, right| {
        right
            .rotated
            .cmp(&left.rotated)
            .then_with(|| left.modified.cmp(&right.modified))
            .then_with(|| left.path.cmp(&right.path))
    });
}

fn collect_session_log_files(config_dir: &Path) -> Vec<SessionLogFile> {
    let sessions_dir = rustcode_session::threads_dir(config_dir);
    let mut session_dirs = Vec::new();
    for top_level in child_directories(&sessions_dir) {
        if is_real_directory(&top_level.join("logs")) {
            // Legacy sessions/<id>/ layout.
            session_dirs.push(top_level);
            continue;
        }

        // Canonical sessions/YYYY/MM/DD/<id>/ layout. Walk only the known
        // directory depth so unrelated nested artifacts are never treated as
        // session roots.
        for month in child_directories(&top_level) {
            for day in child_directories(&month) {
                session_dirs.extend(
                    child_directories(&day)
                        .into_iter()
                        .filter(|session| is_real_directory(&session.join("logs"))),
                );
            }
        }
    }

    let mut log_files = Vec::new();
    for session_dir in session_dirs {
        let Some(session_id) = session_dir
            .file_name()
            .and_then(|name| name.to_str())
            .map(str::to_owned)
        else {
            continue;
        };
        let logs_dir = session_dir.join("logs");
        for name in ["debug.log", "debug.log.1"] {
            let path = logs_dir.join(name);
            let Ok(metadata) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if !metadata.file_type().is_file() {
                continue;
            }
            log_files.push(SessionLogFile {
                path,
                session_id: session_id.clone(),
                size: metadata.len(),
                rotated: name == "debug.log.1",
                modified: metadata.modified().unwrap_or(UNIX_EPOCH),
            });
        }
    }
    log_files
}

fn child_directories(path: &Path) -> Vec<std::path::PathBuf> {
    std::fs::read_dir(path)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let entry_path = entry.path();
            entry
                .file_type()
                .ok()
                .filter(|file_type| file_type.is_dir())
                .map(|_| entry_path)
        })
        .collect()
}

fn is_real_directory(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|metadata| metadata.file_type().is_dir())
}

fn try_append_panic_line(line: &str) {
    let Some(config_dir) = crate::config::get_config_dir() else {
        return;
    };
    let session_id = active_session_lock()
        .try_lock()
        .ok()
        .and_then(|active| active.clone());
    let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
    let formatted = format!("[{now}] {line}");
    let _ = try_append_line_to_logs_with_limit(
        &config_dir,
        session_id.as_deref(),
        &formatted,
        MAX_DEBUG_LOG_BYTES,
    );
}

fn try_append_line_to_logs_with_limit(
    config_dir: &Path,
    session_id: Option<&str>,
    line: &str,
    limit_bytes: u64,
) -> bool {
    if limit_bytes == 0 {
        return false;
    }
    let _guard = match log_write_lock().try_lock() {
        Ok(guard) => guard,
        Err(std::sync::TryLockError::Poisoned(error)) => error.into_inner(),
        Err(std::sync::TryLockError::WouldBlock) => return false,
    };
    let Some(_file_lock) = try_acquire_log_file_lock(config_dir) else {
        return false;
    };
    // A server's panic belongs in its own log too: a server that dies leaves
    // `server.log` as the evidence `rc server logs` shows.
    if SERVER_LOG.load(Ordering::Acquire) {
        append_server_log_locked(
            &config_dir.join("logs").join("server.log"),
            line,
            MAX_SERVER_LOG_BYTES,
        );
    }
    let line = capped_log_line(line, limit_bytes);
    let append_bytes = line.len().saturating_add(1) as u64;
    append_bounded_line(config_dir, &line, append_bytes, limit_bytes);
    if let Some(session_id) = session_id {
        let logs_dir = rustcode_session::SessionStore::new(config_dir)
            .session_dir(session_id)
            .join("logs");
        append_bounded_line(&logs_dir, &line, append_bytes, limit_bytes);
    }
    true
}

fn capped_log_line<'a>(line: &'a str, limit_bytes: u64) -> std::borrow::Cow<'a, str> {
    let max_content_bytes = usize::try_from(limit_bytes.saturating_sub(1)).unwrap_or(usize::MAX);
    if line.len() <= max_content_bytes {
        return std::borrow::Cow::Borrowed(line);
    }

    let marker = format!(
        "{OVERSIZED_LINE_MARKER} ({} bytes)",
        line.len().saturating_add(1)
    );
    if marker.len() <= max_content_bytes {
        return std::borrow::Cow::Owned(marker);
    }

    // The marker is ASCII, so slicing at any byte boundary stays valid UTF-8.
    std::borrow::Cow::Owned(marker[..max_content_bytes].to_owned())
}

fn append_bounded_line(log_dir: &Path, line: &str, append_bytes: u64, limit_bytes: u64) {
    let log_path = log_dir.join("debug.log");
    let rotated_path = log_dir.join("debug.log.1");
    if recover_rotation(log_dir).is_err() {
        return;
    }
    let _ = bound_log_file(&rotated_path, limit_bytes);
    let current_bytes = std::fs::metadata(&log_path)
        .map(|metadata| metadata.len())
        .unwrap_or(0);
    if current_bytes.saturating_add(append_bytes) > limit_bytes {
        if replace_rotated_log(&log_path, &rotated_path, limit_bytes).is_err() {
            // The source is not modified unless a complete archive has been
            // installed, so a failed rotation leaves the existing segment.
            return;
        }
    }
    append_line_to_path(&log_path, line);
}

fn attributed_fields(mut fields: Value) -> (Value, Option<String>) {
    let session_id = fields
        .get("session_id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .or_else(log_session_id);
    if let Some(object) = fields.as_object_mut()
        && !object.contains_key("session_id")
        && let Some(session_id) = session_id.as_ref()
    {
        object.insert("session_id".to_owned(), Value::String(session_id.clone()));
    }
    (fields, session_id)
}

fn append_line_to_path(path: &Path, line: &str) {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = writeln!(file, "{line}");
    }
}

/// Install a panic hook that preserves panic evidence in the global and, when
/// available, session-scoped logs.
/// Issue #1226: two sessions froze/died mid-stream with zero log evidence.
/// Unwind panics leave no macOS crash report, and a panic in a spawned task
/// is silently dropped unless its JoinHandle is observed — so without this
/// hook the next occurrence would be just as undiagnosable.
pub fn install_panic_hook() {
    static INSTALLED: OnceLock<()> = OnceLock::new();
    INSTALLED.get_or_init(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let payload = info
                .payload()
                .downcast_ref::<&str>()
                .copied()
                .or_else(|| info.payload().downcast_ref::<String>().map(String::as_str))
                .unwrap_or("<non-string panic payload>");
            let location = info
                .location()
                .map(|loc| format!("{}:{}:{}", loc.file(), loc.line(), loc.column()))
                .unwrap_or_else(|| "<unknown location>".to_owned());
            let thread = std::thread::current()
                .name()
                .map(str::to_owned)
                .unwrap_or_else(|| format!("{:?}", std::thread::current().id()));
            // Backtrace is critical evidence: without it a TUI render panic is
            // indistinguishable from SIGKILL/OOM in session logs (#1631).
            let backtrace = std::backtrace::Backtrace::capture().to_string();
            let backtrace = backtrace.chars().take(4000).collect::<String>();
            // Never wait for a logger lock from the panic hook: a panic can
            // occur while the same thread is writing a log entry.
            try_append_panic_line(&format!(
                "[PANIC] {payload} at {location} thread={thread}\n{backtrace}"
            ));
            previous(info);
        }));
    });
}

/// Write metadata-only lifecycle events to the global and owning session logs.
pub fn operational_event(event: &str, fields: Value) {
    // Keep every operational event attributable even when a call site is in a
    // low-level stream/parser helper that does not otherwise carry session
    // state. Explicit ownership wins so a stale task cannot be attributed to
    // whichever session happens to be active when it unwinds.
    let (fields, session_id) = attributed_fields(fields);
    let payload = serde_json::json!({"event": event, "fields": fields});
    append_line_with_session(&format!("[op] {payload}"), session_id.as_deref());
    // The same event, projected for an agent to read back from the data store
    // (`read_activity`, `docs/data-store.md`): allowlisted names and fields
    // only, so provider text and prompts stay in this log.
    record_projected_event(event, &fields, session_id.as_deref());
}

/// The most one string an operational event projects keeps. The allowlist below
/// has no field that carries prose; ids, enum labels and finish reasons are
/// short, and anything longer is cut.
const MAX_EVENT_STRING_CHARS: usize = 96;

/// The operational events the data store projects, with the only field keys
/// each may carry. Everything else in the `[op]` line stays in `debug.log`: a
/// provider's error text, a prompt or a path with user content must not become
/// a table an agent can page.
const ALLOWED_EVENT_FIELDS: &[(&str, &[&str])] = &[
    (
        "turn.start",
        &[
            "wakeup",
            "tool_rounds",
            "segment_rounds",
            "segment_limit",
            "total_round_limit",
        ],
    ),
    (
        "turn.finish",
        &[
            "completed_task",
            "tool_rounds",
            "content_bytes",
            "cancelled",
            "metrics",
        ],
    ),
    ("turn.performance", &["performance"]),
    ("turn.stream_retry", &["attempt", "output_phase", "reason"]),
    (
        "turn.stream_recovery",
        &["attempt", "kind", "partial_content_bytes", "outcome"],
    ),
    (
        "turn.budget_exceeded",
        &[
            "limit",
            "tool_rounds",
            "elapsed_secs",
            "tokens_used",
            "failed_mutations",
            "segment_rounds",
            "segment_limit",
            "total_round_limit",
            "continuation",
        ],
    ),
    (
        "turn.recovery_decision",
        &[
            "round",
            "source",
            "decision",
            "reason",
            "loop_recovery_attempts",
            "reasoning_recovery_attempts",
            "no_progress_streak",
        ],
    ),
    (
        "tools.batch.finish",
        &[
            "count",
            "requested",
            "executed",
            "deferred",
            "queued",
            "auto_executed",
            "successes",
            "failed",
            "pending",
            "changed_paths",
        ],
    ),
    (
        "context.compaction",
        &[
            "trigger",
            "mode",
            "before_tokens",
            "after_tokens",
            "reclaimed_tokens",
            "count",
            "history_tokens",
            "budget",
            "messages_considered",
            "summary_generated",
            "originating_path",
            "deterministic_record",
        ],
    ),
    (
        "harness.reaped",
        &[
            "harness",
            "native_session_id",
            "reason",
            "idle_ms",
            "work_in_flight",
            "pressure",
            "live",
        ],
    ),
    ("harness.resumed", &["harness", "native_session_id"]),
    ("harness.orphan_reaped", &["harness"]),
    ("history.write_failed", &["error_kind"]),
    ("shell_env.probe", &["outcome", "duration_ms", "phase"]),
    (
        "harness.turn_silent",
        &["harness", "native_session_id", "timeout_ms"],
    ),
    // A Stop, by the app's attempt id (`acp/stop.rs`, issue 4086).
    ("stop.received", &["attempt", "via"]),
    ("stop.delivered", &["attempt", "via", "route", "active"]),
    ("stop.harness_cancel", &["harness", "attempt"]),
    (
        "stop.harness_stopped",
        &["harness", "attempt", "outcome", "elapsed_ms"],
    ),
    (
        "subagent.spawn",
        &[
            "agent_id",
            "parent_id",
            "agent_type",
            "context_inheritance",
            "inherited_messages",
        ],
    ),
    (
        "subagent.finish",
        &["agent_id", "status", "reason", "rounds"],
    ),
    (
        "thread.limit_switch",
        &[
            "from_harness",
            "from_model",
            "to_harness",
            "to_model",
            "reason",
        ],
    ),
    (
        "computer_use.action",
        &["tool", "app", "outcome", "remote_machine", "screenshot"],
    ),
    (
        "thread.wake",
        &["delegates", "finished", "failed", "asking", "stalled"],
    ),
];

/// The safe projection of one operational event, or `None` when the event is
/// not allowlisted (no row is written). Scalars are kept and strings clipped;
/// an allowlisted object (a typed performance or metrics block) keeps its
/// scalar members only; arrays and deeper objects are dropped.
fn projected_fields(event: &str, fields: &Value) -> Option<Value> {
    let allowed = ALLOWED_EVENT_FIELDS
        .iter()
        .find(|(name, _)| *name == event)
        .map(|(_, fields)| *fields)?;
    let source = fields.as_object()?;
    let mut projected = serde_json::Map::new();
    for key in allowed {
        let Some(value) = source.get(*key) else {
            continue;
        };
        match value {
            Value::Object(object) => {
                let mut nested = serde_json::Map::new();
                for (name, value) in object {
                    if let Some(value) = safe_scalar(value) {
                        nested.insert(name.clone(), value);
                    }
                }
                if !nested.is_empty() {
                    projected.insert((*key).to_owned(), Value::Object(nested));
                }
            }
            other => {
                if let Some(value) = safe_scalar(other) {
                    projected.insert((*key).to_owned(), value);
                }
            }
        }
    }
    Some(Value::Object(projected))
}

fn safe_scalar(value: &Value) -> Option<Value> {
    match value {
        Value::Number(_) | Value::Bool(_) => Some(value.clone()),
        Value::String(text) => Some(Value::String(
            text.chars().take(MAX_EVENT_STRING_CHARS).collect(),
        )),
        Value::Null | Value::Array(_) | Value::Object(_) => None,
    }
}

/// Records the allowlisted projection off the caller's path, never failing it.
fn record_projected_event(event: &str, fields: &Value, session_id: Option<&str>) {
    let Some(thread_id) = session_id.map(str::trim).filter(|id| !id.is_empty()) else {
        return;
    };
    let Some(projected) = projected_fields(event, fields) else {
        return;
    };
    let Some(path) = crate::data_store::data_path() else {
        return;
    };
    let row = crate::data_store::OperationalEventRow {
        thread_id: thread_id.to_owned(),
        turn_id: None,
        event_type: event.to_owned(),
        at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        original_bytes: serde_json::to_string(fields)
            .ok()
            .map(|text| text.len() as i64),
        fields_json: Some(projected.to_string()),
        captured_bytes: None,
        payload_truncated: false,
    };
    // Opening the store, migrating it and inserting must not stall a turn, as
    // with a provider attempt (`network/stream_request.rs`).
    let write = move || {
        if let Err(error) = crate::data_store::record_operational_event_at(&path, &row) {
            crate::dbg_log!(
                "data store: {} event of {} not recorded: {error}",
                row.event_type,
                row.thread_id
            );
        }
    };
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => {
            let _ = handle.spawn_blocking(write);
        }
        Err(_) => write(),
    }
}

#[macro_export]
macro_rules! dbg_log {
    ($($arg:tt)*) => {{
        $crate::logger::append_line(&format!($($arg)*));
    }};
}

#[macro_export]
macro_rules! dbg_log_for_session {
    ($session_id:expr, $($arg:tt)*) => {{
        $crate::logger::append_line_for_session(&$session_id, &format!($($arg)*));
    }};
}

pub(crate) fn append_line_for_session(session_id: &str, line: &str) {
    append_line_with_session(line, Some(session_id));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_server_log_is_bounded_to_two_files() {
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("logs/server.log");
        for n in 0..10 {
            append_server_log_bounded(&path, &format!("line {n:02}"), 40);
        }
        let current = std::fs::read_to_string(&path).expect("current");
        let previous =
            std::fs::read_to_string(dir.path().join("logs/server.log.1")).expect("previous");
        assert!(
            current.len() <= 40 && previous.len() <= 40,
            "{current:?} {previous:?}"
        );
        assert!(current.ends_with("line 09\n"));
        assert!(previous.contains("line 0"));
        assert!(!dir.path().join("logs/server.log.2").exists());
    }

    #[cfg(unix)]
    #[test]
    fn the_server_log_is_private_when_created_rotated_and_found_open() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path| {
            std::fs::metadata(path)
                .expect("metadata")
                .permissions()
                .mode()
                & 0o777
        };
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("logs/server.log");
        let previous = dir.path().join("logs/server.log.1");

        // Created private, whatever the process umask.
        append_server_log_bounded(&path, "first", 40);
        assert_eq!(mode(&path), 0o600);

        // The file made after a rotation is private too, and so is the one
        // rotated away.
        for n in 0..6 {
            append_server_log_bounded(&path, &format!("line {n:02}"), 40);
        }
        assert!(previous.exists());
        assert_eq!(mode(&path), 0o600);
        assert_eq!(mode(&previous), 0o600);

        // A log a service manager created world-readable is narrowed.
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).expect("chmod");
        append_server_log_bounded(&path, "again", 1 << 20);
        assert_eq!(mode(&path), 0o600);
    }

    #[test]
    fn each_session_log_opens_once_with_the_engine_version() {
        let session_id = "header-test-session";
        let header = session_start_header(Some(session_id)).expect("first line gets a header");
        assert!(header.contains("\"log.session_start\""));
        assert!(header.contains(env!("CARGO_PKG_VERSION")));
        assert!(header.contains(session_id));
        assert_eq!(session_start_header(Some(session_id)), None);
        assert!(session_start_header(Some("header-test-other")).is_some());
    }

    #[test]
    fn rotation_triggers_when_log_exceeds_the_cap() {
        let dir = tempfile::tempdir().expect("tempdir");
        let log_path = dir.path().join("debug.log");
        std::fs::write(&log_path, vec![b'x'; 200]).expect("write oversized log");

        // Small threshold so the test doesn't need to write anywhere near
        // the real 50MB cap.
        rotate_log_dir_if_oversized(dir.path(), 100);

        assert!(
            !log_path.exists(),
            "oversized debug.log should have been rotated away"
        );
        assert!(
            dir.path().join("debug.log.1").exists(),
            "rotated log should be preserved as debug.log.1"
        );
        assert!(
            std::fs::metadata(dir.path().join("debug.log.1"))
                .expect("rotated metadata")
                .len()
                <= 100,
            "oversized legacy logs must not leave an oversized archive"
        );
    }

    #[test]
    fn startup_bounds_an_oversized_existing_archive() {
        let dir = tempfile::tempdir().expect("tempdir");
        let log_path = dir.path().join("debug.log");
        let archive_path = dir.path().join("debug.log.1");
        std::fs::write(&log_path, "small active log\n").expect("write active log");
        std::fs::write(
            &archive_path,
            format!("{}latest archived line\n", "x".repeat(150)),
        )
        .expect("write oversized archive");

        rotate_log_dir_if_oversized(dir.path(), 100);

        let archive = std::fs::read(&archive_path).expect("bounded archive");
        assert!(archive.len() <= 100);
        assert!(archive.ends_with(b"latest archived line\n"));
        assert!(log_path.exists(), "small active log should remain in place");
    }

    #[test]
    fn archive_cap_smaller_than_marker_remains_strict() {
        let dir = tempfile::tempdir().expect("tempdir");
        let archive_path = dir.path().join("debug.log.1");
        std::fs::write(&archive_path, vec![b'x'; 100]).expect("write archive");

        bound_log_file(&archive_path, 8).expect("bound tiny archive");

        assert_eq!(std::fs::metadata(archive_path).expect("metadata").len(), 8);
    }

    #[test]
    fn bounded_tail_never_starts_with_a_partial_utf8_character() {
        let dir = tempfile::tempdir().expect("tempdir");
        let archive_path = dir.path().join("debug.log.1");
        let limit_bytes = 64;
        let marker =
            format!("[logger] earlier log bytes discarded to fit {limit_bytes}-byte cap\n");
        let tail_bytes = limit_bytes - marker.len() as u64;
        let source = format!(
            "{}é{}",
            "a".repeat(100),
            "z".repeat(tail_bytes as usize - 1)
        );
        std::fs::write(&archive_path, source).expect("write utf8 archive");

        bound_log_file(&archive_path, limit_bytes).expect("bound utf8 archive");

        let archive = std::fs::read(&archive_path).expect("read bounded archive");
        assert!(archive.len() <= limit_bytes as usize);
        assert!(std::str::from_utf8(&archive).is_ok());
    }

    #[test]
    fn rotation_replaces_an_existing_archive_on_all_platforms() {
        let dir = tempfile::tempdir().expect("tempdir");
        let log_path = dir.path().join("debug.log");
        let archive_path = dir.path().join("debug.log.1");
        std::fs::write(&log_path, format!("{}new active tail\n", "n".repeat(110)))
            .expect("write oversized active log");
        std::fs::write(&archive_path, "old archive segment\n").expect("write old archive");

        rotate_log_dir_if_oversized(dir.path(), 100);

        let archive = std::fs::read(&archive_path).expect("new archive segment");
        assert!(archive.len() <= 100);
        assert!(archive.ends_with(b"new active tail\n"));
        assert!(!log_path.exists());
    }

    #[test]
    fn rotation_leaves_small_logs_untouched() {
        let dir = tempfile::tempdir().expect("tempdir");
        let log_path = dir.path().join("debug.log");
        std::fs::write(&log_path, vec![b'x'; 10]).expect("write small log");

        rotate_log_dir_if_oversized(dir.path(), 100);

        assert!(
            log_path.exists(),
            "a log under the size cap must not be rotated"
        );
        assert!(!dir.path().join("debug.log.1").exists());
    }

    #[test]
    fn rotation_is_a_no_op_when_no_log_exists_yet() {
        let dir = tempfile::tempdir().expect("tempdir");
        // Must not panic or create anything when there's no debug.log yet
        // (e.g. the very first run of a fresh install).
        rotate_log_dir_if_oversized(dir.path(), 100);
        assert!(!dir.path().join("debug.log").exists());
        assert!(!dir.path().join("debug.log.1").exists());
    }

    #[test]
    fn writes_global_lines_when_no_session_is_active() {
        let dir = tempfile::tempdir().expect("tempdir");
        append_line_to_logs(dir.path(), None, "[time] early startup");
        let contents = std::fs::read_to_string(dir.path().join("debug.log")).expect("global log");
        assert!(contents.contains("early startup"));
        assert!(!dir.path().join("threads").exists());
    }

    #[test]
    fn scratch_request_lines_stay_in_the_global_log() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = rustcode_session::SessionStore::new(dir.path());
        for session_id in [
            "session-title-1793186210375136000",
            "compaction-summary-1793183363393325000",
            "recap-1791014520757450000",
        ] {
            append_line_to_logs(dir.path(), Some(session_id), "[time] [op] scratch request");
            assert!(!store.session_dir(session_id).exists(), "{session_id}");
        }
        let global = std::fs::read_to_string(dir.path().join("debug.log")).expect("global log");
        assert!(global.contains("scratch request"));
    }

    #[test]
    fn writes_session_lines_to_both_global_and_session_logs() {
        let dir = tempfile::tempdir().expect("tempdir");
        let session_id = "2026-09-11T00:00:00Z-test-session";
        append_line_to_logs(
            dir.path(),
            Some(session_id),
            "[time] [op] {\"event\":\"turn.start\"}",
        );
        let global = std::fs::read_to_string(dir.path().join("debug.log")).expect("global log");
        let session_path = rustcode_session::SessionStore::new(dir.path())
            .session_dir(session_id)
            .join("logs/debug.log");
        let session = std::fs::read_to_string(session_path).expect("session log");
        assert!(global.contains("turn.start"));
        assert!(session.contains("turn.start"));
    }

    #[test]
    fn only_allowlisted_events_are_projected() {
        assert!(
            projected_fields(
                "turn.start",
                &serde_json::json!({"session_id": "s", "wakeup": true})
            )
            .is_some()
        );
        // Every other event stays in the log: the projection is an allowlist.
        assert!(
            projected_fields("data_store.backfill", &serde_json::json!({"threads": 3})).is_none()
        );
        assert!(
            projected_fields("turn.summary", &serde_json::json!({"completed_task": true}))
                .is_none()
        );
        assert!(projected_fields("nonsense", &serde_json::json!({})).is_none());
    }

    #[test]
    fn a_projection_drops_keys_it_does_not_allow() {
        let fields = serde_json::json!({
            "session_id": "s",
            "attempt": 2,
            "output_phase": "content",
            "reason": "timeout",
            "error": "provider said: invalid api key sk-live-123",
            "prompt": "a user's private message",
            "trace": {"path": "/Users/someone/secret"},
        });
        let projected = projected_fields("turn.stream_retry", &fields).expect("allowlisted");
        assert_eq!(projected["attempt"], 2);
        assert_eq!(projected["output_phase"], "content");
        assert_eq!(projected["reason"], "timeout");
        for key in ["error", "prompt", "session_id", "trace"] {
            assert!(projected.get(key).is_none(), "{key} must not be projected");
        }
    }

    #[test]
    fn projected_strings_are_clipped_and_typed_blocks_keep_only_scalars() {
        let long = "x".repeat(500);
        let fields = serde_json::json!({
            "completed_task": true,
            "tool_rounds": 4,
            "metrics": {
                "tool_calls": 3,
                "stop_reason": long,
                "changed_paths": ["/Users/someone/private"],
                "performance": {"wall_us": 5},
            },
        });
        let projected = projected_fields("turn.finish", &fields).expect("allowlisted");
        assert_eq!(projected["completed_task"], true);
        assert_eq!(projected["tool_rounds"], 4);
        assert_eq!(projected["metrics"]["tool_calls"], 3);
        assert_eq!(
            projected["metrics"]["stop_reason"]
                .as_str()
                .expect("clipped string")
                .chars()
                .count(),
            MAX_EVENT_STRING_CHARS
        );
        assert!(projected["metrics"].get("changed_paths").is_none());
        assert!(projected["metrics"].get("performance").is_none());
    }

    #[test]
    fn appends_at_exact_cap_boundary_for_global_and_session_logs() {
        let dir = tempfile::tempdir().expect("tempdir");
        let session_id = "2026-09-11T00:00:00Z-test-session";
        let session_dir = rustcode_session::SessionStore::new(dir.path()).session_dir(session_id);
        let session_logs = session_dir.join("logs");
        std::fs::create_dir_all(&session_logs).expect("create session log directory");
        std::fs::write(dir.path().join("debug.log"), b"old\n").expect("write global log");
        std::fs::write(session_logs.join("debug.log"), b"old\n").expect("write session log");

        append_line_to_logs_with_limit(dir.path(), Some(session_id), "new", 8);

        assert_eq!(
            std::fs::read_to_string(dir.path().join("debug.log")).expect("current global log"),
            "old\nnew\n"
        );
        assert_eq!(
            std::fs::read_to_string(session_logs.join("debug.log")).expect("current session log"),
            "old\nnew\n"
        );
        assert_eq!(
            std::fs::metadata(dir.path().join("debug.log"))
                .unwrap()
                .len(),
            8
        );
        assert_eq!(
            std::fs::metadata(session_logs.join("debug.log"))
                .unwrap()
                .len(),
            8
        );
        assert!(!dir.path().join("debug.log.1").exists());
        assert!(!session_logs.join("debug.log.1").exists());
    }

    #[test]
    fn rotates_before_an_append_that_would_cross_cap_for_both_logs() {
        let dir = tempfile::tempdir().expect("tempdir");
        let session_id = "2026-09-11T00:00:00Z-test-session";
        let session_dir = rustcode_session::SessionStore::new(dir.path()).session_dir(session_id);
        let session_logs = session_dir.join("logs");
        std::fs::create_dir_all(&session_logs).expect("create session log directory");
        std::fs::write(dir.path().join("debug.log"), b"old!\n").expect("write global log");
        std::fs::write(session_logs.join("debug.log"), b"old!\n").expect("write session log");

        append_line_to_logs_with_limit(dir.path(), Some(session_id), "new", 8);

        assert_eq!(
            std::fs::read_to_string(dir.path().join("debug.log.1")).expect("rotated global log"),
            "old!\n"
        );
        assert_eq!(
            std::fs::read_to_string(session_logs.join("debug.log.1")).expect("rotated session log"),
            "old!\n"
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("debug.log")).unwrap(),
            "new\n"
        );
        assert_eq!(
            std::fs::read_to_string(session_logs.join("debug.log")).unwrap(),
            "new\n"
        );
        assert_eq!(
            std::fs::metadata(dir.path().join("debug.log"))
                .unwrap()
                .len(),
            4
        );
        assert_eq!(
            std::fs::metadata(session_logs.join("debug.log"))
                .unwrap()
                .len(),
            4
        );
    }

    #[test]
    fn replaces_oversized_line_with_marker_that_fits_both_log_caps() {
        let dir = tempfile::tempdir().expect("tempdir");
        let session_id = "2026-09-11T00:00:00Z-test-session";
        let oversized = "x".repeat(300);

        append_line_to_logs_with_limit(dir.path(), Some(session_id), &oversized, 64);

        let global = std::fs::read_to_string(dir.path().join("debug.log")).expect("global log");
        let session_path = rustcode_session::SessionStore::new(dir.path())
            .session_dir(session_id)
            .join("logs/debug.log");
        let session = std::fs::read_to_string(session_path).expect("session log");
        assert!(global.starts_with(OVERSIZED_LINE_MARKER));
        assert!(session.starts_with(OVERSIZED_LINE_MARKER));
        assert!(!global.contains(&oversized));
        assert!(!session.contains(&oversized));
        assert!(global.len() <= 64);
        assert!(session.len() <= 64);
    }

    #[test]
    fn preserves_active_segments_when_archive_replacement_fails_for_both_log_files() {
        let dir = tempfile::tempdir().expect("tempdir");
        let session_id = "2026-09-11T00:00:00Z-test-session";
        let session_dir = rustcode_session::SessionStore::new(dir.path()).session_dir(session_id);
        let session_logs = session_dir.join("logs");
        std::fs::create_dir_all(&session_logs).expect("create session log directory");
        let global_archive = dir.path().join("debug.log.1");
        let session_archive = session_logs.join("debug.log.1");
        std::fs::write(&global_archive, "global prior archive\n").expect("write global archive");
        std::fs::write(&session_archive, "session prior archive\n").expect("write session archive");
        std::fs::create_dir(dir.path().join(ROTATION_BACKUP_NAME))
            .expect("block global backup path");
        std::fs::create_dir(session_logs.join(ROTATION_BACKUP_NAME))
            .expect("block session backup path");
        std::fs::write(dir.path().join("debug.log"), vec![b'g'; 75]).expect("write global log");
        std::fs::write(session_logs.join("debug.log"), vec![b's'; 75]).expect("write session log");

        append_line_to_logs_with_limit(dir.path(), Some(session_id), "latest", 80);

        let global = std::fs::read_to_string(dir.path().join("debug.log")).expect("global log");
        let session = std::fs::read_to_string(session_logs.join("debug.log")).expect("session log");
        assert_eq!(global, "g".repeat(75));
        assert_eq!(session, "s".repeat(75));
        assert_eq!(
            std::fs::read_to_string(global_archive).unwrap(),
            "global prior archive\n"
        );
        assert_eq!(
            std::fs::read_to_string(session_archive).unwrap(),
            "session prior archive\n"
        );
    }

    #[test]
    fn rotation_copy_failure_preserves_active_and_previous_archive_segments() {
        let dir = tempfile::tempdir().expect("tempdir");
        let log_path = dir.path().join("debug.log");
        let archive_path = dir.path().join("debug.log.1");
        let staging_path = dir.path().join("debug.log.rotate.tmp");
        std::fs::write(&log_path, vec![b'a'; 75]).expect("write active segment");
        std::fs::write(&archive_path, "previous archive segment\n").expect("write archive");
        std::fs::create_dir(&staging_path).expect("block staging file creation");

        append_bounded_line(dir.path(), "latest", 7, 80);

        assert_eq!(
            std::fs::read_to_string(&archive_path).expect("old archive"),
            "previous archive segment\n"
        );
        assert_eq!(
            std::fs::read(&log_path).expect("retained active segment"),
            vec![b'a'; 75]
        );
    }

    #[test]
    fn staging_failure_leaves_active_and_archive_unchanged() {
        let dir = tempfile::tempdir().expect("tempdir");
        let log_path = dir.path().join("debug.log");
        let archive_path = dir.path().join("debug.log.1");
        let staged_path = dir.path().join(ROTATION_STAGE_NAME);
        let backup_path = dir.path().join(ROTATION_BACKUP_NAME);
        std::fs::write(&log_path, "active segment\n").expect("write active");
        std::fs::write(&archive_path, "prior archive\n").expect("write archive");
        std::fs::create_dir(&staged_path).expect("block staging path");

        let result = replace_rotated_log_with(
            &log_path,
            &archive_path,
            &staged_path,
            &backup_path,
            100,
            |from, to| std::fs::copy(from, to),
            |from, to| std::fs::rename(from, to),
            |path| std::fs::remove_file(path),
        );

        assert!(result.is_err());
        assert_eq!(
            std::fs::read_to_string(log_path).unwrap(),
            "active segment\n"
        );
        assert_eq!(
            std::fs::read_to_string(archive_path).unwrap(),
            "prior archive\n"
        );
    }

    #[test]
    fn staged_copy_failure_leaves_both_segments_unchanged() {
        let dir = tempfile::tempdir().expect("tempdir");
        let log_path = dir.path().join("debug.log");
        let archive_path = dir.path().join("debug.log.1");
        let staged_path = dir.path().join(ROTATION_STAGE_NAME);
        let backup_path = dir.path().join(ROTATION_BACKUP_NAME);
        std::fs::write(&log_path, "active segment\n").expect("write active");
        std::fs::write(&archive_path, "prior archive\n").expect("write archive");
        let copy = |_: &Path, to: &Path| -> std::io::Result<u64> {
            std::fs::write(to, "partial staged bytes")?;
            Err(std::io::Error::other("injected stage copy failure"))
        };

        let result = replace_rotated_log_with(
            &log_path,
            &archive_path,
            &staged_path,
            &backup_path,
            100,
            copy,
            |from, to| std::fs::rename(from, to),
            |path| std::fs::remove_file(path),
        );

        assert!(result.is_err());
        assert_eq!(
            std::fs::read_to_string(log_path).unwrap(),
            "active segment\n"
        );
        assert_eq!(
            std::fs::read_to_string(archive_path).unwrap(),
            "prior archive\n"
        );
        assert!(!staged_path.exists(), "partial stage should be removed");
    }

    #[test]
    fn archive_replacement_failure_restores_previous_archive() {
        use std::cell::Cell;

        let dir = tempfile::tempdir().expect("tempdir");
        let log_path = dir.path().join("debug.log");
        let archive_path = dir.path().join("debug.log.1");
        let staged_path = dir.path().join(ROTATION_STAGE_NAME);
        let backup_path = dir.path().join(ROTATION_BACKUP_NAME);
        std::fs::write(&log_path, "active segment\n").expect("write active");
        std::fs::write(&archive_path, "prior archive\n").expect("write archive");
        let rename_count = Cell::new(0);
        let rename = |from: &Path, to: &Path| {
            let count = rename_count.get() + 1;
            rename_count.set(count);
            if count == 2 {
                Err(std::io::Error::other(
                    "injected archive replacement failure",
                ))
            } else {
                std::fs::rename(from, to)
            }
        };

        let result = replace_rotated_log_with(
            &log_path,
            &archive_path,
            &staged_path,
            &backup_path,
            100,
            |from, to| std::fs::copy(from, to),
            rename,
            |path| std::fs::remove_file(path),
        );

        assert!(result.is_err());
        assert_eq!(rename_count.get(), 3, "backup should be restored");
        assert_eq!(
            std::fs::read_to_string(log_path).unwrap(),
            "active segment\n"
        );
        assert_eq!(
            std::fs::read_to_string(archive_path).unwrap(),
            "prior archive\n"
        );
        assert!(!backup_path.exists());
    }

    #[test]
    fn active_removal_failure_keeps_a_complete_segment_and_prior_archive() {
        let dir = tempfile::tempdir().expect("tempdir");
        let log_path = dir.path().join("debug.log");
        let archive_path = dir.path().join("debug.log.1");
        let staged_path = dir.path().join(ROTATION_STAGE_NAME);
        let backup_path = dir.path().join(ROTATION_BACKUP_NAME);
        std::fs::write(&log_path, "active segment\n").expect("write active");
        std::fs::write(&archive_path, "prior archive\n").expect("write archive");
        let remove = |path: &Path| {
            if path == log_path {
                Err(std::io::Error::other("injected active removal failure"))
            } else {
                std::fs::remove_file(path)
            }
        };

        let result = replace_rotated_log_with(
            &log_path,
            &archive_path,
            &staged_path,
            &backup_path,
            100,
            |from, to| std::fs::copy(from, to),
            |from, to| std::fs::rename(from, to),
            remove,
        );

        assert!(result.is_err());
        assert_eq!(
            std::fs::read_to_string(log_path).unwrap(),
            "active segment\n"
        );
        assert_eq!(
            std::fs::read_to_string(archive_path).unwrap(),
            "active segment\n"
        );
        assert_eq!(
            std::fs::read_to_string(backup_path).unwrap(),
            "prior archive\n"
        );
    }

    #[test]
    fn recovery_keeps_previous_archive_until_active_log_removal_succeeds() {
        let dir = tempfile::tempdir().expect("tempdir");
        let log_path = dir.path().join("debug.log");
        let archive_path = dir.path().join("debug.log.1");
        let backup_path = dir.path().join(ROTATION_BACKUP_NAME);
        let staged_path = dir.path().join(ROTATION_STAGE_NAME);
        std::fs::write(&log_path, "new active segment\n").expect("write active");
        std::fs::write(&archive_path, "old archive\n").expect("write archive");

        let fail_active_removal = |path: &Path| {
            if path == log_path {
                Err(std::io::Error::other("injected active removal failure"))
            } else {
                std::fs::remove_file(path)
            }
        };
        let rotation = replace_rotated_log_with(
            &log_path,
            &archive_path,
            &staged_path,
            &backup_path,
            100,
            |from, to| std::fs::copy(from, to),
            |from, to| std::fs::rename(from, to),
            fail_active_removal,
        );
        assert!(rotation.is_err());
        assert_eq!(
            std::fs::read_to_string(&backup_path).unwrap(),
            "old archive\n"
        );

        let failed_recovery = recover_rotation_with(
            dir.path(),
            |from, to| std::fs::rename(from, to),
            |path| {
                if path == log_path {
                    Err(std::io::Error::other("injected recovery removal failure"))
                } else {
                    std::fs::remove_file(path)
                }
            },
        );
        assert!(failed_recovery.is_err());
        assert_eq!(
            std::fs::read_to_string(&log_path).unwrap(),
            "new active segment\n"
        );
        assert_eq!(
            std::fs::read_to_string(&archive_path).unwrap(),
            "new active segment\n"
        );
        assert_eq!(
            std::fs::read_to_string(&backup_path).unwrap(),
            "old archive\n"
        );

        recover_rotation(dir.path()).expect("finish interrupted rotation");
        assert!(!log_path.exists());
        assert_eq!(
            std::fs::read_to_string(&archive_path).unwrap(),
            "new active segment\n"
        );
        assert!(!backup_path.exists());
    }

    #[test]
    fn panic_logging_does_not_wait_for_a_busy_logger_mutex() {
        let dir = tempfile::tempdir().expect("tempdir");
        let _guard = log_write_lock()
            .lock()
            .unwrap_or_else(|error| error.into_inner());

        assert!(!try_append_line_to_logs_with_limit(
            dir.path(),
            None,
            "panic while logger is busy",
            1024,
        ));
        assert!(!dir.path().join("debug.log").exists());
    }

    #[test]
    fn operational_fields_keep_explicit_session_ownership() {
        let (fields, session_id) = attributed_fields(serde_json::json!({
            "session_id": "older-session",
            "round": 2,
        }));
        assert_eq!(session_id.as_deref(), Some("older-session"));
        assert_eq!(fields["session_id"], "older-session");
    }

    #[test]
    fn aggregate_session_log_cap_compresses_oldest_inactive_segments_first() {
        let dir = tempfile::tempdir().expect("tempdir");
        let sessions = dir.path().join("threads");
        let active_logs = sessions.join("active/logs");
        let old_session = sessions.join("old-session");
        let old_logs = old_session.join("logs");
        std::fs::create_dir_all(&active_logs).expect("active logs");
        std::fs::create_dir_all(&old_logs).expect("old logs");
        std::fs::write(active_logs.join("debug.log"), b"curr").expect("active current");
        std::fs::write(active_logs.join("debug.log.1"), b"arch").expect("active archive");
        std::fs::write(old_logs.join("debug.log"), b"curr").expect("old current");
        std::fs::write(old_logs.join("debug.log.1"), b"arch").expect("old archive");
        std::fs::write(old_session.join("history.json"), b"[]").expect("history");
        std::fs::write(old_session.join("metadata.json"), b"{}").expect("metadata");
        std::fs::write(old_session.join("artifact.bin"), b"artifact").expect("artifact");

        compress_session_logs(dir.path(), Some("active"), 12);

        let remaining_bytes = collect_session_log_files(dir.path())
            .iter()
            .map(|log| log.size)
            .sum::<u64>();
        assert_eq!(remaining_bytes, 12);
        assert!(active_logs.join("debug.log").exists());
        assert!(active_logs.join("debug.log.1").exists());
        assert!(old_logs.join("debug.log").exists());
        assert!(!old_logs.join("debug.log.1").exists());
        // Compressed, not deleted: the evidence is still there.
        let archived = std::fs::File::open(old_logs.join("debug.log.1.gz")).expect("gz kept");
        let mut text = String::new();
        std::io::Read::read_to_string(&mut flate2::read::GzDecoder::new(archived), &mut text)
            .expect("gz reads back");
        assert_eq!(text, "arch");
        assert!(old_session.join("history.json").exists());
        assert!(old_session.join("metadata.json").exists());
        assert!(old_session.join("artifact.bin").exists());
        assert!(old_session.is_dir());
    }

    #[test]
    fn aggregate_session_log_cap_discovers_canonical_session_layout() {
        let dir = tempfile::tempdir().expect("tempdir");
        let active_logs = dir.path().join("threads/2026/09/23/active/logs");
        let old_logs = dir.path().join("threads/2026/09/22/old/logs");
        std::fs::create_dir_all(&active_logs).expect("active logs");
        std::fs::create_dir_all(&old_logs).expect("old logs");
        std::fs::write(active_logs.join("debug.log"), b"active").expect("active log");
        std::fs::write(old_logs.join("debug.log"), b"inactive").expect("old log");

        compress_session_logs(dir.path(), Some("active"), 6);

        assert_eq!(collect_session_log_files(dir.path()).len(), 1);
        assert!(active_logs.join("debug.log").exists());
        assert!(!old_logs.join("debug.log").exists());
        assert!(old_logs.join("debug.log.gz").exists(), "kept compressed");
    }

    #[test]
    fn compressing_twice_never_overwrites_an_earlier_archive() {
        let dir = tempfile::tempdir().expect("tempdir");
        let logs = dir.path().join("threads/old/logs");
        std::fs::create_dir_all(&logs).expect("logs");
        std::fs::write(logs.join("debug.log"), b"first").expect("first");
        compress_session_logs(dir.path(), None, 0);
        std::fs::write(logs.join("debug.log"), b"second").expect("second");
        compress_session_logs(dir.path(), None, 0);
        assert!(!logs.join("debug.log").exists());
        assert!(logs.join("debug.log.gz").exists());
        assert!(logs.join("debug.log.1.gz").exists());
    }

    /// Regression for #2215: one ACP engine ran turns for three sessions at
    /// once, and each turn's operational events were filed under whichever
    /// session had last set the process-wide active session, so one chat's
    /// debug log showed another chat's 118k-token requests.
    #[tokio::test]
    async fn concurrent_turns_attribute_events_to_their_own_session() {
        let (first_started, first_wait) = tokio::sync::oneshot::channel::<()>();
        let (second_started, second_wait) = tokio::sync::oneshot::channel::<()>();
        let first = scope_session("turn-first".to_owned(), async move {
            let _ = first_started.send(());
            // The other turn starts while this one is suspended mid-turn.
            let _ = second_wait.await;
            (
                attributed_fields(serde_json::json!({"round": 1})),
                log_session_id(),
            )
        });
        let second = scope_session("turn-second".to_owned(), async move {
            let _ = first_wait.await;
            let attributed = attributed_fields(serde_json::json!({"round": 0}));
            let _ = second_started.send(());
            (attributed, log_session_id())
        });
        let (
            ((first_fields, first_owner), first_line),
            ((second_fields, second_owner), second_line),
        ) = tokio::join!(first, second);

        assert_eq!(first_owner.as_deref(), Some("turn-first"));
        assert_eq!(first_fields["session_id"], "turn-first");
        assert_eq!(first_line.as_deref(), Some("turn-first"));
        assert_eq!(second_owner.as_deref(), Some("turn-second"));
        assert_eq!(second_fields["session_id"], "turn-second");
        assert_eq!(second_line.as_deref(), Some("turn-second"));
    }

    #[tokio::test]
    async fn explicit_event_owner_wins_over_the_scoped_turn() {
        let (fields, owner) = scope_session("turn".to_owned(), async {
            attributed_fields(serde_json::json!({"session_id": "explicit"}))
        })
        .await;
        assert_eq!(owner.as_deref(), Some("explicit"));
        assert_eq!(fields["session_id"], "explicit");
    }

    #[test]
    fn blocking_tool_work_logs_under_its_scoped_session() {
        let owner = sync_scope_session("tool-owner".to_owned(), log_session_id);
        assert_eq!(owner.as_deref(), Some("tool-owner"));
        let empty = sync_scope_session(String::new(), || {
            attributed_fields(serde_json::json!({"session_id": "explicit"})).1
        });
        assert_eq!(empty.as_deref(), Some("explicit"));
    }

    #[test]
    fn stale_session_log_write_cannot_override_active_session_protection() {
        let dir = tempfile::tempdir().expect("tempdir");
        let active_logs = dir.path().join("threads/current/logs");
        let stale_logs = dir.path().join("threads/stale-owner/logs");
        std::fs::create_dir_all(&active_logs).expect("active logs");
        std::fs::create_dir_all(&stale_logs).expect("stale logs");
        std::fs::write(active_logs.join("debug.log"), b"curr").expect("active current");
        std::fs::write(active_logs.join("debug.log.1"), b"arch").expect("active archive");
        std::fs::write(stale_logs.join("debug.log"), b"stale").expect("stale owner log");

        let previous_active = active_session_id();
        *active_session_lock()
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some("current".to_owned());

        // A delayed async request can still log under stale-owner after the
        // UI has switched to current. The prune decision must consult the
        // process's active session, not the event's owning session.
        maybe_compress_session_logs_with_limit(
            dir.path(),
            active_session_id().as_deref(),
            SESSION_LOG_COMPRESS_INTERVAL_BYTES,
            8,
        );

        assert!(active_logs.join("debug.log").exists());
        assert!(active_logs.join("debug.log.1").exists());
        assert!(!stale_logs.join("debug.log").exists());
        assert!(stale_logs.join("debug.log.gz").exists());
        *active_session_lock()
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = previous_active;
    }

    #[test]
    fn cross_process_active_markers_protect_shared_session_logs_until_both_exit() {
        let dir = tempfile::tempdir().expect("tempdir");
        let active_logs = dir.path().join("threads/current/logs");
        let inactive_logs = dir.path().join("threads/inactive/logs");
        std::fs::create_dir_all(&active_logs).expect("active logs");
        std::fs::create_dir_all(&inactive_logs).expect("inactive logs");
        std::fs::write(active_logs.join("debug.log"), b"curr").expect("active current");
        std::fs::write(active_logs.join("debug.log.1"), b"arch").expect("active archive");
        std::fs::write(inactive_logs.join("debug.log"), b"old!").expect("inactive current");

        // Distinct PID marker files model two RustCode processes holding the
        // same session active at once. Their shared file locks are independent
        // but both prevent the pruner from acquiring its exclusive probe.
        let owner_a = acquire_active_session_marker(dir.path(), 101, "current")
            .expect("first active process marker");
        let owner_b = acquire_active_session_marker(dir.path(), 202, "current")
            .expect("second active process marker");

        compress_session_logs(dir.path(), None, 8);

        assert!(active_logs.join("debug.log").exists());
        assert!(active_logs.join("debug.log.1").exists());
        assert!(!inactive_logs.join("debug.log").exists());

        // A parallel test can fork while these descriptors are open. On
        // platforms with inherited `flock` descriptors, dropping the parent
        // handles alone may leave the lock live until the child closes its
        // copy, so explicitly release both simulated owners before pruning.
        owner_a.unlock().expect("release first active marker");
        owner_b.unlock().expect("release second active marker");
        drop((owner_a, owner_b));
        compress_session_logs(dir.path(), None, 4);

        assert!(active_logs.join("debug.log").exists());
        assert!(!active_logs.join("debug.log.1").exists());
    }

    #[test]
    fn stale_active_marker_cleanup_is_bounded_and_preserves_live_markers() {
        let dir = tempfile::tempdir().expect("tempdir");
        let live_marker =
            acquire_active_session_marker(dir.path(), 9001, "active").expect("live active marker");
        for process_id in 10_000..(10_000 + MAX_STALE_ACTIVE_MARKERS_PER_PRUNE as u32 + 3) {
            let stale_marker = acquire_active_session_marker(dir.path(), process_id, "stale")
                .expect("stale marker");
            drop(stale_marker);
        }

        // Production pruning calls this while holding the cross-process
        // logger lock, which serializes marker registration with cleanup.
        compress_session_logs(dir.path(), None, 0);

        let marker_dir = active_log_markers_dir(dir.path());
        let remaining = std::fs::read_dir(&marker_dir)
            .expect("marker directory")
            .map(|entry| entry.expect("marker entry").path())
            .collect::<Vec<_>>();
        assert_eq!(
            remaining.len(),
            4,
            "cleanup removes at most the configured batch and keeps the live marker"
        );
        assert!(active_log_marker_path(dir.path(), 9001).exists());
        drop(live_marker);
    }

    #[test]
    fn session_log_pruning_order_is_age_then_path_with_rotated_files_first() {
        let older = UNIX_EPOCH + std::time::Duration::from_secs(1);
        let newer = UNIX_EPOCH + std::time::Duration::from_secs(2);
        let mut logs = vec![
            SessionLogFile {
                path: "sessions/z/debug.log.1".into(),
                session_id: "z".to_owned(),
                size: 1,
                rotated: true,
                modified: newer,
            },
            SessionLogFile {
                path: "sessions/b/debug.log.1".into(),
                session_id: "b".to_owned(),
                size: 1,
                rotated: true,
                modified: older,
            },
            SessionLogFile {
                path: "sessions/a/debug.log.1".into(),
                session_id: "a".to_owned(),
                size: 1,
                rotated: true,
                modified: older,
            },
            SessionLogFile {
                path: "sessions/c/debug.log".into(),
                session_id: "c".to_owned(),
                size: 1,
                rotated: false,
                modified: UNIX_EPOCH,
            },
        ];

        order_session_logs_for_pruning(&mut logs);

        let paths = logs
            .iter()
            .map(|log| log.path.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        assert_eq!(
            paths,
            [
                "sessions/a/debug.log.1",
                "sessions/b/debug.log.1",
                "sessions/z/debug.log.1",
                "sessions/c/debug.log",
            ]
        );
    }
}
