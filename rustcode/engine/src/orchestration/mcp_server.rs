//! `rc mcp-orchestrator --session <id> --socket <path>` (token in
//! `RUSTCODE_ORCHESTRATOR_TOKEN`):
//! a stdio MCP server that offers an external harness the orchestration
//! tools (`docs/orchestrator.md`). It holds no state of its own: every
//! `tools/call` goes to the parent engine's [`super::tool_socket`], which checks the
//! session and token and forwards it to the client like a built-in call.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

use super::mcp_names;
use super::tool_socket::{CallAnswer, CallRequest};

/// The MCP revisions this server speaks; it answers with the client's when
/// it is one of these.
const PROTOCOL_VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];

/// How often a pending call reports progress. A call can block for minutes
/// (`wait_session`, `merge_when_green`), and an MCP client stops a call that
/// sends neither an answer nor progress (Claude Code aborts a silent one after
/// about half an hour), so a client that sent a `progressToken` gets this
/// heartbeat until the answer arrives.
const PROGRESS_INTERVAL: Duration = Duration::from_secs(30);

/// Where calls go: the parent engine's socket, or a stand-in in tests.
pub trait Forward: Send + Sync + 'static {
    fn call(
        &self,
        request: CallRequest,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = CallAnswer> + Send + '_>>;
}

/// The parent engine at `socket`.
pub struct SocketForward {
    pub socket: PathBuf,
}

impl Forward for SocketForward {
    fn call(
        &self,
        request: CallRequest,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = CallAnswer> + Send + '_>> {
        Box::pin(async move {
            #[cfg(any(unix, windows))]
            {
                super::tool_socket::call(&self.socket, &request).await
            }
            #[cfg(not(any(unix, windows)))]
            {
                let _ = request;
                CallAnswer::failure("error: the orchestrator transport is unsupported here")
            }
        })
    }
}

/// What an app that is not a thread of RustCode is told when no engine
/// answers: it was not started by one, so "the thread may have closed" would
/// send its user looking for a thread that never existed.
const NOT_RUNNING: &str = "RustCode is not running on this computer: open the RustCode app (or start `rc server run`) and try again";

/// Whichever engine is running now, for `rc mcp-connect`. The bridge
/// lives as long as the app that started it, which is usually longer than one
/// run of RustCode, and every engine listens on a socket named for its own
/// process: a socket read once at startup is dead after the first restart.
pub struct PublishedForward;

impl Forward for PublishedForward {
    fn call(
        &self,
        request: CallRequest,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = CallAnswer> + Send + '_>> {
        Box::pin(async move {
            #[cfg(any(unix, windows))]
            {
                let Some(socket) = super::tool_socket::published_socket() else {
                    return CallAnswer::failure(format!("error: {NOT_RUNNING}. Nothing was sent."));
                };
                match super::tool_socket::try_call(&socket, &request).await {
                    Ok(answer) => answer,
                    Err(_) => {
                        CallAnswer::failure(format!("error: {NOT_RUNNING}. Nothing was sent."))
                    }
                }
            }
            #[cfg(not(any(unix, windows)))]
            {
                let _ = request;
                CallAnswer::failure("error: the orchestrator transport is unsupported here")
            }
        })
    }
}

/// The session and token every call carries.
#[derive(Debug, Clone)]
pub struct Identity {
    pub session_id: String,
    pub token: String,
    /// An outside agent (`rc mcp-connect`): the token is its grant's, the
    /// instructions and tool list come from the engine, and every call goes to
    /// the engine's gate (`outside.rs`), which decides by the grant's scope.
    pub outside: bool,
}

/// The tools the server lists, as MCP tool entries, for a client of
/// `version`. `smart_ui` adds the block check, when the user has it on. The
/// pull request link tool is listed for every client: this server answers it
/// itself (#3369).
pub fn tools(version: u8, smart_ui: bool) -> Vec<Value> {
    tools_with(version, smart_ui, false)
}

/// [`tools`], with `ask_user_question` for a harness that has no question
/// tool of its own (#3393).
pub fn tools_with(version: u8, smart_ui: bool, ask_user: bool) -> Vec<Value> {
    let names = super::tool_names(version).into_iter().chain(
        // Answered by this server itself rather than by the client, so no
        // orchestration version gates it (#3369).
        std::iter::once(crate::pull::watch::LINK_TOOL_NAME)
            .chain(std::iter::once(super::secret::TOOL_NAME))
            .chain(super::memory_tools::TOOL_NAMES)
            // Managing RustCode itself (#3821): answered by the engine, which
            // asks the user before a write through the thread's own card.
            .chain(crate::manage::TOOL_NAMES)
            // Workflow runs start threads, so they need the tools that do
            // (version 2); the engine's hub answers them (#3394).
            .chain(
                (version >= 2)
                    .then_some(crate::workflow::TOOL_NAMES)
                    .into_iter()
                    .flatten(),
            )
            .chain(crate::smart_ui::listed(smart_ui).iter().copied())
            // Asked by the engine through the thread's own channel, not the
            // client's orchestration request, so no version gates it either.
            .chain(ask_user.then_some(super::ask_user::TOOL_NAME)),
    );
    names
        .filter_map(|name| crate::tools::TOOLS.iter().find(|tool| tool.name == name))
        .map(|tool| {
            let mut entry = json!({
                "name": tool.name,
                "description": tool.description,
                "inputSchema": super::schema_for(tool.name, version, (tool.schema)()),
            });
            if let Some((title, effect)) = listing(tool.name) {
                entry["title"] = Value::from(title);
                entry["annotations"] = effect.annotations();
            }
            if tool.name == crate::smart_ui::RENDER_TOOL_NAME {
                entry["_meta"] = json!({ "anthropic/alwaysLoad": true });
            }
            entry
        })
        .collect()
}

/// What a tool does to the user's data, as MCP's annotation hints. A client
/// with none of them has to treat every tool as one that may destroy
/// something, a read included.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Effect {
    /// Reads and changes nothing.
    Reads,
    /// Adds something each time it is called: a thread, a message, a job.
    Adds,
    /// Sets something to the value given, so a second call changes nothing
    /// more, and the user can set it back.
    Sets,
    /// Removes, stops or merges something: not undone by another call.
    Removes,
}

impl Effect {
    fn annotations(self) -> Value {
        match self {
            Self::Reads => json!({ "readOnlyHint": true }),
            Self::Adds => json!({
                "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false,
            }),
            Self::Sets => json!({
                "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true,
            }),
            Self::Removes => json!({
                "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true,
            }),
        }
    }
}

/// The title a client shows for each tool and its [`Effect`], by the tool's
/// internal name. A tool with several actions has the effect of the strongest.
const LISTING: &[(&str, &str, Effect)] = &[
    (super::LIST_SESSIONS, "List threads", Effect::Reads),
    (super::SEARCH_SESSIONS, "Search threads", Effect::Reads),
    (super::READ_SESSION, "Read a thread", Effect::Reads),
    (
        super::WAIT_SESSION,
        "Wait for a thread's answer",
        Effect::Reads,
    ),
    (
        super::READ_ACTIVITY,
        "Read a thread's activity",
        Effect::Reads,
    ),
    (super::THREAD_STATUS, "Delegate status", Effect::Reads),
    (
        super::THREAD_TODOS,
        "Read or change thread to-dos",
        Effect::Sets,
    ),
    (super::THREAD_USAGE, "Token usage", Effect::Reads),
    (super::QUERY_DATA, "Query the data store", Effect::Reads),
    (super::LIST_HARNESSES, "List harnesses", Effect::Reads),
    (super::LIST_MACHINES, "List machines", Effect::Reads),
    (
        super::RUN_MACHINE_COMMAND,
        "Run a command on a machine",
        Effect::Adds,
    ),
    ("recall_memory", "Recall project memory", Effect::Reads),
    ("remember", "Remember a project fact", Effect::Sets),
    ("forget_memory", "Forget a project fact", Effect::Removes),
    (super::LIST_PROJECTS, "List projects", Effect::Reads),
    (super::READ_PROJECT, "Read a project", Effect::Reads),
    (super::LIST_WORKTREES, "List worktrees", Effect::Reads),
    (super::WORKTREE_STATUS, "Worktree status", Effect::Reads),
    (
        super::LIST_PULL_REQUESTS,
        "List pull requests",
        Effect::Reads,
    ),
    (
        super::LIST_PENDING_REQUESTS,
        "List pending requests",
        Effect::Reads,
    ),
    (super::LIST_SCHEDULED_TASKS, "List jobs", Effect::Reads),
    (
        crate::workflow::STATUS_TOOL_NAME,
        "Workflow status",
        Effect::Reads,
    ),
    (
        crate::smart_ui::RENDER_TOOL_NAME,
        "Show a page",
        Effect::Reads,
    ),
    (
        crate::smart_ui::CHECK_TOOL_NAME,
        "Check a Smart UI view",
        Effect::Reads,
    ),
    (super::START_SESSION, "Start a thread", Effect::Adds),
    (super::FAN_OUT, "Fan a task out", Effect::Adds),
    (super::MESSAGE_SESSION, "Message a thread", Effect::Adds),
    (
        super::ANSWER_REQUEST,
        "Answer a pending request",
        Effect::Adds,
    ),
    (super::TRANSFER_SESSION, "Transfer a thread", Effect::Adds),
    (super::HANDOFF_WORKTREE, "Hand off a worktree", Effect::Adds),
    (super::CREATE_PROJECT, "Create a project", Effect::Adds),
    (super::CLONE_PROJECT, "Clone a project", Effect::Adds),
    (super::CREATE_LOOP, "Create a job", Effect::Adds),
    (super::UPDATE_LOOP, "Update a job", Effect::Sets),
    (super::SCHEDULE_TASK, "Schedule a task", Effect::Adds),
    (super::RUN_SCHEDULED_TASK_NOW, "Run a job now", Effect::Adds),
    (
        crate::workflow::RUN_TOOL_NAME,
        "Run a workflow",
        Effect::Adds,
    ),
    (
        super::secret::TOOL_NAME,
        "Ask for a credential",
        Effect::Adds,
    ),
    (super::ask_user::TOOL_NAME, "Ask the user", Effect::Adds),
    (super::COMPACT_SESSION, "Compact a thread", Effect::Adds),
    (super::UPDATE_SESSION, "Update a thread", Effect::Sets),
    (super::CONFIGURE_SESSION, "Configure a thread", Effect::Sets),
    (super::ORGANIZE_THREADS, "Organize threads", Effect::Sets),
    (super::UPDATE_PROJECT, "Update a project", Effect::Sets),
    (
        crate::manage::MANAGE_SETTINGS,
        "Manage settings",
        Effect::Sets,
    ),
    (
        crate::manage::MANAGE_CAPABILITIES,
        "Manage skills, MCP servers and harness",
        Effect::Sets,
    ),
    (
        crate::pull::watch::LINK_TOOL_NAME,
        "Manage pull request links",
        Effect::Sets,
    ),
    (
        super::MANAGE_QUEUE,
        "Manage queued messages",
        Effect::Removes,
    ),
    (
        super::INTERRUPT_SESSION,
        "Interrupt a thread",
        Effect::Removes,
    ),
    (super::MERGE_WHEN_GREEN, "Merge when green", Effect::Removes),
    (
        super::CLEANUP_WORKTREE,
        "Clean up a worktree",
        Effect::Removes,
    ),
    (super::REMOVE_PROJECT, "Remove a project", Effect::Removes),
    (
        super::DELETE_SCHEDULED_TASK,
        "Delete a job",
        Effect::Removes,
    ),
    (
        crate::workflow::STOP_TOOL_NAME,
        "Stop a workflow",
        Effect::Removes,
    ),
];

