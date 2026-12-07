//! Idle-process tracking and background reaping for external harness sessions.

use super::helpers::waited;
use super::{CAP_MIN_IDLE, ExternalSession};
use crate::harness::pressure::Pressure;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock, Weak};
use std::time::Duration;

/// How often the idle reaper looks. A pass costs one `try_lock` per open
/// thread and starts no work.
const REAP_INTERVAL: Duration = Duration::from_secs(60);

/// The clock the idle reaper reads: when the thread last did anything, whether
/// a turn is in flight, and whether its process was stopped to be resumed
/// later. Shared with the output pump, which sees every update, permission
/// request and answer.
#[derive(Debug)]
pub(super) struct IdleState {
    last: StdMutex<tokio::time::Instant>,
    turn: AtomicBool,
    sleeping: AtomicBool,
}

/// One turn, as the idle reaper sees it: dropping it ends the turn, whichever
/// way the turn leaves (a cancel, a failure, or an unwind).
pub(super) struct TurnMark(Arc<IdleState>);

impl Drop for TurnMark {
    fn drop(&mut self) {
        self.0.turn.store(false, Ordering::Release);
        self.0.touch();
    }
}

impl IdleState {
    pub(super) fn share() -> Arc<Self> {
        Arc::new(Self {
            last: StdMutex::new(tokio::time::Instant::now()),
            turn: AtomicBool::new(false),
            sleeping: AtomicBool::new(false),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, tokio::time::Instant> {
        self.last.lock().unwrap_or_else(|error| error.into_inner())
    }

    /// The thread did something: a prompt, a load, an update, an answer.
    pub(super) fn touch(&self) {
        *self.lock() = tokio::time::Instant::now();
    }

    /// When the thread last did anything; the reaper measures its idle time
    /// from here.
    fn last(&self) -> tokio::time::Instant {
        *self.lock()
    }

    pub(super) fn begin_turn(self: &Arc<Self>) -> TurnMark {
        self.turn.store(true, Ordering::Release);
        self.touch();
        TurnMark(Arc::clone(self))
    }

    /// Back from a reaped process; whether it was asleep.
    pub(super) fn wake(&self) -> bool {
        self.sleeping.swap(false, Ordering::Acquire)
    }
}

/// Every external thread this engine has open, so the idle reaper can find one
/// no client is using. Weak: a closed thread drops out by itself.
fn open_threads() -> &'static StdMutex<Vec<Weak<ExternalSession>>> {
    static OPEN: OnceLock<StdMutex<Vec<Weak<ExternalSession>>>> = OnceLock::new();
    OPEN.get_or_init(Default::default)
}

/// Note a thread for the idle reaper, and start the reaper the first time a
/// thread is opened.
pub(super) fn register(session: &Arc<ExternalSession>) {
    let mut open = open_threads()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    open.retain(|known| known.strong_count() > 0);
    open.push(Arc::downgrade(session));
    drop(open);
    start_reaper();
}

/// The reaper itself: one pass a minute for as long as the engine runs. It is
/// started once and reads the user's settings on every pass, so turning it off
/// and on again needs no restart.
fn start_reaper() {
    static STARTED: OnceLock<()> = OnceLock::new();
    if STARTED.set(()).is_err() {
        return;
    }
    // Threads are opened from async request handlers; a thread opened outside a
    // runtime (a test) simply has no reaper.
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    handle.spawn(async {
        loop {
            tokio::time::sleep(REAP_INTERVAL).await;
            reap_pass();
        }
    });
}

/// One pass with the user's settings (`[harness_defaults]`, `config.rs`).
fn reap_pass() {
    let timeout = crate::harness::config::idle_timeout();
    let cap = crate::harness::config::max_live_harnesses();
    if timeout.is_none() && cap.is_none() {
        return;
    }
    // Read only when a cap may need it: the machine's counters cost a syscall or two.
    let pressure = if cap.is_some() {
        crate::harness::pressure::current()
    } else {
        Pressure::Unknown
    };
    let sessions = {
        let mut open = open_threads()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        open.retain(|known| known.strong_count() > 0);
        open.iter().filter_map(Weak::upgrade).collect::<Vec<_>>()
    };
    reap_once(&sessions, timeout, cap, pressure);
}

/// Why the reaper stops one idle process, or `None` to leave it running.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Eviction {
    /// Idle for the whole idle timeout.
    Idle,
    /// More processes than the cap, and the machine is short of memory.
    Memory,
    /// More processes than the cap, the process has been idle for
    /// [`CAP_MIN_IDLE`], or the machine did not say how it is on memory.
    Cap,
}

impl Eviction {
    pub(crate) fn reason(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Memory => "memory",
            Self::Cap => "cap",
        }
    }
}

