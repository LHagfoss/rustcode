//! One thread running on an external harness: the harness process (started
//! on demand and restarted after it dies), the turn in flight, and the
//! transcript recorded with the thread.

mod adapter;
#[path = "checkpoint.rs"]
mod checkpoint;
mod helpers;
mod model_notice;
mod output;
#[cfg(test)]
#[path = "reap_tests.rs"]
mod reap_tests;
mod reaper;
#[cfg(test)]
pub(crate) mod test_support;
#[cfg(test)]
mod tests;
mod turn;
mod turn_timing;
mod usage;

pub(crate) use adapter::{Adapter, list_models, offline_config_options};
pub(crate) use helpers::{
    account_config_dir, compaction_error_kind, prepend_text, prompt_text, recorded_prompt_text,
};
#[cfg(test)]
pub(crate) use reaper::{Eviction, eviction, reap_once};

use super::store::{self, HarnessRecord};
use super::transcript::Transcript;
use super::{ResolvedHarness, watchdog};
use agent_client_protocol::schema::v1::{
    ContentBlock, RequestPermissionRequest, RequestPermissionResponse, SessionConfigOption,
    SessionUpdate,
};
use helpers::unsupported_option;
use output::persist_transcript;
use reaper::{IdleState, register};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::sync::{Mutex, Notify, mpsc, oneshot};

/// How long a harness has to stop after `session/cancel` before it is
/// killed and the turn ends as cancelled.
pub(crate) const CANCEL_GRACE: Duration = Duration::from_secs(5);
/// How long starting a harness (process, handshake, session) may take.
/// `npx` may download its package the first time.
pub(crate) const START_TIMEOUT: Duration = Duration::from_secs(120);
/// How often a running turn's own log is re-read for the client's context
/// gauge (`follow_live_usage`). A poll that finds an unchanged log costs one
/// `stat`.
pub(crate) const LIVE_USAGE_INTERVAL: Duration = Duration::from_secs(3);
/// How long a thread keeps its harness process with no turn, no request
/// waiting on the user and no client activity before the engine stops it:
/// `[harness_defaults].idle_timeout_minutes`, 0 turning the reaper off.
pub(crate) const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// The most harness processes the engine keeps running
/// (`[harness_defaults].max_live_harnesses`); above it the least recently used
/// are stopped first, once they have been idle for [`CAP_MIN_IDLE`] or the
/// machine is short of memory.
pub(crate) const DEFAULT_MAX_LIVE: usize = 12;
/// How long a process must have been idle before the cap alone may stop it.
/// Under 30 minutes it keeps its state and its prompt cache unless the machine
/// is short of memory (`pressure.rs`): a stop is only a cost when the user
/// comes back soon.
pub(crate) const CAP_MIN_IDLE: Duration = Duration::from_secs(30 * 60);

pub(crate) struct PermissionCancellation {
    pub(crate) cancel: tokio_util::sync::CancellationToken,
    pub(crate) registered: oneshot::Sender<()>,
}

/// What an adapter hands the client side.
pub(crate) enum Output {
    /// Shown to the client but not part of the reply; the history already has it.
    Marker(SessionUpdate),
    Update(SessionUpdate),
    Permission {
        request: RequestPermissionRequest,
        /// The client's whole answer: a question's free-text or several
        /// options ride in its `_meta`.
        reply: oneshot::Sender<RequestPermissionResponse>,
        cancellation: Option<PermissionCancellation>,
    },
    /// Answered once everything sent before it was handled.
    Flush(oneshot::Sender<()>),
    /// The harness's background work changed (`harness/background.rs`).
    Activity(super::background::Activity),
    /// What the processes the harness started did since the last sample
    /// (`harness/child_activity.rs`). The engine's own reading, not the
    /// harness speaking.
    ChildActivity(super::child_activity::ChildActivity),
    /// The harness sent something that became no update of its own: any event
    /// counts as output for the silence deadline (`watchdog`).
    Heartbeat,
    /// A turn with this prompt starts: what the client is sent from here on
    /// is the turn's, until [`Output::TurnEnded`].
    TurnStarted(String),
    TurnEnded,
}

