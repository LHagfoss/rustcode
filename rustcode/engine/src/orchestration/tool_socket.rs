//! The parent engine's end of `rc mcp-orchestrator`
//! (`docs/orchestrator.md`, External harnesses as orchestrators).
//!
//! An external harness thread gets the orchestration tools through an MCP
//! server the engine injects into it. That server runs as a child of the
//! harness, so it cannot reach the ACP client itself: it sends each call
//! here over a local endpoint (a Unix domain socket on macOS and Linux, an
//! owner-restricted local named pipe on Windows), with the thread's id and a
//! per-thread token. The hub checks both and forwards the call through the
//! same `_rustcode/orchestration` client request a built-in tool uses, so the
//! client's rules and approvals apply unchanged.
//!
//! On Unix the socket is `<config>/run/orchestrator-<pid>.sock`, mode 0600 in
//! a 0700 directory; on Windows the endpoint is
//! `\\.\pipe\rustcode-orchestrator-<random>` with a local-only owner DACL.
//! Either is bound the first time a thread registers.
//!
//! Wire format: one connection per call. The caller writes one JSON line
//! `{"session_id", "token", "tool", "args"}` and reads one JSON line
//! `{"success": bool, "content": "..."}`. Closing the connection early
//! cancels the call.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::preview::PreviewClient;

/// The longest request line the hub reads: arguments are bounded well
/// below this by validation.
const MAX_REQUEST_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CallRequest {
    pub session_id: String,
    pub token: String,
    pub tool: String,
    #[serde(default)]
    pub args: Value,
    /// The call comes from an outside agent (`rc mcp-connect`), not from
    /// a thread's harness: `token` is its own grant's, `session_id` is unused,
    /// and the engine applies the grant's scope (`outside.rs`).
    #[serde(default)]
    pub outside: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CallAnswer {
    pub success: bool,
    pub content: String,
}

impl CallAnswer {
    pub(crate) fn failure(content: impl Into<String>) -> Self {
        Self {
            success: false,
            content: content.into(),
        }
    }
}

/// How the engine starts `rc mcp-orchestrator` for one thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Launch {
    pub command: PathBuf,
    pub args: Vec<String>,
    /// Passed in the environment (`ORCHESTRATOR_TOKEN_ENV`), never in
    /// `args`, so other local users cannot read it from the process list.
    pub token: String,
    /// The user has Smart UI on, so the server also offers `smart_ui_check`.
    pub smart_ui: bool,
    /// The harness has no question tool of its own, so the server also
    /// offers `ask_user_question` (#3393).
    pub ask_user: bool,
    /// The harness lists every MCP schema with each request, so the server
    /// lists a few tools plus `tool_search` and `call_tool` for the rest.
    pub defer_tools: bool,
    /// Expose orchestration through the `rc` shell bridge env vars alone,
    /// without injecting the `rustcode` MCP server into the harness.
    pub cli_only: bool,
    /// The orchestration version the client advertises: which tools it can answer.
    pub version: u8,
}

/// The environment variable `rc mcp-orchestrator` reads its token from.
pub const ORCHESTRATOR_TOKEN_ENV: &str = "RUSTCODE_ORCHESTRATOR_TOKEN";

/// Set to `1` when the thread's client runs Smart UI blocks: the server then
/// also lists `smart_ui_check` (`smart_ui::CHECK_TOOL_NAME`).
pub const SMART_UI_ENV: &str = "RUSTCODE_SMART_UI";

/// Set to `1` for a harness with no question tool of its own: the server then
/// also lists `ask_user_question` (`ask_user::TOOL_NAME`, #3393).
pub const ASK_USER_ENV: &str = "RUSTCODE_ASK_USER";

/// Set to `1` when the server should defer its tools ([`Launch::defer_tools`]).
pub const DEFER_TOOLS_ENV: &str = "RUSTCODE_DEFER_TOOLS";

/// The orchestration version the thread's client advertises. The server lists
/// that version's tools and instructions, so a client never sees a tool it
/// would answer with "unknown tool".
pub const ORCHESTRATION_VERSION_ENV: &str = "RUSTCODE_ORCHESTRATION_VERSION";

/// How long a harness should let one call run: the longest wait plus the
/// engine's own deadline for the app's answer and a minute of room.
pub const TOOL_TIMEOUT_SECS: u64 = (if super::MAX_WAIT_MS > super::MAX_MERGE_WAIT_MS {
    super::MAX_WAIT_MS
} else {
    super::MAX_MERGE_WAIT_MS
}) / 1000
    + super::MERGE_ANSWER_GRACE.as_secs()
    + 60;

/// The name the server has in a harness's MCP list.
pub const SERVER_NAME: &str = "rustcode";

/// In `<config>/run/`: which socket the running engine's hub listens on.
pub const PUBLISHED_FILE: &str = "orchestrator.json";

