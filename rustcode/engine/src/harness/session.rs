//! One thread running on an external harness: the harness process (started
//! on demand and restarted after it dies), the turn in flight, and the
//! transcript recorded with the thread.

use super::pressure::Pressure;
use super::rpc::RpcPeer;
use super::rpc_capture::RpcRecorder;
use super::store::{self, HarnessRecord};
use super::transcript::Transcript;
use super::{HarnessKind, HarnessModel, ResolvedHarness, acp_child, codex, process, watchdog};
use agent_client_protocol::schema::v1::{
    ContentBlock, RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse,
    SessionConfigOption, SessionUpdate, StopReason, TextContent, ToolCallStatus, UsageUpdate,
};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock, Weak};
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
/// How often the idle reaper looks. A pass costs one `try_lock` per open
/// thread and starts no work.
const REAP_INTERVAL: Duration = Duration::from_secs(60);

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
}

pub(crate) enum Adapter {
    Acp(acp_child::AcpAdapter),
    Codex(codex::CodexAdapter),
}

/// The variables a harness's process is started with, and the ones it must
/// not inherit. A named account is only a config directory of its own
/// (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`): the harness keeps its own sign-in
/// there. HOME stays untouched, which would hide the macOS Keychain login, and
/// the login shell's API keys are dropped so they cannot override the chosen
/// login.
fn launch_env(
    harness: &ResolvedHarness,
    options: &StartOptions,
) -> (Vec<(String, String)>, Vec<&'static str>) {
    let mut env = match harness.id.as_str() {
        "pi" => super::pi_mcp::thread_environment(options),
        _ => Vec::new(),
    };
    if let Some(launch) = &options.orchestrator {
        env.extend(crate::orchestration::cli_bridge::shell_env(launch));
    }
    // A custom harness's own variables go first, so an account's login directory wins.
    env.splice(0..0, harness.env.iter().cloned());
    let mut remove: Vec<&'static str> = Vec::new();
    let account = options
        .account
        .as_ref()
        .filter(|account| account.harness == harness.id);
    if let Some(account) = account
        && let Some(layout) = super::config::account_layout(&harness.id)
    {
        let dir = account.resolved_dir();
        match super::config::login_env(&harness.id, &dir) {
            // The Mac's own login: no variable at all. macOS keys Claude Code's
            // sign-in's Keychain item on `CLAUDE_CONFIG_DIR`, so setting it to
            // the default directory would read as signed out, and `~/.codex`
            // is what the harness reads with none.
            None => remove.push(layout.env_var),
            Some((name, value)) => env.push((name.to_owned(), value)),
        }
        remove.extend(layout.drop_env.iter().copied());
    }
    (env, remove)
}

impl Adapter {
    /// Start `harness`'s child and connect to it. An npm adapter that found no
    /// matching version in a stale cache starts once more from the registry
    /// (`super::npx`).
    pub(crate) async fn start(
        harness: &ResolvedHarness,
        cwd: &Path,
        options: StartOptions,
        out: OutputSender,
    ) -> Result<Self, String> {
        let started = Self::start_once(harness, cwd, options.clone(), out.clone()).await;
        let Err(error) = &started else {
            return started;
        };
        let Some(command) = super::npx::online_retry(&harness.command, error) else {
            return started;
        };
        crate::dbg_log!(
            "{}: npm found no matching version in its cache; starting again from the registry",
            harness.name
        );
        let online = ResolvedHarness {
            command,
            ..harness.clone()
        };
        Self::start_once(&online, cwd, options, out).await
    }

    async fn start_once(
        harness: &ResolvedHarness,
        cwd: &Path,
        options: StartOptions,
        out: OutputSender,
    ) -> Result<Self, String> {
        let (mut env, remove) = launch_env(harness, &options);
        // A delegate building a Rust project in a worktree: a shared build
        // directory, a queue for the build slots, background priority.
        let mut priority = super::build_env::Priority::Normal;
        if let Some(build) = super::build_env::for_launch(cwd, &env) {
            env.extend(build.env);
            priority = build.priority;
        }
        let (child, stdout, stdin) = process::spawn_with(
            &harness.id,
            &super::npx::with_pi_steering(harness),
            cwd,
            options.log_session.clone(),
            &env,
            &remove,
            priority,
        )?;
        let recorder = options.thread_id.as_ref().map(|thread_id| {
            let protocol = match harness.kind {
                HarnessKind::Codex => "codex-app-server",
                _ => "acp",
            };
            RpcRecorder::new(
                thread_id.clone(),
                Some(harness.id.clone()),
                Some(protocol.to_owned()),
            )
        });
        let (peer, incoming) = RpcPeer::start(stdout, stdin, recorder);
        let started = tokio::time::timeout(
            START_TIMEOUT,
            Self::connect(harness, peer, incoming, Some(child), cwd, options, out),
        )
        .await
        .unwrap_or_else(|_| {
            Err(format!(
                "{} did not start within {} s",
                harness.name,
                START_TIMEOUT.as_secs()
            ))
        });
        if let Err(error) = &started {
            super::learn(&harness.id, |learned| learned.error = Some(error.clone()));
        }
        started
    }

    /// Drive an already connected harness; tests pass in-process pipes.
    pub(crate) async fn connect(
        harness: &ResolvedHarness,
        peer: Arc<RpcPeer>,
        incoming: mpsc::UnboundedReceiver<super::rpc::Incoming>,
        child: Option<process::HarnessProcess>,
        cwd: &Path,
        options: StartOptions,
        out: OutputSender,
    ) -> Result<Self, String> {
        match harness.kind {
            HarnessKind::Codex => {
                codex::CodexAdapter::connect(harness, peer, incoming, child, cwd, options, out)
                    .await
                    .map(Adapter::Codex)
            }
            HarnessKind::Acp => {
                acp_child::AcpAdapter::connect(harness, peer, incoming, child, cwd, options, out)
                    .await
                    .map(Adapter::Acp)
            }
            HarnessKind::Builtin => Err("the built-in harness runs in the engine".to_owned()),
        }
    }

    pub(crate) fn native_session_id(&self) -> String {
        match self {
            Adapter::Acp(adapter) => adapter.native_session_id(),
            Adapter::Codex(adapter) => adapter.native_session_id(),
        }
    }

    pub(crate) fn is_alive(&self) -> bool {
        match self {
            Adapter::Acp(adapter) => adapter.is_alive(),
            Adapter::Codex(adapter) => adapter.is_alive(),
        }
    }

    /// The harness process's id, the root of the tree its turn's commands run in.
    pub(crate) fn pid(&self) -> Option<u32> {
        match self {
            Adapter::Acp(adapter) => adapter.pid(),
            Adapter::Codex(adapter) => adapter.pid(),
        }
    }

    pub(crate) async fn prompt(&self, prompt: Vec<ContentBlock>) -> Result<StopReason, String> {
        match self {
            Adapter::Acp(adapter) => adapter.prompt(prompt).await,
            Adapter::Codex(adapter) => adapter.prompt(prompt).await,
        }
    }

    /// Tell the harness whether its thread runs with Full access. Only Codex sandboxes its own
    /// shell and takes the policy from the client; the others have no policy to change.
    pub(crate) fn apply_access(&self, full: Option<bool>) {
        if let (Adapter::Codex(adapter), Some(full)) = (self, full) {
            adapter.set_full_access(full);
        }
    }

    pub(crate) fn cancel(&self) {
        match self {
            Adapter::Acp(adapter) => adapter.cancel(),
            Adapter::Codex(adapter) => adapter.cancel(),
        }
    }

    pub(crate) async fn steer(&self, prompt: &[ContentBlock]) -> bool {
        match self {
            Adapter::Acp(adapter) => adapter.steer(prompt).await,
            Adapter::Codex(adapter) => adapter.steer(prompt).await,
        }
    }

    pub(crate) fn config_options(&self) -> Vec<SessionConfigOption> {
        match self {
            Adapter::Acp(adapter) => adapter.config_options(),
            Adapter::Codex(adapter) => adapter.config_options(),
        }
    }

    pub(crate) async fn set_config(
        &self,
        id: &str,
        value: serde_json::Value,
    ) -> Result<Vec<SessionConfigOption>, String> {
        match self {
            Adapter::Acp(adapter) => adapter.set_config(id, value).await,
            Adapter::Codex(adapter) => adapter.set_config(id, value),
        }
    }

    /// The model and effort the harness runs with now.
    pub(crate) fn model_and_effort(&self) -> (Option<String>, Option<String>) {
        match self {
            Adapter::Acp(adapter) => adapter.model_and_effort(),
            Adapter::Codex(adapter) => adapter.model_and_effort(),
        }
    }

    /// The harness's models, asking the models a person can see for the
    /// efforts they themselves offer (`AcpChild::probed_models`). `known` is
    /// what a previous listing learned, `preferred` the model a setting or a
    /// thread uses. Only an ACP harness has to be asked; Codex lists the
    /// efforts of each model itself.
    pub(crate) async fn probed_models(
        &self,
        known: &[HarnessModel],
        preferred: &[String],
    ) -> Vec<HarnessModel> {
        match self {
            Adapter::Acp(adapter) => adapter.probed_models(known, preferred).await,
            Adapter::Codex(adapter) => adapter.models(),
        }
    }

    /// Record the efforts of the model the harness runs now, for the cache.
    /// Only an ACP harness learns them here; Codex listed them from
    /// `model/list`.
    pub(crate) fn learn_efforts(&self, harness: &str) {
        if let Adapter::Acp(adapter) = self {
            adapter.learn_efforts(harness);
        }
    }