pub(crate) type OutputSender = mpsc::UnboundedSender<Output>;

pub(crate) type PermissionFuture = Pin<Box<dyn Future<Output = RequestPermissionResponse> + Send>>;

/// Where a thread's updates and permission requests go: the ACP client in
/// the engine, a channel in tests.
pub(crate) trait ClientSink: Send + Sync + 'static {
    fn update(&self, update: SessionUpdate);
    fn request_permission(&self, request: RequestPermissionRequest) -> PermissionFuture;
    /// What the thread does outside a prompt: background work, or a turn the harness started itself.
    fn activity(&self, _activity: super::background::Activity) {}
    /// The processes the harness started are using CPU, or no longer are.
    fn child_activity(&self, _activity: super::child_activity::ChildActivity) {}
    /// A turn starts with `prompt`, after `history` recorded messages: a
    /// client that opens the thread mid-turn is sent what it missed.
    fn turn_started(&self, _history: usize, _prompt: String) {}
    /// The turn [`ClientSink::turn_started`] began has ended.
    fn turn_ended(&self) {}
}

/// The settings an adapter starts with.
#[derive(Debug, Clone, Default)]
pub(crate) struct StartOptions {
    pub resume: Option<String>,
    /// The harness account this thread runs on: a config directory of its
    /// own, so another login of the same tool is used. `None` is the harness's
    /// default sign-in, exactly as before accounts existed.
    pub account: Option<super::config::HarnessAccount>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub fast: Option<bool>,
    pub log_session: Option<String>,
    /// What the client that opened this thread can render.
    pub client_display: super::ClientDisplay,
    /// The `rustcode mcp-orchestrator` to add to the harness's session.
    pub orchestrator: Option<crate::orchestration::tool_socket::Launch>,
    /// The MCP servers the user configured for this workspace, so a thread on any harness has the
    /// same servers as a RustCode thread (docs/configuration.md).
    pub mcp: Vec<crate::config::McpServerConfig>,
    /// The thread this harness runs for, so the JSON-RPC traffic it speaks can
    /// be recorded against it (`harness_rpc_messages`).
    pub thread_id: Option<String>,
    /// Where this machine's skills are and which ones are turned off, for a
    /// harness with no `use_skill` (`crate::skills::harness_skills_note`).
    /// Computed when the process is started and handed in here, so a test
    /// never reads the real home directory.
    pub skills_note: Option<String>,
    /// The context size at which the harness compacts inside a turn
    /// (`crate::harness::auto_compact`).
    pub compact_at: Option<u64>,
}

/// What a harness's MCP servers were started from: the enabled servers as configured, and which
/// of them RustCode holds a sign-in for. Read from disk only, never refreshing a token, so a turn
/// compares it cheaply, and a token that merely rotated is the same sign-in and restarts nothing.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct McpFingerprint(Vec<(crate::config::McpServerConfig, bool)>);

impl McpFingerprint {
    pub(crate) fn of(servers: &[crate::config::McpServerConfig]) -> Self {
        Self(
            servers
                .iter()
                .map(|server| {
                    let signed_in =
                        server.url.is_some() && crate::mcp::has_saved_login(&server.name);
                    (server.clone(), signed_in)
                })
                .collect(),
        )
    }

    fn names(&self) -> Vec<&str> {
        self.0
            .iter()
            .map(|(server, _)| server.name.as_str())
            .collect()
    }
}