/// How long the bridge waits for the hub to take a connection, and for the
/// call to be written to it. Both are local and take microseconds; an engine
/// that is suspended or wedged must not hold a harness's tool call open.
pub const CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// How long the hub waits for a connection's call to arrive. The bridge
/// writes it straight after connecting, so a connection that says nothing is
/// not one of ours and must not keep a task and a socket forever.
pub const REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// The socket of an engine that is running, when there is one: the one the
/// last engine published, or, when that engine has exited (the file is not
/// removed on every way out), another engine's that is still alive. Read on
/// every call, so a bridge that outlives the app finds the next one.
pub fn published_socket() -> Option<PathBuf> {
    let run = crate::config::get_config_dir()?.join("run");
    let published = std::fs::read(run.join(PUBLISHED_FILE))
        .ok()
        .and_then(|body| serde_json::from_slice::<Value>(&body).ok())
        .and_then(|body| {
            let socket = PathBuf::from(body.get("socket")?.as_str()?);
            let pid = body.get("pid").and_then(Value::as_i64);
            Some((socket, pid))
        });
    #[cfg(unix)]
    {
        if let Some((socket, pid)) = &published {
            // A file from before the pid was written is taken at its word.
            if pid.is_none_or(|pid| i32::try_from(pid).is_ok_and(process_alive)) {
                return Some(socket.clone());
            }
        }
        live_socket(&run).or(published.map(|(socket, _)| socket))
    }
    #[cfg(not(unix))]
    {
        published.map(|(socket, _)| socket)
    }
}

/// The pid in a hub socket's file name, `orchestrator-<pid>.sock`.
#[cfg(unix)]
fn socket_pid(name: &std::ffi::OsStr) -> Option<i32> {
    name.to_str()?
        .strip_prefix("orchestrator-")?
        .strip_suffix(".sock")?
        .parse::<i32>()
        .ok()
        .filter(|pid| *pid > 0)
}