fn listing(name: &str) -> Option<(&'static str, Effect)> {
    LISTING
        .iter()
        .find_map(|&(listed, title, effect)| (listed == name).then_some((title, effect)))
}

/// Whether a call to `name` may be sent again after the connection carrying it
/// dropped: it reads, or sets a value a second call leaves as it is.
pub(crate) fn repeats_safely(name: &str) -> bool {
    let effect = listing(name).or_else(|| listing(super::mcp_names::internal_tool(name)));
    matches!(effect, Some((_, Effect::Reads | Effect::Sets)))
}

/// Run on stdin/stdout until the harness closes stdin.
pub async fn run(session_id: String, socket: PathBuf, token: String) -> Result<(), String> {
    // Set by the engine from the thread's client (`tool_socket::Launch`): the tools it
    // can answer, and whether its Smart UI blocks run.
    let orchestration = std::env::var(super::tool_socket::ORCHESTRATION_VERSION_ENV)
        .ok()
        .and_then(|value| value.parse::<u8>().ok())
        .map_or(super::VERSION, |version| version.min(super::VERSION));
    let smart_ui = std::env::var(super::tool_socket::SMART_UI_ENV).is_ok_and(|on| on == "1");
    let ask_user = std::env::var(super::tool_socket::ASK_USER_ENV).is_ok_and(|on| on == "1");
    let deferred = std::env::var(super::tool_socket::DEFER_TOOLS_ENV).is_ok_and(|on| on == "1");
    serve_every(
        tokio::io::stdin(),
        tokio::io::stdout(),
        Identity {
            session_id,
            token,
            outside: false,
        },
        Arc::new(SocketForward { socket }),
        orchestration,
        Offered {
            smart_ui,
            ask_user,
            core_only: !super::lists_all_tools(),
            deferred,
        },
        PROGRESS_INTERVAL,
    )
    .await
}

/// The tools a thread gets beyond its orchestration version's.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct Offered {
    /// `smart_ui_check`, when the user has Smart UI on.
    pub(super) smart_ui: bool,
    /// `ask_user_question`, for a harness without a question tool (#3393).
    pub(super) ask_user: bool,
    /// Leave `EXTRA_TOOL_NAMES` out of the list: the user has not asked for
    /// every tool (`orchestration-all-tools`).
    pub(super) core_only: bool,
    /// List [`DIRECT_TOOLS`], `tool_search` and `call_tool` alone: the
    /// harness sends every listed schema with each request (`tool_socket::Launch::defer_tools`).
    pub(super) deferred: bool,
}

/// Run `rc mcp-connect` on stdin/stdout: the orchestration tools for an
/// app that is not a thread of RustCode (Claude Desktop, Cursor, Codex), under
/// the grant its token belongs to. The engine decides what the token may do on
/// every call; this only carries the bytes.
pub async fn run_outside(token: String) -> Result<(), String> {
    if token.trim().is_empty() {
        return Err(format!(
            "no token: set {} to the token RustCode showed when you connected this app (RustCode › Settings › Outside agents)",
            super::outside::TOKEN_ENV
        ));
    }
    // Checked once here so an app started without RustCode says so at once;
    // every call after that finds the engine running at the time.
    if super::tool_socket::published_socket().is_none() {
        return Err(NOT_RUNNING.to_owned());
    }
    serve(
        tokio::io::stdin(),
        tokio::io::stdout(),
        Identity {
            session_id: String::new(),
            token,
            outside: true,
        },
        Arc::new(PublishedForward),
        super::VERSION,
        false,
    )
    .await
}

/// Serve newline-delimited JSON-RPC from `input`, answering on `output`.
pub async fn serve<R, W>(
    input: R,
    output: W,
    identity: Identity,
    forward: Arc<dyn Forward>,
    // The client's orchestration version: which tools and hint it can answer.
    orchestration: u8,
    smart_ui: bool,
) -> Result<(), String>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    serve_every(
        input,
        output,
        identity,
        forward,
        orchestration,
        Offered {
            smart_ui,
            ask_user: false,
            core_only: false,
            deferred: false,
        },
        PROGRESS_INTERVAL,
    )
    .await
}

/// [`serve`], with the interval a pending call reports progress at.
async fn serve_every<R, W>(
    input: R,
    mut output: W,
    identity: Identity,
    forward: Arc<dyn Forward>,
    orchestration: u8,
    offered: Offered,
    // How often a pending call reports progress; 0 disables it.
    progress_every: Duration,
) -> Result<(), String>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let (sender, mut answers) = mpsc::unbounded_channel::<Value>();
    let writer = tokio::spawn(async move {
        while let Some(message) = answers.recv().await {
            let mut line = serde_json::to_vec(&message).unwrap_or_default();
            line.push(b'\n');
            if output.write_all(&line).await.is_err() || output.flush().await.is_err() {
                break;
            }
        }
    });
    let mut lines = BufReader::new(input).lines();
    let mut calls = tokio::task::JoinSet::new();
    // Each call in flight, by its request id, so `notifications/cancelled` ends it.
    let mut in_flight: HashMap<String, tokio::task::AbortHandle> = HashMap::new();
    while let Some(line) = lines.next_line().await.map_err(|error| error.to_string())? {
        // A finished call's result stays in the set until it is taken: over a
        // long thread that is one entry per call ever made.
        while calls.try_join_next().is_some() {}
        if line.trim().is_empty() {
            continue;
        }
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            let _ = sender.send(error(Value::Null, -32700, "parse error"));
            continue;
        };
        let id = message.get("id").cloned();
        let method = message
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        if method.is_empty() {
            continue;
        }
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        // A harness that stopped waiting for a call says so; the call goes with
        // it, and dropping it closes its socket, which cancels it in the engine.
        if method == CANCEL_NOTIFICATION {
            if let Some(call) = params.get("requestId").map(request_key) {
                if let Some(handle) = in_flight.remove(&call) {
                    handle.abort();
                }
            }
            continue;
        }
        // Answers to requests we never send.
        let Some(id) = id else {
            continue;
        };
        match method.as_str() {
            "initialize" if identity.outside => {
                // The engine writes the instructions for this grant, so the
                // app is told what it is, what RustCode is and what it may do.
                let asked = params.get("protocolVersion").and_then(Value::as_str);
                let version = asked
                    .filter(|asked| PROTOCOL_VERSIONS.contains(asked))
                    .unwrap_or(PROTOCOL_VERSIONS[0])
                    .to_owned();
                let sender = sender.clone();
                let forward = Arc::clone(&forward);
                let identity = identity.clone();
                calls.spawn(async move {
                    let instructions = control(
                        forward.as_ref(),
                        &identity,
                        super::outside::CONTROL_INSTRUCTIONS,
                    )
                    .await;
                    let _ = sender.send(result(
                        id,
                        json!({
                            "protocolVersion": version,
                            "capabilities": { "tools": {} },
                            "serverInfo": {
                                "name": "rustcode",
                                "title": "RustCode",
                                "version": env!("CARGO_PKG_VERSION"),
                            },
                            "instructions": instructions.unwrap_or_else(|reason| reason),
                        }),
                    ));
                });
            }
            "tools/list" if identity.outside => {
                let sender = sender.clone();
                let forward = Arc::clone(&forward);
                let identity = identity.clone();
                calls.spawn(async move {
                    let listed =
                        control(forward.as_ref(), &identity, super::outside::CONTROL_TOOLS).await;
                    let _ = match listed.and_then(|text| {
                        serde_json::from_str::<Value>(&text).map_err(|e| e.to_string())
                    }) {
                        Ok(tools) => sender.send(result(id, json!({ "tools": tools }))),
                        Err(reason) => sender.send(error(id, -32603, &reason)),
                    };
                });
            }
            "initialize" => {
                let asked = params.get("protocolVersion").and_then(Value::as_str);
                let version = asked
                    .filter(|asked| PROTOCOL_VERSIONS.contains(asked))
                    .unwrap_or(PROTOCOL_VERSIONS[0]);
                let _ = sender.send(result(
                    id,
                    json!({
                        "protocolVersion": version,
                        "capabilities": { "tools": {} },
                        "serverInfo": {
                            "name": "rustcode-orchestrator",
                            "title": "RustCode threads",
                            "version": env!("CARGO_PKG_VERSION"),
                        },
                        "instructions": instructions(orchestration, offered),
                    }),
                ));
            }
            "ping" => {
                let _ = sender.send(result(id, json!({})));
            }
            "tools/list" => {
                let _ = sender.send(result(
                    id,
                    json!({ "tools": all_tools(orchestration, offered) }),
                ));
            }
            "tools/call" => {
                let sender = sender.clone();
                let forward = Arc::clone(&forward);
                let identity = identity.clone();
                let key = request_key(&id);
                in_flight.retain(|_, handle| !handle.is_finished());
                in_flight.insert(
                    key,
                    calls.spawn(async move {
                        let token = progress_token(&params);
                        let mut ticker =
                            token
                                .as_ref()
                                .filter(|_| !progress_every.is_zero())
                                .map(|_| {
                                    let mut ticker = tokio::time::interval(progress_every);
                                    // A slow call must not make the next ticks fire in a burst.
                                    ticker.set_missed_tick_behavior(
                                        tokio::time::MissedTickBehavior::Delay,
                                    );
                                    ticker
                                });
                        let tool = params.get("name").and_then(Value::as_str).unwrap_or("");
                        let effective_tool =
                            if offered.deferred && !identity.outside && tool == CALL_TOOL {
                                params
                                    .get("arguments")
                                    .and_then(|a| a.get("name"))
                                    .and_then(Value::as_str)
                                    .unwrap_or(tool)
                            } else {
                                tool
                            };
                        let message = progress_message(tool, &params);
                        let waiting =
                            call(forward.as_ref(), &identity, &params, orchestration, offered);
                        tokio::pin!(waiting);
                        let answer = match ticker.as_mut() {
                            Some(ticker) => {
                                // The first tick of an interval is immediate: a call
                                // answered at once is not worth a notification.
                                ticker.tick().await;
                                let mut sent = 0u64;
                                loop {
                                    tokio::select! {
                                        answer = &mut waiting => break answer,
                                        _ = ticker.tick() => {
                                            sent += 1;
                                            if let Some(token) = token.as_ref() {
                                                let _ = sender.send(progress_notification(
                                                    token,
                                                    sent,
                                                    &message,
                                                ));
                                            }
                                        }
                                    }
                                }
                            }
                            None => waiting.await,
                        };
                        let mut payload = json!({"content": response_content(effective_tool, &answer), "isError": !answer.success});
                        if let Some(body) = super::local::inventory_route::structured_error(effective_tool, &answer) {
                            payload["structuredContent"] = body;
                        }
                        let _ = sender.send(result(id, payload));
                    }),
                );
            }
            _ => {
                let _ = sender.send(error(id, -32601, "method not found"));
            }
        }
    }
    // stdin closed: the harness is done with us. Dropping the calls in
    // flight closes their sockets, which cancels them in the engine.
    calls.shutdown().await;
    drop(sender);
    let _ = writer.await;
    Ok(())
}