pub(crate) struct ExternalSession {
    pub id: String,
    pub harness: ResolvedHarness,
    pub cwd: PathBuf,
    out: OutputSender,
    adapter: Mutex<Option<Arc<Adapter>>>,
    /// The MCP servers the running harness was started with (`McpFingerprint`), so a turn can
    /// tell that Settings › MCP changed since and restart it on the new list. `None` until a
    /// harness starts here (tests wire one in with `attach`).
    started_mcp: StdMutex<Option<McpFingerprint>>,
    turn: Arc<Mutex<()>>,
    cancel: StdMutex<Option<Arc<Notify>>>,
    /// The client's id for the Stop that asked the running turn to end
    /// (`_rustcode/session/stop`), so the harness's answer to it is logged
    /// under the same attempt (issue 4086).
    stop_attempt: StdMutex<Option<String>>,
    record: Arc<StdMutex<HarnessRecord>>,
    transcript: Arc<StdMutex<Transcript>>,
    closed: AtomicBool,
    persist: bool,
    client_display: StdMutex<super::ClientDisplay>,
    /// Whether the client runs this thread with Full access, as its last prompt said
    /// (`harness::requested_full_access`). `None` until a prompt says: the harness keeps the
    /// policy it started with.
    full_access: StdMutex<Option<bool>>,
    orchestrator: StdMutex<Option<crate::orchestration::tool_socket::Launch>>,
    /// The turn in flight's progress, for the silence deadline.
    progress: Arc<watchdog::Progress>,
    /// How long a turn may send nothing with nothing running. `None` reads
    /// `[harness_defaults].silence_timeout_minutes`; `Some(Duration::ZERO)`
    /// turns the deadline off (tests, which cannot rely on the user's config).
    silence: StdMutex<Option<Duration>>,
    /// When the thread last did anything, whether a turn runs, and whether the
    /// idle reaper stopped its process (`IdleState`).
    idle: Arc<IdleState>,
}

impl ExternalSession {
    /// A thread on `harness`. `history` is what it recorded before, for a
    /// loaded thread. `persist` is false in tests that need no store.
    pub(crate) fn new(
        id: String,
        harness: ResolvedHarness,
        record: HarnessRecord,
        history: Vec<rustcode_core::ChatMessage>,
        sink: Arc<dyn ClientSink>,
        persist: bool,
    ) -> Arc<Self> {
        let (out, outputs) = mpsc::unbounded_channel::<Output>();
        let transcript = Arc::new(StdMutex::new(Transcript::new(history)));
        let progress = watchdog::Progress::new();
        let idle = IdleState::share();
        let thread_id = id.clone();
        let harness_id = harness.id.clone();
        let session_cwd = record.cwd.clone();
        let guard_cwd = record.cwd.clone();
        let record = Arc::new(StdMutex::new(record));
        let session = Arc::new(Self {
            id,
            cwd: session_cwd,
            harness,
            out,
            adapter: Mutex::new(None),
            started_mcp: StdMutex::new(None),
            turn: Arc::new(Mutex::new(())),
            cancel: StdMutex::new(None),
            stop_attempt: StdMutex::new(None),
            record,
            transcript,
            closed: AtomicBool::new(false),
            persist,
            client_display: StdMutex::new(super::ClientDisplay::default()),
            full_access: StdMutex::new(None),
            orchestrator: StdMutex::new(None),
            progress,
            silence: StdMutex::new(None),
            idle,
        });
        output::spawn_output_pump(output::OutputPump {
            session: Arc::downgrade(&session),
            thread_id,
            harness_id,
            guard_cwd,
            persist,
            sink,
            transcript: Arc::clone(&session.transcript),
            record_shared: Arc::clone(&session.record),
            progress: Arc::clone(&session.progress),
            idle: Arc::clone(&session.idle),
            outputs,
        });
        // Only a thread the engine keeps on disk is reaped: tests and scratch
        // threads have no record to resume.
        if persist {
            register(&session);
        }
        session
    }

    /// Whether the harness gets the orchestration tools.
    pub(crate) fn orchestrated(&self) -> bool {
        self.orchestrator
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .is_some()
    }