#[cfg(unix)]
pub(crate) fn process_alive(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    // SAFETY: signal 0 only checks whether the process exists.
    let answered = unsafe { libc::kill(pid, 0) } == 0;
    answered || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// The newest hub socket in `run` whose engine is still running.
#[cfg(unix)]
fn live_socket(run: &Path) -> Option<PathBuf> {
    std::fs::read_dir(run)
        .ok()?
        .flatten()
        .filter(|entry| socket_pid(&entry.file_name()).is_some_and(process_alive))
        .max_by_key(|entry| entry.metadata().and_then(|meta| meta.modified()).ok())
        .map(|entry| entry.path())
}

impl Launch {
    pub fn new(command: PathBuf, session_id: &str, socket: &Path, token: &str) -> Self {
        Self {
            command,
            args: vec![
                "mcp-orchestrator".to_owned(),
                "--session".to_owned(),
                session_id.to_owned(),
                "--socket".to_owned(),
                socket.to_string_lossy().into_owned(),
            ],
            token: token.to_owned(),
            smart_ui: false,
            ask_user: false,
            defer_tools: false,
            cli_only: false,
            version: super::VERSION,
        }
    }

    /// Also offer `smart_ui_check`, for a thread whose client runs Smart UI blocks.
    pub fn with_smart_ui(mut self, on: bool) -> Self {
        self.smart_ui = on;
        self
    }

    /// Also offer `ask_user_question`, for a harness without a question tool.
    pub fn with_ask_user(mut self, on: bool) -> Self {
        self.ask_user = on;
        self
    }

    /// List a few tools and find the rest through `tool_search`, for a
    /// harness that does not defer MCP tools itself.
    pub fn with_defer_tools(mut self, on: bool) -> Self {
        self.defer_tools = on;
        self
    }

    /// Keep the `rc` shell bridge env vars without injecting the MCP server.
    pub fn with_cli_only(mut self, on: bool) -> Self {
        self.cli_only = on;
        self
    }

    /// The orchestration version the client advertises.
    pub fn with_version(mut self, version: u8) -> Self {
        self.version = version;
        self
    }

    /// The settings the server reads, as environment pairs.
    fn env(&self) -> Vec<(&'static str, String)> {
        let mut env = vec![
            (ORCHESTRATOR_TOKEN_ENV, self.token.clone()),
            (ORCHESTRATION_VERSION_ENV, self.version.to_string()),
        ];
        if self.smart_ui {
            env.push((SMART_UI_ENV, "1".to_owned()));
        }
        if self.ask_user {
            env.push((ASK_USER_ENV, "1".to_owned()));
        }
        if self.defer_tools {
            env.push((DEFER_TOOLS_ENV, "1".to_owned()));
        }
        env
    }

    /// One ACP `McpServer` (stdio) entry for `session/new`'s `mcpServers`.
    pub fn acp_server(&self) -> Value {
        let env = self
            .env()
            .into_iter()
            .map(|(name, value)| serde_json::json!({ "name": name, "value": value }))
            .collect::<Vec<_>>();
        serde_json::json!({
            "name": SERVER_NAME,
            "command": self.command.to_string_lossy(),
            "args": self.args,
            "env": env,
        })
    }

    /// Codex `thread/start` / `thread/resume` `config` overrides that add
    /// the server for that thread only.
    pub fn codex_config(&self) -> Value {
        serde_json::json!({
            format!("mcp_servers.{SERVER_NAME}"): {
                "command": self.command.to_string_lossy(),
                "args": self.args,
                "env": self
                    .env()
                    .into_iter()
                    .map(|(name, value)| (name.to_owned(), serde_json::json!(value)))
                    .collect::<serde_json::Map<_, _>>(),
                // Codex stops an MCP call after 60 s by default; a call
                // can wait for the user, and `wait_session` up to an hour.
                "tool_timeout_sec": TOOL_TIMEOUT_SECS,
            }
        })
    }
}

struct Registered {
    token: String,
    /// The app client that answers the calls, when one hosts them. `None`
    /// means this engine answers itself (#3422).
    client: Option<Arc<dyn PreviewClient>>,
    /// The orchestration version this thread's client advertised. The socket
    /// carries calls for one thread, so its version travels with its token and
    /// governs what the hub may forward, whatever the server in front assumes.
    version: u8,
    /// How `ask_user_question` reaches the user: the thread's own permission
    /// channel, set for a harness without a question tool (#3393).
    questions: Option<super::ask_user::Asker>,
    workspace: Option<PathBuf>,
}

pub struct Hub {
    path: PathBuf,
    sessions: StdMutex<HashMap<String, Registered>>,
}

fn random_token() -> String {
    format!(
        "{:032x}{:032x}",
        rand::random::<u128>(),
        rand::random::<u128>()
    )
}

fn same_token(left: &str, right: &str) -> bool {
    left.len() == right.len()
        && left
            .bytes()
            .zip(right.bytes())
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0
}

impl Hub {
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Let `session_id` call through `client`; returns its token. A thread
    /// registered again gets a new token, and its version replaces the old one.
    pub fn register(
        &self,
        session_id: &str,
        client: Arc<dyn PreviewClient>,
        version: u8,
    ) -> String {
        self.register_with(session_id, Some(client), version)
    }

    /// Let `session_id` call with the engine answering itself, for a thread
    /// whose app is not attached (#3422).
    pub fn register_local(&self, session_id: &str, version: u8) -> String {
        self.register_with(session_id, None, version)
    }

    /// Answer this thread's calls through `client` from now on, leaving its
    /// token alone: the `mcp-orchestrator` already running was started with
    /// that token, so an app that attaches later can take the calls over
    /// without restarting it (#3422). Whether the thread was registered.
    pub fn set_client(
        &self,
        session_id: &str,
        client: Arc<dyn PreviewClient>,
        version: u8,
    ) -> bool {
        let mut sessions = self.lock();
        let Some(registered) = sessions.get_mut(session_id) else {
            return false;
        };
        registered.client = Some(client);
        registered.version = version.min(super::VERSION);
        true
    }

    fn register_with(
        &self,
        session_id: &str,
        client: Option<Arc<dyn PreviewClient>>,
        version: u8,
    ) -> String {
        let token = random_token();
        let version = version.min(super::VERSION);
        self.lock().insert(
            session_id.to_owned(),
            Registered {
                token: token.clone(),
                client: client.clone(),
                version,
                questions: None,
                workspace: None,
            },
        );
        // A workflow run this thread left running when the engine stopped
        // continues from its first unfinished call (#3394).
        if version >= 2 {
            crate::workflow::resume(
                session_id,
                crate::workflow::ThreadRunner::new(session_id, client, version),
            );
        }
        token
    }

    /// Let `session_id` ask the user with `ask_user_question` through
    /// `asker`. Whether the thread was registered.
    pub fn set_questions(&self, session_id: &str, asker: super::ask_user::Asker) -> bool {
        let mut sessions = self.lock();
        let Some(registered) = sessions.get_mut(session_id) else {
            return false;
        };
        registered.questions = Some(asker);
        true
    }

    pub fn set_secret_workspace(&self, session_id: &str, workspace: PathBuf) {
        if let Some(entry) = self.lock().get_mut(session_id) {
            entry.workspace = Some(workspace);
        }
    }

    /// The thread's question channel for a call, when its session and token
    /// match and it has one.
    fn questions_for(&self, request: &CallRequest) -> Option<super::ask_user::Asker> {
        let sessions = self.lock();
        let registered = sessions.get(&request.session_id)?;
        same_token(&registered.token, &request.token)
            .then(|| registered.questions.clone())
            .flatten()
    }

    pub fn unregister(&self, session_id: &str) {
        self.lock().remove(session_id);
        crate::computer_use::unregister(session_id);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Registered>> {
        self.sessions
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    /// The client (when one hosts the tools) and its version for a call, when
    /// its session and token match.
    fn authorize(&self, request: &CallRequest) -> Option<(Option<Arc<dyn PreviewClient>>, u8)> {
        let sessions = self.lock();
        let registered = sessions.get(&request.session_id)?;
        same_token(&registered.token, &request.token).then(|| {
            (
                registered.client.as_ref().map(Arc::clone),
                registered.version,
            )
        })
    }

    /// Answer one decoded call.
    pub async fn answer(
        &self,
        request: CallRequest,
        cancel: &tokio_util::sync::CancellationToken,
    ) -> CallAnswer {
        // An outside agent holds a grant of its own, not a thread's token: the
        // gate checks it, its scope and the user's approval before anything runs.
        if request.outside {
            return super::outside::answer(request, cancel).await;
        }
        let Some((client, version)) = self.authorize(&request) else {
            return CallAnswer::failure(
                "error: RustCode did not accept this orchestrator's session or token. Nothing was sent.",
            );
        };
        if crate::computer_use::is_tool(&request.tool) {
            return crate::computer_use::answer(&request, self.questions_for(&request), cancel)
                .await;
        }
        if crate::computer_use::desktop::is_tool(&request.tool) {
            if crate::computer_use::desktop::requested_machine(&request.args).is_some() {
                return match client {
                    Some(client) => {
                        crate::computer_use::desktop::answer_via_client(
                            client, version, &request, cancel,
                        )
                        .await
                    }
                    None => {
                        crate::computer_use::desktop::answer_remote_without_client(
                            &request,
                            self.questions_for(&request),
                            cancel,
                        )
                        .await
                    }
                };
            }
            return crate::computer_use::desktop::answer(
                &request,
                self.questions_for(&request),
                cancel,
            )
            .await;
        }
        if crate::simulator::agent::is_tool(&request.tool) {
            return crate::simulator::agent::answer(&request, client, version, cancel).await;
        }
        if request.tool == super::secret::TOOL_NAME {
            let workspace = self
                .lock()
                .get(&request.session_id)
                .and_then(|entry| entry.workspace.clone());
            return super::secret::answer(
                &request,
                workspace,
                self.questions_for(&request),
                // The external harness runs its own shell, so the value
                // cannot reach its commands' environment.
                None,
                cancel,
            )
            .await;
        }
        if request.tool == super::ask_user::TOOL_NAME {
            return self.ask_user(&request, cancel).await;
        }
        if crate::manage::is_tool(&request.tool) {
            let approval = match self.questions_for(&request) {
                Some(asker) => crate::manage::Approval::Ask {
                    asker,
                    session_id: request.session_id.clone(),
                },
                None => crate::manage::Approval::Unavailable(
                    "this thread has no RustCode window to show the approval in",
                ),
            };
            let answer =
                crate::manage::answer(&request.tool, &request.args, approval, cancel).await;
            return CallAnswer {
                success: answer.success,
                content: answer.content,
            };
        }
        if crate::workflow::is_tool(&request.tool) {
            return workflow_call(&request, client, version, cancel).await;
        }
        if !super::is_tool(&request.tool) {
            return CallAnswer::failure(format!(
                "error: {} is not an orchestration tool",
                request.tool
            ));
        }
        let expanded = if request.outside {
            super::with_preset(&request.tool, &request.args)
        } else {
            super::with_user_choice(&request.tool, &request.args)
        };
        let expanded = match expanded {
            Ok(expanded) => expanded,
            Err(refusal) => {
                return CallAnswer {
                    success: refusal.success,
                    content: refusal.content,
                };
            }
        };
        let args = expanded.as_ref().unwrap_or(&request.args);
        // With no client hosting the tools the engine answers these itself, and
        // the thread's own approval card is how it asks: a merge, or a delegate
        // on a login that needs the user's account approval.
        if client.is_none()
            && matches!(
                request.tool.as_str(),
                super::MERGE_WHEN_GREEN | super::START_SESSION | super::FAN_OUT
            )
        {
            let answer = super::local::answer_json_with_asker(
                &request.session_id,
                cancel,
                &request.tool,
                args,
                self.questions_for(&request),
            )
            .await;
            let output = super::output(&request.tool, answer);
            return CallAnswer {
                success: output.success,
                content: output.content,
            };
        }
        let output = match client {
            Some(client)
                if request.tool != super::THREAD_TODOS
                    && request.tool != super::QUERY_DATA
                    && super::engine_answers(&request.tool)
                    && super::takes_machine(&request.tool, version)
                    && super::local::targets_remote_machine(args) =>
            {
                super::execute_versioned(Some(client), version, cancel, &request.tool, args).await
            }
            Some(_) if super::engine_answers(&request.tool) => {
                super::local::answer(&request.session_id, cancel, &request.tool, args).await
            }
            Some(client) => {
                super::execute_versioned(Some(client), version, cancel, &request.tool, args).await
            }
            None => super::local::answer(&request.session_id, cancel, &request.tool, args).await,
        };
        let output = if super::local_compact::app_went_away(
            &request.tool,
            output.success,
            &output.content,
        ) {
            super::local::answer(&request.session_id, cancel, &request.tool, args).await
        } else {
            output
        };
        let output = super::with_preset_listing(&request.tool, output);
        CallAnswer {
            success: output.success,
            content: output.content,
        }
    }
}

/// `run_workflow` and `workflow_status` (#3394): the engine answers them, and
/// a run's workers are delegates of the calling thread, started through the
/// same client (or the engine's own answer) as its other orchestration calls.
async fn workflow_call(
    request: &CallRequest,
    client: Option<Arc<dyn PreviewClient>>,
    version: u8,
    cancel: &tokio_util::sync::CancellationToken,
) -> CallAnswer {
    if version < 2 {
        return CallAnswer::failure(format!("error: unknown tool '{}'", request.tool));
    }
    let outcome = crate::workflow::answer(
        &request.session_id,
        client,
        version,
        cancel,
        &request.tool,
        &request.args,
        true,
    )
    .await;
    match outcome {
        Ok(content) => CallAnswer {
            success: true,
            content,
        },
        Err(reason) => CallAnswer::failure(format!("error: {} failed: {reason}", request.tool)),
    }
}

impl Hub {
    /// `ask_user_question`: ask the thread's client and wait for the answer.
    async fn ask_user(
        &self,
        request: &CallRequest,
        cancel: &tokio_util::sync::CancellationToken,
    ) -> CallAnswer {
        let Some(asker) = self.questions_for(request) else {
            return CallAnswer::failure(format!(
                "error: unknown tool '{}': this thread asks with its own question tool",
                request.tool
            ));
        };
        let prompts = match super::ask_user::validate(&request.args) {
            Ok(prompts) => prompts,
            Err(reason) => {
                return CallAnswer::failure(format!(
                    "error: invalid {} call: {reason}. Nothing was asked.",
                    request.tool
                ));
            }
        };
        match super::ask_user::ask(&asker, &prompts, cancel).await {
            Ok(content) => CallAnswer {
                success: true,
                content,
            },
            Err(content) => CallAnswer::failure(content),
        }
    }
}

#[cfg(any(unix, windows))]
mod listen {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

    impl Hub {
        /// Bind the local orchestrator endpoint for `run_dir` (Unix socket in
        /// `run_dir` or owner-restricted local named pipe on Windows), publish
        /// it in `run_dir/orchestrator.json`, and serve it until the process
        /// exits.
        pub async fn bind_in(run_dir: &Path) -> std::io::Result<Arc<Self>> {
            crate::server::lock::ensure_private_dir(run_dir)?;
            #[cfg(unix)]
            prune_stale(run_dir);
            let endpoint = crate::server::listen::orchestrator_endpoint(run_dir);
            let listener = crate::server::listen::Listener::bind(&endpoint)?;
            let path = PathBuf::from(endpoint);
            publish(run_dir, &path);
            Ok(Self::start_listener(path, listener))
        }

        /// Bind the endpoint at `path` and serve it until the process exits.
        pub async fn bind(path: PathBuf) -> std::io::Result<Arc<Self>> {
            #[cfg(unix)]
            if let Some(dir) = path.parent() {
                crate::server::lock::ensure_private_dir(dir)?;
                prune_stale(dir);
            }
            let endpoint = path.to_string_lossy();
            let listener = crate::server::listen::Listener::bind(&endpoint)?;
            #[cfg(unix)]
            if let Some(dir) = path.parent() {
                publish(dir, &path);
            }
            Ok(Self::start_listener(path, listener))
        }

        fn start_listener(
            path: PathBuf,
            mut listener: crate::server::listen::Listener,
        ) -> Arc<Self> {
            let hub = Arc::new(Self {
                path,
                sessions: StdMutex::new(HashMap::new()),
            });
            let serving = Arc::clone(&hub);
            tokio::spawn(async move {
                loop {
                    match listener.accept().await {
                        Ok(stream) => {
                            let hub = Arc::clone(&serving);
                            tokio::spawn(async move { hub.serve(stream).await });
                        }
                        Err(error) => {
                            crate::dbg_log!("orchestrator socket accept failed: {error}");
                            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                        }
                    }
                }
            });
            hub
        }

        async fn serve(self: Arc<Self>, stream: crate::server::listen::Stream) {
            let (read, mut write) = tokio::io::split(stream);
            let mut reader = BufReader::new(read);
            let mut line = Vec::new();
            let read_line = tokio::time::timeout(
                super::REQUEST_TIMEOUT,
                (&mut reader)
                    .take(MAX_REQUEST_BYTES as u64 + 1)
                    .read_until(b'\n', &mut line),
            )
            .await;
            // Nothing asked in time: nobody is waiting for an answer.
            let Ok(read_line) = read_line else {
                return;
            };
            let answer = match read_line {
                Ok(_) if line.len() > MAX_REQUEST_BYTES => {
                    CallAnswer::failure("error: the orchestration call is too large")
                }
                Ok(_) => match serde_json::from_slice::<CallRequest>(&line) {
                    Ok(request) => {
                        let cancel = tokio_util::sync::CancellationToken::new();
                        // The caller closing its end cancels the call.
                        let watch = {
                            let cancel = cancel.clone();
                            tokio::spawn(async move {
                                let mut rest = [0u8; 64];
                                while matches!(reader.read(&mut rest).await, Ok(n) if n > 0) {}
                                cancel.cancel();
                            })
                        };
                        let answer = self.answer(request, &cancel).await;
                        watch.abort();
                        let _ = watch.await;
                        answer
                    }
                    Err(error) => {
                        CallAnswer::failure(format!("error: bad orchestration call: {error}"))
                    }
                },
                Err(error) => CallAnswer::failure(format!("error: {error}")),
            };
            let mut text = serde_json::to_vec(&answer).unwrap_or_default();
            text.push(b'\n');
            let _ = write.write_all(&text).await;
            let _ = write.flush().await;
            let _ = write.shutdown().await;
        }
    }

    /// Say where this engine's hub listens, for `rc mcp-connect`, which
    /// starts outside any thread and so has no socket path handed to it. The
    /// last engine to bind wins; a stale file only makes the bridge's connect
    /// fail with a message that RustCode is not running.
    fn publish(dir: &Path, socket: &Path) {
        let body = serde_json::json!({
            "pid": std::process::id(),
            "socket": socket.to_string_lossy(),
        });
        let _ = crate::service::write_private(
            &dir.join(super::PUBLISHED_FILE),
            body.to_string().as_bytes(),
        );
    }

    /// Remove sockets of engines that are no longer running.
    #[cfg(unix)]
    fn prune_stale(dir: &Path) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let Some(pid) = super::socket_pid(&entry.file_name()) else {
                continue;
            };
            if pid as u32 == std::process::id() {
                continue;
            }
            let alive = super::process_alive(pid);
            if !alive {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }

    /// Send one call to the hub at `socket` and read its answer.
    pub async fn call(socket: &Path, request: &CallRequest) -> CallAnswer {
        match try_call(socket, request).await {
            Ok(answer) => answer,
            Err(error) => CallAnswer::failure(format!(
                "error: RustCode is not reachable ({error}); the thread that started this harness may have closed. Nothing was sent."
            )),
        }
    }

    /// [`call`], with `Err` when no hub took the connection, so nothing was
    /// sent and the caller may say why in its own words. Connecting and
    /// writing the call are bounded by [`CONNECT_TIMEOUT`]; the answer is not,
    /// since a call may wait on the user, and it ends when the engine does.
    pub async fn try_call(socket: &Path, request: &CallRequest) -> std::io::Result<CallAnswer> {
        let timed_out = || {
            std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                format!("no answer in {} s", super::CONNECT_TIMEOUT.as_secs()),
            )
        };
        let endpoint = socket.to_string_lossy();
        let mut stream = tokio::time::timeout(
            super::CONNECT_TIMEOUT,
            crate::server::listen::connect(&endpoint),
        )
        .await
        .map_err(|_| timed_out())??;
        let mut line = serde_json::to_vec(request).unwrap_or_default();
        line.push(b'\n');
        match tokio::time::timeout(super::CONNECT_TIMEOUT, stream.write_all(&line)).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                return Ok(CallAnswer::failure(format!(
                    "error: could not reach RustCode: {error}"
                )));
            }
            Err(_) => {
                return Ok(CallAnswer::failure(format!(
                    "error: could not reach RustCode: {}",
                    timed_out()
                )));
            }
        }
        let mut answer = Vec::new();
        if let Err(error) = BufReader::new(stream).read_until(b'\n', &mut answer).await {
            return Ok(CallAnswer::failure(format!(
                "error: RustCode did not answer: {error}"
            )));
        }
        Ok(serde_json::from_slice(&answer).unwrap_or_else(|_| {
            CallAnswer::failure(format!(
                "error: RustCode closed the call without an answer; if it was a message, it may have been delivered{}",
                super::super::retry_hint(&request.tool, &request.args)
            ))
        }))
    }
}

