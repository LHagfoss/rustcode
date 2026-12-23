//! Kind `acp`: RustCode is the ACP client of a harness process (OpenCode,
//! Gemini CLI, Claude Code through `claude-agent-acp`, any ACP agent).
//!
//! The child's `session/update` notifications are relayed as they are; its
//! `session/request_permission` requests go to RustCode's client and the
//! answer comes back. RustCode advertises no file system or terminal client
//! capabilities, so the child uses its own tools; any `fs/*` or `terminal/*`
//! request is refused. The child's `model` and thought-level config options
//! are offered as the thread's `model` and `effort` options.

use super::rpc::{Incoming, RpcError, RpcPeer};
use super::session::{Output, OutputSender, StartOptions};
use super::{HarnessModel, ResolvedHarness, process::HarnessProcess};
use agent_client_protocol::schema::v1::{
    ContentBlock, RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse,
    SessionConfigKind, SessionConfigOption, SessionConfigOptionCategory,
    SessionConfigSelectOptions, SessionUpdate, StopReason, UsageUpdate,
};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{Notify, mpsc, oneshot};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(90);
/// The client waits this long (10 s) for `_rustcode/steer`; answer before it.
const STEER_TIMEOUT: Duration = Duration::from_secs(8);
/// Fallback quiet window to settle an implicit autonomous turn that did not
/// send a terminal `usage_update`: short after an assistant reply, longer when
/// quiet without one.
const IMPLICIT_TURN_MESSAGE_SETTLE: Duration = Duration::from_secs(10);
const IMPLICIT_TURN_QUIET_SETTLE: Duration = Duration::from_secs(45);
/// How many models a listing asks for their own thought levels: the models a
/// person can see, the one a setting or a thread uses, and no more. Each is one
/// round trip, so this is what bounds a listing's cost.
pub(crate) const PROBE_LIMIT: usize = 30;
/// How long a listing spends asking models; the rest of the catalog keeps the
/// union of the levels learned so far (`HarnessModel::efforts_unknown`).
pub(crate) const PROBE_BUDGET: Duration = Duration::from_secs(5);

/// What is left of a `user_message_chunk` once RustCode's own setup block is
/// taken out of it; `None` drops the chunk. Some agents (pi-acp, OpenCode) echo
/// the prompt they were given back as user content, and the block at the head
/// of a first prompt is RustCode's, not the user's. `reminder` is that exact
/// block, `pending` holds a chunk's tail that could still become its start, so
/// an agent that echoes in pieces never leaks half a tag into the thread.
pub(crate) fn strip_runtime_echo(
    text: &str,
    pending: &mut String,
    reminder: &str,
) -> Option<String> {
    let mut seen = std::mem::take(pending);
    seen.push_str(text);
    let kept = seen.replace(reminder, "");
    // Hold back the longest tail that is still the beginning of the block: the
    // next chunk may complete it. Only whole characters can be a tag's start.
    let mut hold = 0;
    for (at, _) in seen.char_indices() {
        let tail = &seen[at..];
        if tail.len() < reminder.len() && reminder.starts_with(tail) {
            hold = tail.len();
        }
    }
    let mut kept = kept;
    if hold > 0 {
        pending.push_str(&seen[seen.len() - hold..]);
        // The held tail is what is left at the end of the text.
        kept.truncate(kept.len().saturating_sub(hold));
    }
    (!kept.trim().is_empty()).then_some(kept)
}

#[derive(Default)]
struct State {
    /// A prompt has gone out in this process.
    prompted: bool,
    /// The child's own config options, ids as the child spells them.
    options: Vec<SessionConfigOption>,
    /// `models` from an agent that predates config options.
    legacy_models: Option<Value>,
    /// Updates are dropped while the child replays history on load: the
    /// client already has the thread's recorded transcript.
    muted: bool,
    /// Claude Code's async tasks that still run.
    background: super::background::Background,
    /// The setup text a first prompt still owes the agent, for one with no
    /// `sessionCapabilities.systemPrompt` (`docs/harnesses.md`).
    reminder: Option<String>,
    /// The exact setup block this child was sent: its echo is stripped
    /// (`strip_runtime_echo`). `None` until a first prompt carries one.
    echo_reminder: Option<String>,
    /// A tail of the echo that may still become the start of that block.
    echo_pending: String,
    /// The context window of the agent's latest `usage_update`.
    window: Option<(u64, u64)>,
    /// The session's token totals, summed from each `session/prompt`
    /// answer's `usage` (`fold_prompt_usage`).
    totals: Option<PromptTotals>,
    /// What Antigravity says during a `/compact`, while one runs.
    compact_reply: Option<String>,
}

/// Token totals summed from the `usage` an ACP agent puts on its
/// `session/prompt` answer (Antigravity, Gemini CLI). That `usage` is the
/// turn's own, so the session total is their sum.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct PromptTotals {
    input: u64,
    output: u64,
    cached: u64,
    cache_write: u64,
    reported: [bool; 4],
}

impl PromptTotals {
    /// Adds one answer's `usage`; false when it carries no counts.
    fn add(&mut self, usage: &Value) -> bool {
        let count = |key: &str| usage.get(key).and_then(Value::as_u64);
        let counters = [
            "inputTokens",
            "outputTokens",
            "cachedReadTokens",
            "cachedWriteTokens",
        ]
        .map(count);
        if counters.iter().all(Option::is_none)
            && count("totalTokens").is_none()
            && count("thoughtTokens").is_none()
        {
            return false;
        }
        self.reported = counters.map(|value| value.is_some());
        for (sum, value) in [
            &mut self.input,
            &mut self.output,
            &mut self.cached,
            &mut self.cache_write,
        ]
        .into_iter()
        .zip(counters)
        {
            *sum = sum.saturating_add(value.unwrap_or_default());
        }
        true
    }

    /// The totals as `_meta.rustcode`, the shape `data_store::totals` reads.
    fn meta(self) -> serde_json::Map<String, Value> {
        let mut meta = serde_json::Map::new();
        meta.insert(
            "rustcode".to_owned(),
            json!({
                "kind": "usage",
                "version": crate::acp::usage::USAGE_META_VERSION,
                "estimated": false,
                "inputTokens": self.reported[0].then_some(self.input),
                "outputTokens": self.reported[1].then_some(self.output),
                "cachedTokens": self.reported[2].then_some(self.cached),
                "cacheWriteTokens": self.reported[3].then_some(self.cache_write),
            }),
        );
        meta
    }
}

/// Folds a `session/prompt` answer's `usage` into the session totals and
/// returns the `usage_update` that carries them, with the agent's latest
/// context window (0 / 0 when it sent none).
fn fold_prompt_usage(state: &mut State, answer: &Value) -> Option<UsageUpdate> {
    let usage = answer.get("usage")?;
    let mut totals = state.totals.unwrap_or_default();
    if !totals.add(usage) {
        return None;
    }
    state.totals = Some(totals);
    let (used, size) = state.window.unwrap_or((0, 0));
    let mut meta = totals.meta();
    if let Some(fields) = meta.get_mut("rustcode") {
        fields["promptTotalTokens"] = json!(usage.get("totalTokens").and_then(Value::as_u64));
        fields["promptThoughtTokens"] = json!(usage.get("thoughtTokens").and_then(Value::as_u64));
    }
    Some(UsageUpdate::new(used, size).meta(meta))
}

/// The agent's own `usage_update` carries only the context window: keep it,
/// and carry the session totals already summed so the latest update still
/// has them.
fn with_totals(state: &mut State, mut update: UsageUpdate) -> UsageUpdate {
    let ours = update
        .meta
        .as_ref()
        .is_some_and(|meta| meta.contains_key("rustcode"));
    if ours {
        return update;
    }
    state.window = Some((update.used, update.size));
    if let Some(totals) = state.totals {
        update
            .meta
            .get_or_insert_with(serde_json::Map::new)
            .extend(totals.meta());
    }
    update
}