async fn call(
    forward: &dyn Forward,
    identity: &Identity,
    params: &Value,
    version: u8,
    offered: Offered,
) -> CallAnswer {
    let mut name = params.get("name").and_then(Value::as_str).unwrap_or("");
    let mut args = params
        .get("arguments")
        .cloned()
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    if offered.deferred && !identity.outside {
        if name == TOOL_SEARCH {
            let query = args.get("query").and_then(Value::as_str).unwrap_or("");
            return search_tools(version, offered, query);
        }
        if name == CALL_TOOL {
            let Some(inner) = args.get("name").and_then(Value::as_str) else {
                return CallAnswer::failure(format!(
                    "error: {CALL_TOOL} needs `name`, a tool `{TOOL_SEARCH}` found."
                ));
            };
            if inner == CALL_TOOL || inner == TOOL_SEARCH {
                return CallAnswer::failure(format!(
                    "error: call `{inner}` directly, not through {CALL_TOOL}."
                ));
            }
            name = params["arguments"]["name"].as_str().unwrap_or_default();
            args = args
                .get("arguments")
                .cloned()
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({}));
        }
    }
    let names = match mcp_names::call_args(name, &mut args) {
        Ok(names) => names,
        Err(answer) => return answer,
    };
    let tool = mcp_names::internal_tool(name);
    let answer = if identity.outside {
        call_outside(forward, identity, tool, args).await
    } else {
        call_inside(forward, identity, tool, args, version, offered).await
    };
    names.answer(tool, answer)
}

/// A thread's call, as the engine's hub takes it.
fn inside_request(identity: &Identity, tool: &str, args: Value) -> CallRequest {
    CallRequest {
        session_id: identity.session_id.clone(),
        token: identity.token.clone(),
        tool: tool.to_owned(),
        args,
        outside: false,
    }
}

async fn call_inside(
    forward: &dyn Forward,
    identity: &Identity,
    tool: &str,
    args: Value,
    version: u8,
    offered: Offered,
) -> CallAnswer {
    let Offered {
        smart_ui, ask_user, ..
    } = offered;
    if crate::manage::is_tool(tool) {
        if let Err(reason) = crate::manage::validate(tool, &args) {
            return CallAnswer::failure(format!(
                "error: invalid {tool} call: {reason}. Nothing was changed."
            ));
        }
        return forward.call(inside_request(identity, tool, args)).await;
    }
    if tool == super::secret::TOOL_NAME {
        return forward.call(inside_request(identity, tool, args)).await;
    }
    // The engine asks the user through the thread's own channel; checked
    // here first so a bad call is refused without leaving the harness.
    if tool == super::ask_user::TOOL_NAME {
        if !ask_user {
            return CallAnswer::failure(format!("error: unknown tool '{tool}'"));
        }
        if let Err(reason) = super::ask_user::validate(&args) {
            return CallAnswer::failure(format!(
                "error: invalid {tool} call: {reason}. Nothing was asked."
            ));
        }
        return forward.call(inside_request(identity, tool, args)).await;
    }
    // A workflow run (#3394) is started and read by the engine's hub, which
    // runs its workers as this thread's delegates.
    if crate::workflow::is_tool(tool) {
        if version < 2 {
            return CallAnswer::failure(format!("error: unknown tool '{tool}'"));
        }
        if let Err(reason) = crate::workflow::validate(tool, &args) {
            return CallAnswer::failure(format!(
                "error: invalid {tool} call: {reason}. Nothing was started."
            ));
        }
        return forward.call(inside_request(identity, tool, args)).await;
    }
    if crate::computer_use::is_tool(tool)
        || crate::computer_use::desktop::is_tool(tool)
        || crate::simulator::agent::is_tool(tool)
    {
        return forward.call(inside_request(identity, tool, args)).await;
    }
    // The block check is answered here: it needs no client and no thread, only
    // the user's Smart UI setting, and it forwards nothing.
    if crate::smart_ui::MCP_TOOL_NAMES.contains(&tool) {
        if !smart_ui {
            return CallAnswer::failure(format!("error: unknown tool '{tool}'"));
        }
        let output = crate::smart_ui::answer(tool, &args);
        return CallAnswer {
            success: output.success,
            content: output.content,
        };
    }
    // A thread's pull request link (#3369) is the same store the engine's own
    // checks read, so the server answers it here instead of asking the client:
    // no approval is needed to watch a pull request, and an engine that is not
    // running the app's window still links one.
    if super::memory_tools::is_tool(tool) {
        return super::memory_tools::answer(tool, &args, &identity.session_id);
    }
    if tool == crate::pull::watch::LINK_TOOL_NAME {
        let cwd = crate::checkpoints::thread_cwd(&identity.session_id)
            .filter(|cwd| cwd.is_dir())
            .or_else(|| std::env::current_dir().ok());
        let Some(cwd) = cwd else {
            return CallAnswer::failure("error: there is no folder to read the pull request in");
        };
        return match crate::pull::watch::answer(&args, &identity.session_id, &cwd).await {
            Ok(content) => CallAnswer {
                success: true,
                content,
            },
            Err(message) => CallAnswer::failure(format!("error: {message}")),
        };
    }
    if !super::tool_names(version).contains(&tool) {
        return CallAnswer {
            success: false,
            content: format!("error: unknown tool '{tool}'"),
        };
    }
    if let Err(reason) = super::validate(tool, &args) {
        return CallAnswer {
            success: false,
            content: format!("error: invalid {tool} call: {reason}. Nothing was sent."),
        };
    }
    // An older server never listed `account`, so a harness that sends it gets
    // the same clear refusal the engine would give, not a call on another login.
    if version < super::ACCOUNT_VERSION && super::names_an_account(tool, &args) {
        return CallAnswer {
            success: false,
            content: format!(
                "error: {tool} with account needs a newer RustCode app. Nothing was sent."
            ),
        };
    }
    if version < super::STEER_VERSION
        && tool == super::MESSAGE_SESSION
        && args.get("steer").is_some()
    {
        return CallAnswer {
            success: false,
            content:
                "error: message_session with steer needs a newer RustCode app. Nothing was sent."
                    .to_owned(),
        };
    }
    if version < super::EXPLICIT_RENAME_VERSION
        && tool == super::UPDATE_SESSION
        && args.get("requested_by_user").is_some()
    {
        return CallAnswer { success: false, content: "error: update_session with requested_by_user needs a newer RustCode app. Nothing was sent.".to_owned() };
    }
    if version < super::TRANSFER_CHOICE_VERSION && super::names_a_transfer_choice(tool, &args) {
        return CallAnswer {
            success: false,
            content: "error: transfer_session with account or model needs a newer RustCode app. Nothing was moved."
                .to_owned(),
        };
    }
    if version < super::ONE_WAY_VERSION && super::names_wait(tool, &args) {
        return CallAnswer {
            success: false,
            content: "error: one-way message_session needs a newer RustCode app. Nothing was sent."
                .to_owned(),
        };
    }
    // The same for a file an older app would drop, instead of attaching it silently
    // nowhere.
    if version < super::ATTACHMENT_VERSION && super::carries_attachments(tool, &args) {
        return CallAnswer {
            success: false,
            content: format!(
                "error: {tool} with attachments needs a newer RustCode app. Nothing was sent."
            ),
        };
    }
    // And for a standalone thread: an app below version 14 would file it under
    // the caller as a delegate, which is the opposite of what was asked.
    if version < super::STANDALONE_VERSION && super::requests_standalone(tool, &args) {
        return CallAnswer {
            success: false,
            content: format!(
                "error: {tool} with standalone needs a newer RustCode app. Nothing was sent."
            ),
        };
    }
    // The same for a machine: a server that never listed `machine` must not
    // quietly act on this computer when another one was named.
    if !super::takes_machine(tool, version) && super::names_a_machine(tool, &args) {
        return CallAnswer {
            success: false,
            content: format!(
                "error: {tool} with machine needs a newer RustCode app. Nothing was sent."
            ),
        };
    }
    let limit = super::requested_wait(tool, &args).map(|wait| {
        wait + if tool == super::WAIT_SESSION {
            super::WAIT_SERVER_GRACE
        } else {
            super::MERGE_ANSWER_GRACE
        }
    });
    let waiting = forward.call(inside_request(identity, tool, args));
    let Some(limit) = limit else {
        return waiting.await;
    };
    // The app answers a wait at its own deadline, but nothing makes it: a slow
    // or suspended app would leave the harness waiting until its own abort.
    // Dropping the forwarded call closes the socket, which ends it in the app.
    match bounded(limit, waiting).await {
        Some(answer) => answer,
        None => CallAnswer {
            success: true,
            content: timed_out_answer(tool),
        },
    }
}

