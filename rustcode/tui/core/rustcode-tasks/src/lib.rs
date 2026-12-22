//! Dependency-neutral background command task management.
//!
//! This crate owns the task lifecycle and event delivery, but deliberately
//! does not know about the application UI, sessions, configuration, or
//! network stack.  The process terminator is injected by the application so
//! platform-specific process-control policy remains at the integration
//! boundary.

use rustcode_command::{CommandOutput, CommandRequest, StartedCallback};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::sync::{Arc, Mutex, Weak};
use std::thread;
use std::time::Instant;

/// Opaque identity for one background task.
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct TaskId(String);

impl TaskId {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl AsRef<str> for TaskId {
    fn as_ref(&self) -> &str {
        self.as_str()
    }
}

impl From<String> for TaskId {
    fn from(value: String) -> Self {
        Self::new(value)
    }
}

impl From<&str> for TaskId {
    fn from(value: &str) -> Self {
        Self::new(value)
    }
}

impl fmt::Display for TaskId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Identity for the logical session that owns a task.
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct SessionId(String);

impl SessionId {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl AsRef<str> for SessionId {
    fn as_ref(&self) -> &str {
        self.as_str()
    }
}

impl From<String> for SessionId {
    fn from(value: String) -> Self {
        Self::new(value)
    }
}

impl From<&str> for SessionId {
    fn from(value: &str) -> Self {
        Self::new(value)
    }
}

impl fmt::Display for SessionId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Input needed to create a background task.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaskSpec {
    pub session_id: SessionId,
    pub command: String,
    pub request: CommandRequest,
    /// Provider/tool correlation ID, when the caller has one.
    pub call_id: Option<String>,
    /// Whether the application should wake its session when this task ends.
    pub notify_on_complete: bool,
    /// Optional full-output log captured while the command runs.
    pub output_log: Option<std::path::PathBuf>,
}

/// Gate terminal publication until an integration has exposed the task's
/// initial in-progress state. The timeout guarantees a failed publisher
/// cannot strand a detached worker indefinitely.
#[derive(Clone)]
pub struct TaskStartBarrier {
    state: Arc<(Mutex<BarrierState>, std::sync::Condvar)>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BarrierState {
    Held,
    Released,
    Discarded,
}

impl TaskStartBarrier {
    pub fn new() -> Self {
        Self {
            state: Arc::new((Mutex::new(BarrierState::Held), std::sync::Condvar::new())),
        }
    }

    /// Release the gate. Releasing more than once is harmless, and a
    /// discarded gate stays discarded.
    pub fn release(&self) {
        self.settle(BarrierState::Released);
    }

    /// Drop the held terminal event instead of publishing it, for a caller
    /// that hands the task's result over itself. Returns false when the gate
    /// was already released, in which case the event is published as usual.
    pub fn discard(&self) -> bool {
        self.settle(BarrierState::Discarded)
    }

    fn settle(&self, outcome: BarrierState) -> bool {
        let (state, wakeup) = &*self.state;
        let mut state = state.lock().expect("task start barrier mutex poisoned");
        if *state != BarrierState::Held {
            return false;
        }
        *state = outcome;
        wakeup.notify_all();
        true
    }

    fn is_released(&self) -> bool {
        let (state, _) = &*self.state;
        *state.lock().expect("task start barrier mutex poisoned") == BarrierState::Released
    }

    /// Block until the gate is settled; returns whether to publish.
    fn wait(&self) -> bool {
        const MAX_WAIT: std::time::Duration = std::time::Duration::from_secs(30);
        let (state, wakeup) = &*self.state;
        let state = state.lock().expect("task start barrier mutex poisoned");
        let (state, _) = wakeup
            .wait_timeout_while(state, MAX_WAIT, |state| *state == BarrierState::Held)
            .expect("task start barrier mutex poisoned");
        *state != BarrierState::Discarded
    }
}

impl Default for TaskStartBarrier {
    fn default() -> Self {
        Self::new()
    }
}

impl TaskSpec {
    pub fn new(session_id: impl Into<SessionId>, request: CommandRequest) -> Self {
        Self {
            session_id: session_id.into(),
            command: request.command.clone(),
            request,
            call_id: None,
            notify_on_complete: true,
            output_log: None,
        }
    }

    pub fn with_call_id(mut self, call_id: impl Into<String>) -> Self {
        self.call_id = Some(call_id.into());
        self
    }

    pub fn with_notification(mut self, notify_on_complete: bool) -> Self {
        self.notify_on_complete = notify_on_complete;
        self
    }