/// How an Antigravity `/compact` went. It sends no compaction update: silence
/// is success, a refused model call (out of quota) is a `⚠` line in an ordinary
/// reply, and the context it reports is the one it just summarized, so that is
/// cleared until its next turn measures the new one.
fn antigravity_compaction(state: &mut State, reply: &str) -> Vec<SessionUpdate> {
    if let Some(reason) = reply.lines().find_map(|line| line.trim().strip_prefix('⚠')) {
        return vec![super::compaction::failed_notice(Some(reason))];
    }
    let mut updates = vec![super::compaction::completed_notice()];
    if let Some((_, size)) = state.window {
        state.window = Some((0, size));
        let usage = with_totals(state, UsageUpdate::new(0, size));
        updates.push(SessionUpdate::UsageUpdate(usage));
    }
    updates
}

pub(crate) struct AcpAdapter {
    peer: Arc<RpcPeer>,
    process: Option<HarnessProcess>,
    native_id: String,
    state: Arc<Mutex<State>>,
    killed: AtomicBool,
    /// The agent takes `_session/steering`: a message added to the running turn.
    steering: bool,
    /// The agent advertised `sessionCapabilities.fork` and takes `session/fork`.
    supports_fork: bool,
    out: OutputSender,
    /// Token totals come from each `session/prompt` answer's `usage`. Off
    /// for a harness whose own log is the source (`harness_usage::log_based`).
    prompt_usage: bool,
    antigravity: bool,
}

fn lock(state: &Mutex<State>) -> std::sync::MutexGuard<'_, State> {
    state.lock().unwrap_or_else(|error| error.into_inner())
}

/// Our id for one of the child's options: its model choice is `model`, its
/// thought level `effort`, others keep their own id.
fn our_id(options: &[SessionConfigOption], index: usize) -> String {
    let option = &options[index];
    let id = option.id.0.as_ref();
    let is_model = |option: &SessionConfigOption| {
        option.category == Some(SessionConfigOptionCategory::Model)
            || option.id.0.as_ref() == "model"
    };
    let is_effort = |option: &SessionConfigOption| {
        option.category == Some(SessionConfigOptionCategory::ThoughtLevel)
            || matches!(
                option.id.0.as_ref(),
                "effort" | "reasoning_effort" | "thought_level"
            )
    };
    if is_model(option) && options.iter().position(is_model) == Some(index) {
        return "model".to_owned();
    }
    if is_effort(option) && options.iter().position(is_effort) == Some(index) {
        return "effort".to_owned();
    }
    if id == "model" || id == "effort" {
        return format!("harness.{id}");
    }
    id.to_owned()
}

/// The child's id for our option `id`.
fn their_id(options: &[SessionConfigOption], id: &str) -> Option<String> {
    (0..options.len())
        .find(|index| our_id(options, *index) == id)
        .map(|index| options[index].id.0.to_string())
}

fn mapped_options(state: &State) -> Vec<SessionConfigOption> {
    let mut options = if state.options.is_empty() {
        legacy_model_option(state.legacy_models.as_ref())
            .into_iter()
            .collect::<Vec<_>>()
    } else {
        (0..state.options.len())
            .map(|index| {
                let mut option = state.options[index].clone();
                option.id = our_id(&state.options, index).into();
                option
            })
            .collect::<Vec<_>>()
    };
    if !options.iter().any(|option| option.id.0.as_ref() == "model")
        && let Some(model) = legacy_model_option(state.legacy_models.as_ref())
    {
        options.insert(0, model);
    }
    if !options
        .iter()
        .any(|option| option.id.0.as_ref() == "effort")
    {
        let current_model = options
            .iter()
            .find(|option| option.id.0.as_ref() == "model")
            .map(select_values)
            .map(|(current, _)| current)
            .filter(|current| !current.is_empty());
        if let Some(effort) =
            legacy_effort_option(state.legacy_models.as_ref(), current_model.as_deref())
        {
            let at = options
                .iter()
                .position(|option| option.id.0.as_ref() == "model")
                .map(|index| index + 1)
                .unwrap_or(options.len());
            options.insert(at, effort);
        }
    }
    options
}

/// A `model` select built from the unstable `models` state some agents
/// send instead of config options.
fn legacy_model_option(models: Option<&Value>) -> Option<SessionConfigOption> {
    let models = models?;
    let current = models.get("currentModelId")?.as_str()?.to_owned();
    let choices = models
        .get("availableModels")?
        .as_array()?
        .iter()
        .filter_map(|model| {
            let id = model.get("modelId")?.as_str()?.to_owned();
            let name = model
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(&id)
                .to_owned();
            let mut choice =
                agent_client_protocol::schema::v1::SessionConfigSelectOption::new(id, name);
            if let Some(description) = model.get("description").and_then(Value::as_str) {
                choice = choice.description(description);
            }
            Some(choice)
        })
        .collect::<Vec<_>>();
    Some(
        SessionConfigOption::select("model", "Model", current, choices)
            .category(SessionConfigOptionCategory::Model),
    )
}

/// The per-model efforts Grok advertises in the unstable `models` state's `_meta`.
fn model_meta_efforts(meta: &Value) -> Option<(Vec<String>, Option<String>)> {
    if meta.get("supportsReasoningEffort") == Some(&Value::Bool(false)) {
        return Some((Vec::new(), None));
    }
    let entries = meta.get("reasoningEfforts")?.as_array()?;
    let mut efforts: Vec<String> = Vec::new();
    let mut advertised_default = None;
    for entry in entries {
        let Some(value) = entry
            .get("value")
            .and_then(Value::as_str)
            .or_else(|| entry.get("id").and_then(Value::as_str))
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        if !efforts.iter().any(|existing| existing.as_str() == value) {
            efforts.push(value.to_owned());
        }
        if entry
            .get("default")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || entry
                .get("isDefault")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        {
            advertised_default = Some(value.to_owned());
        }
    }
    let current = meta
        .get("reasoningEffort")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .or(advertised_default)
        .or_else(|| efforts.first().cloned());
    Some((efforts, current))
}

fn legacy_effort_option(
    models: Option<&Value>,
    current_model: Option<&str>,
) -> Option<SessionConfigOption> {
    let models = models?;
    let current_model = current_model.map(str::to_owned).or_else(|| {
        models
            .get("currentModelId")
            .and_then(Value::as_str)
            .map(str::to_owned)
    })?;
    let meta = models
        .get("availableModels")?
        .as_array()?
        .iter()
        .find(|model| model.get("modelId").and_then(Value::as_str) == Some(current_model.as_str()))?
        .get("_meta")?;
    let (efforts, current) = model_meta_efforts(meta)?;
    let efforts = super::order_efforts(efforts);
    if efforts.is_empty() {
        return None;
    }
    let current = current
        .filter(|current| efforts.iter().any(|effort| effort == current))
        .unwrap_or_else(|| efforts[0].clone());
    let choices = efforts
        .into_iter()
        .map(|effort| {
            agent_client_protocol::schema::v1::SessionConfigSelectOption::new(
                effort.clone(),
                effort,
            )
        })
        .collect::<Vec<_>>();
    Some(
        SessionConfigOption::select("effort", "Effort", current, choices)
            .category(SessionConfigOptionCategory::ThoughtLevel),
    )
}

fn fill_legacy_efforts(models: &mut [HarnessModel], legacy: Option<&Value>) {
    let Some(available) = legacy
        .and_then(|models| models.get("availableModels"))
        .and_then(Value::as_array)
    else {
        return;
    };
    for entry in models {
        let Some(meta) = available
            .iter()
            .find(|model| model.get("modelId").and_then(Value::as_str) == Some(entry.id.as_str()))
            .and_then(|model| model.get("_meta"))
        else {
            continue;
        };
        let Some((efforts, default_effort)) = model_meta_efforts(meta) else {
            continue;
        };
        entry.efforts = super::order_efforts(efforts);
        entry.default_effort = default_effort;
        entry.efforts_unknown = false;
    }
}