    /// How `ask_user_question` asks this thread's user (#3393): through the
    /// same permission channel the harness's own requests take, so the client
    /// shows its question card and the thread waits on the user. It holds the
    /// channel weakly: a closed thread asks nobody.
    pub(crate) fn question_asker(&self) -> crate::orchestration::ask_user::Asker {
        let out = self.out.downgrade();
        Arc::new(move |request| {
            let (reply, answer) = oneshot::channel();
            let sent = out.upgrade().is_some_and(|out| {
                out.send(Output::Permission {
                    request,
                    reply,
                    cancellation: None,
                })
                .is_ok()
            });
            Box::pin(async move { if sent { answer.await.ok() } else { None } })
        })
    }

    /// Give the harness the orchestration tools from its next start.
    pub(crate) fn set_orchestrator(
        &self,
        launch: Option<crate::orchestration::tool_socket::Launch>,
    ) {
        *self
            .orchestrator
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = launch;
    }

    pub(crate) fn set_client_display(&self, display: super::ClientDisplay) {
        *self
            .client_display
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = display;
    }

    /// Record the access level the client runs this thread at, from its next turn on. The access
    /// level is the client's (`Ask`, `Auto-edit`, `Full access`); a harness that sandboxes its own
    /// shell needs to know it, or Full access still runs in the sandbox.
    pub(crate) fn set_full_access(&self, full: bool) {
        *self
            .full_access
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(full);
    }

    /// Record the thread's auto-compaction switch, as the client's prompt says.
    pub(crate) fn set_auto_compact_off(&self, off: bool) {
        if self.record().auto_compact_off != off {
            self.save_record(|record| record.auto_compact_off = off);
        }
    }