    pub fn with_output_log(mut self, path: impl Into<std::path::PathBuf>) -> Self {
        self.output_log = Some(path.into());
        self
    }
}

/// Why a background task reached a terminal state.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TaskTerminalReason {
    Exited { success: bool, code: Option<i32> },
    Signalled { signal: i32 },
    Cancelled,
    SpawnFailed(String),
    Failed(String),
}

/// Retained completion metadata and bounded in-memory output for a task.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaskCompletion {
    pub id: TaskId,
    pub session_id: SessionId,
    pub command: String,
    pub started_at: Instant,
    pub ended_at: Instant,
    pub started_at_unix_ms: u128,
    pub ended_at_unix_ms: u128,
    pub notify_on_complete: bool,
    pub reason: TaskTerminalReason,
    pub output: Option<CommandOutput>,
    pub error: Option<String>,
    pub output_log: Option<std::path::PathBuf>,
    pub log_error: Option<String>,
}

/// State of a task which has not reached a terminal state yet.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TaskState {
    Starting,
    Running {
        pid: u32,
    },
    /// The process terminator is being invoked outside the task-state mutex.
    ///
    /// Keeping this state prevents completion from winning while termination
    /// is in flight; the completion is retained until the termination result
    /// commits the terminal transition.
    Terminating {
        pid: u32,
    },
    /// Cancellation was requested before the child PID was published.
    ///
    /// Once a PID is known, the manager performs the injected termination
    /// operation while holding the state lock and commits cancellation (or
    /// restores `Running` on failure), so there is no post-PID intermediate
    /// state that can race with completion.
    CancelRequested,
}

/// A point-in-time view of a live task.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TaskSnapshot {
    pub id: TaskId,
    pub session_id: SessionId,
    pub command: String,
    pub started_at: Instant,
    pub state: TaskState,
    pub notify_on_complete: bool,
    pub output_log: Option<std::path::PathBuf>,
}

/// Events published by the manager.  Finished and cancelled are terminal;
/// the manager emits at most one of them for each task.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TaskEvent {
    Started {
        id: TaskId,
        session_id: SessionId,
        call_id: Option<String>,
        pid: u32,
    },
    Finished {
        id: TaskId,
        session_id: SessionId,
        call_id: Option<String>,
        command: String,
        output: Result<CommandOutput, String>,
        notify_on_complete: bool,
    },
    Cancelled {
        id: TaskId,
        session_id: SessionId,
        call_id: Option<String>,
        command: String,
        notify_on_complete: bool,
    },
}

impl TaskEvent {
    pub fn task_id(&self) -> &TaskId {
        match self {
            Self::Started { id, .. } | Self::Finished { id, .. } | Self::Cancelled { id, .. } => id,
        }
    }

    pub fn session_id(&self) -> &SessionId {
        match self {
            Self::Started { session_id, .. }
            | Self::Finished { session_id, .. }
            | Self::Cancelled { session_id, .. } => session_id,
        }
    }

    pub fn call_id(&self) -> Option<&str> {
        match self {
            Self::Started { call_id, .. }
            | Self::Finished { call_id, .. }
            | Self::Cancelled { call_id, .. } => call_id.as_deref(),
        }
    }

    pub fn is_terminal(&self) -> bool {
        matches!(self, Self::Finished { .. } | Self::Cancelled { .. })
    }

    pub fn notify_on_complete(&self) -> Option<bool> {
        match self {
            Self::Finished {
                notify_on_complete, ..
            }
            | Self::Cancelled {
                notify_on_complete, ..
            } => Some(*notify_on_complete),
            Self::Started { .. } => None,
        }
    }
}

/// Application-provided process-tree termination operation.
///
/// The manager invokes this while holding its task-state lock.  Implementors
/// should therefore perform only the short, non-blocking signal/request step;
/// waiting for process exit belongs to the command runner.  Returning `true`
/// commits cancellation, while `false` leaves the task running so a natural
/// completion is still reported accurately.
pub trait ProcessTerminator: Send + Sync + 'static {
    fn terminate(&self, pid: u32) -> bool;
}

impl<F> ProcessTerminator for F
where
    F: Fn(u32) -> bool + Send + Sync + 'static,
{
    fn terminate(&self, pid: u32) -> bool {
        self(pid)
    }
}

/// A handle used to identify and inspect one task.
#[derive(Clone, Debug)]
pub struct TaskHandle {
    id: TaskId,
    session_id: SessionId,
}

impl TaskHandle {
    pub fn id(&self) -> &TaskId {
        &self.id
    }

    pub fn session_id(&self) -> &SessionId {
        &self.session_id
    }
}