fn legacy_set_current(models: &mut Value, model: Option<&str>, effort: Option<&str>) {
    if let Some(model) = model {
        models["currentModelId"] = json!(model);
    }
    let Some(effort) = effort else {
        return;
    };
    let current = model.map(str::to_owned).or_else(|| {
        models
            .get("currentModelId")
            .and_then(Value::as_str)
            .map(str::to_owned)
    });
    let Some(current) = current else {
        return;
    };
    let Some(available) = models
        .get_mut("availableModels")
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    for entry in available {
        if entry.get("modelId").and_then(Value::as_str) != Some(current.as_str()) {
            continue;
        }
        if let Some(meta) = entry.get_mut("_meta").and_then(Value::as_object_mut) {
            meta.insert("reasoningEffort".to_owned(), json!(effort));
        } else {
            entry["_meta"] = json!({"reasoningEffort": effort});
        }
    }
}

fn select_values(option: &SessionConfigOption) -> (String, Vec<(String, String)>) {
    match &option.kind {
        SessionConfigKind::Select(select) => {
            let choices = match &select.options {
                SessionConfigSelectOptions::Ungrouped(options) => options
                    .iter()
                    .map(|choice| (choice.value.0.to_string(), choice.name.clone()))
                    .collect(),
                SessionConfigSelectOptions::Grouped(groups) => groups
                    .iter()
                    .flat_map(|group| group.options.iter())
                    .map(|choice| (choice.value.0.to_string(), choice.name.clone()))
                    .collect(),
                #[allow(unreachable_patterns)]
                _ => Vec::new(),
            };
            (select.current_value.0.to_string(), choices)
        }
        #[allow(unreachable_patterns)]
        _ => (String::new(), Vec::new()),
    }
}

fn parse_options(value: Option<&Value>) -> Vec<SessionConfigOption> {
    value
        .and_then(Value::as_array)
        .map(|options| {
            options
                .iter()
                .filter_map(|option| serde_json::from_value(option.clone()).ok())
                .collect()
        })
        .unwrap_or_default()
}

/// `params` with the client system prompt, when the agent takes one.
fn with_system_prompt(mut params: Value, system_prompt: Option<&Value>) -> Value {
    if let Some(prompt) = system_prompt {
        params["systemPrompt"] = prompt.clone();
    }
    params
}

/// Claude Code's own subagent tool, under the name it had (`Task`) and the one
/// it has now (`Agent`). A Claude Code thread RustCode runs delegates through
/// the orchestrator's MCP tools (`start_session`, `fan_out`) instead, so its
/// native subagents do not bypass the thread's delegate UI (#3176).
const CLAUDE_CODE_SUBAGENT_TOOLS: [&str; 2] = ["Task", "Agent"];

/// `html_render` only shows the user a page, as writing one in the reply does,
/// so Claude Code never asks before it.
const CLAUDE_CODE_RENDER_TOOL: &str = "mcp__rustcode__html_render";

/// Add Claude Code's subagent tool to a session's `_meta` as disallowed. Only
/// the keys this names are set, so another `_meta` key a caller carries stays,
/// and a `disallowedTools` list already there is extended rather than replaced.
fn disallow_subagent_tool(meta: &mut Value) {
    let Some(meta) = meta.as_object_mut() else {
        return;
    };
    let Some(claude) = meta
        .entry("claudeCode")
        .or_insert_with(|| json!({}))
        .as_object_mut()
    else {
        return;
    };
    let Some(options) = claude
        .entry("options")
        .or_insert_with(|| json!({}))
        .as_object_mut()
    else {
        return;
    };
    let disallowed = options
        .entry("disallowedTools")
        .or_insert_with(|| json!([]));
    let Some(list) = disallowed.as_array_mut() else {
        return;
    };
    for tool in CLAUDE_CODE_SUBAGENT_TOOLS {
        if !list.iter().any(|held| held == tool) {
            list.push(json!(tool));
        }
    }
}

/// `params` with the disallow its harness's session takes, if any. Only
/// `claude-agent-acp` takes one this way: it forwards
/// `_meta.claudeCode.options` to the Claude Agent SDK and merges
/// `disallowedTools` into its own list, which leaves the rustcode MCP server
/// (and with it `start_session` and `fan_out`) alone.
///
/// Without the orchestrator (orchestration off in Settings, or a platform where
/// its socket is not built) there is nothing to delegate through, so Claude
/// Code keeps its own subagent tool rather than losing delegation entirely.
///
/// A project with a command policy also gets the `PreToolUse` hook that
/// enforces it (`docs/command-guard.md`).
fn with_session_meta(
    mut params: Value,
    harness: &ResolvedHarness,
    options: &StartOptions,
) -> Value {
    if harness.id != "claude-code" {
        return params;
    }
    // A project with a command policy gets Claude Code's `PreToolUse` hook
    // that applies it (`crate::command_guard`), unless the session already
    // carries settings of its own.
    let guard = params
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|cwd| crate::command_guard::has_policy(std::path::Path::new(cwd)))
        .and_then(|_| crate::command_guard::claude_code_settings(options.thread_id.as_deref()));
    if options.orchestrator.is_none() && guard.is_none() {
        return params;
    }
    if !params.get("_meta").is_some_and(Value::is_object) {
        params["_meta"] = json!({});
    }
    if let Some(meta) = params.get_mut("_meta") {
        if options.orchestrator.is_some() {
            disallow_subagent_tool(meta);
            if options.client_display.smart_ui == rustcode_core::SmartUi::On {
                set_claude_option_if_absent(meta, "allowedTools", json!([CLAUDE_CODE_RENDER_TOOL]));
            }
        }
        if let Some(settings) = guard {
            set_claude_option_if_absent(meta, "settings", settings);
        }
    }
    params
}

/// Set one of Claude Code's session options in `_meta.claudeCode.options`
/// unless the caller already set it.
fn set_claude_option_if_absent(meta: &mut Value, key: &str, value: Value) {
    let Some(options) = meta
        .as_object_mut()
        .and_then(|meta| {
            meta.entry("claudeCode")
                .or_insert_with(|| json!({}))
                .as_object_mut()
        })
        .and_then(|claude| {
            claude
                .entry("options")
                .or_insert_with(|| json!({}))
                .as_object_mut()
        })
    else {
        return;
    };
    options.entry(key).or_insert(value);
}

/// The MCP servers the child's session gets: the orchestrator when the thread has one, then the
/// workspace's own servers, so a Claude Code or OpenCode thread has the servers Settings · MCP
/// shows (docs/configuration.md). A stdio server is `name`/`command`/`args`/`env`, a remote one
/// `type: "http"`/`url`/`headers`, as ACP's `session/new` takes them. A remote server goes only
/// to a child that advertised `mcpCapabilities.http`, so one that cannot take it still starts; a
/// workspace server named like the orchestrator gives way to it.
fn mcp_servers(options: &StartOptions, http: bool) -> Value {
    let injects_orchestrator = options
        .orchestrator
        .as_ref()
        .is_some_and(|launch| !launch.cli_only);
    let mut servers: Vec<Value> = options
        .orchestrator
        .iter()
        .filter(|launch| !launch.cli_only)
        .map(crate::orchestration::tool_socket::Launch::acp_server)
        .collect();
    for server in &options.mcp {
        if injects_orchestrator && server.name == crate::orchestration::tool_socket::SERVER_NAME {
            crate::dbg_log!(
                "harness MCP: '{}' is the orchestrator's name; skipped",
                server.name
            );
            continue;
        }
        if server.url.is_some() && !http {
            crate::dbg_log!(
                "harness MCP: '{}' is remote and the harness takes no HTTP servers; skipped",
                server.name
            );
            continue;
        }
        servers.push(config_server(server));
    }
    Value::Array(servers)
}

fn config_server(server: &crate::config::McpServerConfig) -> Value {
    let pairs = |map: &std::collections::HashMap<String, String>| {
        Value::Array(
            map.iter()
                .map(|(name, value)| serde_json::json!({"name": name, "value": value}))
                .collect(),
        )
    };
    match &server.url {
        Some(url) => serde_json::json!({
            "type": "http",
            "name": server.name,
            "url": url,
            "headers": pairs(&server.headers),
        }),
        None => serde_json::json!({
            "name": server.name,
            "command": server.command,
            "args": server.args,
            "env": pairs(&server.env),
        }),
    }
}