/// How long the engine has to answer a request of the handshake.
const CONTROL_TIMEOUT: Duration = Duration::from_secs(15);

/// One of the engine's own requests that build the handshake.
async fn control(forward: &dyn Forward, identity: &Identity, name: &str) -> Result<String, String> {
    // The engine answers these from memory: one that takes this long is not
    // going to, and the app's handshake must not wait on it.
    let Some(answer) = bounded(
        CONTROL_TIMEOUT,
        forward.call(CallRequest {
            session_id: String::new(),
            token: identity.token.clone(),
            tool: name.to_owned(),
            args: json!({}),
            outside: true,
        }),
    )
    .await
    else {
        return Err(format!(
            "RustCode did not answer in {} s; restart the RustCode app and reconnect",
            CONTROL_TIMEOUT.as_secs()
        ));
    };
    if answer.success {
        Ok(answer.content)
    } else {
        Err(answer.content)
    }
}

/// A call from an outside agent: the engine checks the token, the scope and
/// the user's approval, so nothing is decided here beyond a call that waits.
async fn call_outside(
    forward: &dyn Forward,
    identity: &Identity,
    tool: &str,
    args: Value,
) -> CallAnswer {
    let limit = super::requested_wait(tool, &args).map(|wait| wait + super::WAIT_SERVER_GRACE);
    let waiting = forward.call(CallRequest {
        session_id: String::new(),
        token: identity.token.clone(),
        tool: tool.to_owned(),
        args,
        outside: true,
    });
    let Some(limit) = limit else {
        return waiting.await;
    };
    match bounded(limit, waiting).await {
        Some(answer) => answer,
        None => CallAnswer {
            success: true,
            content: timed_out_answer(tool),
        },
    }
}

/// How often a bounded call checks the clock that keeps counting in sleep. The
/// runtime's timers stop while the machine sleeps; that clock does not.
const CLOCK_CHECK: Duration = Duration::from_secs(5);

/// Time from an arbitrary point that keeps counting while the machine sleeps
/// and never runs backwards: `CLOCK_MONOTONIC` on macOS (which, unlike
/// `std::time::Instant`'s `CLOCK_UPTIME_RAW`, includes sleep) and
/// `CLOCK_BOOTTIME` on Linux. Elsewhere the wall clock, which can be set back.
fn suspend_aware_now() -> Duration {
    #[cfg(unix)]
    {
        #[cfg(any(target_os = "linux", target_os = "android"))]
        const CLOCK: libc::clockid_t = libc::CLOCK_BOOTTIME;
        #[cfg(not(any(target_os = "linux", target_os = "android")))]
        const CLOCK: libc::clockid_t = libc::CLOCK_MONOTONIC;
        let mut now = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        // SAFETY: `now` is a valid timespec for the call to fill.
        if unsafe { libc::clock_gettime(CLOCK, &mut now) } == 0 {
            return Duration::new(
                now.tv_sec.max(0) as u64,
                now.tv_nsec.clamp(0, 999_999_999) as u32,
            );
        }
    }
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
}

/// Whether `limit` has passed between two readings of that clock. A reading
/// that went backwards (a wall clock set back) cannot show how long it was, so
/// it counts as passed: a wait that ends early is told to call again, a wait
/// that never ends is aborted by the harness.
fn deadline_passed(started: Duration, now: Duration, limit: Duration) -> bool {
    now.checked_sub(started)
        .is_none_or(|elapsed| elapsed >= limit)
}

/// `future`'s output, or `None` once `limit` has passed on the runtime's timer
/// or on the clock that counts through sleep, whichever comes first.
async fn bounded<T>(limit: Duration, future: impl std::future::Future<Output = T>) -> Option<T> {
    let started = suspend_aware_now();
    tokio::pin!(future);
    let timer = tokio::time::sleep(limit);
    tokio::pin!(timer);
    let mut clock = tokio::time::interval(CLOCK_CHECK.min(limit.max(Duration::from_millis(1))));
    clock.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            output = &mut future => return Some(output),
            _ = &mut timer => return None,
            _ = clock.tick() => {
                if deadline_passed(started, suspend_aware_now(), limit) {
                    return None;
                }
            }
        }
    }
}

/// What a wait says when the app did not answer in time: the same shape as the
/// app's own timeout, so the caller reads it the same way.
fn timed_out_answer(tool: &str) -> String {
    let answer = if tool == super::MERGE_WHEN_GREEN {
        json!({
            "state": "pending",
            "merged": false,
            "detail": "The app did not answer in time, so nothing is known about the checks. Call thread_status for the pull request, then call merge_when_green again to keep waiting.",
        })
    } else {
        json!({
            "status": "timeout",
            "links": [],
            "note": "The app did not answer in time. Call wait_session again to keep waiting; anything that settles also comes as a wake, so do not poll.",
        })
    };
    answer.to_string()
}

/// The MCP notification a harness sends to stop waiting for a call.
const CANCEL_NOTIFICATION: &str = "notifications/cancelled";
/// The notification that keeps a pending call alive.
const PROGRESS_NOTIFICATION: &str = "notifications/progress";

/// The `progressToken` a `tools/call` carried, when it carried one: only then
/// may the server send progress for it, and only then does a client that
/// listens for progress know the call is still running.
fn progress_token(params: &Value) -> Option<Value> {
    params.get("_meta")?.get("progressToken").cloned()
}

/// What a pending call's progress notification says: the threads it waits on
/// when it named them, else that it is still waiting.
fn progress_message(tool: &str, params: &Value) -> String {
    let args = params.get("arguments");
    match mcp_names::internal_tool(tool) {
        super::WAIT_SESSION => {
            let links = args
                .and_then(|args| args.get("link_ids"))
                .and_then(Value::as_array)
                .map_or(0, Vec::len)
                + args
                    .and_then(|args| args.get("link_id"))
                    .and_then(Value::as_str)
                    .map_or(0, |_| 1);
            match links {
                0 => "still waiting".to_owned(),
                1 => "still waiting on 1 thread".to_owned(),
                n => format!("still waiting on {n} threads"),
            }
        }
        super::MERGE_WHEN_GREEN => args
            .and_then(|args| args.get("thread_id").or_else(|| args.get("session_id")))
            .and_then(Value::as_str)
            .map_or_else(
                || "still waiting for the checks".to_owned(),
                |thread| format!("still waiting for the checks of {thread}"),
            ),
        other => format!("still waiting on {other}"),
    }
}

/// One `notifications/progress`: `progress` must rise with every notification
/// for the same token, so it counts the heartbeats sent for this call.
fn progress_notification(token: &Value, progress: u64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": PROGRESS_NOTIFICATION,
        "params": { "progressToken": token, "progress": progress, "message": message },
    })
}