    pub(crate) fn record(&self) -> HarnessRecord {
        self.record
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    fn save_record(&self, edit: impl FnOnce(&mut HarnessRecord)) {
        let record = {
            let mut record = self
                .record
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            edit(&mut record);
            record.updated_at = chrono::Utc::now().to_rfc3339();
            record.clone()
        };
        if self.persist {
            store::save(&self.id, &record);
        }
    }

    fn save_history(&self) {
        persist_transcript(&self.id, self.persist, &self.record, &self.transcript);
    }

    /// Write the history now: a thread just switched to this harness.
    pub(crate) fn save_now(&self) {
        self.save_history();
    }

    /// Wire an adapter in directly (tests).
    #[cfg(test)]
    pub(crate) async fn attach(&self, adapter: Adapter) {
        *self.adapter.lock().await = Some(Arc::new(adapter));
    }

    #[cfg(test)]
    pub(crate) fn output(&self) -> OutputSender {
        self.out.clone()
    }

    /// How many permission requests and questions wait on the user (tests).
    #[cfg(test)]
    pub(crate) fn waiting_requests(&self) -> usize {
        self.progress.waiting_count()
    }

    /// When the harness last counted as output (tests).
    #[cfg(test)]
    pub(crate) fn last_output_at(&self) -> Option<tokio::time::Instant> {
        self.progress.last_output_at()
    }

    /// Whether a harness is attached (tests).
    #[cfg(test)]
    pub(crate) async fn has_adapter(&self) -> bool {
        self.adapter.lock().await.is_some()
    }

    /// The transcript recorded so far. A share of this thread starts its
    /// mirror from it, so nothing recorded before the share is missing.
    pub(crate) fn recorded_history(&self) -> Vec<rustcode_core::ChatMessage> {
        self.transcript
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .history
            .clone()
    }

    /// Ask the live adapter to fork its native session when supported.
    pub(crate) async fn try_native_fork(&self, cwd: &std::path::Path) -> Option<String> {
        let adapter = self.adapter.lock().await.clone()?;
        if !adapter.is_alive() {
            return None;
        }
        adapter.fork(cwd).await
    }

    /// The transcript recorded so far (tests).
    #[cfg(test)]
    pub(crate) fn history(&self) -> Vec<rustcode_core::ChatMessage> {
        self.transcript
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .history
            .clone()
    }

    /// The running adapter, started (or restarted, resuming the harness's
    /// own session) when there is none.
    pub(crate) async fn ensure_started(&self) -> Result<Arc<Adapter>, String> {
        self.start_adapter(false).await
    }

    /// The running adapter for a new turn: as `ensure_started`, but a harness started before
    /// the MCP servers changed (one added, removed, turned on or off, or signed in to in
    /// Settings › MCP) is restarted on the new list, resuming its own session, so the thread
    /// gets the servers without restarting the app. Only at a turn's start, never mid-turn.
    async fn ensure_started_for_turn(&self) -> Result<Arc<Adapter>, String> {
        self.start_adapter(true).await
    }

    async fn start_adapter(&self, reload_mcp: bool) -> Result<Arc<Adapter>, String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("the thread is closed".to_owned());
        }
        // The workspace's own servers, with the user config under them: the same list the built-in
        // harness runs, so Settings › MCP is one place for every harness.
        let mcp: Vec<crate::config::McpServerConfig> = crate::config::get_config_dir()
            .map(|dir| crate::config::workspace_mcp_servers_in(&dir, &self.cwd))
            .unwrap_or_default()
            .into_iter()
            .filter(|server| server.enabled)
            .collect();
        let fingerprint = McpFingerprint::of(&mcp);
        let mut slot = self.adapter.lock().await;
        if let Some(adapter) = slot.as_ref()
            && adapter.is_alive()
        {
            if !reload_mcp || !self.mcp_changed(&fingerprint) {
                if reload_mcp {
                    self.resume_account(&self.record())?;
                }
                return Ok(Arc::clone(adapter));
            }
            crate::dbg_log_for_session!(
                self.id,
                "harness {}: MCP servers changed since it started; restarting it on the new list",
                self.harness.id
            );
            crate::logger::operational_event(
                "harness.mcp_reloaded",
                serde_json::json!({
                    "session_id": self.id,
                    "harness": self.harness.id,
                    "servers": fingerprint.names(),
                }),
            );
        }
        if let Some(old) = slot.take() {
            old.kill();
        }
        let record = self.record();
        let mut options = self.resume_options(&record)?;
        // Signed in to in RustCode (Settings › MCP): the harness gets the token.
        options.mcp = crate::mcp::with_saved_logins(mcp).await;
        let adapter = Adapter::start(&self.harness, &self.cwd, options, self.out.clone()).await?;
        let native = adapter.native_session_id();
        let (model, effort) = adapter.model_and_effort();
        self.save_record(|record| {
            record.native_session_id = Some(native);
            record.model = model.or(record.model.take());
            record.effort = effort.or(record.effort.take());
        });
        let adapter = Arc::new(adapter);
        *self
            .started_mcp
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(fingerprint);
        // A fresh process: nothing the old one left open still runs.
        self.progress.reset();
        self.idle.touch();
        if self.idle.wake() {
            // Woken from the idle reaper: the thread resumes the harness's own
            // session exactly as it was, so nothing went wrong while it slept.
            crate::logger::operational_event(
                "harness.resumed",
                serde_json::json!({
                    "session_id": self.id,
                    "harness": self.harness.id,
                    "native_session_id": self.record().native_session_id,
                }),
            );
        }
        *slot = Some(Arc::clone(&adapter));
        Ok(adapter)
    }

    fn resume_account(
        &self,
        record: &HarnessRecord,
    ) -> Result<Option<super::config::HarnessAccount>, String> {
        // The record names the account; a removed one is an error, never a
        // quiet fall back to the default login.
        Ok(match record.account.as_deref() {
            Some(id) => {
                let dir = super::config::config_dir()?;
                let accounts = super::config::load_accounts_in(&dir);
                Some(super::config::find_account(
                    &accounts,
                    &self.harness.id,
                    id,
                )?)
            }
            None => None,
        })
    }

    /// What starting (or restarting) this thread's harness is asked for: the
    /// harness's own session to resume, the account it ran on, the model and
    /// effort it ran with (`harness.json`). Nothing is started here, and the
    /// record is the only source, so a process the idle reaper stopped resumes
    /// exactly where the thread left off.
    fn resume_options(&self, record: &HarnessRecord) -> Result<StartOptions, String> {
        let account = self.resume_account(record)?;
        let orchestrator = self
            .orchestrator
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        let client_display = *self
            .client_display
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        // Read when the process starts, so a thread the idle reaper stopped
        // picks up a toggle made in the meantime; a running process keeps
        // the note it got (`docs/harnesses.md`). A named login names the
        // skills root it reads, so the note leaves only that one out.
        let skills_note = crate::skills::harness_skills_note(
            &self.harness.id,
            account
                .as_ref()
                .map(|account| account.resolved_dir())
                .as_deref(),
        );
        let skills_note = if orchestrator.is_some() {
            crate::orchestration::memory_tools::with_note(skills_note, &self.cwd)
        } else {
            skills_note
        };
        Ok(StartOptions {
            resume: record.native_session_id.clone(),
            account,
            model: record.model.clone(),
            effort: record.effort.clone(),
            fast: record.fast,
            log_session: self.persist.then(|| self.id.clone()),
            client_display,
            orchestrator,
            // The caller adds the workspace's servers; a test wants none.
            mcp: Vec::new(),
            thread_id: Some(self.id.clone()),
            skills_note,
            compact_at: (self.persist && !record.auto_compact_off)
                .then(|| super::auto_compact::threshold(&self.id))
                .flatten(),
        })
    }

    /// Whether a harness process is running for this thread. A start in
    /// progress holds the slot, and is counted as running: the reaper never
    /// races one.
    pub(crate) fn running(&self) -> bool {
        match self.adapter.try_lock() {
            Ok(slot) => slot.as_ref().is_some_and(|adapter| adapter.is_alive()),
            Err(_) => true,
        }
    }

    /// The running harness's options, or for a thread whose harness has not
    /// started yet the recorded model and effort among the models the
    /// harness listed before.
    pub(crate) async fn config_options(&self) -> Vec<SessionConfigOption> {
        if let Some(adapter) = self.adapter.lock().await.as_ref() {
            return adapter.config_options();
        }
        let record = self.record();
        offline_config_options(
            &super::learned_for(&self.harness.id)
                .models
                .unwrap_or_default(),
            record.model.as_deref(),
            record.effort.as_deref(),
            record.fast.unwrap_or_default(),
        )
    }

    pub(crate) async fn set_config(
        &self,
        id: &str,
        value: serde_json::Value,
    ) -> Result<Vec<SessionConfigOption>, String> {
        let adapter = self.ensure_started().await?;
        let fast = value
            .as_bool()
            .filter(|_| id == "fast" && matches!(adapter.as_ref(), Adapter::Codex(_)));
        let options = adapter
            .set_config(id, value)
            .await
            .map_err(|error| unsupported_option(&self.harness.name, id, error))?;
        // Another model answers with its own thought levels: keep them, so the
        // picker knows them the next time without a listing (`docs/harnesses.md`).
        if id == "model" {
            adapter.learn_efforts(&self.harness.id);
        }
        let (model, effort) = adapter.model_and_effort();
        let before = {
            let record = self.record();
            (record.model, record.effort)
        };
        let divider = super::switch::note(
            &mut self
                .transcript
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .history,
            &before,
            &(model.clone(), effort.clone()),
        );
        self.save_record(|record| {
            record.model = model;
            record.effort = effort;
            record.fast = fast.or(record.fast);
        });
        if let Some(divider) = divider {
            self.save_history();
            let _ = self.out.send(Output::Marker(divider));
        }
        Ok(options)
    }

    pub(crate) async fn steer(&self, prompt: &[ContentBlock]) -> bool {
        if self.model_blocked() {
            return false;
        }
        let adapter = self.adapter.lock().await.clone();
        let Some(adapter) = adapter else {
            return false;
        };
        let accepted = adapter.steer(prompt).await;
        if accepted {
            self.transcript
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push_user(&recorded_prompt_text(prompt));
        }
        accepted
    }

    /// Wait until every update sent so far reached the client.
    async fn flush(&self) {
        let (sender, receiver) = oneshot::channel();
        if self.out.send(Output::Flush(sender)).is_ok() {
            let _ = receiver.await;
        }
    }

    /// The turn's silence deadline: what a test picked, else
    /// `[harness_defaults].silence_timeout_minutes`.
    fn silence_timeout(&self) -> Option<Duration> {
        match *self
            .silence
            .lock()
            .unwrap_or_else(|error| error.into_inner())
        {
            Some(picked) => (picked > Duration::ZERO).then_some(picked),
            None => super::config::silence_timeout(),
        }
    }

    /// Pick the silence deadline instead of reading the user's config (tests).
    #[cfg(test)]
    pub(crate) fn set_silence_timeout(&self, timeout: Option<Duration>) {
        *self
            .silence
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(timeout.unwrap_or(Duration::ZERO));
    }

    /// Whether the MCP servers differ from the ones the running harness started with. A harness
    /// whose start was not recorded here, or a thread the next start could not resume (no
    /// native session id yet), is left alone: restarting it would lose the conversation.
    fn mcp_changed(&self, now: &McpFingerprint) -> bool {
        let differs = self
            .started_mcp
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .as_ref()
            .is_some_and(|started| started != now);
        differs
            && self
                .record()
                .native_session_id
                .as_deref()
                .is_some_and(|id| !id.is_empty())
    }

    async fn forget_adapter(&self, adapter: &Arc<Adapter>) {
        let mut slot = self.adapter.lock().await;
        if slot
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, adapter))
        {
            *slot = None;
            // Its tools, permissions and background work went with it.
            self.progress.reset();
        }
    }

    fn finish_claude_activity(&self) {
        let _ = self.out.send(Output::Activity(super::background::Activity {
            state: "idle",
            background: 0,
        }));
    }

    /// Ask the running turn to stop. False when no turn is running.
    pub(crate) fn cancel(&self) -> bool {
        if let Some(cancel) = self
            .cancel
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .as_ref()
        {
            cancel.notify_one();
            return true;
        }
        if self.progress.background_running()
            && let Ok(mut slot) = self.adapter.try_lock()
            && let Some(adapter) = slot.as_ref()
        {
            adapter.cancel();
            if self.harness.id == "claude-code" {
                adapter.kill();
                *slot = None;
                self.progress.reset();
                self.finish_claude_activity();
            }
            return true;
        }
        false
    }

    /// [`Self::cancel`] for the client's Stop `attempt`: the harness's answer
    /// to it is logged under that id (`stop.harness_cancel`,
    /// `stop.harness_stopped`).
    pub(crate) fn stop(&self, attempt: Option<&str>) -> bool {
        *self
            .stop_attempt
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = attempt.map(str::to_owned);
        self.cancel()
    }

    fn stop_event(
        &self,
        event: &str,
        attempt: Option<&str>,
        outcome: Option<&str>,
        elapsed_ms: Option<u64>,
    ) {
        crate::logger::operational_event(
            event,
            serde_json::json!({
                "session_id": self.id,
                "harness": self.harness.id,
                "attempt": attempt,
                "outcome": outcome,
                "elapsed_ms": elapsed_ms,
            }),
        );
    }

    /// Whether this thread was closed: the app's registry dropped it, so a
    /// share of it must end.
    pub(crate) fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    /// Stop the harness for good: `session/close`, connection close.
    pub(crate) async fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.cancel();
        if let Some(adapter) = self.adapter.lock().await.take() {
            adapter.kill();
        }
    }

    pub(crate) fn kill_now(&self) {
        self.closed.store(true, Ordering::Release);
        if let Ok(slot) = self.adapter.try_lock()
            && let Some(adapter) = slot.as_ref()
        {
            adapter.kill();
        }
    }
}