/// The sign-in command an agent advertised in `initialize`: an `authMethods`
/// entry of type `terminal` runs the harness's own program with its `args`
/// (Perch's `perch login`).
fn terminal_login(harness: &ResolvedHarness, initialized: &Value) -> Option<String> {
    let program = harness.command.first()?;
    initialized
        .get("authMethods")?
        .as_array()?
        .iter()
        .filter(|method| method.get("type").and_then(Value::as_str) == Some("terminal"))
        .find_map(|method| {
            let args = method
                .get("args")?
                .as_array()?
                .iter()
                .map(|arg| arg.as_str().map(str::to_owned))
                .collect::<Option<Vec<_>>>()?;
            Some(
                std::iter::once(program.clone())
                    .chain(args)
                    .collect::<Vec<_>>()
                    .join(" "),
            )
        })
}

/// `error` with what the harness last wrote to stderr: a command that exits
/// before the handshake (a wrong flag, a missing login) says why there, and the
/// handshake error alone is only "connection closed".
async fn with_stderr(error: String, process: Option<&HarnessProcess>) -> String {
    let Some(process) = process else {
        return error;
    };
    // The reader may still be on its way to the last line the child wrote.
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    match process.stderr_tail() {
        Some(tail) => format!("{error}\n{tail}"),
        None => error,
    }
}