/// Result of requesting cancellation for one task.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CancelResult {
    /// Cancellation is recorded and will be applied once a PID is known.
    Requested,
    /// Process termination succeeded and the terminal event was committed.
    Cancelled,
    /// The task was already removed after completing.
    AlreadyFinished,
    /// No task has this ID.
    NotFound,
    /// The process termination operation failed; the task remains running.
    Failed,
}

/// Aggregate result for cancelling all tasks in a session.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct CancelSummary {
    /// Tasks that had not published a PID yet; cancellation completes
    /// asynchronously when their runner publishes a PID or exits.
    pub requested: usize,
    /// Tasks that were already running and terminated synchronously.
    pub cancelled: usize,
    pub failed: usize,
    pub already_finished: usize,
}

/// A receiving end of the manager's event stream.
///
/// Each subscription has a bounded queue. A subscriber that falls behind by
/// more than the queue capacity is dropped so task workers never block on an
/// observer that is no longer keeping up.
pub struct TaskSubscription {
    receiver: Receiver<TaskEvent>,
    alive: Arc<AtomicUsize>,
}

impl TaskSubscription {
    pub fn recv(&self) -> Result<TaskEvent, mpsc::RecvError> {
        self.receiver.recv()
    }

    pub fn try_recv(&self) -> Result<TaskEvent, TryRecvError> {
        self.receiver.try_recv()
    }

    /// Blocking receive with a deadline, for wait-style consumers that must
    /// not hand-roll sleep/poll loops around [`Self::try_recv`].
    pub fn recv_timeout(
        &self,
        timeout: std::time::Duration,
    ) -> Result<TaskEvent, mpsc::RecvTimeoutError> {
        self.receiver.recv_timeout(timeout)
    }
}

impl Drop for TaskSubscription {
    fn drop(&mut self) {
        self.alive.store(0, Ordering::Release);
    }
}

struct Subscriber {
    session_id: Option<SessionId>,
    sender: mpsc::SyncSender<TaskEvent>,
    alive: Weak<AtomicUsize>,
}

struct TaskRecord {
    session_id: SessionId,
    call_id: Option<String>,
    command: String,
    started_at: Instant,
    started_at_unix_ms: u128,
    state: TaskState,
    completion: Option<Result<CommandOutput, String>>,
    notify_on_complete: bool,
    output_log: Option<std::path::PathBuf>,
    completion_log_error: Option<String>,
    start_barrier: Option<TaskStartBarrier>,
}

struct Inner {
    tasks: Mutex<HashMap<TaskId, TaskRecord>>,
    subscribers: Mutex<Vec<Subscriber>>,
    terminal_ids: Mutex<TerminalIds>,
    completions: Mutex<VecDeque<TaskCompletion>>,
    /// Serializes the task snapshot check with terminal event publication.
    /// A consumer can therefore perform a final non-blocking drain after a
    /// quiescent check without racing an already-removed task's event.
    publication: Mutex<()>,
    /// Wakes callers waiting for a background process to publish its PID or
    /// reach a terminal state.
    start_wakeup: std::sync::Condvar,
    next_id: AtomicU64,
}

const TERMINAL_ID_CAPACITY: usize = 1024;
const SUBSCRIBER_BUFFER_CAPACITY: usize = 64;
const COMPLETION_CAPACITY: usize = 256;

fn write_task_log(file: &mut std::fs::File, error: &Arc<Mutex<Option<String>>>, bytes: &[u8]) {
    use std::io::Write;
    if let Err(write_error) = file.write_all(bytes) {
        let mut captured = error.lock().expect("task log error mutex poisoned");
        if captured.is_none() {
            *captured = Some(write_error.to_string());
        }
    }
}

fn flush_task_log(file: &mut std::fs::File, error: &Arc<Mutex<Option<String>>>) {
    use std::io::Write;
    if let Err(write_error) = file.flush() {
        let mut captured = error.lock().expect("task log error mutex poisoned");
        if captured.is_none() {
            *captured = Some(write_error.to_string());
        }
    }
}

/// Bounded tombstones let a cancellation racing with completion report
/// `AlreadyFinished` without retaining every task ID forever.
#[derive(Default)]
struct TerminalIds {
    ids: HashSet<TaskId>,
    order: VecDeque<TaskId>,
}

impl TerminalIds {
    fn remember(&mut self, id: TaskId) {
        if !self.ids.insert(id.clone()) {
            return;
        }
        self.order.push_back(id);
        while self.order.len() > TERMINAL_ID_CAPACITY {
            if let Some(expired) = self.order.pop_front() {
                self.ids.remove(&expired);
            }
        }
    }

    fn contains(&self, id: &TaskId) -> bool {
        self.ids.contains(id)
    }
}