/// Whether a process idle for `quiet` is stopped, with `running` processes
/// alive against `cap`. The idle timeout always applies. The cap alone stops
/// only a process idle for [`CAP_MIN_IDLE`] while memory is plentiful, so a
/// thread the user left a few minutes ago is not evicted for being the 13th;
/// under memory pressure, or with no reading of it, the least recently used go
/// at once, as they did before.
pub(crate) fn eviction(
    quiet: Duration,
    running: usize,
    timeout: Option<Duration>,
    cap: Option<usize>,
    pressure: Pressure,
) -> Option<Eviction> {
    if timeout.is_some_and(|timeout| quiet >= timeout) {
        return Some(Eviction::Idle);
    }
    if !cap.is_some_and(|cap| running > cap) {
        return None;
    }
    match pressure {
        Pressure::High => Some(Eviction::Memory),
        Pressure::Unknown => Some(Eviction::Cap),
        Pressure::Low => (quiet >= CAP_MIN_IDLE).then_some(Eviction::Cap),
    }
}

/// Stop the processes that have been idle for `timeout`, then — while more than
/// `cap` run — the least recently used ones that [`eviction`] allows. Answers
/// the threads whose process was stopped, so a caller (or a test) can say which.
pub(crate) fn reap_once(
    sessions: &[Arc<ExternalSession>],
    timeout: Option<Duration>,
    cap: Option<usize>,
    pressure: Pressure,
) -> Vec<String> {
    let now = tokio::time::Instant::now();
    let mut idle = sessions
        .iter()
        .filter_map(|session| session.idle_since().map(|since| (since, session)))
        .collect::<Vec<_>>();
    // Least recently used first, so the cap takes the oldest of them.
    idle.sort_by_key(|(since, _)| *since);
    let mut running = sessions.iter().filter(|session| session.running()).count();
    let mut reaped = Vec::new();
    for (since, session) in idle {
        let quiet = now.saturating_duration_since(since);
        let Some(why) = eviction(quiet, running, timeout, cap, pressure) else {
            continue;
        };
        if session.reap(why, quiet, running, pressure) {
            running = running.saturating_sub(1);
            reaped.push(session.id.clone());
        }
    }
    reaped
}

impl ExternalSession {
    /// Since when nothing happened on this thread, when the idle reaper may stop
    /// its process: no turn and no request waiting on the user, no background
    /// work, and a process there is to stop.
    ///
    /// A tool call the last turn left open is not counted: the turn ended, so
    /// nothing of it runs any more, and a harness's own work reports itself as
    /// background activity instead.
    fn idle_since(&self) -> Option<tokio::time::Instant> {
        if self.closed.load(Ordering::Acquire) || self.idle.turn.load(Ordering::Acquire) {
            return None;
        }
        if self.progress.awaiting_user() || self.progress.background_running() {
            return None;
        }
        // Only a thread the next prompt can resume: without the harness's own
        // session id, stopping the process would lose the conversation.
        if self
            .record()
            .native_session_id
            .as_deref()
            .is_none_or(str::is_empty)
        {
            return None;
        }
        self.running().then(|| self.idle.last())
    }

    /// Whether the idle reaper stopped this thread's process and the next
    /// prompt starts a new one (`ensure_started`).
    #[cfg(test)]
    pub(crate) fn sleeping(&self) -> bool {
        self.idle.sleeping.load(Ordering::Acquire)
    }

    /// Stop this thread's harness process the way closing the thread does, and
    /// keep everything the next prompt needs to resume the harness's own
    /// session: `harness.json` still names its native session id, account,
    /// model and effort. The thread is asleep, not crashed — nothing is sent to
    /// the client and no turn fails.
    fn reap(&self, why: Eviction, quiet: Duration, live: usize, pressure: Pressure) -> bool {
        // A running turn holds `turn` for as long as it runs, so this can never
        // cut one off; a turn that starts now simply gets a new process.
        let Ok(_turn) = self.turn.try_lock() else {
            return false;
        };
        if self.closed.load(Ordering::Acquire) || self.idle.turn.load(Ordering::Acquire) {
            return false;
        }
        if self.progress.awaiting_user() || self.progress.background_running() {
            return false;
        }
        let Some(adapter) = self
            .adapter
            .try_lock()
            .ok()
            .and_then(|mut slot| slot.take())
        else {
            return false;
        };
        // Read before the process goes: a tool call the last turn left open is
        // work the stop cuts off, which a reap that finds none does not.
        let work_in_flight = self.progress.open_tools() > 0;
        // A process that had already gone needs no reaping; the next prompt
        // restarts it anyway.
        let alive = adapter.is_alive();
        adapter.kill();
        self.progress.reset();
        if !alive {
            return false;
        }
        self.idle.sleeping.store(true, Ordering::Release);
        crate::logger::operational_event(
            "harness.reaped",
            serde_json::json!({
                "session_id": self.id,
                "harness": self.harness.id,
                "native_session_id": self.record().native_session_id,
                "reason": why.reason(),
                "idle_ms": quiet.as_millis() as u64,
                "work_in_flight": work_in_flight,
                "pressure": pressure.label(),
                "live": live,
            }),
        );
        crate::dbg_log_for_session!(
            self.id,
            "harness {} idle for {} ({}{}); process stopped, the next message resumes its session",
            self.harness.id,
            waited(quiet),
            why.reason(),
            if work_in_flight {
                ", work in flight"
            } else {
                ""
            }
        );
        true
    }
}