impl AcpAdapter {
    pub(crate) async fn connect(
        harness: &ResolvedHarness,
        peer: Arc<RpcPeer>,
        incoming: mpsc::UnboundedReceiver<Incoming>,
        process: Option<HarnessProcess>,
        cwd: &Path,
        options: StartOptions,
        out: OutputSender,
    ) -> Result<Self, String> {
        let state = Arc::new(Mutex::new(State::default()));
        let antigravity = harness.id == "antigravity";
        tokio::spawn(relay(
            incoming,
            Arc::clone(&peer),
            Arc::clone(&state),
            out.clone(),
            antigravity,
        ));
        let prompt_usage = !crate::harness_usage::log_based(&harness.id);
        let describe = |error: RpcError| format!("{}: {}", harness.name, error.describe());
        let initialized = peer
            .request_within(
                "initialize",
                json!({
                    "protocolVersion": 1,
                    "clientCapabilities": {
                        "fs": { "readTextFile": false, "writeTextFile": false },
                        "terminal": false,
                        // Claude Code's adapter then reports its background work.
                        "_meta": super::background::capabilities_meta(),
                    },
                    "clientInfo": { "name": "rustcode", "title": "RustCode", "version": env!("CARGO_PKG_VERSION") },
                }),
                HANDSHAKE_TIMEOUT,
            )
            .await;
        let initialized = match initialized {
            Ok(initialized) => initialized,
            Err(error) => return Err(with_stderr(describe(error), process.as_ref()).await),
        };
        let capabilities = initialized.get("agentCapabilities");
        let load_session = capabilities
            .and_then(|capabilities| capabilities.get("loadSession"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let images = capabilities
            .and_then(|capabilities| capabilities.pointer("/promptCapabilities/image"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let steering = initialized
            .pointer("/_meta/steering/supported")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let supports_fork = capabilities
            .and_then(|capabilities| capabilities.pointer("/sessionCapabilities/fork"))
            .is_some_and(|value| !value.is_null());
        let cwd_text = cwd.to_string_lossy().into_owned();
        let http = capabilities
            .and_then(|capabilities| capabilities.pointer("/mcpCapabilities/http"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let mcp_servers = mcp_servers(&options, http);
        // This harness has no `use_skill`, so it is told where the skills are
        // and which ones the user turned off (#2898). The note is an input:
        // the thread computed it when it started this process. Its own sandbox
        // is not Codex's Windows one, so there is no sandbox note to add;
        // Antigravity hears how it cuts long tool output instead (#4098).
        let instructions = crate::tools::schema::harness_instructions(
            &harness.name,
            options.client_display.visualization_level,
            options.client_display.smart_ui,
            options.skills_note.as_deref(),
            if harness.id == "antigravity" {
                crate::tools::schema::ANTIGRAVITY_OUTPUT_NOTE
            } else {
                ""
            },
        );
        // An agent that takes a client system prompt (Claude Code's adapter)
        // gets where it runs and how RustCode draws replies appended to its own.
        let takes_system_prompt = capabilities
            .and_then(|capabilities| capabilities.pointer("/sessionCapabilities/systemPrompt"))
            .is_some_and(|value| !value.is_null());
        let system_prompt = takes_system_prompt.then(|| {
            json!({
                "mode": "append",
                "content": [{ "type": "text", "text": instructions }],
            })
        });

        let mut native = None;
        // Whether this process created the session. A loaded one already holds
        // the setup text in the agent's own history.
        let mut created = false;
        let mut session = Value::Null;
        if let Some(resume) = options.resume.as_ref().filter(|_| load_session) {
            lock(&state).muted = true;
            let loaded = peer
                .request_within(
                    "session/load",
                    with_system_prompt(
                        with_session_meta(
                            json!({"sessionId": resume, "cwd": cwd_text, "mcpServers": mcp_servers}),
                            harness,
                            &options,
                        ),
                        system_prompt.as_ref(),
                    ),
                    HANDSHAKE_TIMEOUT,
                )
                .await;
            // Let the replay drain before updates count again.
            peer.barrier().await;
            lock(&state).muted = false;
            match loaded {
                Ok(value) => {
                    native = Some(resume.clone());
                    session = value;
                }
                Err(error) => crate::dbg_log!(
                    "harness {}: session/load {resume} failed ({}); starting a new session",
                    harness.id,
                    error.describe()
                ),
            }
        }
        if native.is_none() {
            created = true;
            session = peer
                .request_within(
                    "session/new",
                    with_system_prompt(
                        with_session_meta(
                            json!({"cwd": cwd_text, "mcpServers": mcp_servers}),
                            harness,
                            &options,
                        ),
                        system_prompt.as_ref(),
                    ),
                    HANDSHAKE_TIMEOUT,
                )
                .await
                .map_err(|error| {
                    if error.code == -32000 {
                        let mut text = format!(
                            "{} needs you to sign in first ({})",
                            harness.name,
                            error.describe()
                        );
                        if let Some(login) = terminal_login(harness, &initialized) {
                            text.push_str(&format!(": run `{login}` in a terminal"));
                        }
                        text
                    } else {
                        describe(error)
                    }
                })?;
            native = session
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::to_owned);
        }
        let native_id = native.ok_or_else(|| format!("{} returned no session id", harness.name))?;
        {
            let mut state = lock(&state);
            state.options = parse_options(session.get("configOptions"));
            state.legacy_models = session
                .get("models")
                .cloned()
                .filter(|models| !models.is_null());
            // No `systemPrompt` field on `session/new`: the same text rides at
            // the head of the first prompt instead, once, on this new session.
            if created && !takes_system_prompt {
                let reminder = crate::tools::schema::runtime_reminder(&instructions);
                state.echo_reminder = Some(reminder.clone());
                state.reminder = Some(reminder);
            } else if !created && !takes_system_prompt {
                // A loaded session holds the setup text it was first sent, with
                // the skills note of that day: a skill turned off since would
                // stay on for it. The current note follows once, on the first
                // prompt of this process, so a toggle reaches the thread.
                if let Some(note) = options.skills_note.as_deref() {
                    let reminder = crate::tools::schema::skills_reminder(note);
                    state.echo_reminder = Some(reminder.clone());
                    state.reminder = Some(reminder);
                }
            }
        }
        let adapter = Self {
            peer,
            process,
            native_id,
            state,
            killed: AtomicBool::new(false),
            steering,
            supports_fork,
            out,
            prompt_usage,
            antigravity,
        };
        // Read before the thread's own choice is applied, so each model's
        // default effort is the harness's and not this thread's.
        let has_effort = adapter
            .config_options()
            .iter()
            .any(|option| option.id.0.as_ref() == "effort");
        let models = adapter.models();
        if let Some(model) = options.model {
            let _ = adapter.set_config("model", json!(model)).await;
        }
        // The model the thread runs now answers with its own thought levels:
        // clamped to them, and kept for the next listing.
        let running = adapter.effort_levels();
        if let Some(effort) = options.effort.as_deref() {
            let offered = running.as_ref().map(|(_, efforts, _)| efforts.as_slice());
            let effort = super::clamp_effort(effort, offered.unwrap_or_default())
                .unwrap_or_else(|| effort.to_owned());
            let _ = adapter.set_config("effort", json!(effort)).await;
        }
        super::learn(&harness.id, |learned| {
            learned.resume = Some(load_session);
            learned.images = Some(images);
            learned.steer = Some(steering || antigravity);
            learned.effort = Some(has_effort);
            learned.error = None;
            // Only the model this thread runs has its own efforts here, so a
            // list from a listing is left alone; one learned this way is
            // listed again for the others'.
            if learned.models.is_none() && !models.is_empty() {
                learned.listed_for(&harness.id, models, false);
            }
            if let Some((model, efforts, default_effort)) = running {
                learned.set_model_efforts(&model, efforts, default_effort);
            }
        });
        Ok(adapter)
    }

    pub(crate) fn native_session_id(&self) -> String {
        self.native_id.clone()
    }

    pub(crate) fn is_alive(&self) -> bool {
        !self.killed.load(Ordering::Acquire) && !self.peer.is_closed()
    }

    pub(crate) fn pid(&self) -> Option<u32> {
        self.process.as_ref().and_then(HarnessProcess::pid)
    }

    pub(crate) async fn prompt(&self, prompt: Vec<ContentBlock>) -> Result<StopReason, String> {
        struct PromptGuard {
            state: Arc<Mutex<State>>,
            out: OutputSender,
            antigravity: bool,
            finished: bool,
        }

        impl PromptGuard {
            fn finish(mut self, completed_normally: bool) {
                self.finished = true;
                if let Some(activity) = lock(&self.state)
                    .background
                    .end_prompt(completed_normally, self.antigravity)
                {
                    let _ = self.out.send(Output::Activity(activity));
                }
            }
        }

        impl Drop for PromptGuard {
            fn drop(&mut self) {
                if !self.finished
                    && let Some(activity) = lock(&self.state)
                        .background
                        .end_prompt(false, self.antigravity)
                {
                    let _ = self.out.send(Output::Activity(activity));
                }
            }
        }

        let compact_command = super::compact_noop::is_compact_command(&prompt);
        let mut prompt = prompt;
        let started_activity = {
            let mut state = lock(&self.state);
            state.prompted = true;
            state.compact_reply = (self.antigravity && compact_command).then(String::new);
            // An agent with no client system prompt reads RustCode's setup text
            // here instead: once, at the head of the first prompt (after a
            // leading slash command, which must stay first). The user's own
            // text is already recorded, so this never reaches history.
            if !compact_command && let Some(reminder) = state.reminder.take() {
                super::session::prepend_text(&mut prompt, reminder);
            }
            state.background.begin_prompt()
        };
        if let Some(activity) = started_activity {
            let _ = self.out.send(Output::Activity(activity));
        }
        let prompt_guard = PromptGuard {
            state: Arc::clone(&self.state),
            out: self.out.clone(),
            antigravity: self.antigravity,
            finished: false,
        };
        let answer = self
            .peer
            .request(
                "session/prompt",
                json!({"sessionId": self.native_id, "prompt": prompt}),
            )
            .await;
        // The turn's last updates arrived before its answer; pass them on
        // first.
        self.peer.barrier().await;
        let compact_reply = {
            let mut state = lock(&self.state);
            state.echo_pending.clear();
            state.compact_reply.take()
        };
        let answer = match answer {
            Ok(answer) => answer,
            Err(error) => {
                let described = error.describe();
                if let Some(said) = compact_command
                    .then(|| super::compact_noop::nothing_to_compact(&described))
                    .flatten()
                {
                    let _ = self.out.send(Output::Update(said));
                    prompt_guard.finish(true);
                    return Ok(StopReason::EndTurn);
                }
                return Err(if self.antigravity {
                    prompt_error(&error)
                } else {
                    described
                });
            }
        };
        let stop_reason = answer
            .get("stopReason")
            .cloned()
            .and_then(|reason| serde_json::from_value(reason).ok())
            .unwrap_or(StopReason::EndTurn);
        if let Some(reply) = compact_reply
            && stop_reason == StopReason::EndTurn
        {
            for update in antigravity_compaction(&mut lock(&self.state), &reply) {
                let _ = self.out.send(Output::Update(update));
            }
        }
        let usage = {
            let mut state = lock(&self.state);
            self.prompt_usage
                .then(|| fold_prompt_usage(&mut state, &answer))
                .flatten()
        };
        if let Some(usage) = usage {
            let _ = self
                .out
                .send(Output::Update(SessionUpdate::UsageUpdate(usage)));
        }
        prompt_guard.finish(stop_reason == StopReason::EndTurn);
        Ok(stop_reason)
    }

    pub(crate) fn cancel(&self) {
        self.peer
            .notify("session/cancel", json!({"sessionId": self.native_id}));
    }

    /// Add input to the running turn. Antigravity accepts an additional
    /// `session/prompt` while a prompt is in flight. A rejected steer is queued
    /// by the client.
    pub(crate) async fn steer(&self, prompt: &[ContentBlock]) -> bool {
        if !self.steering {
            if !self.antigravity || !lock(&self.state).background.in_prompt() {
                return false;
            }
            return self
                .peer
                .request_within(
                    "session/prompt",
                    json!({"sessionId": self.native_id, "prompt": prompt}),
                    STEER_TIMEOUT,
                )
                .await
                .is_ok();
        }
        let answer = self
            .peer
            .request_within(
                "_session/steering",
                json!({
                    "sessionId": self.native_id,
                    "prompt": prompt,
                    "_meta": {"steering": {"idleBehavior": "promptRequired"}},
                }),
                STEER_TIMEOUT,
            )
            .await;
        matches!(
            answer,
            Ok(answer)
                if matches!(
                    answer.get("outcome").and_then(Value::as_str),
                    Some("injected" | "queued")
                )
        )
    }

    /// Fork this native ACP session into a new session id when the agent
    /// advertised `sessionCapabilities.fork`. Returns `None` when unsupported
    /// or when the agent rejects the fork so the caller falls back to portable
    /// context handoff.
    pub(crate) async fn fork(&self, cwd: &Path) -> Option<String> {
        if !self.supports_fork {
            return None;
        }
        let answer = self
            .peer
            .request_within(
                "session/fork",
                json!({
                    "sessionId": self.native_id,
                    "cwd": cwd.to_string_lossy(),
                }),
                HANDSHAKE_TIMEOUT,
            )
            .await;
        match answer {
            Ok(answer) => answer
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::to_owned),
            Err(error) => {
                crate::dbg_log!("ACP session/fork failed: {}", error.describe());
                None
            }
        }
    }

    /// Why a listing found no models: what the session offered instead, and
    /// the agent's last stderr lines. `agy` answers a session it cannot fully
    /// set up (a login the app cannot read) with no model choice at all.
    pub(crate) async fn no_models_reason(&self, name: &str) -> String {
        let offered = {
            let state = lock(&self.state);
            let ids: Vec<String> = state
                .options
                .iter()
                .map(|option| option.id.0.to_string())
                .collect();
            let options = if ids.is_empty() {
                "no config options".to_owned()
            } else {
                format!("config options without a model ({})", ids.join(", "))
            };
            let models = match &state.legacy_models {
                None => "no models list",
                Some(models) => match models.get("availableModels").and_then(Value::as_array) {
                    Some(list) if !list.is_empty() => "a models list RustCode could not read",
                    _ => "an empty models list",
                },
            };
            format!("{options} and {models}")
        };
        let error = format!("{name} started but offered no models: its new session had {offered}.");
        crate::dbg_log!("{error}");
        with_stderr(error, self.process.as_ref()).await
    }

    pub(crate) fn config_options(&self) -> Vec<SessionConfigOption> {
        mapped_options(&lock(&self.state))
    }

    pub(crate) async fn set_config(
        &self,
        id: &str,
        value: Value,
    ) -> Result<Vec<SessionConfigOption>, String> {
        let (theirs, has_legacy, current_model, has_effort_option) = {
            let state = lock(&self.state);
            let options = mapped_options(&state);
            let current_model = options
                .iter()
                .find(|option| option.id.0.as_ref() == "model")
                .map(select_values)
                .map(|(current, _)| current)
                .filter(|current| !current.is_empty());
            (
                their_id(&state.options, id),
                state.legacy_models.is_some(),
                current_model,
                options
                    .iter()
                    .any(|option| option.id.0.as_ref() == "effort"),
            )
        };
        // The levels this model really takes: a level it does not offer (it
        // was picked from the union while the model was still unknown) goes
        // out as the closest one it does.
        let value = match (id, value.as_str()) {
            ("effort", Some(effort)) => {
                let offered = Self::effort_choices(&self.config_options())
                    .map(|(_, offered)| offered)
                    .unwrap_or_default();
                match super::clamp_effort(effort, &offered) {
                    Some(clamped) => json!(clamped),
                    None => value,
                }
            }
            _ => value,
        };
        if let Some(theirs) = theirs {
            let mut params =
                json!({"sessionId": self.native_id, "configId": theirs, "value": value});
            if value.is_boolean() {
                params["type"] = json!("boolean");
            }
            let answer = self
                .peer
                .request("session/set_config_option", params)
                .await
                .map_err(|error| error.describe())?;
            let options = parse_options(answer.get("configOptions"));
            let mut state = lock(&self.state);
            if !options.is_empty() {
                state.options = options;
            }
            if let Some(models) = state.legacy_models.as_mut() {
                legacy_set_current(
                    models,
                    if id == "model" { value.as_str() } else { None },
                    if id == "effort" { value.as_str() } else { None },
                );
            }
            drop(state);
            return Ok(self.config_options());
        }
        if has_legacy && id == "model" {
            let model = value.as_str().unwrap_or_default().to_owned();
            let answer = self
                .peer
                .request(
                    "session/set_model",
                    json!({"sessionId": self.native_id, "modelId": model}),
                )
                .await
                .map_err(|error| error.describe())?;
            let options = parse_options(answer.get("configOptions"));
            let mut state = lock(&self.state);
            if !options.is_empty() {
                state.options = options;
            }
            if let Some(models) = state.legacy_models.as_mut() {
                legacy_set_current(models, Some(&model), None);
            }
            drop(state);
            return Ok(self.config_options());
        }
        if has_legacy && id == "effort" && has_effort_option {
            let effort = value
                .as_str()
                .ok_or_else(|| "effort must be a string".to_owned())?
                .to_owned();
            let model = current_model.ok_or_else(|| "unknown config option 'effort'".to_owned())?;
            let answer = self
                .peer
                .request(
                    "session/set_model",
                    json!({
                        "sessionId": self.native_id,
                        "modelId": model,
                        "_meta": {"reasoningEffort": effort},
                    }),
                )
                .await
                .map_err(|error| error.describe())?;
            let options = parse_options(answer.get("configOptions"));
            let mut state = lock(&self.state);
            if !options.is_empty() {
                state.options = options;
            }
            if let Some(models) = state.legacy_models.as_mut() {
                legacy_set_current(models, Some(&model), Some(&effort));
            }
            drop(state);
            return Ok(self.config_options());
        }
        Err(format!("unknown config option '{id}'"))
    }

    pub(crate) fn model_and_effort(&self) -> (Option<String>, Option<String>) {
        let options = self.config_options();
        let current = |id: &str| {
            options
                .iter()
                .find(|option| option.id.0.as_ref() == id)
                .map(|option| select_values(option).0)
                .filter(|value| !value.is_empty())
        };
        (current("model"), current("effort"))
    }

    /// Keep the efforts of the model this session runs (`docs/harnesses.md`):
    /// a model a thread started or switched to knows its own levels from now
    /// on, without the listing asking for it.
    pub(crate) fn learn_efforts(&self, harness: &str) {
        if let Some((model, efforts, default_effort)) = self.effort_levels() {
            super::learn_model_efforts(harness, &model, efforts, default_effort);
        }
    }

    /// The effort option's own id, the level the session runs with and the
    /// levels the session's model offers.
    fn effort_choices(options: &[SessionConfigOption]) -> Option<(String, Vec<String>)> {
        let index = (0..options.len()).find(|index| our_id(options, *index) == "effort")?;
        let (current, choices) = select_values(&options[index]);
        Some((
            current,
            choices.into_iter().map(|(value, _)| value).collect(),
        ))
    }

    /// The model the session runs and the efforts it itself offers, as the
    /// harness just reported them: an empty list means it takes no effort.
    fn effort_levels(&self) -> Option<(String, Vec<String>, Option<String>)> {
        let options = self.config_options();
        let model = self.model_and_effort().0?;
        let (efforts, default_effort) = match Self::effort_choices(&options) {
            Some((current, efforts)) => (
                super::order_efforts(efforts),
                Some(current).filter(|current| !current.is_empty()),
            ),
            None => (Vec::new(), None),
        };
        Some((model, efforts, default_effort))
    }

    /// Note `efforts` as the ones `model` offers.
    fn mark_efforts(
        models: &mut [HarnessModel],
        model: &str,
        efforts: Vec<String>,
        default_effort: Option<String>,
    ) {
        if let Some(entry) = models.iter_mut().find(|entry| entry.id == model) {
            entry.efforts = super::order_efforts(efforts);
            entry.default_effort = default_effort;
            entry.efforts_unknown = false;
        }
    }

    /// The catalog as a session that has just started or switched model
    /// describes it: the model it runs with its own efforts, the others with
    /// the union of what the harness is known to offer (`efforts_unknown`).
    pub(crate) fn models(&self) -> Vec<HarnessModel> {
        let options = self.config_options();
        let Some(index) = (0..options.len()).find(|index| our_id(&options, *index) == "model")
        else {
            return Vec::new();
        };
        let (current, choices) = select_values(&options[index]);
        let mut models = choices
            .into_iter()
            .map(|(id, name)| HarnessModel {
                id,
                name,
                efforts: Vec::new(),
                default_effort: None,
                efforts_unknown: true,
                fast: false,
            })
            .collect::<Vec<_>>();
        let legacy = lock(&self.state).legacy_models.clone();
        fill_legacy_efforts(&mut models, legacy.as_ref());
        match self.effort_levels() {
            Some((model, efforts, default_effort)) => {
                Self::mark_efforts(&mut models, &model, efforts, default_effort);
            }
            // The model runs with no thought level beside it: it takes none.
            None => Self::mark_efforts(&mut models, &current, Vec::new(), None),
        }
        super::refresh_unknown_efforts(&mut models, self.model_and_effort().1.as_deref());
        models
    }

    /// The catalog with the models the app shows asked for their own efforts.
    ///
    /// An ACP agent reports the thought level option of the model the session
    /// runs, so a model is selected to read its own; the session's model goes
    /// back afterwards. Probing is bounded ([`PROBE_LIMIT`] models,
    /// [`PROBE_BUDGET`]): the model the session runs, then `preferred` (the
    /// model a setting or a thread uses), then the catalog in the order the
    /// picker shows it, skipping what `known` already knows. A model left
    /// unprobed says `efforts_unknown` and carries the union of the known
    /// levels; a thread that picks it learns its own then. The session is the
    /// engine's scratch listing session ([`super::session::list_models`]),
    /// never a user's thread.
    pub(crate) async fn probed_models(
        &self,
        known: &[HarnessModel],
        preferred: &[String],
    ) -> Vec<HarnessModel> {
        self.probe_models(known, preferred, PROBE_LIMIT, PROBE_BUDGET)
            .await
    }

    async fn probe_models(
        &self,
        known: &[HarnessModel],
        preferred: &[String],
        limit: usize,
        budget: std::time::Duration,
    ) -> Vec<HarnessModel> {
        let options = self.config_options();
        let Some(index) = (0..options.len()).find(|index| our_id(&options, *index) == "model")
        else {
            return Vec::new();
        };
        let (current, choices) = select_values(&options[index]);
        let mut models = choices
            .into_iter()
            .map(|(id, name)| HarnessModel {
                id,
                name,
                efforts: Vec::new(),
                default_effort: None,
                efforts_unknown: true,
                fast: false,
            })
            .collect::<Vec<_>>();
        // What a listing or a model a thread ran already knows is kept.
        for entry in models.iter_mut() {
            let previous = known
                .iter()
                .find(|previous| previous.id == entry.id && !previous.efforts_unknown);
            if let Some(previous) = previous {
                entry.efforts = super::order_efforts(previous.efforts.clone());
                entry.default_effort = previous.default_effort.clone();
                entry.efforts_unknown = false;
            }
        }
        let legacy = lock(&self.state).legacy_models.clone();
        fill_legacy_efforts(&mut models, legacy.as_ref());
        if let Some((model, efforts, default_effort)) = self.effort_levels() {
            Self::mark_efforts(&mut models, &model, efforts, default_effort);
        }
        let mut want = vec![current.clone()];
        want.extend(preferred.iter().cloned());
        want.extend(models.iter().map(|entry| entry.id.clone()));
        let started = std::time::Instant::now();
        let mut probed = 0;
        for model in want {
            if probed >= limit || started.elapsed() >= budget {
                break;
            }
            let unknown = models
                .iter()
                .find(|entry| entry.id == model)
                .is_some_and(|entry| entry.efforts_unknown && entry.id != current);
            if !unknown {
                continue;
            }
            probed += 1;
            let Ok(options) = self.set_config("model", json!(model)).await else {
                continue;
            };
            let (efforts, default_effort) = match Self::effort_choices(&options) {
                Some((current, efforts)) => (efforts, Some(current)),
                None => (Vec::new(), None),
            };
            Self::mark_efforts(
                &mut models,
                &model,
                efforts,
                default_effort.filter(|effort| !effort.is_empty()),
            );
        }
        if probed > 0 && !current.is_empty() {
            let _ = self.set_config("model", json!(current)).await;
        }
        // The level the session runs with now, for the models still unknown.
        super::refresh_unknown_efforts(&mut models, self.model_and_effort().1.as_deref());
        models
    }

    pub(crate) fn kill(&self) {
        self.killed.store(true, Ordering::Release);
        if let Some(process) = &self.process {
            process.kill();
        }
    }
}

const FAILURE_DETAIL_BYTES: usize = 2048;

fn failure_detail(text: &str) -> String {
    let text = crate::network::output::sanitize_tool_output(text);
    let text = crate::data_store::redact::redact_bearer(&text);
    let text = crate::orchestration::secret::redact(&text).unwrap_or(text);
    if crate::network::output::literal_credential_rule(&text).is_some() {
        return "[REDACTED]".to_owned();
    }
    crate::data_store::redact::clip_text(text.trim(), FAILURE_DETAIL_BYTES)
}

fn prompt_error(error: &RpcError) -> String {
    let code = error.code;
    let message = failure_detail(&error.message);
    match error.data.as_ref().filter(|data| !data.is_null()) {
        Some(data) => {
            let data = crate::data_store::redact::redact(data);
            let detail = failure_detail(data.as_str().unwrap_or(&data.to_string()));
            format!("Antigravity ACP error ({code}): {message} — {detail}")
        }
        None => format!("Antigravity ACP error ({code}): {message}"),
    }
}

/// Project a failed call's output onto the existing activity card fields.
/// Antigravity cuts a long tool result down to a preview and saves the rest
/// in its own folder, naming the file in the preview's first line (#4098).
/// The path goes on the tool row as `_meta.rustcode.fullOutputArtifact`, so
/// the app can open the whole output.
fn mark_saved_output(update: &mut Value) {
    if !matches!(
        update["sessionUpdate"].as_str(),
        Some("tool_call" | "tool_call_update")
    ) {
        return;
    }
    let from_content = update["content"].as_array().and_then(|blocks| {
        blocks.iter().find_map(|block| {
            block
                .pointer("/content/text")
                .and_then(Value::as_str)
                .and_then(super::transcript::saved_output_path)
        })
    });
    let Some(path) = from_content.or_else(|| {
        let raw = &update["rawOutput"];
        raw.as_str()
            .or_else(|| raw["content"].as_str())
            .or_else(|| raw["output"].as_str())
            .and_then(super::transcript::saved_output_path)
    }) else {
        return;
    };
    let Some(object) = update.as_object_mut() else {
        return;
    };
    let meta = object.entry("_meta").or_insert_with(|| json!({}));
    if !meta.is_object() {
        *meta = json!({});
    }
    let rustcode = meta
        .as_object_mut()
        .expect("meta is an object")
        .entry("rustcode")
        .or_insert_with(|| json!({}));
    if !rustcode.is_object() {
        *rustcode = json!({});
    }
    rustcode
        .as_object_mut()
        .expect("rustcode meta is an object")
        .insert("fullOutputArtifact".to_owned(), Value::String(path));
}

fn normalize_tool_failure(update: &mut Value) {
    if !matches!(
        update["sessionUpdate"].as_str(),
        Some("tool_call" | "tool_call_update")
    ) || update["status"] != "failed"
    {
        return;
    }
    let raw = &update["rawOutput"];
    let exit_code = update
        .pointer("/_meta/terminal_exit/exit_code")
        .and_then(Value::as_i64)
        .or_else(|| super::transcript::raw_exit_code(raw));
    let reason = ["reason", "error", "message", "stderr", "content", "output"]
        .iter()
        .find_map(|key| {
            let value = &raw[*key];
            value
                .as_str()
                .or_else(|| value["message"].as_str())
                .filter(|text| !text.trim().is_empty())
        })
        .or_else(|| raw.as_str().filter(|text| !text.trim().is_empty()))
        .map(failure_detail);
    if let Some(blocks) = update.get_mut("content").and_then(Value::as_array_mut) {
        let mut remaining = FAILURE_DETAIL_BYTES;
        for block in blocks {
            if let Some(text) = block.pointer_mut("/content/text")
                && let Some(value) = text.as_str()
            {
                let safe = failure_detail(value);
                let clipped = crate::data_store::redact::clip_text(&safe, remaining);
                remaining -= clipped.len();
                *text = Value::String(clipped);
            }
        }
    }
    let mut output = serde_json::Map::new();
    if let Some(reason) = reason {
        output.insert("content".to_owned(), Value::String(reason));
    }
    if let Some(code) = exit_code {
        output.insert("exitCode".to_owned(), json!(code));
    }
    if let Some(duration) = update["rawOutput"]["durationMs"].as_u64() {
        output.insert("durationMs".to_owned(), json!(duration));
    }
    if output.is_empty() {
        update
            .as_object_mut()
            .expect("tool update is an object")
            .remove("rawOutput");
    } else {
        update["rawOutput"] = Value::Object(output);
    }
}

/// Handle what the child sends: updates go out, permission requests are
/// asked, anything else is refused.
async fn relay(
    mut incoming: mpsc::UnboundedReceiver<Incoming>,
    peer: Arc<RpcPeer>,
    state: Arc<Mutex<State>>,
    out: OutputSender,
    antigravity: bool,
) {
    let pending_permissions = Arc::new(AtomicUsize::new(0));
    let permission_done = Arc::new(Notify::new());
    let mut last_was_message = false;
    loop {
        let settle_after = {
            let state = lock(&state);
            if state.background.implicit_turn_running()
                && pending_permissions.load(Ordering::Acquire) == 0
            {
                if last_was_message {
                    Some(IMPLICIT_TURN_MESSAGE_SETTLE)
                } else if !state.background.has_open_tools() {
                    Some(IMPLICIT_TURN_QUIET_SETTLE)
                } else {
                    None
                }
            } else {
                None
            }
        };
        let message = match settle_after {
            Some(delay) => {
                tokio::select! {
                    message = incoming.recv() => match message {
                        Some(message) => message,
                        None => break,
                    },
                    () = permission_done.notified() => continue,
                    () = tokio::time::sleep(delay) => {
                        if pending_permissions.load(Ordering::Acquire) == 0
                            && let Some(activity) = lock(&state)
                                .background
                                .settle_implicit_turn(antigravity)
                        {
                            let _ = out.send(Output::Activity(activity));
                        }
                        last_was_message = false;
                        continue;
                    }
                }
            }
            None => {
                tokio::select! {
                    message = incoming.recv() => match message {
                        Some(message) => message,
                        None => break,
                    },
                    () = permission_done.notified() => continue,
                }
            }
        };
        match message {
            Incoming::Notification { method, params } if method == "session/update" => {
                // Anything the agent sends means it is alive, even when it
                // becomes no update of its own (`watchdog`).
                if lock(&state).muted {
                    let _ = out.send(Output::Heartbeat);
                    continue;
                }
                let Some(mut update) = params.get("update").cloned() else {
                    let _ = out.send(Output::Heartbeat);
                    continue;
                };
                if super::background::Background::is_task_update(&update) {
                    let effects = lock(&state).background.apply(&update);
                    let mut spoke = false;
                    if let Some(update) = effects.update {
                        let _ = out.send(Output::Update(update));
                        spoke = true;
                    }
                    if let Some(activity) = effects.activity {
                        let _ = out.send(Output::Activity(activity));
                        spoke = true;
                    }
                    if !spoke {
                        let _ = out.send(Output::Heartbeat);
                    }
                    continue;
                }
                // Text before any prompt is the agent's startup banner, not a reply: Pi lists its
                // context files and every skill here. It would open the thread and fill handoffs.
                if !lock(&state).prompted
                    && update.get("sessionUpdate").and_then(Value::as_str)
                        == Some("agent_message_chunk")
                {
                    let _ = out.send(Output::Heartbeat);
                    continue;
                }
                if antigravity {
                    normalize_tool_failure(&mut update);
                    mark_saved_output(&mut update);
                }
                let update = match serde_json::from_value::<SessionUpdate>(update) {
                    Ok(update) => update,
                    Err(error) => {
                        crate::dbg_log!("harness sent an update RustCode does not know: {error}");
                        let _ = out.send(Output::Heartbeat);
                        continue;
                    }
                };
                let update = match update {
                    SessionUpdate::UserMessageChunk(mut chunk)
                        if lock(&state).echo_reminder.is_some() =>
                    {
                        let ContentBlock::Text(text) = &mut chunk.content else {
                            let _ =
                                out.send(Output::Update(SessionUpdate::UserMessageChunk(chunk)));
                            continue;
                        };
                        let mut state = lock(&state);
                        let reminder = state.echo_reminder.clone().unwrap_or_default();
                        let kept =
                            strip_runtime_echo(&text.text, &mut state.echo_pending, &reminder);
                        drop(state);
                        match kept {
                            Some(kept) => {
                                text.text = kept;
                                SessionUpdate::UserMessageChunk(chunk)
                            }
                            // All of it was RustCode's block: no user message.
                            None => {
                                let _ = out.send(Output::Heartbeat);
                                continue;
                            }
                        }
                    }
                    SessionUpdate::ConfigOptionUpdate(changed) => {
                        let mut state = lock(&state);
                        state.options = changed.config_options;
                        SessionUpdate::ConfigOptionUpdate(
                            agent_client_protocol::schema::v1::ConfigOptionUpdate::new(
                                mapped_options(&state),
                            ),
                        )
                    }
                    SessionUpdate::UsageUpdate(usage) => {
                        SessionUpdate::UsageUpdate(with_totals(&mut lock(&state), usage))
                    }
                    other => other,
                };
                if let SessionUpdate::AgentMessageChunk(chunk) = &update
                    && let ContentBlock::Text(text) = &chunk.content
                    && let Some(reply) = lock(&state).compact_reply.as_mut()
                {
                    reply.push_str(&text.text);
                }
                match &update {
                    SessionUpdate::AgentMessageChunk(_) => last_was_message = true,
                    SessionUpdate::AgentThoughtChunk(_)
                    | SessionUpdate::ToolCall(_)
                    | SessionUpdate::ToolCallUpdate(_)
                    | SessionUpdate::Plan(_) => last_was_message = false,
                    _ => {}
                }
                let activity = {
                    let mut state = lock(&state);
                    state
                        .prompted
                        .then(|| state.background.observe_update(&update, antigravity))
                        .flatten()
                };
                // Ordering matters: when an autonomous turn wakes up (`running`),
                // open its live turn before forwarding the update; when a terminal
                // `usage_update` ends it (`waiting`/`idle`), forward the usage
                // before closing and persisting the turn.
                if let Some(activity) = activity {
                    if activity.state == "running" {
                        let _ = out.send(Output::Activity(activity));
                        let _ = out.send(Output::Update(update));
                    } else {
                        let _ = out.send(Output::Update(update));
                        let _ = out.send(Output::Activity(activity));
                    }
                } else {
                    let _ = out.send(Output::Update(update));
                }
            }
            Incoming::Notification { .. } => {}
            Incoming::Barrier(done) => {
                let _ = done.send(());
            }
            Incoming::Request { id, method, params } if method == "session/request_permission" => {
                let request = match serde_json::from_value::<RequestPermissionRequest>(params) {
                    Ok(request) => request,
                    Err(error) => {
                        peer.respond(
                            id,
                            Err(RpcError {
                                code: -32602,
                                message: format!("invalid permission request: {error}"),
                                data: None,
                            }),
                        );
                        continue;
                    }
                };
                let activity = {
                    let mut state = lock(&state);
                    state
                        .prompted
                        .then(|| state.background.observe_permission())
                        .flatten()
                };
                if let Some(activity) = activity {
                    let _ = out.send(Output::Activity(activity));
                }
                last_was_message = false;
                let (reply, answer) = oneshot::channel();
                if out
                    .send(Output::Permission {
                        request,
                        reply,
                        cancellation: None,
                    })
                    .is_err()
                {
                    let response =
                        RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled);
                    peer.respond(
                        id,
                        Ok(serde_json::to_value(response).unwrap_or(Value::Null)),
                    );
                    continue;
                }
                pending_permissions.fetch_add(1, Ordering::AcqRel);
                let pending = Arc::clone(&pending_permissions);
                let done = Arc::clone(&permission_done);
                let peer = Arc::clone(&peer);
                tokio::spawn(async move {
                    let response = answer.await.unwrap_or_else(|_| {
                        RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
                    });
                    pending.fetch_sub(1, Ordering::AcqRel);
                    done.notify_one();
                    peer.respond(
                        id,
                        Ok(serde_json::to_value(response).unwrap_or(Value::Null)),
                    );
                });
            }
            Incoming::Request { id, method, .. } => {
                peer.respond(id, Err(RpcError::method_not_found(&method)));
            }
        }
    }
    if let Some(activity) = lock(&state).background.disconnect() {
        let _ = out.send(Output::Activity(activity));
    }
}

#[cfg(test)]
#[path = "acp_child_tests.rs"]
pub(crate) mod tests;

#[cfg(test)]
#[path = "acp_child_orchestration_tests.rs"]
mod orchestration_tests;

#[cfg(test)]
mod antigravity_compaction_tests {
    use super::*;

    fn wire(updates: Vec<SessionUpdate>) -> Vec<Value> {
        updates
            .into_iter()
            .map(|update| serde_json::to_value(update).unwrap())
            .collect()
    }

    fn measured() -> State {
        State {
            window: Some((483_049, 1_048_576)),
            ..State::default()
        }
    }

    #[test]
    fn a_silent_compaction_is_a_notice_and_clears_the_stale_gauge() {
        let mut state = measured();
        let updates = wire(antigravity_compaction(&mut state, ""));
        assert_eq!(updates[0]["_meta"]["rustcode"]["phase"], "completed");
        assert_eq!(updates[1]["sessionUpdate"], "usage_update");
        assert_eq!(updates[1]["used"], 0);
        assert_eq!(updates[1]["size"], 1_048_576);
        assert_eq!(state.window, Some((0, 1_048_576)));
    }

    #[test]
    fn a_compaction_refused_for_quota_is_a_failure_that_keeps_the_gauge() {
        let mut state = measured();
        let reply = "\n⚠ Individual quota reached. Resets in 1h6m18s.\n";
        let updates = wire(antigravity_compaction(&mut state, reply));
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0]["_meta"]["rustcode"]["phase"], "failed");
        assert_eq!(
            updates[0]["content"]["text"],
            "Context compaction failed: Individual quota reached. Resets in 1h6m18s."
        );
        assert_eq!(state.window, Some((483_049, 1_048_576)));
    }
}