/// Thread-safe manager for background command tasks.
#[derive(Clone)]
pub struct TaskManager {
    inner: Arc<Inner>,
    terminator: Arc<dyn ProcessTerminator>,
}

impl TaskManager {
    pub fn new(terminator: Arc<dyn ProcessTerminator>) -> Self {
        Self {
            inner: Arc::new(Inner {
                tasks: Mutex::new(HashMap::new()),
                subscribers: Mutex::new(Vec::new()),
                terminal_ids: Mutex::new(TerminalIds::default()),
                completions: Mutex::new(VecDeque::new()),
                publication: Mutex::new(()),
                start_wakeup: std::sync::Condvar::new(),
                next_id: AtomicU64::new(1),
            }),
            terminator,
        }
    }

    /// Subscribe to every task event.
    pub fn subscribe(&self) -> TaskSubscription {
        self.subscribe_inner(None)
    }

    /// Subscribe only to events belonging to one logical session.
    pub fn subscribe_session(&self, session_id: impl Into<SessionId>) -> TaskSubscription {
        self.subscribe_inner(Some(session_id.into()))
    }

    fn subscribe_inner(&self, session_id: Option<SessionId>) -> TaskSubscription {
        let (sender, receiver) = mpsc::sync_channel(SUBSCRIBER_BUFFER_CAPACITY);
        let alive = Arc::new(AtomicUsize::new(1));
        self.inner
            .subscribers
            .lock()
            .expect("task subscribers mutex poisoned")
            .push(Subscriber {
                session_id,
                sender,
                alive: Arc::downgrade(&alive),
            });
        TaskSubscription { receiver, alive }
    }

    /// Start a command on a detached worker thread.
    pub fn spawn(&self, spec: TaskSpec) -> Result<TaskHandle, String> {
        let id = self.allocate_id();
        self.spawn_with_task_id(id, spec, None)
    }

    /// Start a command with an integration-owned ID.
    ///
    /// This is useful while an application migrates from an existing task
    /// registry and must preserve IDs already visible in transcripts or CLI
    /// output. IDs must be unique among live and recently terminal tasks.
    pub fn spawn_with_id(
        &self,
        id: impl Into<TaskId>,
        spec: TaskSpec,
    ) -> Result<TaskHandle, String> {
        self.spawn_with_task_id(id.into(), spec, None)
    }

    /// Start a task whose terminal event is held until `start_barrier` is
    /// released. This lets protocol adapters publish the initial in-progress
    /// tool result before a very fast command can complete.
    pub fn spawn_with_id_and_start_barrier(
        &self,
        id: impl Into<TaskId>,
        spec: TaskSpec,
        start_barrier: TaskStartBarrier,
    ) -> Result<TaskHandle, String> {
        self.spawn_with_task_id(id.into(), spec, Some(start_barrier))
    }

    /// Read one retained completion only when it belongs to `session_id`.
    pub fn completion(
        &self,
        session_id: impl AsRef<str>,
        id: impl AsRef<str>,
    ) -> Option<TaskCompletion> {
        self.inner
            .completions
            .lock()
            .expect("task completion mutex poisoned")
            .iter()
            .find(|completion| {
                completion.session_id.as_str() == session_id.as_ref()
                    && completion.id.as_str() == id.as_ref()
            })
            .cloned()
    }

    /// Remove and return one retained completion belonging to `session_id`,
    /// for a caller that delivers the result itself and wants no trace of
    /// the task left for status, wait or completion tracking.
    pub fn take_completion(
        &self,
        session_id: impl AsRef<str>,
        id: impl AsRef<str>,
    ) -> Option<TaskCompletion> {
        let mut completions = self
            .inner
            .completions
            .lock()
            .expect("task completion mutex poisoned");
        let index = completions.iter().position(|completion| {
            completion.session_id.as_str() == session_id.as_ref()
                && completion.id.as_str() == id.as_ref()
        })?;
        completions.remove(index)
    }

    /// Return retained completions for one session, oldest first.
    pub fn completions(&self, session_id: impl AsRef<str>) -> Vec<TaskCompletion> {
        self.inner
            .completions
            .lock()
            .expect("task completion mutex poisoned")
            .iter()
            .filter(|completion| completion.session_id.as_str() == session_id.as_ref())
            .cloned()
            .collect()
    }