    pub(crate) fn kill(&self) {
        match self {
            Adapter::Acp(adapter) => adapter.kill(),
            Adapter::Codex(adapter) => adapter.kill(),
        }
    }
}

/// Start `harness` briefly to list its models.
pub(crate) async fn list_models(harness: &ResolvedHarness) -> Result<Vec<HarnessModel>, String> {
    let (out, mut drain) = mpsc::unbounded_channel();
    // Nothing reads a model listing's updates; answer anything it asks.
    tokio::spawn(async move {
        while let Some(output) = drain.recv().await {
            match output {
                Output::Permission { reply, .. } => {
                    let _ = reply.send(RequestPermissionResponse::new(
                        RequestPermissionOutcome::Cancelled,
                    ));
                }
                Output::Flush(reply) => {
                    let _ = reply.send(());
                }
                Output::Update(_)
                | Output::Marker(_)
                | Output::Activity(_)
                | Output::ChildActivity(_) => {}
                Output::Heartbeat | Output::TurnStarted(_) | Output::TurnEnded => {}
            }
        }
    });
    let cwd = std::env::temp_dir();
    let adapter = Adapter::start(harness, &cwd, StartOptions::default(), out).await?;
    // A scratch session in the temp directory, kept for this listing alone:
    // what it switches to learn a model's levels never touches a thread.
    let learned = super::learned_for(&harness.id);
    let known = if learned.probed {
        learned.models.unwrap_or_default()
    } else {
        // A thread start knows one model's efforts for all of them.
        Vec::new()
    };
    let models = adapter
        .probed_models(&known, &preferred_models(harness))
        .await;
    // A harness that always offers models when signed in and offered none
    // failed to set up the session; say why rather than list nothing.
    let reason = match &adapter {
        Adapter::Acp(acp)
            if models.is_empty() && harness.known.is_some_and(|known| known.lists_models) =>
        {
            Some(acp.no_models_reason(&harness.name).await)
        }
        _ => None,
    };
    adapter.kill();
    match reason {
        Some(reason) => Err(reason),
        None => Ok(models),
    }
}

/// The models a setting names for `harness`: the engine's default, and the
/// model its entry remembers. A listing asks them for their own efforts first.
fn preferred_models(harness: &ResolvedHarness) -> Vec<String> {
    let Ok(dir) = super::config::config_dir() else {
        return Vec::new();
    };
    let (defaults, entries) = super::config::load_in(&dir);
    [
        defaults.model,
        entries
            .into_iter()
            .find(|entry| entry.id == harness.id)
            .and_then(|entry| entry.model),
    ]
    .into_iter()
    .flatten()
    .filter(|model| !model.is_empty())
    .collect()
}

/// `model` and `effort` options from a model list, without a running
/// harness.
pub(crate) fn offline_config_options(
    models: &[HarnessModel],
    model: Option<&str>,
    effort: Option<&str>,
) -> Vec<SessionConfigOption> {
    use agent_client_protocol::schema::v1::{
        SessionConfigOptionCategory, SessionConfigSelectOption,
    };
    let mut choices = models
        .iter()
        .map(|model| SessionConfigSelectOption::new(model.id.clone(), model.name.clone()))
        .collect::<Vec<_>>();
    let current = model
        .map(str::to_owned)
        .or_else(|| models.first().map(|model| model.id.clone()));
    let Some(current) = current else {
        return Vec::new();
    };
    if !models.iter().any(|model| model.id == current) {
        choices.push(SessionConfigSelectOption::new(
            current.clone(),
            current.clone(),
        ));
    }
    let mut options = vec![
        SessionConfigOption::select("model", "Model", current.clone(), choices)
            .category(SessionConfigOptionCategory::Model),
    ];
    if let Some(listed) = models.iter().find(|model| model.id == current)
        && !listed.efforts.is_empty()
    {
        let chosen = effort
            .filter(|effort| listed.efforts.iter().any(|known| known == effort))
            .map(str::to_owned)
            .or_else(|| listed.default_effort.clone())
            .unwrap_or_else(|| listed.efforts[0].clone());
        let choices = listed
            .efforts
            .iter()
            .map(|effort| SessionConfigSelectOption::new(effort.clone(), effort.clone()))
            .collect::<Vec<_>>();
        options.push(
            SessionConfigOption::select("effort", "Effort", chosen, choices)
                .category(SessionConfigOptionCategory::ThoughtLevel),
        );
    }
    options
}

/// Put RustCode's own `text` (a handoff's context, a setup reminder) at the
/// head of a prompt, but never in front of a slash command: an ACP harness
/// reads a command only in the prompt's first text block (`claude-agent-acp`
/// runs `/skill …` as the skill), so the command keeps that place (#3604).
pub(crate) fn prepend_text(prompt: &mut Vec<ContentBlock>, text: String) {
    let at = match prompt.first() {
        Some(ContentBlock::Text(first)) if first.text.trim_start().starts_with('/') => 1,
        _ => 0,
    };
    prompt.insert(at, ContentBlock::Text(TextContent::new(text)));
}

/// What a refused option says: a harness that lists no such option for a
/// running thread is named, so the reader knows it is the harness's limit and
/// not the computer the thread runs on.
fn unsupported_option(harness: &str, id: &str, error: String) -> String {
    if error != format!("unknown config option '{id}'") {
        return error;
    }
    match id {
        "model" => format!(
            "{harness} does not let a running thread change its model; start a new thread on the model you want, or switch the thread to another harness"
        ),
        "effort" => format!("{harness} does not let a running thread change its effort"),
        other => format!("{harness} has no '{other}' option for this thread"),
    }
}

/// The text a prompt's blocks read as, an image as `[image]`.
pub(crate) fn prompt_text(prompt: &[ContentBlock]) -> String {
    prompt_text_with(prompt, |_| "[image]".to_owned())
}

/// The text a recorded user message keeps of a prompt: an image is the
/// `![image](file://…)` marker of its stored file, so the thread shows it
/// again after a restart or on a paired computer, like a built-in thread's.
/// One the engine could not keep is `[image]`, which a client draws as an
/// image that is no longer there.
/// The `error_kind` of a compaction the harness reported as failed: a short
/// code, never the raw text. `nothing_to_compact` for Claude's "Not enough
/// messages to compact", a slug of the error for anything else, and
/// `harness_failed` when the harness gave no reason.
fn compaction_error_kind(error: Option<&str>) -> String {
    const MAX: usize = 48;
    let error = error.unwrap_or_default().trim();
    let error = error
        .strip_prefix("Compaction failed:")
        .unwrap_or(error)
        .trim();
    if error.to_ascii_lowercase().contains("not enough messages") {
        return "nothing_to_compact".to_owned();
    }
    let mut slug = String::new();
    for word in error
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
    {
        if slug.len() + word.len() + 1 > MAX {
            break;
        }
        if !slug.is_empty() {
            slug.push('_');
        }
        slug.push_str(&word.to_ascii_lowercase());
    }
    if slug.is_empty() {
        "harness_failed".to_owned()
    } else {
        slug
    }
}

pub(crate) fn recorded_prompt_text(prompt: &[ContentBlock]) -> String {
    prompt_text_with(prompt, |image| {
        // A prompt that did not come through `session/prompt` (steering) may
        // still carry its bytes inline: they are kept now. A stored one is
        // left as it is.
        let mut blocks = [ContentBlock::Image(image.clone())];
        let _ = crate::controller::materialize_images(&mut blocks);
        match &blocks[0] {
            ContentBlock::Image(kept) => crate::controller::stored_image_marker(kept),
            _ => None,
        }
        .unwrap_or_else(|| "[image]".to_owned())
    })
}

fn prompt_text_with(
    prompt: &[ContentBlock],
    image: impl Fn(&agent_client_protocol::schema::v1::ImageContent) -> String,
) -> String {
    let mut parts = Vec::new();
    for block in prompt {
        match block {
            ContentBlock::Text(text) => parts.push(text.text.clone()),
            ContentBlock::Image(content) => parts.push(image(content)),
            ContentBlock::ResourceLink(link) => parts.push(format!("@{}", link.uri)),
            ContentBlock::Resource(resource) => {
                if let Ok(value) = serde_json::to_value(&resource.resource)
                    && let Some(uri) = value.get("uri").and_then(serde_json::Value::as_str)
                {
                    parts.push(format!("@{uri}"));
                }
            }
            _ => {}
        }
    }
    parts.join("\n")
}

/// How long a silent turn waited, in the words a person reads: "10 minutes",
/// "1 minute", "45 seconds".
fn waited(timeout: Duration) -> String {
    let seconds = timeout.as_secs().max(1);
    if seconds < 60 {
        return if seconds == 1 {
            "1 second".to_owned()
        } else {
            format!("{seconds} seconds")
        };
    }
    let minutes = seconds / 60;
    if minutes == 1 {
        "1 minute".to_owned()
    } else {
        format!("{minutes} minutes")
    }
}

/// The config directory of the named account a thread runs on, when it has one:
/// where its session log lies (`crate::harness_usage`) and the `CODEX_HOME` a
/// plan read asks the Codex CLI about (`crate::acp::usage`).
pub(crate) fn account_config_dir(record: &HarnessRecord, harness: &str) -> Option<PathBuf> {
    let account = record.account.as_deref()?;
    let dir = super::config::config_dir().ok()?;
    super::config::load_accounts_in(&dir)
        .into_iter()
        .find(|known| known.id == account && known.harness == harness)
        .map(|known| known.resolved_dir())
}

/// The context window a thread's last `usage_update` reported, if any.
fn live_window(record: &HarnessRecord) -> Option<u64> {
    record
        .usage
        .as_ref()
        .and_then(|usage| usage.get("size"))
        .and_then(serde_json::Value::as_u64)
        .filter(|size| *size > 0)
}