/// A request id as a map key: `1` and `"1"` are the same call to a harness.
fn request_key(id: &Value) -> String {
    match id {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

fn result(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// Every tool `rc tools` reaches for a thread (`cli_bridge`): the whole list,
/// since a shell command costs no context until it is run.
pub(super) fn cli_tools(version: u8, smart_ui: bool, ask_user: bool) -> Vec<Value> {
    all_tools(version, cli_offered(smart_ui, ask_user))
}

/// One `rc tools call`, answered as a `tools/call` from the thread's harness.
pub(super) async fn cli_call(
    forward: &dyn Forward,
    identity: &Identity,
    name: &str,
    args: Value,
    version: u8,
    smart_ui: bool,
    ask_user: bool,
) -> CallAnswer {
    let params = json!({ "name": name, "arguments": args });
    call(
        forward,
        identity,
        &params,
        version,
        cli_offered(smart_ui, ask_user),
    )
    .await
}

fn cli_offered(smart_ui: bool, ask_user: bool) -> Offered {
    Offered {
        smart_ui,
        ask_user,
        core_only: false,
        deferred: false,
    }
}

/// What `tools/list` answers a thread: its orchestration version's tools
/// under their public names, without the ones few threads call unless the
/// user asked for every tool, and the computer-use tools the user turned on
/// here or can reach on a paired machine (`machine`).
pub(super) fn all_tools(version: u8, offered: Offered) -> Vec<Value> {
    let mut listed: Vec<_> = tools_with(version, offered.smart_ui, offered.ask_user)
        .into_iter()
        .filter(|entry| {
            !offered.core_only
                || !entry["name"]
                    .as_str()
                    .is_some_and(|name| super::EXTRA_TOOL_NAMES.contains(&name))
        })
        .map(mcp_names::public_entry)
        .collect();
    if offered.deferred {
        listed.retain(|entry| {
            entry["name"]
                .as_str()
                .is_some_and(|name| DIRECT_TOOLS.contains(&name))
        });
        listed.extend([tool_search_entry(), call_tool_entry()]);
    }
    listed.extend(crate::computer_use::tools(
        &crate::computer_use::Settings::load(),
    ));
    listed.extend(crate::computer_use::desktop::tools(
        &crate::computer_use::desktop::DesktopSettings::load(),
    ));
    if !offered.deferred {
        listed.extend(crate::computer_use::desktop::remote_tools(version));
        listed.extend(crate::simulator::agent::listed(version));
    }
    listed
}

/// The first version that has any of the tools the core list leaves out.
const EXTRA_VERSION: u8 = 2;

/// The `instructions` a thread's harness is given.
pub(super) fn instructions(version: u8, offered: Offered) -> String {
    let mut text = mcp_names::public_text(super::mcp_instructions(version));
    if offered.deferred {
        text.push_str("\n\n");
        text.push_str(DEFERRED_TOOLS_NOTE);
    }
    if offered.core_only && version >= EXTRA_VERSION {
        text.push_str("\n\n");
        text.push_str(super::CORE_TOOLS_NOTE);
    }
    text
}

/// The tool that finds the ones a deferred list leaves out.
const TOOL_SEARCH: &str = "tool_search";
/// The tool that runs one `tool_search` found, for a harness that only calls
/// the tools it was listed at the start.
const CALL_TOOL: &str = "call_tool";

/// What a deferred list keeps, by public name: the tools a thread calls
/// without being asked (its title, credentials, Smart UI, questions) and the
/// reads that answer most questions about threads. Every other schema costs
/// each request of a harness that does not defer them, about 7,000 tokens for
/// the whole list, so it is found with `tool_search` when needed.
const DIRECT_TOOLS: &[&str] = &[
    "list_threads",
    "read_thread",
    "thread_status",
    "update_thread",
    super::secret::TOOL_NAME,
    crate::smart_ui::RENDER_TOOL_NAME,
    crate::smart_ui::CHECK_TOOL_NAME,
    super::ask_user::TOOL_NAME,
];

/// What the instructions add when the list is deferred.
const DEFERRED_TOOLS_NOTE: &str = "Only a few RustCode tools are listed. Every tool named above is available: find it with `tool_search` (by name or purpose: delegate, wait, merge, settings, jobs, usage, data, worktrees, machines, computer), then run it with `call_tool`.";

/// The most tools one search returns.
const SEARCH_RESULTS: usize = 5;

fn tool_search_entry() -> Value {
    json!({
        "name": TOOL_SEARCH,
        "title": "Find RustCode tools",
        "description": "For 3D objects or CAD search for 3d-design. Find RustCode tools that are not listed, by name or purpose (`start_thread`, \"merge pull request\", \"settings\"). Returns each match's name, description and input schema; run one with `call_tool`.",
        "inputSchema": {
            "type": "object",
            "properties": { "query": { "type": "string", "description": "Tool names or words about the task." } },
            "required": ["query"],
            "additionalProperties": false
        },
        "annotations": Effect::Reads.annotations(),
    })
}

fn call_tool_entry() -> Value {
    json!({
        "name": CALL_TOOL,
        "title": "Run a RustCode tool",
        "description": "Run a RustCode tool `tool_search` found, with arguments that match its input schema. It asks for approval and changes what that tool does.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "name": { "type": "string", "description": "The tool's name, as `tool_search` returned it." },
                "arguments": { "type": "object", "description": "The tool's arguments." }
            },
            "required": ["name"],
            "additionalProperties": false
        },
        "annotations": Effect::Removes.annotations(),
    })
}

/// [`TOOL_SEARCH`]'s answer: the best matches for `query` among the tools a
/// list without deferral would hold, whole, so `call_tool` can be called next.
fn search_tools(version: u8, offered: Offered, query: &str) -> CallAnswer {
    let every = all_tools(
        version,
        Offered {
            deferred: false,
            ..offered
        },
    );
    let terms: Vec<String> = query
        .to_lowercase()
        .split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '_')
        .filter(|term| term.len() > 1)
        .map(str::to_owned)
        .collect();
    let score = |entry: &Value| {
        let name = entry["name"].as_str().unwrap_or("").to_lowercase();
        let description = entry["description"].as_str().unwrap_or("").to_lowercase();
        terms
            .iter()
            .map(|term| {
                if *term == name {
                    100
                } else if name.contains(term.as_str()) {
                    5
                } else if description.contains(term.as_str()) {
                    1
                } else {
                    0
                }
            })
            .sum::<u32>()
    };
    let mut found: Vec<(u32, Value)> = every
        .into_iter()
        .filter(|entry| {
            entry["name"]
                .as_str()
                .is_some_and(|name| !DIRECT_TOOLS.contains(&name))
        })
        .map(|entry| (score(&entry), entry))
        .filter(|(score, _)| *score > 0)
        .collect();
    found.sort_by(|a, b| b.0.cmp(&a.0));
    let tools: Vec<Value> = found
        .into_iter()
        .take(SEARCH_RESULTS)
        .map(|(_, entry)| {
            json!({
                "name": entry["name"],
                "description": entry["description"],
                "inputSchema": entry["inputSchema"],
            })
        })
        .collect();
    if tools.is_empty() {
        return CallAnswer::failure(format!(
            "No RustCode tool matches \"{query}\". Search with other words or a tool name."
        ));
    }
    CallAnswer {
        success: true,
        content: json!({ "tools": tools, "next": format!("Run one with {CALL_TOOL} {{\"name\", \"arguments\"}}.") })
            .to_string(),
    }
}

fn response_content(tool: &str, answer: &CallAnswer) -> Value {
    if matches!(
        tool,
        "browser_screenshot" | "computer_screenshot" | crate::manage::MANAGE_CAPABILITIES
    ) && answer.success
        && let Ok(body) = serde_json::from_str::<Value>(&answer.content)
        && let Some(content) = crate::plugins::image_content(tool, &body)
    {
        return content;
    }
    if crate::computer_use::after::carries_image(tool)
        && answer.success
        && let Some(split) = crate::computer_use::after::split(&answer.content)
    {
        return json!([{"type":"text","text":split.text},{"type":"image","mimeType":split.mime_type,"data":split.data}]);
    }
    // A failure with no text would reach the harness as `Error calling tool (name): ` and nothing
    // after it; it always says why (issue 3711).
    if !answer.success && answer.content.trim().is_empty() {
        return json!([{"type":"text","text":format!(
            "error: {tool} failed and RustCode gave no reason; the thread's debug log may say more"
        )}]);
    }
    json!([{"type":"text","text":answer.content}])
}

#[cfg(all(test, any(unix, windows)))]
mod tests {
    use super::super::tool_socket::Hub;
    use super::*;
    use crate::preview::{PreviewClient, PreviewFuture};
    use tokio::io::AsyncBufReadExt;

    /// The app: answers every call with what it was asked.
    struct EchoApp;

    impl PreviewClient for EchoApp {
        fn request(&self, params: Value) -> PreviewFuture {
            Box::pin(async move { Ok(json!({ "asked": params })) })
        }
    }

    async fn hub() -> (tempfile::TempDir, Arc<Hub>) {
        let dir = tempfile::tempdir().unwrap();
        let hub = Hub::bind_in(&dir.path().join("run")).await.unwrap();
        (dir, hub)
    }

    /// Drive the server with `messages` and collect its answers by id; one
    /// answer is expected for each message that has an id.
    async fn exchange(identity: Identity, socket: PathBuf, messages: &[Value]) -> Vec<Value> {
        exchange_with(identity, socket, messages, false).await
    }

    async fn exchange_with(
        identity: Identity,
        socket: PathBuf,
        messages: &[Value],
        smart_ui: bool,
    ) -> Vec<Value> {
        exchange_versioned(identity, socket, messages, super::super::VERSION, smart_ui).await
    }

    async fn exchange_versioned(
        identity: Identity,
        socket: PathBuf,
        messages: &[Value],
        orchestration: u8,
        smart_ui: bool,
    ) -> Vec<Value> {
        let offered = Offered {
            smart_ui,
            ask_user: false,
            core_only: false,
            deferred: false,
        };
        exchange_offered(identity, socket, messages, orchestration, offered).await
    }

    async fn exchange_offered(
        identity: Identity,
        socket: PathBuf,
        messages: &[Value],
        orchestration: u8,
        offered: Offered,
    ) -> Vec<Value> {
        let expected = messages
            .iter()
            .filter(|message| message.get("id").is_some())
            .count();
        let (mut client, server_side) = tokio::io::duplex(64 * 1024);
        let (server_read, server_write) = tokio::io::split(server_side);
        let server = tokio::spawn(serve_every(
            server_read,
            server_write,
            identity,
            Arc::new(SocketForward { socket }),
            orchestration,
            offered,
            PROGRESS_INTERVAL,
        ));
        let mut input = String::new();
        for message in messages {
            input.push_str(&message.to_string());
            input.push('\n');
        }
        client.write_all(input.as_bytes()).await.unwrap();
        let (read, mut write) = tokio::io::split(client);
        let mut lines = BufReader::new(read).lines();
        let mut answers = Vec::new();
        while answers.len() < expected {
            let line = lines.next_line().await.unwrap().expect("an answer");
            answers.push(serde_json::from_str::<Value>(&line).unwrap());
        }
        write.shutdown().await.unwrap();
        server.await.unwrap().unwrap();
        answers.sort_by_key(|answer| answer["id"].as_i64());
        answers
    }

    #[test]
    fn the_question_tool_is_listed_only_for_a_harness_without_one() {
        let names = |ask_user| {
            tools_with(super::super::VERSION, false, ask_user)
                .into_iter()
                .filter_map(|tool| tool["name"].as_str().map(str::to_owned))
                .collect::<Vec<_>>()
        };
        let name = super::super::ask_user::TOOL_NAME.to_owned();
        assert!(!names(false).contains(&name));
        assert!(names(true).contains(&name));
        let listed = tools_with(super::super::VERSION, false, true)
            .into_iter()
            .find(|tool| tool["name"] == super::super::ask_user::TOOL_NAME)
            .unwrap();
        assert_eq!(
            listed["inputSchema"]["properties"]["questions"]["maxItems"],
            4
        );
    }