#[cfg(any(unix, windows))]
pub use listen::{call, try_call};

#[cfg(any(unix, windows))]
static HUB: tokio::sync::OnceCell<Arc<Hub>> = tokio::sync::OnceCell::const_new();

/// The process's hub, bound on first use.
#[cfg(any(unix, windows))]
pub async fn shared() -> Result<Arc<Hub>, String> {
    HUB.get_or_try_init(|| async {
        let dir = crate::harness::config::config_dir()?.join("run");
        Hub::bind_in(&dir)
            .await
            .map_err(|error| format!("orchestrator socket: {error}"))
    })
    .await
    .cloned()
}

/// Register an external harness thread with the process's hub, binding it
/// on first use, and say how to start its MCP server. `None` when the
/// platform or the socket cannot carry it.
pub async fn launch_for(
    session_id: &str,
    client: Arc<dyn PreviewClient>,
    version: u8,
    smart_ui: crate::app::SmartUi,
) -> Option<Launch> {
    launch_with(session_id, Some(client), version, smart_ui).await
}

/// Let a registered thread ask with `ask_user_question` through `asker`
/// (#3393). `false` when no server was started for it.
pub async fn set_questions(session_id: &str, asker: super::ask_user::Asker) -> bool {
    #[cfg(any(unix, windows))]
    {
        let Ok(hub) = shared().await else {
            return false;
        };
        hub.set_questions(session_id, asker)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (session_id, asker);
        false
    }
}