/// A turn's poll of its harness's own log (`follow_live_usage`), stopped by
/// dropping it: when the turn returns, when it is cancelled, or on an unwind.
struct LivePoll(Arc<AtomicBool>);

impl LivePoll {
    /// The flag the poll reads, for a test that drives a turn's end.
    #[cfg(test)]
    fn handle(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.0)
    }
}

impl Drop for LivePoll {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// The `usage_update` a poll of a running turn publishes: the context its
/// latest request took and the window the thread last reported. No token
/// totals ride in `_meta`: the turn's row is still what the harness's log says
/// when the turn ends (`record_turn_in_data_store`), never a poll of it.
fn live_usage_update(used: u64, size: u64) -> SessionUpdate {
    let mut meta = serde_json::Map::new();
    meta.insert(
        "rustcode".to_owned(),
        serde_json::json!({
            "kind": "usage",
            "version": crate::acp::usage::USAGE_META_VERSION,
            "estimated": false,
        }),
    );
    SessionUpdate::UsageUpdate(UsageUpdate::new(used, size).meta(meta))
}

/// Persist the recorded transcript and latest usage to disk and update the
/// harness record when `persist` is enabled. Shared by prompt turns and
/// autonomous woken turns.
fn persist_transcript(
    id: &str,
    persist: bool,
    record_lock: &StdMutex<HarnessRecord>,
    transcript_lock: &StdMutex<Transcript>,
) {
    let (history, usage) = {
        let transcript = transcript_lock
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        (transcript.history.clone(), transcript.usage.clone())
    };
    let usage_changed = usage.is_some()
        && usage
            != record_lock
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .usage;
    if usage_changed {
        let saved = {
            let mut record = record_lock
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            record.usage = usage;
            record.updated_at = chrono::Utc::now().to_rfc3339();
            record.clone()
        };
        if persist {
            store::save(id, &saved);
        }
    }
    if !persist || history.is_empty() {
        return;
    }
    crate::sessions::save_session_history(id, &history);
    // Written now rather than queued, so `session/list` right after the
    // turn already shows it.
    crate::sessions::flush_history();
    crate::sessions::save_session_title_if_absent(id, &history);
    if let Some(title) = crate::sessions::load_session_title(id) {
        let saved = {
            let mut record = record_lock
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            record.title = Some(title);
            record.updated_at = chrono::Utc::now().to_rfc3339();
            record.clone()
        };
        store::save(id, &saved);
    }
}

/// Count one output of the harness toward the turn's silence deadline
/// (`watchdog`): its updates, including a thought or a usage report, are
/// output.
fn note_output(progress: &watchdog::Progress, output: &Output) {
    match output {
        Output::Update(update) | Output::Marker(update) => progress.observe(update),
        Output::Activity(activity) => progress.activity(activity),
        Output::Heartbeat => progress.touch(),
        // The guard a permission request takes counts it; a flush and a
        // turn's bounds are the engine's own, not the harness speaking.
        Output::Permission { .. }
        | Output::ChildActivity(_)
        | Output::Flush(_)
        | Output::TurnStarted(_)
        | Output::TurnEnded => {}
    }
}

/// The clock the idle reaper reads: when the thread last did anything, whether
/// a turn is in flight, and whether its process was stopped to be resumed
/// later. Shared with the output pump, which sees every update, permission
/// request and answer.
#[derive(Debug)]
struct IdleState {
    last: StdMutex<tokio::time::Instant>,
    turn: AtomicBool,
    sleeping: AtomicBool,
}

/// One turn, as the idle reaper sees it: dropping it ends the turn, whichever
/// way the turn leaves (a cancel, a failure, or an unwind).
struct TurnMark(Arc<IdleState>);

impl Drop for TurnMark {
    fn drop(&mut self) {
        self.0.turn.store(false, Ordering::Release);
        self.0.touch();
    }
}

impl IdleState {
    fn share() -> Arc<Self> {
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
    fn touch(&self) {
        *self.lock() = tokio::time::Instant::now();
    }

    /// When the thread last did anything; the reaper measures its idle time
    /// from here.
    fn last(&self) -> tokio::time::Instant {
        *self.lock()
    }

    fn begin_turn(self: &Arc<Self>) -> TurnMark {
        self.turn.store(true, Ordering::Release);
        self.touch();
        TurnMark(Arc::clone(self))
    }

    /// Back from a reaped process; whether it was asleep.
    fn wake(&self) -> bool {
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
fn register(session: &Arc<ExternalSession>) {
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
    let timeout = super::config::idle_timeout();
    let cap = super::config::max_live_harnesses();
    if timeout.is_none() && cap.is_none() {
        return;
    }
    // Read only when a cap may need it: the machine's counters cost a syscall or two.
    let pressure = if cap.is_some() {
        super::pressure::current()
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

/// The answer to an approval request for a shell command the project's command
/// policy refuses: the harness's reject option, with the violation counted
/// against the thread. `None` for anything else, which goes on to the user.
fn guard_refusal(
    request: &RequestPermissionRequest,
    cwd: &Path,
    thread_id: &str,
    harness_id: &str,
) -> Option<RequestPermissionResponse> {
    use agent_client_protocol::schema::v1::{
        PermissionOptionKind, SelectedPermissionOutcome, ToolKind,
    };
    if !matches!(request.tool_call.fields.kind, Some(ToolKind::Execute)) {
        return None;
    }
    let command =
        crate::command_guard::requested_command(request.tool_call.fields.raw_input.as_ref()?)?;
    let verdict = crate::command_guard::check(cwd, &command, &[]);
    let reason = crate::command_guard::refusal(&verdict)?;
    crate::command_guard::record_violation(thread_id, harness_id, &verdict);
    crate::dbg_log!("harness {harness_id}: {reason}");
    let reject = request
        .options
        .iter()
        .find(|option| matches!(option.kind, PermissionOptionKind::RejectOnce))
        .or_else(|| {
            request
                .options
                .iter()
                .find(|option| matches!(option.kind, PermissionOptionKind::RejectAlways))
        });
    Some(RequestPermissionResponse::new(match reject {
        Some(option) => RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(
            option.option_id.clone(),
        )),
        None => RequestPermissionOutcome::Cancelled,
    }))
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
    turn: Mutex<()>,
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
        let (out, mut outputs) = mpsc::unbounded_channel::<Output>();
        let transcript = Arc::new(StdMutex::new(Transcript::new(history)));
        let progress = watchdog::Progress::new();
        let idle = IdleState::share();
        let thread_id = id.clone();
        let harness_id = harness.id.clone();
        let session_cwd = record.cwd.clone();
        let guard_cwd = record.cwd.clone();
        let record = Arc::new(StdMutex::new(record));
        {
            let transcript = Arc::clone(&transcript);
            let record_shared = Arc::clone(&record);
            let progress = Arc::clone(&progress);
            let idle = Arc::clone(&idle);
            tokio::spawn(async move {
                let mut in_prompt_turn = false;
                let mut last_activity_running = false;
                let mut woken_turn: Option<crate::thread_status::TurnGuard> = None;
                let mut checkpoints = checkpoint::Checkpoints::default();
                while let Some(output) = outputs.recv().await {
                    // Anything the thread does renews the idle timer: an update,
                    // a question, a heartbeat (`reap_once`).
                    idle.touch();
                    note_output(&progress, &output);
                    match output {
                        Output::Update(update) => {
                            // A refusal by the harness's own permission layer
                            // is marked on its row instead of passing as a
                            // plain failure (`harness::denial`).
                            let update = super::denial::mark(update, &thread_id, &harness_id);
                            let compact_command = {
                                let mut transcript =
                                    transcript.lock().unwrap_or_else(|error| error.into_inner());
                                transcript.observe(&update);
                                if persist
                                    && (transcript.is_live() || woken_turn.is_some())
                                    && checkpoints.due(&update, std::time::Instant::now())
                                {
                                    checkpoint::save(&thread_id, &transcript);
                                }
                                transcript.turn_is_compact_command()
                            };
                            if let Some(row) = Self::harness_compaction(
                                &update,
                                &thread_id,
                                &harness_id,
                                compact_command,
                            ) {
                                crate::data_store::record_compaction(&row);
                            }
                            if persist
                                && let SessionUpdate::Plan(plan) = &update
                                && let Err(error) =
                                    crate::orchestration::thread_todos::record_external_plan(
                                        &thread_id, plan,
                                    )
                            {
                                crate::dbg_log!(
                                    "could not save harness plan for {thread_id}: {error}"
                                );
                            }
                            if let Some(update) = without_harness_title(update) {
                                sink.update(update);
                            }
                        }
                        Output::Marker(update) => sink.update(update),
                        Output::Permission { request, reply } => {
                            // A command the project's policy refuses is
                            // answered here, without asking the user.
                            if let Some(refused) =
                                guard_refusal(&request, &guard_cwd, &thread_id, &harness_id)
                            {
                                let _ = reply.send(refused);
                                continue;
                            }
                            let waiting = progress.waiting();
                            let asked = sink.request_permission(request);
                            let answered = Arc::clone(&idle);
                            tokio::spawn(async move {
                                let _ = reply.send(asked.await);
                                // The user answered: the thread is in use again.
                                answered.touch();
                                drop(waiting);
                            });
                        }
                        Output::Flush(reply) => {
                            let _ = reply.send(());
                        }
                        Output::Activity(activity) => {
                            let running = activity.state == "running";
                            let waiting = activity.state == "waiting";
                            last_activity_running = running;
                            if running {
                                if !in_prompt_turn && woken_turn.is_none() {
                                    woken_turn = Some(crate::thread_status::turn(&thread_id));
                                    let history = transcript
                                        .lock()
                                        .unwrap_or_else(|error| error.into_inner())
                                        .history
                                        .len();
                                    sink.turn_started(history, String::new());
                                }
                                sink.activity(activity);
                            } else {
                                if let Some(guard) = woken_turn.take() {
                                    {
                                        let mut transcript = transcript
                                            .lock()
                                            .unwrap_or_else(|error| error.into_inner());
                                        if waiting {
                                            transcript.end_reply_keeping_pending();
                                        } else {
                                            transcript.end_reply();
                                        }
                                    }
                                    persist_transcript(
                                        &thread_id,
                                        persist,
                                        &record_shared,
                                        &transcript,
                                    );
                                    sink.turn_ended();
                                    drop(guard);
                                }
                                sink.activity(activity);
                            }
                        }
                        Output::ChildActivity(activity) => sink.child_activity(activity),
                        Output::Heartbeat => {}
                        Output::TurnStarted(prompt) => {
                            if let Some(guard) = woken_turn.take() {
                                transcript
                                    .lock()
                                    .unwrap_or_else(|error| error.into_inner())
                                    .end_reply_keeping_pending();
                                persist_transcript(
                                    &thread_id,
                                    persist,
                                    &record_shared,
                                    &transcript,
                                );
                                sink.turn_ended();
                                drop(guard);
                            }
                            in_prompt_turn = true;
                            // Counted here, after every update before it.
                            let history = transcript
                                .lock()
                                .unwrap_or_else(|error| error.into_inner())
                                .history
                                .len();
                            sink.turn_started(history, prompt);
                        }
                        Output::TurnEnded => {
                            in_prompt_turn = false;
                            checkpoints.reset();
                            sink.turn_ended();
                            if last_activity_running && woken_turn.is_none() {
                                woken_turn = Some(crate::thread_status::turn(&thread_id));
                                let history = transcript
                                    .lock()
                                    .unwrap_or_else(|error| error.into_inner())
                                    .history
                                    .len();
                                sink.turn_started(history, String::new());
                            }
                        }
                    }
                }
                if let Some(guard) = woken_turn.take() {
                    sink.turn_ended();
                    drop(guard);
                }
            });
        }
        let session = Arc::new(Self {
            id,
            cwd: session_cwd,
            harness,
            out,
            adapter: Mutex::new(None),
            started_mcp: StdMutex::new(None),
            turn: Mutex::new(()),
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
            let sent = out
                .upgrade()
                .is_some_and(|out| out.send(Output::Permission { request, reply }).is_ok());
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

    /// What starting (or restarting) this thread's harness is asked for: the
    /// harness's own session to resume, the account it ran on, the model and
    /// effort it ran with (`harness.json`). Nothing is started here, and the
    /// record is the only source, so a process the idle reaper stopped resumes
    /// exactly where the thread left off.
    fn resume_options(&self, record: &HarnessRecord) -> Result<StartOptions, String> {
        // The record names the account; a removed one is an error, never a
        // quiet fall back to the default login.
        let account = match record.account.as_deref() {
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
        };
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
            log_session: self.persist.then(|| self.id.clone()),
            client_display,
            orchestrator,
            // The caller adds the workspace's servers; a test wants none.
            mcp: Vec::new(),
            thread_id: Some(self.id.clone()),
            skills_note,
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
        )
    }

    pub(crate) async fn set_config(
        &self,
        id: &str,
        value: serde_json::Value,
    ) -> Result<Vec<SessionConfigOption>, String> {
        let adapter = self.ensure_started().await?;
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
        });
        if let Some(divider) = divider {
            self.save_history();
            let _ = self.out.send(Output::Marker(divider));
        }
        Ok(options)
    }

    pub(crate) async fn steer(&self, prompt: &[ContentBlock]) -> bool {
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

    /// Run one turn.
    ///
    /// Taken on the `Arc` so the turn can follow itself in the client's
    /// context gauge for as long as it runs (`follow_live_usage`).
    pub(crate) async fn prompt(
        self: &Arc<Self>,
        prompt: Vec<ContentBlock>,
    ) -> Result<StopReason, String> {
        let _turn = self.turn.lock().await;
        // Seen by the idle reaper: no process goes while a turn runs.
        let _mark = self.idle.begin_turn();
        // Bounds the turn for a client that opens the thread mid-turn,
        // however this function returns.
        let recorded = recorded_prompt_text(&prompt);
        let _ = self.out.send(Output::TurnStarted(recorded.clone()));
        struct TurnBound(OutputSender);
        impl Drop for TurnBound {
            fn drop(&mut self) {
                let _ = self.0.send(Output::TurnEnded);
            }
        }
        let _bound = TurnBound(self.out.clone());
        let _status = crate::thread_status::turn(&self.id);
        if self.persist {
            crate::checkpoints::before_turn(&self.id, &self.cwd, &recorded, None).await;
        }
        let cancel = Arc::new(Notify::new());
        *self
            .cancel
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(Arc::clone(&cancel));
        let started_at = chrono::Utc::now();
        let (history_from, usage_revision) = {
            let transcript = self
                .transcript
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            (transcript.history.len(), transcript.usage_revision)
        };
        // A harness that keeps its token counts in its own log says nothing
        // about them until the turn ends, so the gauge is fed from the log.
        // Dropped when this function returns, whichever way the turn leaves.
        let _poll = self.spawn_live_usage();
        let result = self.run_turn(prompt, &recorded, &cancel).await;
        *self
            .cancel
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = None;
        self.flush().await;
        let waiting_background =
            matches!(result, Ok(StopReason::EndTurn)) && self.progress.background_running();
        {
            let mut transcript = self
                .transcript
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if self.harness.id == "antigravity" && !waiting_background {
                for update in transcript.interrupted_tool_updates() {
                    let _ = self.out.send(Output::Marker(update));
                }
            }
            if waiting_background {
                transcript.end_reply_keeping_pending();
            } else {
                transcript.end_reply();
            }
        }
        if self.harness.id == "antigravity" && !waiting_background {
            self.flush().await;
        }
        self.save_history();
        self.record_turn_in_data_store(started_at, history_from, usage_revision, &result)
            .await;
        result
    }

    /// Follow a running turn in the client's context gauge.
    ///
    /// A harness whose token counts live only in its own log
    /// (`harness_usage::log_based`) reports nothing over ACP until the turn
    /// ends, so the context ring would sit on the previous turn's numbers for
    /// the whole turn. The log is polled instead; dropping the `LivePoll`
    /// stops it.
    fn spawn_live_usage(self: &Arc<Self>) -> LivePoll {
        let running = Arc::new(AtomicBool::new(false));
        let poll = LivePoll(Arc::clone(&running));
        if !crate::harness_usage::log_based(&self.harness.id) {
            return poll;
        }
        running.store(true, Ordering::Release);
        let session = Arc::clone(self);
        tokio::spawn(async move { session.follow_live_usage(&running).await });
        poll
    }

    /// Poll the harness's own log for as long as the turn runs, and publish
    /// what the latest request took when it changes.
    async fn follow_live_usage(self: Arc<Self>, running: &AtomicBool) {
        let harness = self.harness.id.clone();
        // The log lies in the account's own config directory when the thread
        // runs on a named login.
        let account_dir = account_config_dir(&self.record(), &harness);
        let cwd = self.cwd.clone();
        let mut stamp: Option<crate::harness_usage::LogStamp> = None;
        let mut published: Option<u64> = None;
        while running.load(Ordering::Acquire) && !self.closed.load(Ordering::Acquire) {
            tokio::time::sleep(LIVE_USAGE_INTERVAL).await;
            if !running.load(Ordering::Acquire) || self.closed.load(Ordering::Acquire) {
                break;
            }
            let record = self.record();
            let Some(native) = record.native_session_id.clone() else {
                continue;
            };
            // Without a window there is nothing to draw a gauge against: the
            // size is what the harness sent with its last turn-end usage.
            let Some(size) = live_window(&record) else {
                continue;
            };
            let (harness, cwd, account_dir) = (harness.clone(), cwd.clone(), account_dir.clone());
            let read = tokio::task::spawn_blocking(move || {
                let paths = crate::harness_usage::session_logs(
                    &harness,
                    Some(&native),
                    Some(cwd.as_path()),
                    account_dir.as_deref(),
                );
                crate::harness_usage::poll_logs(&harness, &paths, stamp)
            })
            .await
            .unwrap_or_default();
            stamp = read.stamp;
            let Some(used) = read.used.filter(|used| *used > 0) else {
                continue;
            };
            if published == Some(used) {
                continue;
            }
            published = Some(used);
            let _ = self.out.send(Output::Update(live_usage_update(used, size)));
        }
    }

    /// A compaction an ACP harness reported. Claude Code's adapter presents one as
    /// the synthetic tool call `Compact conversation` (`_meta.claudeCode.toolName
    /// = "compact"`), with the trigger, tokens and duration in `rawOutput` on its
    /// terminal update. RustCode does not advertise the newer `compaction_update`
    /// capability, so this is the shape a Claude Code thread sends. `None` for any
    /// other update, and for a compaction still running: only the terminal state
    /// is a row.
    ///
    /// `compact_command` is whether the turn is the user's `/compact`: a report
    /// that carries no trigger (a failed one never does) is then `manual`
    /// rather than Claude's automatic pass.
    fn harness_compaction(
        update: &SessionUpdate,
        thread_id: &str,
        harness: &str,
        compact_command: bool,
    ) -> Option<crate::data_store::CompactionRow> {
        let (id, status, facts, meta, title, content) = match update {
            SessionUpdate::ToolCall(call) => (
                call.tool_call_id.0.as_ref(),
                Some(call.status),
                call.raw_output.as_ref(),
                call.meta.as_ref(),
                Some(call.title.as_str()),
                Some(call.content.as_slice()),
            ),
            SessionUpdate::ToolCallUpdate(update) => (
                update.tool_call_id.0.as_ref(),
                update.fields.status,
                update.fields.raw_output.as_ref(),
                update.meta.as_ref(),
                update.fields.title.as_deref(),
                update.fields.content.as_deref(),
            ),
            _ => return None,
        };
        // The newer adapter marks the call with
        // `_meta.jetbrains.air.contextCompaction` and sends its facts (trigger,
        // tokens, duration) there, in an update of their own after the
        // `completed` status, with no status or title.
        let air = meta
            .and_then(|meta| meta.get("jetbrains"))
            .and_then(|jetbrains| jetbrains.get("air"))
            .and_then(|air| air.get("contextCompaction"));
        let air_facts =
            air.filter(|facts| facts.get("trigger").is_some() || facts.get("preTokens").is_some());
        let completed = matches!(
            status,
            Some(ToolCallStatus::Completed | ToolCallStatus::Failed)
        );
        if !completed && air_facts.is_none() {
            return None;
        }
        let named_compaction = meta
            .and_then(|meta| meta.get("claudeCode"))
            .and_then(|claude| claude.get("toolName"))
            .and_then(serde_json::Value::as_str)
            == Some("compact");
        if !named_compaction && air.is_none() && title != Some("Compact conversation") {
            return None;
        }
        let facts = air_facts.or(facts);
        let number = |name: &str| {
            facts
                .and_then(|facts| facts.get(name))
                .and_then(serde_json::Value::as_i64)
        };
        let trigger = match facts
            .and_then(|facts| facts.get("trigger"))
            .and_then(serde_json::Value::as_str)
        {
            Some("manual") => "manual",
            Some("idle") => "cache_expiry",
            None if compact_command => "manual",
            // Claude Code's own automatic compaction.
            _ => "harness_auto",
        };
        let failed = status == Some(ToolCallStatus::Failed);
        // The adapter puts the error in the facts and, once, in the content
        // as `Compaction failed: <error>`.
        let error = failed.then(|| {
            let from_facts = facts
                .and_then(|facts| facts.get("error"))
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned);
            let from_content = || {
                content?.iter().find_map(|item| match item {
                    agent_client_protocol::schema::v1::ToolCallContent::Content(content) => {
                        match &content.content {
                            ContentBlock::Text(text) => Some(text.text.clone()),
                            _ => None,
                        }
                    }
                    _ => None,
                })
            };
            compaction_error_kind(from_facts.or_else(from_content).as_deref())
        });
        Some(crate::data_store::CompactionRow {
            thread_id: thread_id.to_owned(),
            turn_id: None,
            harness: Some(harness.to_owned()),
            model: None,
            at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            duration_ms: number("durationMs"),
            trigger: trigger.to_owned(),
            mode: Some("harness_summary".to_owned()),
            tokens_before: number("preTokens"),
            tokens_after: number("postTokens"),
            messages_before: None,
            messages_after: None,
            idle_secs_before: None,
            count: None,
            success: !failed,
            error_kind: error,
            external_id: Some(id.to_owned()),
            source: Some(harness.to_owned()),
        })
    }

    /// One row per turn in `data.sqlite` (`crate::data_store`): what the
    /// session spent, its outcome and its tool calls. Metadata only; a failure
    /// is logged there and never fails the turn.
    ///
    /// The harness reports cumulative session usage, so the row keeps the
    /// growth over the last total the same session series reported. When the
    /// `usage_update` carries no token totals (the context gauge is not one),
    /// the harness's own log is read for them, off the async runtime.
    async fn record_turn_in_data_store(
        &self,
        started_at: chrono::DateTime<chrono::Utc>,
        history_from: usize,
        usage_revision: u64,
        result: &Result<StopReason, String>,
    ) {
        if !self.persist {
            return;
        }
        let (usage, tool_calls) = {
            let transcript = self
                .transcript
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            let usage = transcript.usage_since(usage_revision);
            let calls = transcript
                .history
                .get(history_from.min(transcript.history.len())..)
                .unwrap_or_default()
                .iter()
                .enumerate()
                .filter_map(|(offset, message)| {
                    let metrics = transcript.tool_metrics.get(&(history_from + offset));
                    let native = transcript.tool_names.get(&(history_from + offset));
                    let recorded = message.tool_result.as_ref()?;
                    if recorded.pending {
                        return None;
                    }
                    Some(crate::data_store::ToolCallRow {
                        tool_name: recorded.tool_name.clone(),
                        success: Some(recorded.success),
                        exit_code: recorded.exit_code.map(i64::from),
                        at: (!message.timestamp.is_empty()).then(|| message.timestamp.clone()),
                        started_at: metrics.map(|(at, _)| at.clone()),
                        duration_ms: metrics.map(|(_, duration)| *duration),
                        output_bytes: Some(message.content.len() as i64),
                        truncated: Some(recorded.truncated || recorded.payload_truncated),
                        mcp_server: None,
                        harness_tool: native.cloned(),
                        command_name: recorded
                            .command
                            .as_deref()
                            .and_then(crate::command_guard::command_name),
                        error_kind: recorded.error_kind.clone(),
                    })
                })
                .collect::<Vec<_>>();
            (usage, calls)
        };
        let record = self.record();
        // The totals below are one harness session's, so the series they belong
        // to is that session (and the account it ran as): a restart, a switch
        // or another account starts a series whose totals are not comparable
        // with the previous one's.
        let series = record
            .native_session_id
            .as_deref()
            .filter(|native| !native.trim().is_empty())
            .map(|native| match record.account.as_deref() {
                Some(account) => format!("{account}@{native}"),
                None => native.to_owned(),
            });
        let mut cumulative = crate::data_store::SessionUsage {
            tokens: usage
                .as_ref()
                .and_then(crate::data_store::totals)
                .unwrap_or_default(),
            cost_usd: usage.as_ref().and_then(crate::data_store::cost_usd),
            at: None,
        };
        let mut actual_model = None;
        if cumulative.tokens.is_empty() || crate::harness_usage::log_based(&self.harness.id) {
            let harness = self.harness.id.clone();
            let native = record.native_session_id.clone();
            let cwd = self.cwd.clone();
            let account_dir = account_config_dir(&record, &harness);
            let scanned = tokio::task::spawn_blocking(move || {
                let paths = crate::harness_usage::session_logs(
                    &harness,
                    native.as_deref(),
                    Some(cwd.as_path()),
                    account_dir.as_deref(),
                );
                let model = crate::harness_usage::turn_model(&harness, &paths, started_at);
                let usage = crate::harness_usage::session_usage(
                    &harness,
                    native.as_deref(),
                    Some(cwd.as_path()),
                    account_dir.as_deref(),
                );
                (model, usage)
            })
            .await
            .ok();
            if let Some((model, logged)) = scanned {
                actual_model = model;
                if let Some(logged) = logged {
                    if cumulative.tokens.is_empty() {
                        cumulative.tokens = logged.tokens;
                    }
                    if cumulative.cost_usd.is_none() {
                        cumulative.cost_usd = logged.cost_usd;
                    }
                    cumulative.at = logged.at;
                }
            }
        }
        let finished_at = chrono::Utc::now();
        let context_tokens = usage
            .as_ref()
            .and_then(|usage| usage.get("used"))
            .and_then(serde_json::Value::as_u64)
            .map(|used| used as i64);
        let context_window = usage
            .as_ref()
            .and_then(|usage| usage.get("size"))
            .and_then(serde_json::Value::as_u64)
            .filter(|size| *size > 0)
            .or_else(|| live_window(&record))
            .map(|size| size as i64);
        let stop_reason = match result {
            Ok(StopReason::EndTurn) => "end_turn",
            Ok(StopReason::Cancelled) => "cancelled",
            Ok(StopReason::MaxTokens) => "max_tokens",
            Ok(StopReason::MaxTurnRequests) => "max_turn_requests",
            Ok(StopReason::Refusal) => "refused",
            Ok(_) => "completed",
            Err(_) => "failed",
        };
        crate::data_store::record_cumulative_turn(
            &crate::data_store::TurnRow {
                thread_id: self.id.clone(),
                started_at: started_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                finished_at: Some(finished_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)),
                harness: Some(self.harness.id.clone()),
                model: actual_model.or_else(|| record.model.clone()),
                input_tokens: None,
                output_tokens: None,
                cached_tokens: None,
                cache_write_tokens: None,
                cost_usd: None,
                status: match result {
                    Ok(StopReason::EndTurn) => "completed".to_owned(),
                    Ok(StopReason::Cancelled) => "cancelled".to_owned(),
                    Ok(StopReason::MaxTokens) => "max_tokens".to_owned(),
                    Ok(StopReason::MaxTurnRequests) => "max_turn_requests".to_owned(),
                    Ok(StopReason::Refusal) => "refused".to_owned(),
                    Ok(_) => "completed".to_owned(),
                    Err(_) => "failed".to_owned(),
                },
                duration_ms: Some((finished_at - started_at).num_milliseconds().max(0)),
                time_to_first_token_ms: None,
                model_time_ms: None,
                tool_time_ms: None,
                context_tokens,
                context_window,
                stop_reason: Some(stop_reason.to_owned()),
                effort: record.effort.clone(),
                account: record.account.clone(),
                error_kind: result
                    .as_ref()
                    .err()
                    .map(|error| crate::data_store::turn_failure_kind(error)),
                tool_calls,
                ..Default::default()
            },
            cumulative,
            series.as_deref(),
        );
    }

    async fn run_turn(
        &self,
        prompt: Vec<ContentBlock>,
        recorded: &str,
        cancel: &Notify,
    ) -> Result<StopReason, String> {
        let adapter = self.ensure_started_for_turn().await?;
        // The first prompt after a switch carries the conversation so far.
        let handoff = self.record().handoff_from.and_then(|from| {
            let transcript = self
                .transcript
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            super::handoff::context_for(
                &transcript.history,
                &from,
                &self.harness.id,
                Some(&self.id),
            )
        });
        self.transcript
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .push_user(recorded);
        self.save_history();
        let mut prompt = prompt;
        let handed = handoff.is_some();
        if let Some(context) = handoff {
            prepend_text(&mut prompt, context);
        }
        // Nothing a finished turn left running still counts against this one.
        self.progress.begin_turn();
        // A turn parked in a long build says nothing; its children's CPU does.
        let _children = adapter
            .pid()
            .map(|pid| super::child_activity::watch(pid, self.out.clone()));
        let silence = self.silence_timeout();
        adapter.apply_access(
            *self
                .full_access
                .lock()
                .unwrap_or_else(|error| error.into_inner()),
        );
        let turn = adapter.prompt(prompt);
        tokio::pin!(turn);
        let silent = async {
            match silence {
                Some(timeout) => self.progress.silence(timeout).await,
                None => std::future::pending().await,
            }
        };
        tokio::pin!(silent);
        // The turn is polled first, so its request is on the wire before a
        // cancel that is already waiting goes out.
        tokio::select! {
            biased;
            result = &mut turn => {
                if !adapter.is_alive() {
                    self.forget_adapter(&adapter).await;
                }
                if handed && result.is_ok() {
                    self.save_record(|record| record.handoff_from = None);
                }
                result
            }
            () = cancel.notified() => {
                let attempt = self
                    .stop_attempt
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .take();
                let asked = std::time::Instant::now();
                adapter.cancel();
                self.stop_event("stop.harness_cancel", attempt.as_deref(), None, None);
                let (result, outcome) = match tokio::time::timeout(CANCEL_GRACE, &mut turn).await {
                    // A harness that answers a cancel with an error has still
                    // stopped.
                    Ok(Ok(stop)) => (Ok(stop), "obeyed"),
                    Ok(Err(_)) => (Ok(StopReason::Cancelled), "errored"),
                    Err(_) => {
                        crate::dbg_log!(
                            "harness {} ignored cancel for {} s; killing it",
                            self.harness.id,
                            CANCEL_GRACE.as_secs()
                        );
                        adapter.kill();
                        self.forget_adapter(&adapter).await;
                        (Ok(StopReason::Cancelled), "killed")
                    }
                };
                self.stop_event(
                    "stop.harness_stopped",
                    attempt.as_deref(),
                    Some(outcome),
                    Some(asked.elapsed().as_millis() as u64),
                );
                result
            }
            () = &mut silent => {
                // Unreachable when the deadline is off: that future never resolves.
                let timeout = silence.unwrap_or(watchdog::DEFAULT_TIMEOUT);
                crate::logger::operational_event(
                    "harness.turn_silent",
                    serde_json::json!({
                        "session_id": self.id,
                        "harness": self.harness.id,
                        "native_session_id": self.record().native_session_id,
                        "timeout_ms": timeout.as_millis() as u64,
                    }),
                );
                crate::dbg_log!(
                    "harness {} sent nothing for {}; killing it",
                    self.harness.id,
                    waited(timeout)
                );
                // The same teardown a harness that ignores a cancel gets: the
                // process goes, and the next message starts a new one from the
                // recorded native session.
                adapter.kill();
                self.forget_adapter(&adapter).await;
                Err(format!(
                    "No output from {} for {}. Send a message to try again.",
                    self.harness.name,
                    waited(timeout)
                ))
            }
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
            && let Ok(slot) = self.adapter.try_lock()
            && let Some(adapter) = slot.as_ref()
        {
            adapter.cancel();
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

/// A harness's update without a title it gave the thread. RustCode owns the
/// thread's name (the first prompt, its generated title, a rename by the user
/// or by `update_session`), but Claude Code renames its session as it works
/// and sends each name on: the sidebar row then changed with what the agent
/// was doing, and went back to the saved title on the next list. The rest of
/// the update goes on; one that held only a title is dropped.
fn without_harness_title(update: SessionUpdate) -> Option<SessionUpdate> {
    let SessionUpdate::SessionInfoUpdate(mut info) = update else {
        return Some(update);
    };
    if !info.title.is_undefined() {
        info.title = agent_client_protocol::schema::MaybeUndefined::Undefined;
        if info.updated_at.is_undefined() && info.meta.as_ref().is_none_or(|meta| meta.is_empty()) {
            return None;
        }
    }
    Some(SessionUpdate::SessionInfoUpdate(info))
}

#[cfg(test)]
mod harness_title_tests {
    use super::*;
    use agent_client_protocol::schema::v1::SessionInfoUpdate;

    #[test]
    fn a_harness_title_does_not_rename_the_thread() {
        let titled = SessionUpdate::SessionInfoUpdate(SessionInfoUpdate::new().title("Fixing CI"));
        assert!(without_harness_title(titled).is_none());

        let with_meta =
            SessionUpdate::SessionInfoUpdate(SessionInfoUpdate::new().title("Reading files").meta(
                serde_json::Map::from_iter([("k".to_owned(), serde_json::json!(1))]),
            ));
        let Some(SessionUpdate::SessionInfoUpdate(kept)) = without_harness_title(with_meta) else {
            panic!("the meta goes on");
        };
        assert!(kept.title.is_undefined());
        assert!(kept.meta.is_some());

        let other = SessionUpdate::SessionInfoUpdate(SessionInfoUpdate::new());
        assert!(without_harness_title(other).is_some());
    }
}

#[cfg(test)]
mod launch_tests {
    use super::*;

    #[test]
    fn a_refused_model_change_names_the_harness_not_the_computer() {
        let said = unsupported_option(
            "Gemini CLI",
            "model",
            "unknown config option 'model'".into(),
        );
        assert!(said.starts_with("Gemini CLI does not let a running thread change its model"));
        // Any other refusal is the harness's own words.
        assert_eq!(
            unsupported_option("Codex", "model", "rate limited".into()),
            "rate limited"
        );
    }

    #[test]
    fn a_prompt_reads_an_unkept_image_as_image() {
        let prompt = [
            ContentBlock::Text(TextContent::new("look")),
            ContentBlock::Image(agent_client_protocol::schema::v1::ImageContent::new(
                "",
                "image/png",
            )),
        ];
        assert_eq!(prompt_text(&prompt), "look\n[image]");
    }
    use crate::harness::config::HarnessAccount;

    fn account(harness: &str, dir: &str) -> HarnessAccount {
        HarnessAccount {
            id: "paral-2".to_owned(),
            harness: harness.to_owned(),
            name: Some("Paral 2".to_owned()),
            config_dir: dir.to_owned(),
        }
    }

    fn session_update(value: serde_json::Value) -> SessionUpdate {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn a_claude_compaction_tool_call_becomes_a_compaction_row() {
        let update = session_update(serde_json::json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "compact-1",
            "status": "completed",
            "rawOutput": {
                "trigger": "manual",
                "preTokens": 120_000,
                "postTokens": 18_000,
                "durationMs": 2_400,
            },
            "_meta": {"claudeCode": {"toolName": "compact"}},
        }));
        let row = ExternalSession::harness_compaction(&update, "thread-1", "claude-code", false)
            .expect("a terminal compaction is recorded");
        assert_eq!(row.thread_id, "thread-1");
        assert_eq!(row.harness.as_deref(), Some("claude-code"));
        assert_eq!(row.trigger, "manual");
        assert_eq!(row.mode.as_deref(), Some("harness_summary"));
        assert_eq!(row.tokens_before, Some(120_000));
        assert_eq!(row.tokens_after, Some(18_000));
        assert_eq!(row.duration_ms, Some(2_400));
        assert_eq!(row.external_id.as_deref(), Some("compact-1"));
        assert!(row.success);

        // Claude's automatic pass and the adapter's idle compaction keep
        // their distinct triggers.
        let automatic = session_update(serde_json::json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "compact-2",
            "title": "Compact conversation",
            "status": "completed",
            "rawOutput": {"trigger": "automatic"},
        }));
        let row = ExternalSession::harness_compaction(&automatic, "thread-1", "claude-code", false)
            .expect("the title is enough");
        assert_eq!(row.trigger, "harness_auto");
        let idle = session_update(serde_json::json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "compact-3",
            "status": "completed",
            "rawOutput": {"trigger": "idle"},
            "_meta": {"claudeCode": {"toolName": "compact"}},
        }));
        assert_eq!(
            ExternalSession::harness_compaction(&idle, "thread-1", "claude-code", false)
                .unwrap()
                .trigger,
            "cache_expiry"
        );
    }

    #[test]
    fn the_adapters_air_compaction_facts_are_a_row() {
        // The newer adapter: the call starts with an empty marker, completes
        // with a bare status, then sends its facts in an update of their own.
        let started = session_update(serde_json::json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "compact-9",
            "title": "Compact conversation",
            "kind": "think",
            "status": "in_progress",
            "_meta": {"jetbrains": {"air": {"version": 1, "contextCompaction": {"version": 1}}}},
        }));
        assert!(
            ExternalSession::harness_compaction(&started, "thread-1", "claude-code", false)
                .is_none()
        );
        let facts = session_update(serde_json::json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "compact-9",
            "_meta": {"jetbrains": {"air": {"contextCompaction": {
                "version": 1,
                "trigger": "manual",
                "preTokens": 213_555,
                "postTokens": 14_247,
                "durationMs": 36_972,
            }}}},
        }));
        let row = ExternalSession::harness_compaction(&facts, "thread-1", "claude-code", false)
            .expect("the facts update is the row");
        assert_eq!(row.trigger, "manual");
        assert_eq!(row.tokens_before, Some(213_555));
        assert_eq!(row.tokens_after, Some(14_247));
        assert_eq!(row.duration_ms, Some(36_972));
        assert_eq!(row.external_id.as_deref(), Some("compact-9"));
        assert!(row.success);
    }

    #[test]
    fn a_compaction_still_running_or_another_tool_is_not_a_row() {
        let running = session_update(serde_json::json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "compact-1",
            "title": "Compact conversation",
            "status": "in_progress",
        }));
        assert!(
            ExternalSession::harness_compaction(&running, "thread-1", "claude-code", false)
                .is_none()
        );
        let other = session_update(serde_json::json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call-1",
            "title": "Read file",
            "status": "completed",
        }));
        assert!(
            ExternalSession::harness_compaction(&other, "thread-1", "claude-code", false).is_none()
        );
        let text = session_update(serde_json::json!({
            "sessionUpdate": "agent_message_chunk",
            "content": {"type": "text", "text": "done"},
        }));
        assert!(
            ExternalSession::harness_compaction(&text, "thread-1", "claude-code", false).is_none()
        );
    }

    #[test]
    fn a_failed_manual_compact_without_a_trigger_is_manual_with_its_reason() {
        // What the adapter sends when `/compact` has nothing to compact: a
        // failed call with the error and no trigger, tokens or duration.
        let failed = session_update(serde_json::json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "compact-4",
            "status": "failed",
            "content": [{"type": "content", "content": {
                "type": "text",
                "text": "Compaction failed: Not enough messages to compact.",
            }}],
            "rawOutput": {"error": "Not enough messages to compact."},
            "_meta": {"claudeCode": {"toolName": "compact"}},
        }));
        let row = ExternalSession::harness_compaction(&failed, "thread-1", "claude-code", true)
            .expect("a failed compaction is recorded");
        assert_eq!(row.trigger, "manual");
        assert!(!row.success);
        assert_eq!(row.error_kind.as_deref(), Some("nothing_to_compact"));
        assert_eq!(row.tokens_before, None);

        // Outside a `/compact` turn the same report stays automatic, and the
        // error read from the content alone is a short code.
        let content_only = session_update(serde_json::json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "compact-5",
            "title": "Compact conversation",
            "status": "failed",
            "content": [{"type": "content", "content": {
                "type": "text",
                "text": "Compaction failed: API Error: 529 Overloaded",
            }}],
        }));
        let row =
            ExternalSession::harness_compaction(&content_only, "thread-1", "claude-code", false)
                .unwrap();
        assert_eq!(row.trigger, "harness_auto");
        assert_eq!(row.error_kind.as_deref(), Some("api_error_529_overloaded"));

        // A trigger the harness did report wins over the prompt.
        let automatic = session_update(serde_json::json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "compact-6",
            "status": "failed",
            "rawOutput": {"trigger": "automatic"},
            "_meta": {"claudeCode": {"toolName": "compact"}},
        }));
        let row = ExternalSession::harness_compaction(&automatic, "thread-1", "claude-code", true)
            .unwrap();
        assert_eq!(row.trigger, "harness_auto");
        assert_eq!(row.error_kind.as_deref(), Some("harness_failed"));
    }

    #[test]
    fn an_account_launch_sets_its_directory_and_drops_ambient_keys() {
        let harness = test_support::harness("claude-code", HarnessKind::Acp);
        let options = StartOptions {
            account: Some(account("claude-code", "/tmp/claude-paral-2")),
            ..Default::default()
        };
        let (env, remove) = launch_env(&harness, &options);
        assert_eq!(
            env,
            vec![(
                "CLAUDE_CONFIG_DIR".to_owned(),
                "/tmp/claude-paral-2".to_owned()
            )]
        );
        for name in [
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "CLAUDE_CODE_OAUTH_TOKEN",
        ] {
            assert!(remove.contains(&name), "{name} must not reach the child");
        }
        assert!(
            remove.iter().all(|name| *name != "HOME"),
            "HOME stays: the macOS Keychain login needs it"
        );
    }

    #[test]
    fn the_default_login_account_sets_no_config_dir() {
        let Some(home) = std::env::var_os("HOME").map(std::path::PathBuf::from) else {
            return;
        };
        let harness = test_support::harness("claude-code", HarnessKind::Acp);
        let options = StartOptions {
            account: Some(account(
                "claude-code",
                &home.join(".claude").to_string_lossy(),
            )),
            ..Default::default()
        };
        let (env, remove) = launch_env(&harness, &options);
        assert!(
            env.is_empty(),
            "the Mac's own login keeps CLAUDE_CONFIG_DIR unset"
        );
        assert!(
            remove.contains(&"CLAUDE_CONFIG_DIR"),
            "an inherited CLAUDE_CONFIG_DIR must be dropped"
        );
        for name in [
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "CLAUDE_CODE_OAUTH_TOKEN",
        ] {
            assert!(remove.contains(&name), "{name} must not reach the child");
        }
    }

    #[test]
    fn a_codex_account_launch_sets_its_home_and_drops_ambient_keys() {
        let harness = test_support::harness("codex", HarnessKind::Codex);
        let options = StartOptions {
            account: Some(account("codex", "/tmp/codex-paral")),
            ..Default::default()
        };
        let (env, remove) = launch_env(&harness, &options);
        assert_eq!(
            env,
            vec![("CODEX_HOME".to_owned(), "/tmp/codex-paral".to_owned())]
        );
        for name in ["OPENAI_API_KEY", "CODEX_API_KEY"] {
            assert!(remove.contains(&name), "{name} must not reach the child");
        }
        assert!(
            !remove.contains(&"CLAUDE_CONFIG_DIR"),
            "a Codex account says nothing about Claude Code's variable"
        );
        assert!(
            remove.iter().all(|name| *name != "HOME"),
            "HOME stays: a login may still read it"
        );
    }

    #[test]
    fn a_codex_account_on_the_default_home_sets_no_variable() {
        let Some(home) = std::env::var_os("HOME").map(std::path::PathBuf::from) else {
            return;
        };
        let harness = test_support::harness("codex", HarnessKind::Codex);
        let options = StartOptions {
            account: Some(account("codex", &home.join(".codex").to_string_lossy())),
            ..Default::default()
        };
        let (env, remove) = launch_env(&harness, &options);
        assert!(env.is_empty(), "~/.codex runs with no CODEX_HOME at all");
        assert!(
            remove.contains(&"CODEX_HOME"),
            "an inherited CODEX_HOME must be dropped"
        );
        for name in ["OPENAI_API_KEY", "CODEX_API_KEY"] {
            assert!(remove.contains(&name), "{name} must not reach the child");
        }
    }

    #[test]
    fn a_claude_account_never_sets_the_codex_home() {
        let harness = test_support::harness("claude-code", HarnessKind::Acp);
        let options = StartOptions {
            account: Some(account("claude-code", "/tmp/claude-paral-2")),
            ..Default::default()
        };
        let (env, remove) = launch_env(&harness, &options);
        assert!(
            env.iter().all(|(name, _)| name != "CODEX_HOME"),
            "one harness's variable never points at another's login"
        );
        assert!(!remove.contains(&"CODEX_HOME") && !remove.contains(&"OPENAI_API_KEY"));
    }

    #[test]
    fn no_account_launch_keeps_todays_environment() {
        let harness = test_support::harness("claude-code", HarnessKind::Acp);
        let (env, remove) = launch_env(&harness, &StartOptions::default());
        assert!(env.is_empty(), "no env change without an account");
        assert!(remove.is_empty(), "nothing removed without an account");
    }

    #[test]
    fn an_account_of_another_harness_is_ignored() {
        let harness = test_support::harness("codex", HarnessKind::Codex);
        let options = StartOptions {
            account: Some(account("claude-code", "/tmp/claude-paral-2")),
            ..Default::default()
        };
        let (env, remove) = launch_env(&harness, &options);
        assert!(env.is_empty());
        assert!(remove.is_empty());
        assert_eq!(harness.id, "codex");
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use crate::harness::rpc::Incoming;

    /// Two connected peers: ours, and the fake harness's.
    pub(crate) fn pipe() -> (
        (Arc<RpcPeer>, mpsc::UnboundedReceiver<Incoming>),
        (Arc<RpcPeer>, mpsc::UnboundedReceiver<Incoming>),
    ) {
        let (ours, theirs) = tokio::io::duplex(1 << 16);
        let (our_read, our_write) = tokio::io::split(ours);
        let (their_read, their_write) = tokio::io::split(theirs);
        (
            RpcPeer::start(our_read, our_write, None),
            RpcPeer::start(their_read, their_write, None),
        )
    }

    pub(crate) fn harness(id: &str, kind: HarnessKind) -> ResolvedHarness {
        ResolvedHarness {
            id: id.to_owned(),
            name: id.to_owned(),
            kind,
            command: vec![id.to_owned()],
            env: Vec::new(),
            enabled: true,
            known: None,
        }
    }

    pub(crate) struct Thread {
        pub session: Arc<ExternalSession>,
        pub updates: mpsc::UnboundedReceiver<SessionUpdate>,
        pub permissions: mpsc::UnboundedReceiver<RequestPermissionRequest>,
    }

    /// A thread on `harness` with no store, its permission requests answered
    /// with `choice`.
    pub(crate) fn thread(harness: &ResolvedHarness, choice: Option<&str>) -> Thread {
        with_record(
            harness,
            HarnessRecord::new(&harness.id, std::env::temp_dir()),
            choice,
        )
    }

    /// A thread on `harness` with its own record (an account, a model) and no store.
    pub(crate) fn with_record(
        harness: &ResolvedHarness,
        record: HarnessRecord,
        choice: Option<&str>,
    ) -> Thread {
        with_record_named(harness, "test-thread", record, choice)
    }

    /// The same, under a session id of its own: a test that reads the thread's
    /// status must not see a test running beside it on the shared id.
    pub(crate) fn with_record_named(
        harness: &ResolvedHarness,
        session_id: &str,
        record: HarnessRecord,
        choice: Option<&str>,
    ) -> Thread {
        let (updates_tx, updates) = mpsc::unbounded_channel();
        let (permissions_tx, permissions) = mpsc::unbounded_channel();
        let sink = Arc::new(ChannelSink {
            updates: updates_tx,
            permissions: permissions_tx,
            choice: choice.map(str::to_owned),
        });
        let session = ExternalSession::new(
            session_id.to_owned(),
            harness.clone(),
            record,
            Vec::new(),
            sink,
            false,
        );
        Thread {
            session,
            updates,
            permissions,
        }
    }

    /// A thread whose client is `wrap`ped around a sink that never answers a
    /// permission request by itself: only whoever the wrapper adds can. Used
    /// where a test answers from somewhere other than the client, as a paired
    /// device does.
    pub(crate) fn thread_with_pending_client(
        harness: &ResolvedHarness,
        session_id: &str,
        wrap: impl FnOnce(Arc<dyn ClientSink>) -> Arc<dyn ClientSink>,
    ) -> Thread {
        let (updates_tx, updates) = mpsc::unbounded_channel();
        let (permissions_tx, permissions) = mpsc::unbounded_channel();
        let recording: Arc<dyn ClientSink> = Arc::new(PendingSink {
            updates: updates_tx,
            permissions: permissions_tx,
        });
        let sink = wrap(recording);
        let record = HarnessRecord::new(&harness.id, std::env::temp_dir());
        let session = ExternalSession::new(
            session_id.to_owned(),
            harness.clone(),
            record,
            Vec::new(),
            sink,
            false,
        );
        Thread {
            session,
            updates,
            permissions,
        }
    }

    /// A sink that records what it is sent and never answers a permission
    /// request on its own.
    pub(crate) struct PendingSink {
        pub updates: mpsc::UnboundedSender<SessionUpdate>,
        pub permissions: mpsc::UnboundedSender<RequestPermissionRequest>,
    }

    impl ClientSink for PendingSink {
        fn update(&self, update: SessionUpdate) {
            let _ = self.updates.send(update);
        }

        fn request_permission(&self, request: RequestPermissionRequest) -> PermissionFuture {
            let _ = self.permissions.send(request);
            Box::pin(std::future::pending())
        }
    }

    /// The `sessionUpdate` kinds received so far, with each update's JSON.
    pub(crate) fn drain(
        updates: &mut mpsc::UnboundedReceiver<SessionUpdate>,
    ) -> Vec<serde_json::Value> {
        let mut seen = Vec::new();
        while let Ok(update) = updates.try_recv() {
            seen.push(serde_json::to_value(update).unwrap());
        }
        seen
    }

    pub(crate) fn kinds(updates: &[serde_json::Value]) -> Vec<String> {
        updates
            .iter()
            .map(|update| {
                update["sessionUpdate"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned()
            })
            .collect()
    }

    /// A sink that records updates and answers every permission request
    /// with the option `choice` names.
    pub(crate) struct ChannelSink {
        pub updates: mpsc::UnboundedSender<SessionUpdate>,
        pub permissions: mpsc::UnboundedSender<RequestPermissionRequest>,
        pub choice: Option<String>,
    }

    impl ClientSink for ChannelSink {
        fn update(&self, update: SessionUpdate) {
            let _ = self.updates.send(update);
        }

        fn request_permission(&self, request: RequestPermissionRequest) -> PermissionFuture {
            let _ = self.permissions.send(request);
            let choice = self.choice.clone();
            Box::pin(async move {
                RequestPermissionResponse::new(match choice {
                    Some(choice) => RequestPermissionOutcome::Selected(
                        agent_client_protocol::schema::v1::SelectedPermissionOutcome::new(choice),
                    ),
                    None => RequestPermissionOutcome::Cancelled,
                })
            })
        }
    }
}

#[cfg(test)]
mod removed_account_tests {
    use super::*;
    use crate::harness::store::HarnessRecord;

    #[tokio::test]
    async fn a_prompt_on_a_removed_account_errors_without_starting() {
        let harness = super::test_support::harness("claude-code", HarnessKind::Acp);
        let mut record = HarnessRecord::new("claude-code", std::env::temp_dir());
        record.account = Some("removed-login".to_owned());
        let thread = super::test_support::with_record(&harness, record, None);
        let error = thread
            .session
            .prompt(vec![ContentBlock::Text(TextContent::new(
                "hello".to_owned(),
            ))])
            .await
            .unwrap_err();
        assert!(
            error.contains("unknown claude-code account 'removed-login'"),
            "{error}"
        );
        assert!(
            thread.session.history().is_empty(),
            "the failed start recorded nothing and started no process"
        );
        assert!(
            thread.session.record().account.as_deref() == Some("removed-login"),
            "the record keeps the account, never a quiet fall back"
        );
    }
}

#[path = "checkpoint.rs"]
mod checkpoint;

#[cfg(test)]
#[path = "reap_tests.rs"]
mod reap_tests;

#[cfg(test)]
mod prepend_tests {
    use super::*;

    fn texts(prompt: &[ContentBlock]) -> Vec<&str> {
        prompt
            .iter()
            .filter_map(|block| match block {
                ContentBlock::Text(text) => Some(text.text.as_str()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn a_slash_command_stays_the_first_block_of_the_prompt() {
        let mut prompt = vec![ContentBlock::Text(TextContent::new("/deploy to staging"))];
        prepend_text(&mut prompt, "context".into());
        assert_eq!(texts(&prompt), ["/deploy to staging", "context"]);
    }

    #[test]
    fn other_text_comes_after_rustcodes_own() {
        let mut prompt = vec![ContentBlock::Text(TextContent::new("use deploy please"))];
        prepend_text(&mut prompt, "context".into());
        assert_eq!(texts(&prompt), ["context", "use deploy please"]);

        let mut empty = Vec::new();
        prepend_text(&mut empty, "context".into());
        assert_eq!(texts(&empty), ["context"]);
    }
}

#[cfg(test)]
mod mcp_fingerprint_tests {
    use super::*;

    fn server(name: &str, command: &str) -> crate::config::McpServerConfig {
        serde_json::from_value(serde_json::json!({"name": name, "command": command}))
            .expect("a stdio server")
    }

    #[test]
    fn the_same_servers_restart_nothing() {
        let servers = [server("mail", "mail-mcp"), server("rcon", "rcon-mcp")];
        assert_eq!(McpFingerprint::of(&servers), McpFingerprint::of(&servers));
    }

    #[test]
    fn a_server_added_removed_or_changed_is_a_new_list() {
        let before = McpFingerprint::of(&[server("mail", "mail-mcp")]);
        let added = McpFingerprint::of(&[server("mail", "mail-mcp"), server("rcon", "rcon-mcp")]);
        let changed = McpFingerprint::of(&[server("mail", "mail-mcp --verbose")]);
        assert_ne!(before, added);
        assert_ne!(before, changed);
        assert_ne!(added, McpFingerprint::of(&[]));
    }
}

#[cfg(test)]
mod live_usage_tests {
    use super::*;

    #[test]
    fn a_live_usage_update_carries_the_context_and_no_totals() {
        let value = serde_json::to_value(live_usage_update(12_345, 200_000)).unwrap();
        assert_eq!(value["sessionUpdate"], "usage_update");
        assert_eq!(value["used"], 12_345);
        assert_eq!(value["size"], 200_000);
        let meta = &value["_meta"]["rustcode"];
        assert_eq!(meta["kind"], "usage");
        assert_eq!(meta["version"], crate::acp::usage::USAGE_META_VERSION);
        assert_eq!(meta["estimated"], false);
        assert_eq!(
            crate::data_store::totals(&value),
            None,
            "no token totals ride along: the turn row still reads them from the log"
        );
    }

    #[tokio::test]
    async fn only_a_harness_whose_usage_lives_in_its_log_is_polled() {
        let log_based = crate::harness_usage::log_based;
        assert!(log_based("pi") && log_based("claude-code"));
        assert!(!log_based("codex"), "codex reports its usage over ACP");
        let harness = super::test_support::harness("codex", HarnessKind::Codex);
        let thread = super::test_support::thread(&harness, None);
        let poll = thread.session.spawn_live_usage();
        assert!(
            !poll.handle().load(Ordering::Acquire),
            "nothing to poll, so nothing is spawned"
        );
    }

    #[tokio::test]
    async fn the_poll_stops_when_the_turn_ends() {
        let harness = super::test_support::harness("claude-code", HarnessKind::Acp);
        let thread = super::test_support::thread(&harness, None);
        let poll = thread.session.spawn_live_usage();
        let flag = poll.handle();
        assert!(flag.load(Ordering::Acquire), "a log-based turn is polled");
        // What a finished, cancelled or failed turn does to it.
        drop(poll);
        assert!(
            !flag.load(Ordering::Acquire),
            "the poll stops when the turn leaves"
        );
    }
}
