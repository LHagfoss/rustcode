//! Debounced history writes, guarded overwrites, store reads, and session ID generation.

use crate::write_atomic;
use rustcode_core::{ChatMessage, History};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, OnceLock, atomic::AtomicU64, atomic::Ordering};
use std::time::Duration;

const HISTORY_WRITE_DEBOUNCE: Duration = Duration::from_millis(250);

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

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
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
pub(crate) mod read_metrics {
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
pub(crate) fn read_transcript(path: &Path) -> std::io::Result<String> {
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
pub(crate) fn read_workspace_record(path: &Path) -> std::io::Result<Vec<u8>> {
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
pub(crate) fn read_store_text(path: &Path) -> std::io::Result<String> {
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
pub(crate) fn read_store_file(path: &Path) -> std::io::Result<Vec<u8>> {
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
                // UUIDv7-shaped: the first 48 bits are milliseconds since the
                // epoch, followed by the version and RFC 9562 variant bits.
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

/// What a history file looked like when this process last loaded or wrote
/// it: modification time and length, `None` while it does not exist.
type HistoryStamp = Option<(std::time::SystemTime, u64)>;

fn history_stamp(path: &Path) -> HistoryStamp {
    let metadata = std::fs::metadata(path).ok()?;
    Some((metadata.modified().ok()?, metadata.len()))
}

enum HistoryGuard {
    /// Writes go ahead while the file still looks like this.
    Expect(HistoryStamp),
    /// Another process changed the file: this one never writes it again.
    Diverged,
}

fn guarded_histories() -> &'static Mutex<HashMap<PathBuf, HistoryGuard>> {
    static GUARDED: OnceLock<Mutex<HashMap<PathBuf, HistoryGuard>>> = OnceLock::new();
    GUARDED.get_or_init(|| Mutex::new(HashMap::new()))
}

/// From now on, write `path` only over the version this process last loaded
/// or wrote. Call it just before loading the history. A process that may
/// outlive its claim on a session (a remote session owner left waiting on a
/// device) keeps its stale copy instead of replacing what another process
/// saved since; the refusal is reported once on standard error.
pub fn guard_history_file(path: &Path) {
    lock(guarded_histories()).insert(
        path.to_path_buf(),
        HistoryGuard::Expect(history_stamp(path)),
    );
}

pub fn write_history_file(path: &Path, history: &[ChatMessage]) {
    let mut guarded = lock(guarded_histories());
    match guarded.get(path) {
        Some(HistoryGuard::Diverged) => return,
        Some(HistoryGuard::Expect(expected)) if history_stamp(path) != *expected => {
            eprintln!(
                "{}: changed by another process since this one loaded it; \
                 not overwriting it with this process's copy",
                path.display()
            );
            guarded.insert(path.to_path_buf(), HistoryGuard::Diverged);
            return;
        }
        _ => {}
    }
    write_history_file_unguarded(path, history);
    if let Some(guard) = guarded.get_mut(path) {
        *guard = HistoryGuard::Expect(history_stamp(path));
    }
}

/// Write `name` in a thread's folder, which must exist: a scratch request's
/// folder is never created (`is_scratch_session_id`).
pub(crate) fn write_session_file(
    directory: &Path,
    name: &str,
    bytes: &[u8],
) -> std::io::Result<()> {
    if !directory.is_dir() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            format!("{} does not exist", directory.display()),
        ));
    }
    write_atomic(&directory.join(name), bytes)
}

pub(crate) fn write_history_file_unguarded(path: &Path, history: &[ChatMessage]) {
    let written = serde_json::to_vec(history)
        .map_err(std::io::Error::other)
        .and_then(|json| {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            write_atomic(path, &json)
        });
    report_history_write(path, written);
}

/// Called once when a history file stops being written, with the path and
/// why, and not again for that path until a write of it succeeds.
pub type HistoryWriteFailureHook = fn(&Path, &std::io::Error);

static HISTORY_WRITE_FAILURE_HOOK: OnceLock<HistoryWriteFailureHook> = OnceLock::new();

/// Report history files that cannot be written (a full disk, a read-only
/// folder) through `hook` as well as on standard error. The first call wins.
pub fn on_history_write_failure(hook: HistoryWriteFailureHook) {
    let _ = HISTORY_WRITE_FAILURE_HOOK.set(hook);
}

fn failing_histories() -> &'static Mutex<std::collections::HashSet<PathBuf>> {
    static FAILING: OnceLock<Mutex<std::collections::HashSet<PathBuf>>> = OnceLock::new();
    FAILING.get_or_init(Default::default)
}

/// Whether the last write of `path` failed.
pub fn history_write_failing(path: &Path) -> bool {
    lock(failing_histories()).contains(path)
}

fn report_history_write(path: &Path, written: std::io::Result<()>) {
    let mut failing = lock(failing_histories());
    match written {
        Ok(()) => {
            failing.remove(path);
        }
        Err(error) => {
            if !failing.insert(path.to_path_buf()) {
                return;
            }
            drop(failing);
            eprintln!("{}: history not saved: {error}", path.display());
            if let Some(hook) = HISTORY_WRITE_FAILURE_HOOK.get() {
                hook(path, &error);
            }
        }
    }
}