/// [`launch_for`] for a thread whose app is not attached: the engine answers
/// the calls itself (#3422).
pub async fn launch_local_for(
    session_id: &str,
    version: u8,
    smart_ui: crate::app::SmartUi,
) -> Option<Launch> {
    launch_with(session_id, None, version, smart_ui).await
}

async fn launch_with(
    session_id: &str,
    client: Option<Arc<dyn PreviewClient>>,
    version: u8,
    smart_ui: crate::app::SmartUi,
) -> Option<Launch> {
    #[cfg(any(unix, windows))]
    {
        let hub = match shared().await {
            Ok(hub) => hub,
            Err(error) => {
                crate::dbg_log!("orchestrator unavailable: {error}");
                return None;
            }
        };
        let command = crate::platform::running_executable().ok()?;
        let token = match client {
            Some(client) => hub.register(session_id, client, version),
            None => hub.register_local(session_id, version),
        };
        Some(
            Launch::new(command, session_id, hub.path(), &token)
                .with_smart_ui(smart_ui == crate::app::SmartUi::On)
                .with_version(version),
        )
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (session_id, client, version, smart_ui);
        None
    }
}

/// Let an app that just attached to `session_id` answer its calls, keeping
/// the token its `mcp-orchestrator` already has. `false` when the thread is
/// not registered (no server was started for it).
pub async fn swap_client(session_id: &str, client: Arc<dyn PreviewClient>, version: u8) -> bool {
    #[cfg(any(unix, windows))]
    {
        let Ok(hub) = shared().await else {
            return false;
        };
        hub.set_client(session_id, client, version)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (session_id, client, version);
        false
    }
}