    /// Wait until the task's child PID has been published, or until the task
    /// reaches a terminal state. This is useful for a sequential tool batch:
    /// a command that follows a background start should not race the worker
    /// thread before it has even spawned the process.
    pub fn wait_until_started(&self, id: impl AsRef<str>, timeout: std::time::Duration) {
        let id = TaskId::new(id.as_ref());
        let deadline = Instant::now() + timeout;
        let mut tasks = self.inner.tasks.lock().expect("task state mutex poisoned");
        loop {
            let still_starting = tasks.get(&id).is_some_and(|task| {
                matches!(task.state, TaskState::Starting | TaskState::CancelRequested)
            });
            if !still_starting {
                return;
            }
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return;
            };
            let (guard, timed_out) = self
                .inner
                .start_wakeup
                .wait_timeout(tasks, remaining)
                .expect("task state mutex poisoned");
            tasks = guard;
            if timed_out.timed_out() {
                return;
            }
        }
    }

    fn spawn_with_task_id(
        &self,
        id: TaskId,
        mut spec: TaskSpec,
        start_barrier: Option<TaskStartBarrier>,
    ) -> Result<TaskHandle, String> {
        spec.request.process_group = true;
        let handle = TaskHandle {
            id: id.clone(),
            session_id: spec.session_id.clone(),
        };
        let barrier_for_error = start_barrier.clone();
        if !self.insert(id.clone(), &spec, start_barrier) {
            if let Some(barrier) = barrier_for_error {
                barrier.release();
            }
            return Err(format!("task ID '{id}' is already in use"));
        }
        let output_log = match spec.output_log.as_ref() {
            Some(path) => {
                if let Some(parent) = path.parent()
                    && let Err(error) = std::fs::create_dir_all(parent)
                {
                    let message = format!("failed to create task log directory: {error}");
                    self.mark_log_unavailable(&id, message.clone());
                    self.finish(&id, Err(message.clone()));
                    return Err(message);
                }
                let mut options = std::fs::OpenOptions::new();
                options.create_new(true).write(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                match options.open(path) {
                    Ok(file) => Some(file),
                    Err(error) => {
                        let message = format!("failed to create task log: {error}");
                        self.mark_log_unavailable(&id, message.clone());
                        self.finish(&id, Err(message.clone()));
                        return Err(message);
                    }
                }
            }
            None => None,
        };

        let manager = self.clone();
        let thread_name = format!("rustcode-task-{}", id);
        let spawn_result = thread::Builder::new().name(thread_name).spawn(move || {
            let started_manager = manager.clone();
            let started_id = id.clone();
            let started: StartedCallback = Arc::new(move |pid| {
                started_manager.child_started(&started_id, pid);
            });
            let log_error = Arc::new(Mutex::new(None::<String>));
            let progress: Option<rustcode_command::ProgressCallback> = output_log.map(|file| {
                let file = Arc::new(Mutex::new((file, None::<bool>)));
                let callback_error = Arc::clone(&log_error);
                Arc::new(move |bytes: &[u8], stderr: bool| {
                    let mut state = file.lock().expect("task output log mutex poisoned");
                    if state.1 != Some(stderr) {
                        if state.1.is_some() {
                            write_task_log(&mut state.0, &callback_error, b"\n");
                        }
                        let label: &[u8] = if stderr { b"[stderr]\n" } else { b"[stdout]\n" };
                        write_task_log(&mut state.0, &callback_error, label);
                        state.1 = Some(stderr);
                    }
                    write_task_log(&mut state.0, &callback_error, bytes);
                    flush_task_log(&mut state.0, &callback_error);
                }) as rustcode_command::ProgressCallback
            });
            let result = catch_unwind(AssertUnwindSafe(|| {
                rustcode_command::run_until_exit(&spec.request, progress, Some(started))
            }));
            let log_error = log_error
                .lock()
                .expect("task log error mutex poisoned")
                .clone();
            match result {
                Ok(output) => manager.finish_with_log_error(&id, output, log_error),
                Err(_) => manager.finish_with_log_error(
                    &id,
                    Err("background command runner panicked".to_string()),
                    log_error,
                ),
            }
        });

        if let Err(error) = spawn_result {
            if let Some(barrier) = barrier_for_error {
                barrier.release();
            }
            self.finish(
                &handle.id,
                Err(format!("failed to start task thread: {error}")),
            );
            return Err(format!("failed to start task thread: {error}"));
        }
        Ok(handle)
    }

    /// Return all live tasks for a session, ordered by creation time.
    pub fn list(&self, session_id: impl AsRef<str>) -> Vec<TaskSnapshot> {
        let session_id = session_id.as_ref();
        let mut tasks: Vec<_> = self
            .inner
            .tasks
            .lock()
            .expect("task state mutex poisoned")
            .iter()
            .filter(|(_, task)| task.session_id.as_str() == session_id)
            .map(|(id, task)| TaskSnapshot {
                id: id.clone(),
                session_id: task.session_id.clone(),
                command: task.command.clone(),
                started_at: task.started_at,
                state: task.state,
                notify_on_complete: task.notify_on_complete,
                output_log: task.output_log.clone(),
            })
            .collect();
        tasks.sort_by_key(|task| task.started_at);
        tasks
    }

    pub fn has_running(&self, session_id: impl AsRef<str>) -> bool {
        let _publication = self
            .inner
            .publication
            .lock()
            .expect("task publication mutex poisoned");
        !self.list(session_id).is_empty()
    }

    /// Request cancellation of one task.
    pub fn cancel(&self, id: impl AsRef<str>) -> CancelResult {
        let id = TaskId::new(id.as_ref());
        let terminate_pid = {
            let mut tasks = self.inner.tasks.lock().expect("task state mutex poisoned");
            let Some(task) = tasks.get_mut(&id) else {
                return if self
                    .inner
                    .terminal_ids
                    .lock()
                    .expect("terminal task IDs mutex poisoned")
                    .contains(&id)
                {
                    CancelResult::AlreadyFinished
                } else {
                    CancelResult::NotFound
                };
            };
            match task.state {
                TaskState::Starting => {
                    task.state = TaskState::CancelRequested;
                    return CancelResult::Requested;
                }
                TaskState::Running { pid } => {
                    task.state = TaskState::Terminating { pid };
                    pid
                }
                TaskState::Terminating { .. } | TaskState::CancelRequested => {
                    return CancelResult::Requested;
                }
            }
        };

        let terminated = catch_unwind(AssertUnwindSafe(|| {
            self.terminator.terminate(terminate_pid)
        }))
        .unwrap_or(false);
        self.finish_termination(&id, terminated, false)
    }

    /// Request cancellation only when the task belongs to `session_id`.
    ///
    /// Task IDs are usually generated globally, but integrations may supply
    /// legacy IDs. Checking ownership at the manager boundary prevents a
    /// caller in one session from killing a same-named task in another.
    pub fn cancel_in_session(
        &self,
        session_id: impl AsRef<str>,
        id: impl AsRef<str>,
    ) -> CancelResult {
        let id = TaskId::new(id.as_ref());
        {
            let tasks = self.inner.tasks.lock().expect("task state mutex poisoned");
            if !tasks
                .get(&id)
                .is_some_and(|task| task.session_id.as_str() == session_id.as_ref())
            {
                return CancelResult::NotFound;
            }
        }
        self.cancel(id)
    }

    /// Request cancellation for all live tasks belonging to one session.
    pub fn cancel_session(&self, session_id: impl AsRef<str>) -> CancelSummary {
        let ids: Vec<_> = self
            .list(session_id)
            .into_iter()
            .map(|task| task.id)
            .collect();
        let mut summary = CancelSummary::default();
        for id in ids {
            match self.cancel(&id) {
                CancelResult::Requested => summary.requested += 1,
                CancelResult::Cancelled => summary.cancelled += 1,
                CancelResult::Failed => summary.failed += 1,
                CancelResult::AlreadyFinished => summary.already_finished += 1,
                CancelResult::NotFound => {}
            }
        }
        summary
    }

    fn allocate_id(&self) -> TaskId {
        let sequence = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        TaskId::new(format!("task_{sequence}"))
    }

    fn insert(&self, id: TaskId, spec: &TaskSpec, start_barrier: Option<TaskStartBarrier>) -> bool {
        let mut tasks = self.inner.tasks.lock().expect("task state mutex poisoned");
        if tasks.contains_key(&id) {
            return false;
        }
        if self
            .inner
            .terminal_ids
            .lock()
            .expect("terminal task IDs mutex poisoned")
            .contains(&id)
        {
            return false;
        }
        tasks.insert(
            id,
            TaskRecord {
                session_id: spec.session_id.clone(),
                call_id: spec.call_id.clone(),
                command: spec.command.clone(),
                started_at: Instant::now(),
                started_at_unix_ms: std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis(),
                state: TaskState::Starting,
                completion: None,
                notify_on_complete: spec.notify_on_complete,
                output_log: spec.output_log.clone(),
                completion_log_error: None,
                start_barrier,
            },
        );
        true
    }

    fn child_started(&self, id: &TaskId, pid: u32) {
        let mut started_event = None;
        let cancel_before_pid = {
            let mut tasks = self.inner.tasks.lock().expect("task state mutex poisoned");
            let Some(task) = tasks.get_mut(id) else {
                return;
            };
            match task.state {
                TaskState::Starting => {
                    task.state = TaskState::Running { pid };
                    started_event = Some(TaskEvent::Started {
                        id: id.clone(),
                        session_id: task.session_id.clone(),
                        call_id: task.call_id.clone(),
                        pid,
                    });
                    false
                }
                TaskState::CancelRequested => {
                    task.state = TaskState::Terminating { pid };
                    true
                }
                TaskState::Terminating { .. } | TaskState::Running { .. } => false,
            }
        };
        self.inner.start_wakeup.notify_all();
        if let Some(event) = started_event {
            self.publish(event);
        }
        if cancel_before_pid {
            let terminated =
                catch_unwind(AssertUnwindSafe(|| self.terminator.terminate(pid))).unwrap_or(false);
            let _ = self.finish_termination(id, terminated, true);
        }
    }

    fn finish_termination(
        &self,
        id: &TaskId,
        terminated: bool,
        publish_started_on_failure: bool,
    ) -> CancelResult {
        let (result, event, barrier) = {
            let mut tasks = self.inner.tasks.lock().expect("task state mutex poisoned");
            let Some(task) = tasks.get_mut(id) else {
                return CancelResult::AlreadyFinished;
            };
            if !matches!(task.state, TaskState::Terminating { .. }) {
                return CancelResult::NotFound;
            }
            if terminated {
                let task = tasks.remove(id).expect("task was just observed");
                self.remember_terminal(id);
                self.retain_completion(id, &task, None, true, task.completion_log_error.clone());
                (
                    CancelResult::Cancelled,
                    Some(TaskEvent::Cancelled {
                        id: id.clone(),
                        session_id: task.session_id,
                        call_id: task.call_id,
                        command: task.command,
                        notify_on_complete: task.notify_on_complete,
                    }),
                    task.start_barrier,
                )
            } else if let Some(output) = task.completion.take() {
                let task = tasks.remove(id).expect("task was just observed");
                self.remember_terminal(id);
                self.retain_completion(
                    id,
                    &task,
                    Some(output.clone()),
                    false,
                    task.completion_log_error.clone(),
                );
                (
                    CancelResult::Failed,
                    Some(TaskEvent::Finished {
                        id: id.clone(),
                        session_id: task.session_id,
                        call_id: task.call_id,
                        command: task.command,
                        output,
                        notify_on_complete: task.notify_on_complete,
                    }),
                    task.start_barrier,
                )
            } else {
                let TaskState::Terminating { pid } = task.state else {
                    unreachable!();
                };
                task.state = TaskState::Running { pid };
                (
                    CancelResult::Failed,
                    publish_started_on_failure.then(|| TaskEvent::Started {
                        id: id.clone(),
                        session_id: task.session_id.clone(),
                        call_id: task.call_id.clone(),
                        pid,
                    }),
                    None,
                )
            }
        };
        if let Some(event) = event {
            self.publish_after_barrier(event, barrier);
        }
        result
    }

    fn finish(&self, id: &TaskId, output: Result<CommandOutput, String>) {
        self.finish_with_log_error(id, output, None);
    }

    fn finish_with_log_error(
        &self,
        id: &TaskId,
        output: Result<CommandOutput, String>,
        log_error: Option<String>,
    ) {
        let (event, barrier) = {
            let mut tasks = self.inner.tasks.lock().expect("task state mutex poisoned");
            let Some(task) = tasks.get_mut(id) else {
                return;
            };
            if matches!(task.state, TaskState::Terminating { .. }) {
                if task.completion.is_none() {
                    task.completion = Some(output);
                    task.completion_log_error = log_error;
                }
                return;
            }
            let task = tasks.remove(id).expect("task was just observed");
            self.remember_terminal(id);
            let barrier = task.start_barrier.clone();
            let cancelled = matches!(task.state, TaskState::CancelRequested);
            self.retain_completion(
                id,
                &task,
                (!cancelled).then(|| output.clone()),
                cancelled,
                log_error,
            );
            let event = if cancelled {
                TaskEvent::Cancelled {
                    id: id.clone(),
                    session_id: task.session_id,
                    call_id: task.call_id,
                    command: task.command,
                    notify_on_complete: task.notify_on_complete,
                }
            } else {
                TaskEvent::Finished {
                    id: id.clone(),
                    session_id: task.session_id,
                    call_id: task.call_id,
                    command: task.command,
                    output,
                    notify_on_complete: task.notify_on_complete,
                }
            };
            (event, barrier)
        };
        self.inner.start_wakeup.notify_all();
        self.publish_after_barrier(event, barrier);
    }

    fn publish_after_barrier(&self, event: TaskEvent, barrier: Option<TaskStartBarrier>) {
        let Some(barrier) = barrier.filter(|barrier| !barrier.is_released()) else {
            self.publish(event);
            return;
        };
        let manager = self.clone();
        thread::Builder::new()
            .name("rustcode-task-terminal-barrier".to_owned())
            .spawn(move || {
                if barrier.wait() {
                    manager.publish(event);
                }
            })
            .expect("failed to spawn task terminal barrier worker");
    }

    fn retain_completion(
        &self,
        id: &TaskId,
        task: &TaskRecord,
        output: Option<Result<CommandOutput, String>>,
        cancelled: bool,
        log_error: Option<String>,
    ) {
        let reason = if cancelled {
            TaskTerminalReason::Cancelled
        } else {
            match output
                .as_ref()
                .expect("non-cancelled completion has output")
            {
                Ok(output) if let Some(signal) = output.signal => {
                    TaskTerminalReason::Signalled { signal }
                }
                Ok(output) => TaskTerminalReason::Exited {
                    success: output.success,
                    code: output.exit_code,
                },
                Err(error)
                    if error.starts_with("failed to spawn process:")
                        || error.starts_with("failed to start task thread:")
                        || error.starts_with("failed to create task log")
                        || error.starts_with("failed to protect task log") =>
                {
                    TaskTerminalReason::SpawnFailed(error.clone())
                }
                Err(error) => TaskTerminalReason::Failed(error.clone()),
            }
        };
        let (output, error) = match output {
            Some(Ok(output)) => (Some(output), None),
            Some(Err(error)) => (None, Some(error)),
            None => (None, None),
        };
        let completion = TaskCompletion {
            id: id.clone(),
            session_id: task.session_id.clone(),
            command: task.command.clone(),
            started_at: task.started_at,
            ended_at: Instant::now(),
            started_at_unix_ms: task.started_at_unix_ms,
            ended_at_unix_ms: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis(),
            notify_on_complete: task.notify_on_complete,
            reason,
            output,
            error,
            output_log: task.output_log.clone(),
            log_error: log_error.or_else(|| task.completion_log_error.clone()),
        };
        let mut completions = self
            .inner
            .completions
            .lock()
            .expect("task completion mutex poisoned");
        completions.push_back(completion);
        while completions.len() > COMPLETION_CAPACITY {
            completions.pop_front();
        }
    }

    fn publish(&self, event: TaskEvent) {
        let _publication = self
            .inner
            .publication
            .lock()
            .expect("task publication mutex poisoned");
        let mut subscribers = self
            .inner
            .subscribers
            .lock()
            .expect("task subscribers mutex poisoned");
        subscribers.retain(|subscriber| {
            let Some(alive) = subscriber.alive.upgrade() else {
                return false;
            };
            if alive.load(Ordering::Acquire) == 0 {
                return false;
            }
            if subscriber
                .session_id
                .as_ref()
                .is_some_and(|session_id| session_id != event.session_id())
            {
                return true;
            }
            subscriber.sender.try_send(event.clone()).is_ok()
        });
    }

    fn remember_terminal(&self, id: &TaskId) {
        self.inner
            .terminal_ids
            .lock()
            .expect("terminal task IDs mutex poisoned")
            .remember(id.clone());
    }

    fn mark_log_unavailable(&self, id: &TaskId, error: String) {
        if let Some(task) = self
            .inner
            .tasks
            .lock()
            .expect("task state mutex poisoned")
            .get_mut(id)
        {
            task.output_log = None;
            task.completion_log_error = Some(error);
        }
    }

    #[cfg(test)]
    fn register_for_test(&self, session_id: &str, command: &str) -> TaskId {
        let id = self.allocate_id();
        self.insert(
            id.clone(),
            &TaskSpec {
                session_id: SessionId::new(session_id),
                command: command.to_owned(),
                request: test_request(command),
                call_id: None,
                notify_on_complete: true,
                output_log: None,
            },
            None,
        );
        id
    }

    #[cfg(test)]
    fn mark_started_for_test(&self, id: &TaskId, pid: u32) {
        self.child_started(id, pid);
    }

    #[cfg(test)]
    fn finish_for_test(&self, id: &TaskId, output: Result<CommandOutput, String>) {
        self.finish(id, output);
    }

    #[cfg(test)]
    fn subscriber_count_for_test(&self) -> usize {
        self.inner
            .subscribers
            .lock()
            .expect("task subscribers mutex poisoned")
            .len()
    }
}

#[cfg(test)]
fn test_request(command: &str) -> CommandRequest {
    CommandRequest {
        command: command.to_owned(),
        status_command: None,
        sandboxed_shell: false,
        cwd: None,
        env: Vec::new(),
        timeout: std::time::Duration::from_secs(5),
        process_group: true,
        inherited_fds: Vec::new(),
    }
}

#[cfg(test)]
#[path = "lib_tests.rs"]
mod tests;