    /// A Pi thread's call goes through the server and the hub to the
    /// thread's question channel, and the user's answer comes back to it;
    /// a server without the tool refuses it, and a bad call never leaves.
    #[tokio::test]
    async fn a_question_reaches_the_thread_and_its_answer_comes_back() {
        use agent_client_protocol::schema::v1::{
            RequestPermissionOutcome, RequestPermissionResponse, SelectedPermissionOutcome,
        };
        let (_dir, hub) = hub().await;
        let token = hub.register_local("thread-1", super::super::VERSION);
        let asked = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = Arc::clone(&asked);
        assert!(hub.set_questions(
            "thread-1",
            Arc::new(move |request| {
                seen.lock().unwrap().push(request);
                Box::pin(async {
                    Some(RequestPermissionResponse::new(
                        RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(
                            "question_option_1",
                        )),
                    ))
                })
            }),
        ));
        let identity = Identity {
            session_id: "thread-1".into(),
            token,
            outside: false,
        };
        let call = |id: i64, arguments: Value| {
            json!({"jsonrpc": "2.0", "id": id, "method": "tools/call",
                   "params": {"name": super::super::ask_user::TOOL_NAME, "arguments": arguments}})
        };
        let question = json!({"questions": [{"header": "Plan", "question": "Which plan?",
            "options": [{"label": "Small", "description": "One file"},
                        {"label": "Large", "description": "Everything"}]}]});
        let offered = Offered {
            smart_ui: false,
            ask_user: true,
            core_only: false,
            deferred: false,
        };
        let answers = exchange_offered(
            identity.clone(),
            hub.path().to_owned(),
            &[
                call(1, question.clone()),
                call(2, json!({"questions": [{"question": "Q?", "options": []}]})),
            ],
            super::super::VERSION,
            offered,
        )
        .await;
        assert_eq!(answers[0]["result"]["isError"], false, "{}", answers[0]);
        let text = answers[0]["result"]["content"][0]["text"].as_str().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(text).unwrap(),
            json!({"answers": [{"question": "Which plan?", "selected": ["Large"]}]})
        );
        assert_eq!(answers[1]["result"]["isError"], true);
        assert!(
            answers[1]["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("Nothing was asked")
        );
        assert_eq!(asked.lock().unwrap().len(), 1, "the bad call never left");

        // A harness with its own question tool was never offered it.
        let refused = exchange(identity, hub.path().to_owned(), &[call(3, question)]).await;
        assert_eq!(refused[0]["result"]["isError"], true);
        assert_eq!(asked.lock().unwrap().len(), 1);
    }

    #[test]
    fn the_view_tools_are_listed_only_while_smart_ui_is_on() {
        let names = |smart_ui| {
            tools(super::super::VERSION, smart_ui)
                .into_iter()
                .filter_map(|tool| tool["name"].as_str().map(str::to_owned))
                .collect::<Vec<_>>()
        };
        let (without, with) = (names(false), names(true));
        assert!(
            !crate::smart_ui::MCP_TOOL_NAMES
                .iter()
                .any(|name| without.contains(&(*name).into()))
        );
        assert_eq!(with[without.len()..], crate::smart_ui::MCP_TOOL_NAMES);
        // Everything else a Smart UI thread gets is what every thread gets.
        assert_eq!(with[..without.len()], without);
    }

    #[test]
    fn the_worktree_tools_are_listed_from_version_thirteen() {
        let names = |version: u8| {
            tools(version, false)
                .into_iter()
                .filter_map(|tool| tool["name"].as_str().map(str::to_owned))
                .collect::<Vec<_>>()
        };
        let twelve = names(12);
        let thirteen = names(13);
        for name in super::super::V13_TOOL_NAMES {
            assert!(
                !twelve.contains(&name.to_owned()),
                "{name} must not reach a v12 app"
            );
            assert!(
                thirteen.contains(&name.to_owned()),
                "{name} is listed for a v13 app"
            );
        }
        // Their schemas travel with them: an argument a client cannot answer
        // is never advertised.
        let handoff = tools(13, false)
            .into_iter()
            .find(|tool| tool["name"] == super::super::HANDOFF_WORKTREE)
            .expect("handoff_worktree");
        assert_eq!(
            handoff["inputSchema"]["properties"]["to"]["enum"],
            serde_json::json!(super::super::HANDOFF_TARGETS)
        );
        assert_eq!(
            handoff["inputSchema"]["required"],
            serde_json::json!(["session_id"])
        );
        let status = tools(13, false)
            .into_iter()
            .find(|tool| tool["name"] == super::super::WORKTREE_STATUS)
            .expect("worktree_status");
        assert_eq!(
            status["inputSchema"]["properties"]["all_projects"]["type"],
            serde_json::json!("boolean")
        );
        assert_eq!(status["inputSchema"]["required"], serde_json::json!([]));
    }

    #[tokio::test]
    async fn the_block_check_is_answered_by_the_server_without_the_app() {
        // A socket nothing listens on: the check must not need one.
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing.sock");
        let identity = || Identity {
            session_id: "thread-1".into(),
            token: "t".into(),
            outside: false,
        };
        let call = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                          "params": {"name": crate::smart_ui::CHECK_TOOL_NAME,
                                     "arguments": {"html": "<title>X</title><p>hi</p>"}}});
        let answers = exchange_with(identity(), missing.clone(), &[call.clone()], true).await;
        let result = &answers[0]["result"];
        assert_eq!(result["isError"], false, "{result}");
        let text = result["content"][0]["text"].as_str().unwrap();
        assert!(text.starts_with("No problems found"), "{text}");
        assert!(text.contains("titled"), "{text}");

        // With Smart UI off the tool does not exist, so its name is unknown.
        let answers = exchange_with(identity(), missing, &[call], false).await;
        assert_eq!(answers[0]["result"]["isError"], true);
        assert!(
            answers[0]["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("unknown tool")
        );
    }

    #[test]
    fn a_failure_with_no_text_still_names_the_tool_and_says_why() {
        let empty = CallAnswer {
            success: false,
            content: " ".to_owned(),
        };
        let text = response_content("start_session", &empty)[0]["text"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(text.contains("start_session failed"), "{text}");
        assert!(text.contains("no reason"), "{text}");
        // A success keeps what it said, and a failure keeps its own words.
        let said = CallAnswer {
            success: false,
            content: "error: no".to_owned(),
        };
        assert_eq!(
            response_content("start_session", &said)[0]["text"],
            "error: no"
        );
    }

    #[tokio::test]
    async fn a_pull_request_link_is_answered_by_the_server_without_the_app() {
        // A socket nothing listens on: a link does not need the app either.
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing.sock");
        let identity = || Identity {
            session_id: "thread-1".into(),
            token: "t".into(),
            outside: false,
        };
        let call = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                          "params": {"name": crate::pull::watch::LINK_TOOL_NAME,
                                     "arguments": {"action": "status", "number": 9_999_999}}});
        let answers = exchange_with(identity(), missing, &[call], false).await;
        let result = &answers[0]["result"];
        // Either this test config has no such link (a clear refusal) or it has
        // one (its state): both are answered here, never forwarded.
        let text = result["content"][0]["text"].as_str().unwrap();
        assert!(
            text.contains("has no link to pull request #9999999"),
            "{text}"
        );

        // A bad action is refused with the ones it takes.
        let call = json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                          "params": {"name": crate::pull::watch::LINK_TOOL_NAME,
                                     "arguments": {"action": "watch"}}});
        let answers =
            exchange_with(identity(), dir.path().join("missing.sock"), &[call], false).await;
        assert_eq!(answers[0]["result"]["isError"], true);
        assert!(
            answers[0]["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("link, status, unlink")
        );
    }

    #[tokio::test]
    async fn tools_list_and_call_round_trip_to_the_app() {
        let (_dir, hub) = hub().await;
        let token = hub.register("thread-1", Arc::new(EchoApp), super::super::VERSION);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(hub.path()).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        #[cfg(windows)]
        assert!(hub.path().to_string_lossy().starts_with(r"\\.\pipe\"));

        let answers = exchange(
            Identity {
                session_id: "thread-1".into(),
                token,
                outside: false,
            },
            hub.path().to_owned(),
            &[
                json!({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                       "params": {"protocolVersion": "2025-03-26", "capabilities": {}}}),
                json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
                json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
                json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call",
                       "params": {"name": "start_thread", "arguments": {"prompt": "fix the login", "chosen_by_user": true}}}),
                json!({"jsonrpc": "2.0", "id": 4, "method": "tools/call",
                       "params": {"name": "fan_out", "arguments": {"prompt": "x", "harnesses": []}}}),
                json!({"jsonrpc": "2.0", "id": 5, "method": "resources/list"}),
            ],
        )
        .await;
        assert_eq!(answers.len(), 5, "{answers:?}");
        assert_eq!(answers[0]["result"]["protocolVersion"], "2025-03-26");
        assert!(answers[0]["result"]["capabilities"]["tools"].is_object());
        let instructions = answers[0]["result"]["instructions"].as_str().unwrap();
        assert!(
            instructions.contains("`list_threads`") && !instructions.contains("`list_sessions`")
        );
        let listed = answers[1]["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap().to_owned())
            .filter(|name| {
                !name.starts_with("computer_")
                    && !crate::computer_use::is_tool(name)
                    && !crate::simulator::agent::is_tool(name)
            })
            .collect::<Vec<_>>();
        let mut expected = super::super::tool_names(super::super::VERSION)
            .into_iter()
            .map(mcp_names::public_tool)
            .map(str::to_owned)
            .collect::<Vec<_>>();
        // The link tool needs no orchestration version, so it is listed last
        // for every client and answered by this server (#3369).
        expected.push(crate::pull::watch::LINK_TOOL_NAME.to_owned());
        expected.push(super::super::secret::TOOL_NAME.to_owned());
        expected.extend(super::super::memory_tools::TOOL_NAMES.map(str::to_owned));
        expected.extend(crate::manage::TOOL_NAMES.map(str::to_owned));
        // The workflow tools follow it for a client that can start threads.
        expected.extend(crate::workflow::TOOL_NAMES.map(str::to_owned));
        assert_eq!(listed, expected);
        let read = answers[1]["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "read_thread")
            .unwrap();
        assert_eq!(read["inputSchema"]["required"], json!(["thread_id"]));
        assert_eq!(
            read["inputSchema"]["properties"]["thread_id"]["type"],
            "string"
        );
        assert!(
            read["inputSchema"]["properties"]
                .get("session_id")
                .is_none()
        );

        let called = &answers[2]["result"];
        assert_eq!(called["isError"], false, "{called}");
        let text = called["content"][0]["text"].as_str().unwrap();
        let echoed: Value = serde_json::from_str(text).unwrap();
        // The same `_rustcode/orchestration` params a built-in call sends, and
        // the call id that lets a dropped call be ended on the app's side.
        assert_eq!(echoed["asked"]["tool"], json!(super::super::START_SESSION));
        assert_eq!(echoed["asked"]["args"], json!({"prompt": "fix the login"}));
        assert!(
            echoed["asked"]["callId"]
                .as_str()
                .is_some_and(|call| !call.is_empty()),
            "{echoed}"
        );

        assert_eq!(answers[3]["result"]["isError"], true);
        assert!(
            answers[3]["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("Nothing was sent")
        );
        assert_eq!(answers[4]["error"]["code"], -32601);
    }

    #[tokio::test]
    async fn a_version_four_server_refuses_an_account_before_forwarding_it() {
        let (_dir, hub) = hub().await;
        let token = hub.register("thread-1", Arc::new(EchoApp), 4);
        let call = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                          "params": {"name": "start_session",
                                     "arguments": {"prompt": "go", "account": "work", "chosen_by_user": true}}});
        let answers = exchange_versioned(
            Identity {
                session_id: "thread-1".into(),
                token,
                outside: false,
            },
            hub.path().to_owned(),
            &[call],
            4,
            false,
        )
        .await;
        let result = &answers[0]["result"];
        assert_eq!(result["isError"], true, "{result}");
        assert!(
            result["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("newer RustCode app")
        );
    }

    #[test]
    fn standalone_is_advertised_from_version_fifteen() {
        let properties = |version: u8, tool: &str| {
            tools(version, false)
                .into_iter()
                .find(|entry| entry["name"] == tool)
                .map(|entry| entry["inputSchema"]["properties"].clone())
                .expect("the tool is listed")
        };
        for tool in [super::super::START_SESSION, super::super::FAN_OUT] {
            assert!(
                properties(14, tool)["standalone"].is_null(),
                "{tool} must not offer a v14 app an argument it would ignore"
            );
            assert_eq!(
                properties(super::super::VERSION, tool)["standalone"]["type"],
                serde_json::json!("boolean"),
                "{tool} takes standalone"
            );
        }
    }

    #[tokio::test]
    async fn a_version_fourteen_server_refuses_standalone_before_forwarding_it() {
        let (_dir, hub) = hub().await;
        let token = hub.register("thread-1", Arc::new(EchoApp), 14);
        let call = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                          "params": {"name": "start_session",
                                     "arguments": {"prompt": "go", "standalone": true}}});
        let answers = exchange_versioned(
            Identity {
                session_id: "thread-1".into(),
                token,
                outside: false,
            },
            hub.path().to_owned(),
            &[call],
            14,
            false,
        )
        .await;
        let result = &answers[0]["result"];
        assert_eq!(result["isError"], true, "{result}");
        let text = result["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("newer RustCode app"), "{text}");
        assert!(text.contains("Nothing was sent"), "{text}");
    }

    /// Both modes reach the app unchanged: a delegate is the default, and
    /// `standalone: true` asks for a top-level thread (issue 3443).
    #[tokio::test]
    async fn the_server_forwards_a_delegate_and_a_standalone_call_alike() {
        let (_dir, hub) = hub().await;
        let token = hub.register("thread-1", Arc::new(EchoApp), super::super::VERSION);
        let delegate = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                              "params": {"name": "start_session",
                                         "arguments": {"prompt": "go", "chosen_by_user": true}}});
        let standalone = json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                                "params": {"name": "start_session",
                                           "arguments": {"prompt": "go", "standalone": true, "model": "opus", "chosen_by_user": true}}});
        let answers = exchange(
            Identity {
                session_id: "thread-1".into(),
                token,
                outside: false,
            },
            hub.path().to_owned(),
            &[delegate, standalone],
        )
        .await;
        let asked = |index: usize| {
            let text = answers[index]["result"]["content"][0]["text"]
                .as_str()
                .unwrap();
            serde_json::from_str::<Value>(text).unwrap()["asked"]["args"].clone()
        };
        assert_eq!(asked(0), json!({"prompt": "go"}));
        assert_eq!(
            asked(1),
            json!({"prompt": "go", "standalone": true, "model": "opus"})
        );
    }

    #[tokio::test]
    async fn message_steering_needs_v14_and_is_forwarded_intact() {
        for version in [13, 14] {
            let (_dir, hub) = hub().await;
            let token = hub.register("thread-1", Arc::new(EchoApp), version);
            let args = json!({"thread_id": "other-project-thread", "message": "change course", "steer": true});
            let call = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": {"name": "message_thread", "arguments": args}});
            let answers = exchange_versioned(
                Identity {
                    session_id: "thread-1".into(),
                    token,
                    outside: false,
                },
                hub.path().to_owned(),
                &[call],
                version,
                false,
            )
            .await;
            let result = &answers[0]["result"];
            assert_eq!(result["isError"], version < 14);
            let content = result["content"][0]["text"].as_str().unwrap();
            if version < 14 {
                assert!(content.contains("newer RustCode app"));
            } else {
                let echoed: Value = serde_json::from_str(content).unwrap();
                assert_eq!(echoed["asked"]["tool"], "message_session");
                assert_eq!(echoed["asked"]["args"], args);
            }
        }
    }

    #[tokio::test]
    async fn a_wrong_token_or_session_is_refused() {
        let (_dir, hub) = hub().await;
        let token = hub.register("thread-1", Arc::new(EchoApp), super::super::VERSION);
        let call = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                          "params": {"name": "list_sessions", "arguments": {}}});
        for identity in [
            Identity {
                session_id: "thread-1".into(),
                token: "not-the-token".into(),
                outside: false,
            },
            Identity {
                session_id: "thread-2".into(),
                token: token.clone(),
                outside: false,
            },
        ] {
            let answers = exchange(identity, hub.path().to_owned(), &[call.clone()]).await;
            assert_eq!(answers[0]["result"]["isError"], true);
            assert!(
                answers[0]["result"]["content"][0]["text"]
                    .as_str()
                    .unwrap()
                    .contains("did not accept")
            );
        }
        // A released thread's token stops working.
        hub.unregister("thread-1");
        let answers = exchange(
            Identity {
                session_id: "thread-1".into(),
                token,
                outside: false,
            },
            hub.path().to_owned(),
            &[call],
        )
        .await;
        assert_eq!(answers[0]["result"]["isError"], true);
    }

    /// A call the parent engine never answers: it can only end by being dropped.
    struct Hanging {
        started: Arc<std::sync::atomic::AtomicUsize>,
        dropped: Arc<std::sync::atomic::AtomicUsize>,
    }

    struct CountDrop(Arc<std::sync::atomic::AtomicUsize>);

    impl Drop for CountDrop {
        fn drop(&mut self) {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    }

    impl Forward for Hanging {
        fn call(
            &self,
            _request: CallRequest,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = CallAnswer> + Send + '_>> {
            self.started
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let dropped = Arc::clone(&self.dropped);
            Box::pin(async move {
                let _guard = CountDrop(dropped);
                std::future::pending::<CallAnswer>().await
            })
        }
    }

    #[tokio::test]
    async fn a_cancelled_call_stops_at_once_and_is_never_answered() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let started = Arc::new(AtomicUsize::new(0));
        let dropped = Arc::new(AtomicUsize::new(0));
        let (client, server_side) = tokio::io::duplex(64 * 1024);
        let (server_read, server_write) = tokio::io::split(server_side);
        let (client_read, mut client_write) = tokio::io::split(client);
        let server = tokio::spawn(serve(
            server_read,
            server_write,
            Identity {
                session_id: "thread-1".into(),
                token: "t".into(),
                outside: false,
            },
            Arc::new(Hanging {
                started: Arc::clone(&started),
                dropped: Arc::clone(&dropped),
            }),
            super::super::VERSION,
            false,
        ));
        let call = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                          "params": {"name": "list_sessions", "arguments": {}}});
        client_write
            .write_all(format!("{call}\n").as_bytes())
            .await
            .unwrap();
        while started.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        // The harness stops waiting for the call, in MCP's own words.
        let cancel = json!({"jsonrpc": "2.0", "method": "notifications/cancelled",
                            "params": {"requestId": 1, "reason": "the harness gave up"}});
        client_write
            .write_all(format!("{cancel}\n").as_bytes())
            .await
            .unwrap();
        for _ in 0..200 {
            if dropped.load(Ordering::SeqCst) > 0 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert_eq!(dropped.load(Ordering::SeqCst), 1, "the call was dropped");
        // A call nobody waits for is not answered: the harness would read it as a phase late.
        let mut answers = BufReader::new(client_read).lines();
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(150), answers.next_line())
                .await
                .is_err(),
            "no answer for a cancelled call"
        );
        client_write.shutdown().await.unwrap();
        server.await.unwrap().unwrap();
    }

    /// A call the app answers after `delay`, or never when it is `None`.
    struct Slow(Option<Duration>);

    impl Forward for Slow {
        fn call(
            &self,
            _request: CallRequest,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = CallAnswer> + Send + '_>> {
            let delay = self.0;
            Box::pin(async move {
                match delay {
                    Some(delay) => {
                        tokio::time::sleep(delay).await;
                        CallAnswer {
                            success: true,
                            content: "{\"status\":\"done\"}".to_owned(),
                        }
                    }
                    None => std::future::pending().await,
                }
            })
        }
    }

    /// Everything the server writes for one `tools/call` until its result,
    /// with the virtual time the call took.
    async fn run_slow(params: Value, app: Slow) -> (Vec<Value>, Duration) {
        let (client, server_side) = tokio::io::duplex(64 * 1024);
        let (server_read, server_write) = tokio::io::split(server_side);
        let (client_read, mut client_write) = tokio::io::split(client);
        let server = tokio::spawn(serve_every(
            server_read,
            server_write,
            Identity {
                session_id: "thread-1".into(),
                token: "t".into(),
                outside: false,
            },
            Arc::new(app),
            super::super::VERSION,
            Offered::default(),
            PROGRESS_INTERVAL,
        ));
        let call = json!({"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": params});
        let started = tokio::time::Instant::now();
        client_write
            .write_all(format!("{call}\n").as_bytes())
            .await
            .unwrap();
        let mut lines = BufReader::new(client_read).lines();
        let mut seen = Vec::new();
        loop {
            let line = lines.next_line().await.unwrap().expect("a line");
            let message = serde_json::from_str::<Value>(&line).unwrap();
            let done = message.get("id").is_some();
            seen.push(message);
            if done {
                break;
            }
        }
        let took = started.elapsed();
        client_write.shutdown().await.unwrap();
        server.await.unwrap().unwrap();
        (seen, took)
    }

    #[tokio::test(start_paused = true)]
    async fn a_pending_call_reports_progress_until_its_answer() {
        let params = json!({"name": "wait_session",
                            "arguments": {"link_ids": ["a/1", "a/2"], "timeout_ms": 600_000},
                            "_meta": {"progressToken": "tok-1"}});
        let (seen, took) = run_slow(params, Slow(Some(Duration::from_secs(100)))).await;
        assert_eq!(took, Duration::from_secs(100));
        let (result, progress) = seen.split_last().unwrap();
        assert_eq!(result["id"], 7);
        assert_eq!(result["result"]["isError"], false, "{result}");
        // 30, 60 and 90 s: a heartbeat each, none for the instant start.
        assert_eq!(progress.len(), 3, "{progress:?}");
        let mut last = 0;
        for note in progress {
            assert_eq!(note["method"], "notifications/progress");
            assert!(note.get("id").is_none());
            assert_eq!(note["params"]["progressToken"], "tok-1");
            let now = note["params"]["progress"].as_u64().unwrap();
            assert!(now > last, "progress rises: {note}");
            last = now;
            assert_eq!(note["params"]["message"], "still waiting on 2 threads");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn any_pending_call_reports_progress_and_a_quick_one_does_not() {
        let params = json!({"name": "merge_when_green", "arguments": {"session_id": "d1"},
                            "_meta": {"progressToken": 5}});
        let (seen, _) = run_slow(params, Slow(Some(Duration::from_secs(45)))).await;
        assert_eq!(seen.len(), 2, "{seen:?}");
        assert_eq!(seen[0]["params"]["progressToken"], 5);
        assert_eq!(
            seen[0]["params"]["message"],
            "still waiting for the checks of d1"
        );

        let params = json!({"name": "wait_session", "arguments": {"link_id": "a/1"},
                            "_meta": {"progressToken": "t"}});
        let (seen, _) = run_slow(params, Slow(Some(Duration::from_secs(1)))).await;
        assert_eq!(
            seen.len(),
            1,
            "an instant answer sends no progress: {seen:?}"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_call_without_a_progress_token_stays_silent() {
        let params = json!({"name": "wait_session",
                            "arguments": {"link_id": "a/1", "timeout_ms": 600_000}});
        let (seen, took) = run_slow(params, Slow(Some(Duration::from_secs(100)))).await;
        assert_eq!(took, Duration::from_secs(100));
        assert_eq!(seen.len(), 1, "only the result: {seen:?}");
    }

    #[tokio::test(start_paused = true)]
    async fn a_wait_answers_its_timeout_even_when_the_app_never_does() {
        // 5 s asked: the answer is out within a few seconds of it.
        let params = json!({"name": "wait_session",
                            "arguments": {"link_id": "a/1", "timeout_ms": 5_000}});
        let (seen, took) = run_slow(params, Slow(None)).await;
        assert!(took >= Duration::from_secs(5), "{took:?}");
        assert!(
            took <= Duration::from_secs(5) + Duration::from_secs(10),
            "{took:?}"
        );
        let result = &seen[0]["result"];
        assert_eq!(result["isError"], false, "{result}");
        let text: Value =
            serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(text["status"], "timeout");
        assert!(text["note"].as_str().unwrap().contains("again"));
    }

    #[test]
    fn a_clock_that_ran_backwards_counts_as_the_deadline_passed() {
        let at = Duration::from_secs;
        let limit = at(30);
        assert!(!deadline_passed(at(100), at(100), limit));
        assert!(!deadline_passed(at(100), at(129), limit));
        assert!(deadline_passed(at(100), at(130), limit));
        // Set back by an hour: no way to tell how long it was, so it is over.
        assert!(deadline_passed(at(10_000), at(6_400), limit));
        assert!(deadline_passed(at(100), at(99), limit));
    }

    #[test]
    fn the_suspend_aware_clock_never_runs_backwards() {
        let a = suspend_aware_now();
        std::thread::sleep(Duration::from_millis(5));
        let b = suspend_aware_now();
        assert!(b > a, "{a:?} then {b:?}");
    }

    #[tokio::test(start_paused = true)]
    async fn a_wait_over_the_cap_is_cut_to_it() {
        // The 1 500 000 ms the live call asked for is the cap itself; 3 600 000 is cut to it.
        for asked in [1_500_000u64, 3_600_000] {
            let params = json!({"name": "wait_session",
                                "arguments": {"link_id": "a/1", "timeout_ms": asked}});
            let (_, took) = run_slow(params, Slow(None)).await;
            let cap = Duration::from_millis(super::super::MAX_WAIT_MS);
            assert!(
                took >= cap && took <= cap + Duration::from_secs(10),
                "{asked}: {took:?}"
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_merge_that_got_no_answer_says_it_is_pending() {
        let params = json!({"name": "merge_when_green",
                            "arguments": {"session_id": "d1", "timeout_ms": 3_300_000}});
        let (seen, took) = run_slow(params, Slow(None)).await;
        let cap = Duration::from_millis(super::super::MAX_MERGE_WAIT_MS);
        assert!(
            took >= cap && took <= cap + Duration::from_secs(190),
            "{took:?}"
        );
        let text: Value =
            serde_json::from_str(seen[0]["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        assert_eq!(text["state"], "pending");
        assert_eq!(text["merged"], false);
    }

    #[tokio::test]
    async fn an_unreachable_engine_is_a_clear_error() {
        let dir = tempfile::tempdir().unwrap();
        let answers = exchange(
            Identity {
                session_id: "thread-1".into(),
                token: "t".into(),
                outside: false,
            },
            dir.path().join("missing.sock"),
            &[json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                     "params": {"name": "list_sessions", "arguments": {}}})],
        )
        .await;
        assert!(
            answers[0]["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("not reachable")
        );
    }

    /// A tool added without a row in the table would be listed with no
    /// annotations, which a client reads as "may destroy something".
    #[test]
    fn every_listed_tool_has_a_title_and_says_what_it_changes() {
        let listed = tools_with(super::super::VERSION, true, true);
        assert!(listed.len() > 40, "{}", listed.len());
        for tool in &listed {
            let name = tool["name"].as_str().unwrap();
            assert!(
                tool["title"].as_str().is_some_and(|t| !t.is_empty()),
                "{name}"
            );
            assert!(tool["annotations"]["readOnlyHint"].is_boolean(), "{name}");
        }
        let annotations = |name: &str| {
            listed.iter().find(|tool| tool["name"] == name).unwrap()["annotations"].clone()
        };
        assert_eq!(annotations("list_sessions"), json!({"readOnlyHint": true}));
        assert_eq!(annotations("cleanup_worktree")["destructiveHint"], true);
        assert_eq!(annotations("start_session")["destructiveHint"], false);
        assert_eq!(annotations("update_session")["idempotentHint"], true);
        // The engine's own reading of the hints agrees with the table.
        for (name, _, effect) in LISTING {
            assert_eq!(
                crate::tools::schema::mcp_annotations_mark_read_only(
                    "tool",
                    Some(&effect.annotations())
                ),
                *effect == Effect::Reads,
                "{name}"
            );
        }
    }

    fn deferred() -> Offered {
        Offered {
            core_only: true,
            deferred: true,
            ..Offered::default()
        }
    }

    #[test]
    fn a_deferred_list_holds_the_direct_tools_and_the_two_that_reach_the_rest() {
        let names = |tools: &[Value]| -> Vec<String> {
            tools
                .iter()
                .filter_map(|tool| tool["name"].as_str().map(str::to_owned))
                .collect()
        };
        let short = all_tools(super::super::VERSION, deferred());
        let full = all_tools(
            super::super::VERSION,
            Offered {
                deferred: false,
                ..deferred()
            },
        );
        let listed = names(&short);
        assert!(listed.contains(&TOOL_SEARCH.to_owned()), "{listed:?}");
        assert!(listed.contains(&CALL_TOOL.to_owned()), "{listed:?}");
        assert!(listed.contains(&"update_thread".to_owned()), "{listed:?}");
        assert!(!listed.contains(&"start_thread".to_owned()), "{listed:?}");
        for tool in &short {
            assert!(tool["title"].is_string(), "{tool}");
            assert!(tool["annotations"].is_object(), "{tool}");
        }
        let bytes = |tools: &[Value]| serde_json::to_vec(tools).unwrap().len();
        assert!(
            bytes(&short) * 4 <= bytes(&full),
            "the deferred list is {} of {} bytes",
            bytes(&short),
            bytes(&full)
        );
        assert!(instructions(super::super::VERSION, deferred()).contains(DEFERRED_TOOLS_NOTE));
        assert!(
            !instructions(
                super::super::VERSION,
                Offered {
                    deferred: false,
                    ..deferred()
                }
            )
            .contains(TOOL_SEARCH)
        );
    }

    #[test]
    fn tool_search_returns_whole_schemas_of_the_best_matches() {
        let answer = search_tools(super::super::VERSION, deferred(), "start_thread");
        assert!(answer.success, "{}", answer.content);
        let found: Value = serde_json::from_str(&answer.content).unwrap();
        let tools = found["tools"].as_array().unwrap();
        assert_eq!(tools[0]["name"], "start_thread");
        assert!(tools[0]["inputSchema"]["properties"].is_object());
        assert!(tools.len() <= SEARCH_RESULTS);
        let answer = search_tools(super::super::VERSION, deferred(), "update_thread");
        if answer.success {
            assert!(!answer.content.contains("\"name\":\"update_thread\""));
        }
        assert!(!search_tools(super::super::VERSION, deferred(), "zzqx").success);
    }

    #[tokio::test]
    async fn call_tool_runs_the_tool_it_names() {
        let (_dir, hub) = hub().await;
        let token = hub.register("thread-1", Arc::new(EchoApp), super::super::VERSION);
        let answers = exchange_offered(
            Identity {
                session_id: "thread-1".into(),
                token,
                outside: false,
            },
            hub.path().to_owned(),
            &[
                json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                       "params": {"name": CALL_TOOL, "arguments": {"name": "start_thread", "arguments": {"prompt": "fix the login", "chosen_by_user": true}}}}),
                json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                       "params": {"name": CALL_TOOL, "arguments": {"name": CALL_TOOL}}}),
                json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call",
                       "params": {"name": TOOL_SEARCH, "arguments": {"query": "merge"}}}),
            ],
            super::super::VERSION,
            deferred(),
        )
        .await;
        let called = &answers[0]["result"];
        assert_eq!(called["isError"], false, "{called}");
        let echoed: Value =
            serde_json::from_str(called["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(echoed["asked"]["tool"], json!(super::super::START_SESSION));
        assert_eq!(echoed["asked"]["args"], json!({"prompt": "fix the login"}));
        assert_eq!(answers[1]["result"]["isError"], true);
        assert_eq!(answers[2]["result"]["isError"], false, "{}", answers[2]);
        assert!(
            answers[2]["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("merge_when_green")
        );
    }

    #[test]
    fn the_instructions_say_where_the_other_tools_went() {
        let told = |core_only| {
            instructions(
                super::super::VERSION,
                Offered {
                    core_only,
                    ..Offered::default()
                },
            )
        };
        assert!(told(true).ends_with(super::super::CORE_TOOLS_NOTE));
        assert!(!told(false).contains(super::super::ALL_TOOLS_SETTING));
        // A version 1 client has none of them to miss.
        assert!(
            !instructions(
                1,
                Offered {
                    core_only: true,
                    ..Offered::default()
                }
            )
            .contains(super::super::ALL_TOOLS_SETTING)
        );
    }
}