/// Forget a closed thread's registration.
pub fn release(session_id: &str) {
    #[cfg(any(unix, windows))]
    {
        // Only a hub that was bound has registrations; never bind here.
        if let Some(hub) = HUB.get() {
            hub.unregister(session_id);
        }
    }
    #[cfg(not(any(unix, windows)))]
    let _ = session_id;
}

#[cfg(all(test, any(unix, windows)))]
mod tests {
    use super::*;
    use crate::preview::PreviewFuture;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// The app: counts what reached it, then answers like a started thread.
    struct Counted(Arc<AtomicUsize>);

    impl PreviewClient for Counted {
        fn request(&self, _params: Value) -> PreviewFuture {
            self.0.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move { Ok(json!({ "session_id": "child" })) })
        }
    }

    /// A connection that never sends its call is closed, not kept: the hub
    /// used to hold its task and its socket until the process exited.
    #[tokio::test(start_paused = true)]
    async fn a_connection_that_asks_nothing_is_closed() {
        use tokio::io::AsyncReadExt;
        let dir = tempfile::tempdir().unwrap();
        let hub = Hub::bind_in(&dir.path().join("run")).await.unwrap();
        let endpoint = hub.path().to_string_lossy();
        let mut silent = crate::server::listen::connect(&endpoint).await.unwrap();
        let mut rest = Vec::new();
        let closed =
            tokio::time::timeout(super::REQUEST_TIMEOUT * 3, silent.read_to_end(&mut rest)).await;
        assert!(matches!(closed, Ok(Ok(0))), "{closed:?}");
    }

    /// With no hub at the socket nothing was sent, and the caller hears it
    /// as an error of its own to word, not as an answer.
    #[tokio::test]
    async fn a_call_to_no_hub_says_nothing_was_sent() {
        let dir = tempfile::tempdir().unwrap();
        let request = CallRequest {
            session_id: String::new(),
            token: String::new(),
            tool: super::super::LIST_SESSIONS.to_owned(),
            args: json!({}),
            outside: true,
        };
        let gone = PathBuf::from(crate::server::listen::orchestrator_endpoint(dir.path()));
        assert!(super::try_call(&gone, &request).await.is_err());
        let answer = super::call(&gone, &request).await;
        assert!(!answer.success);
        assert!(answer.content.contains("Nothing was sent"));
    }

    /// The published file can name an engine that has exited; the socket of
    /// one that is still running is the one a bridge should use.
    #[cfg(unix)]
    #[test]
    fn a_live_engines_socket_is_found_among_stale_ones() {
        let dir = tempfile::tempdir().unwrap();
        let live = dir
            .path()
            .join(format!("orchestrator-{}.sock", std::process::id()));
        std::fs::write(&live, b"").unwrap();
        // No process has the largest pid.
        std::fs::write(dir.path().join("orchestrator-2147483646.sock"), b"").unwrap();
        std::fs::write(dir.path().join("orchestrator.json"), b"{}").unwrap();
        assert_eq!(super::live_socket(dir.path()), Some(live.clone()));
        std::fs::remove_file(&live).unwrap();
        assert_eq!(super::live_socket(dir.path()), None);
    }

    /// A call for a version 4 thread that names a login: the hub, not the
    /// server in front, must refuse it with the version the thread registered.
    #[tokio::test]
    async fn the_hub_forwards_with_the_version_the_thread_registered() {
        let dir = tempfile::tempdir().unwrap();
        let hub = Hub::bind_in(&dir.path().join("run")).await.unwrap();
        let asked = Arc::new(AtomicUsize::new(0));
        let request = |token: String| CallRequest {
            session_id: "thread-1".to_owned(),
            token,
            tool: super::super::START_SESSION.to_owned(),
            args: json!({ "prompt": "go", "account": "work", "chosen_by_user": true }),
            outside: false,
        };
        let token = hub.register("thread-1", Arc::new(Counted(Arc::clone(&asked))), 4);
        let refused = super::call(hub.path(), &request(token)).await;
        assert!(!refused.success);
        assert!(refused.content.contains("newer RustCode app"));
        assert_eq!(
            asked.load(Ordering::SeqCst),
            0,
            "a v4 call never reaches the app"
        );

        // The same thread after its client advertises 5: the same call goes through.
        let token = hub.register("thread-1", Arc::new(Counted(Arc::clone(&asked))), 5);
        let sent = super::call(hub.path(), &request(token)).await;
        assert!(sent.success, "{}", sent.content);
        assert_eq!(asked.load(Ordering::SeqCst), 1);
    }

    /// A thread whose app is not attached: the engine answers the reads and
    /// names the app for a call that needs it, instead of "unknown tool".
    #[tokio::test]
    async fn the_hub_answers_locally_when_no_client_hosts_the_tools() {
        let dir = tempfile::tempdir().unwrap();
        let hub = Hub::bind_in(&dir.path().join("run")).await.unwrap();
        let token = hub.register_local("thread-1", super::super::VERSION);
        let call = |tool: &str, args: Value| CallRequest {
            session_id: "thread-1".to_owned(),
            token: token.clone(),
            tool: tool.to_owned(),
            args,
            outside: false,
        };
        let listed = super::call(hub.path(), &call(super::super::LIST_MACHINES, json!({}))).await;
        assert!(listed.success, "{}", listed.content);
        let value: Value = serde_json::from_str(&listed.content).unwrap();
        assert_eq!(value["current"], json!("local"));

        let sent = super::call(
            hub.path(),
            &call(
                super::super::MESSAGE_SESSION,
                json!({"session_id": "thread-2", "message": "go"}),
            ),
        )
        .await;
        assert!(!sent.success);
        assert!(
            sent.content
                .contains("open this thread in the RustCode app"),
            "{}",
            sent.content
        );
    }

    /// An app that attaches to a locally registered thread takes its calls
    /// over without a new token: the `mcp-orchestrator` already running keeps
    /// working (#3422).
    #[tokio::test]
    async fn an_app_attaching_takes_over_without_changing_the_token() {
        let dir = tempfile::tempdir().unwrap();
        let hub = Hub::bind_in(&dir.path().join("run")).await.unwrap();
        let token = hub.register_local("thread-1", super::super::VERSION);
        let asked = Arc::new(AtomicUsize::new(0));
        assert!(hub.set_client(
            "thread-1",
            Arc::new(Counted(Arc::clone(&asked))),
            super::super::VERSION,
        ));
        let sent = super::call(
            hub.path(),
            &CallRequest {
                session_id: "thread-1".to_owned(),
                token,
                tool: super::super::LIST_SESSIONS.to_owned(),
                args: json!({}),
                outside: false,
            },
        )
        .await;
        assert!(sent.success, "{}", sent.content);
        assert_eq!(
            asked.load(Ordering::SeqCst),
            1,
            "the app answered with the old token"
        );
        // A thread with no registration is not made orchestrated by an attach.
        assert!(!hub.set_client(
            "unknown",
            Arc::new(Counted(Arc::new(AtomicUsize::new(0)))),
            super::super::VERSION,
        ));
    }

    /// Wrong tokens and credentials belonging to an unregistered thread are
    /// refused before any call reaches the app client.
    #[tokio::test]
    async fn invalid_and_expired_thread_credentials_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let hub = Hub::bind_in(&dir.path().join("run")).await.unwrap();
        let asked = Arc::new(AtomicUsize::new(0));
        let token = hub.register(
            "thread-1",
            Arc::new(Counted(Arc::clone(&asked))),
            super::super::VERSION,
        );
        let call = |token: String| CallRequest {
            session_id: "thread-1".to_owned(),
            token,
            tool: super::super::LIST_SESSIONS.to_owned(),
            args: json!({}),
            outside: false,
        };

        let invalid = super::call(hub.path(), &call("wrong-token".to_owned())).await;
        assert!(!invalid.success, "{}", invalid.content);
        assert_eq!(asked.load(Ordering::SeqCst), 0);

        let valid = super::call(hub.path(), &call(token.clone())).await;
        assert!(valid.success, "{}", valid.content);
        assert_eq!(asked.load(Ordering::SeqCst), 1);

        hub.unregister("thread-1");
        let expired = super::call(hub.path(), &call(token)).await;
        assert!(!expired.success, "{}", expired.content);
        assert_eq!(asked.load(Ordering::SeqCst), 1);
    }

    /// Closing the caller's stream mid-call cancels the in-flight handler.
    #[tokio::test]
    async fn dropping_the_client_connection_cancels_the_inflight_call() {
        use tokio::io::AsyncWriteExt;

        struct DropSignal(Option<tokio::sync::oneshot::Sender<()>>);
        impl Drop for DropSignal {
            fn drop(&mut self) {
                if let Some(tx) = self.0.take() {
                    let _ = tx.send(());
                }
            }
        }

        struct HangingClient {
            started: StdMutex<Option<tokio::sync::oneshot::Sender<()>>>,
            cancelled: StdMutex<Option<tokio::sync::oneshot::Sender<()>>>,
        }

        impl PreviewClient for HangingClient {
            fn request(&self, _params: Value) -> PreviewFuture {
                if let Some(tx) = self.started.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                let signal = DropSignal(self.cancelled.lock().unwrap().take());
                Box::pin(async move {
                    let _guard = signal;
                    std::future::pending().await
                })
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let hub = Hub::bind_in(&dir.path().join("run")).await.unwrap();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (cancelled_tx, cancelled_rx) = tokio::sync::oneshot::channel();
        let token = hub.register(
            "thread-1",
            Arc::new(HangingClient {
                started: StdMutex::new(Some(started_tx)),
                cancelled: StdMutex::new(Some(cancelled_tx)),
            }),
            super::super::VERSION,
        );
        let endpoint = hub.path().to_string_lossy();
        let mut stream = crate::server::listen::connect(&endpoint).await.unwrap();
        let mut line = serde_json::to_vec(&CallRequest {
            session_id: "thread-1".to_owned(),
            token,
            tool: super::super::START_SESSION.to_owned(),
            args: json!({ "prompt": "go", "chosen_by_user": true }),
            outside: false,
        })
        .unwrap();
        line.push(b'\n');
        stream.write_all(&line).await.unwrap();

        tokio::time::timeout(std::time::Duration::from_secs(5), started_rx)
            .await
            .expect("handler started")
            .expect("started signal");
        drop(stream);
        tokio::time::timeout(std::time::Duration::from_secs(5), cancelled_rx)
            .await
            .expect("handler cancelled on disconnect")
            .expect("cancelled signal");
    }

    /// `bind_in` publishes the local endpoint in `run/orchestrator.json`.
    #[tokio::test]
    async fn bind_in_publishes_the_endpoint_in_orchestrator_json() {
        let dir = tempfile::tempdir().unwrap();
        let run = dir.path().join("run");
        let hub = Hub::bind_in(&run).await.unwrap();
        let raw = std::fs::read_to_string(run.join(super::PUBLISHED_FILE)).unwrap();
        let published: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(published["pid"], json!(std::process::id()));
        assert_eq!(published["socket"], json!(hub.path().to_string_lossy()));
        #[cfg(windows)]
        assert!(
            hub.path()
                .to_string_lossy()
                .starts_with(r"\\.\pipe\rustcode-orchestrator-")
        );
    }
}

pub async fn set_secret_workspace(session_id: &str, workspace: PathBuf) {
    #[cfg(any(unix, windows))]
    if let Ok(hub) = shared().await {
        hub.set_secret_workspace(session_id, workspace);
    }
    #[cfg(not(any(unix, windows)))]
    let _ = (session_id, workspace);
}
