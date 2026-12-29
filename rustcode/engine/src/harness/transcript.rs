//! The transcript of a thread on an external harness, recorded as the
//! thread's `history.json` so the thread list, search and `session/load`
//! work for every harness.
//!
//! | Live update | Recorded as |
//! | --- | --- |
//! | message and thought chunks | an `assistant` message (`<think>` for thoughts) |
//! | `tool_call` | an `assistant` message naming the call, then a `tool` message |
//! | `tool_call_update` | changes that `tool` message in place: status, output |
//! | `plan` | one `tool` message per turn (`tool_name` `plan`), a checklist |
//! | `usage_update` | kept as the thread's latest usage |
//!
//! A tool message's `tool_result.tool_name` is the ACP tool kind. Its content
//! is the output, wherever the harness put it: `content` text and diffs, the
//! `terminal_output` deltas Pi sends for a shell command (with its exit code
//! in `terminal_exit`), or the structured `rawOutput` Codex and Claude Code
//! use for MCP and other non-terminal tools. Output is bounded exactly like a
//! built-in tool result — one message, with the full text in
//! `tool_output/` when it does not fit — so a replay or a post-mortem has the
//! same evidence as a native turn. Images and other binary payloads stay out
//! of the text; a finished call's pictures are stored and named on its record
//! (`tool_images.rs`), and a replay sends them back by file.

use agent_client_protocol::schema::v1::{
    ContentBlock, Meta, Plan, PlanEntry, PlanEntryPriority, PlanEntryStatus, SessionUpdate,
    TextContent, ToolCall, ToolCallContent, ToolCallLocation, ToolCallStatus, ToolCallUpdate,
    ToolCallUpdateFields, ToolKind,
};
use rustcode_core::ChatMessage;
use rustcode_core::{ToolCallRef, ToolResultRecord};
use serde_json::Value;
use std::collections::HashMap;

const PLAN_TOOL: &str = "plan";
const PLAN_ID_PREFIX: &str = "plan:";

/// While a turn runs, one tool's output is accumulated up to this much before
/// it is bounded for the message: enough that the live card keeps streaming,
/// small enough that a runaway command cannot grow history without bound. The
/// final message keeps the built-in limit (50 KiB or 1000 lines, the rest in
/// `tool_output/`), applied when the turn ends.
const TOOL_OUTPUT_ACCUMULATION_LIMIT: usize = 256 * 1024;

/// Where one recorded tool call lives in `history`.
#[derive(Debug, Clone, Copy)]
struct ToolSlot {
    /// The `assistant` message naming the call.
    call: usize,
    /// The `tool` message holding its result.
    result: usize,
    started: Option<(std::time::Instant, chrono::DateTime<chrono::Utc>)>,
    /// A terminal-backed call, whose title is the shell command it runs: Pi
    /// sends its bash command only as the title, never as raw input.
    title_is_command: bool,
    /// The raw input named the command, which the title never overrides.
    command_from_input: bool,
}

#[derive(Default)]
pub(crate) struct Transcript {
    pub history: Vec<ChatMessage>,
    reply: String,
    live: bool,
    pub tool_metrics: HashMap<usize, (String, i64)>,
    /// The harness's own name for each tool call (`Bash`,
    /// `mcp__rustcode__wait_session`, a Codex item type), by `tool` message
    /// index. The message keeps the ACP kind; this is for the data store.
    pub tool_names: HashMap<usize, String>,
    thought: String,
    /// Tool call id → where its two messages are.
    tools: HashMap<String, ToolSlot>,
    /// This turn's plan message.
    plan: Option<usize>,
    /// The latest `usage_update`, as JSON.
    pub usage: Option<serde_json::Value>,
    /// Number of usage updates observed, including repeated identical values.
    pub usage_revision: u64,
}

impl Transcript {
    pub(crate) fn usage_since(&self, revision: u64) -> Option<serde_json::Value> {
        (self.usage_revision != revision)
            .then(|| self.usage.clone())
            .flatten()
    }

    pub(crate) fn new(history: Vec<ChatMessage>) -> Self {
        Self {
            history,
            ..Self::default()
        }
    }

    pub(crate) fn observe(&mut self, update: &SessionUpdate) {
        match update {
            SessionUpdate::AgentMessageChunk(chunk) => {
                let phase = super::compaction::phase(chunk.meta.as_ref());
                if let ContentBlock::Text(text) = &chunk.content {
                    if phase == Some("completed") {
                        let reply = self.take_reply();
                        self.history.extend(reply);
                        self.history
                            .push(ChatMessage::new(super::compaction::ROLE, text.text.clone()));
                        return;
                    }
                    if phase.is_some() {
                        return;
                    }
                    self.reply.push_str(&text.text);
                }
            }
            SessionUpdate::AgentThoughtChunk(chunk) => {
                if let ContentBlock::Text(text) = &chunk.content {
                    self.thought.push_str(&text.text);
                }
            }
            SessionUpdate::ToolCall(call) => self.tool_call(call),
            SessionUpdate::ToolCallUpdate(update) => {
                let id = update.tool_call_id.0.to_string();
                if !self.tools.contains_key(&id) {
                    // An update for a call never announced: record it once it
                    // says what it is.
                    let Some(title) = update.fields.title.clone() else {
                        return;
                    };
                    self.start_tool(&id, &title);
                }
                self.apply(&id, &update.fields, update.meta.as_ref());
            }
            SessionUpdate::Plan(plan) => self.plan(plan),
            SessionUpdate::UsageUpdate(_) => {
                self.usage = serde_json::to_value(update).ok();
                self.usage_revision = self.usage_revision.saturating_add(1);
            }
            _ => {}
        }
    }

    fn tool_call(&mut self, call: &ToolCall) {
        let id = call.tool_call_id.0.to_string();
        if !self.tools.contains_key(&id) {
            self.start_tool(&id, &call.title);
        }
        let mut fields = ToolCallUpdateFields::new()
            .title(call.title.clone())
            .kind(call.kind)
            .status(call.status)
            .content(call.content.clone())
            .locations(call.locations.clone());
        if let Some(input) = &call.raw_input {
            fields = fields.raw_input(input.clone());
        }
        if let Some(output) = &call.raw_output {
            fields = fields.raw_output(output.clone());
        }
        self.apply(&id, &fields, call.meta.as_ref());
    }

    /// Close the text so far into an `assistant` message that names the
    /// call, then add its `tool` message.
    fn start_tool(&mut self, id: &str, title: &str) {
        let mut message = self
            .take_reply()
            .unwrap_or_else(|| ChatMessage::new("assistant", ""));
        message.tool_calls.push(ToolCallRef {
            id: id.to_owned(),
            name: title.to_owned(),
            arguments: "{}".to_owned(),
        });
        self.history.push(message);
        let call = self.history.len() - 1;
        let mut result = ChatMessage::new("tool", "");
        result.tool_call_id = Some(id.to_owned());
        result.tool_result = Some(ToolResultRecord {
            tool_name: kind_name(ToolKind::Other),
            pending: true,
            ..ToolResultRecord::default()
        });
        self.history.push(result);
        self.tools.insert(
            id.to_owned(),
            ToolSlot {
                call,
                result: self.history.len() - 1,
                started: self
                    .live
                    .then(|| (std::time::Instant::now(), chrono::Utc::now())),
                title_is_command: false,
                command_from_input: false,
            },
        );
    }

    fn apply(&mut self, id: &str, fields: &ToolCallUpdateFields, meta: Option<&Meta>) {
        let Some(slot) = self.tools.get(id).copied() else {
            return;
        };
        if let Some(reference) = self.history[slot.call]
            .tool_calls
            .iter_mut()
            .find(|reference| reference.id == id)
        {
            if let Some(title) = &fields.title {
                reference.name = title.clone();
            }
            if let Some(input) = &fields.raw_input {
                reference.arguments = input.to_string();
            }
        }
        if matches!(
            fields.status,
            Some(ToolCallStatus::Completed | ToolCallStatus::Failed)
        ) && !self.tool_metrics.contains_key(&slot.result)
            && let Some((started, at)) = slot.started
        {
            let duration = fields
                .raw_output
                .as_ref()
                .and_then(|output| output.get("durationMs"))
                .and_then(Value::as_i64)
                .filter(|duration| *duration >= 0)
                .unwrap_or_else(|| started.elapsed().as_millis().min(i64::MAX as u128) as i64);
            self.tool_metrics
                .insert(slot.result, (at.to_rfc3339(), duration));
        }
        // The output, from wherever this harness delivers it.
        let failure_reason = fields
            .raw_output
            .as_ref()
            .filter(|_| fields.status == Some(ToolCallStatus::Failed))
            .and_then(|raw| raw.get("content"))
            .and_then(Value::as_str)
            .filter(|reason| !reason.is_empty());
        let snapshot = failure_reason.map(str::to_owned).or_else(|| {
            fields
                .content
                .as_deref()
                .map(summary)
                .filter(|text| !text.is_empty())
        });
        let terminal_delta = meta.and_then(terminal_output);
        let raw = fields
            .raw_output
            .as_ref()
            .and_then(raw_output_text)
            .filter(|text| !text.is_empty());
        let exit_code = meta
            .and_then(terminal_exit)
            .or_else(|| fields.raw_output.as_ref().and_then(raw_exit_code));

        let message = &mut self.history[slot.result];
        if let Some(text) = snapshot {
            // A harness sends the whole output each time for a non-terminal
            // tool, so this replaces rather than appends.
            message.content = text;
        } else if let Some(delta) = terminal_delta {
            // A terminal streams deltas: append, bounded while the turn runs.
            append_capped(&mut message.content, &delta, TOOL_OUTPUT_ACCUMULATION_LIMIT);
        } else if let Some(text) = raw
            && message.content.is_empty()
        {
            // Structured output for an MCP or dynamic tool, which carries no
            // card text of its own.
            message.content = text;
        }
        let failure_text = (fields.status == Some(ToolCallStatus::Failed))
            .then(|| {
                failure_reason
                    .map(str::to_owned)
                    .or_else(|| fields.content.as_deref().map(summary))
            })
            .flatten();
        let exit_code = exit_code.or_else(|| failure_text.as_deref().and_then(text_exit_code));
        let saved_output = saved_output_path(&message.content);
        let record = message.tool_result.get_or_insert_with(Default::default);
        if record.images.is_empty()
            && matches!(
                fields.status,
                Some(ToolCallStatus::Completed | ToolCallStatus::Failed)
            )
        {
            record.images = super::tool_images::keep(
                fields.content.as_deref(),
                fields.raw_output.as_ref(),
                crate::controller::save_image_attachment,
            );
        }
        if let Some(path) = saved_output {
            // The row holds only the harness's preview; the rest is in a file.
            record.truncated = true;
            record.full_output_artifact = Some(path);
        }
        let title_is_command =
            slot.title_is_command || meta.is_some_and(|meta| meta.contains_key("terminal_info"));
        let input_command = fields.raw_input.as_ref().and_then(|input| {
            crate::command_guard::requested_command(input)
                .or_else(|| input.get("cmd").and_then(Value::as_str).map(str::to_owned))
        });
        let command_from_input = slot.command_from_input || input_command.is_some();
        if let Some(command) = input_command {
            record.command = Some(command);
        } else if title_is_command
            && !slot.command_from_input
            && let Some(title) = fields
                .title
                .as_deref()
                .map(str::trim)
                // Pi titles the call `bash` until its arguments have streamed.
                .filter(|title| !title.is_empty() && !title.eq_ignore_ascii_case("bash"))
        {
            record.command = Some(title.to_owned());
        }
        if let Some(kind) = fields.kind {
            record.tool_name = kind_name(kind);
        }
        if let Some(status) = fields.status {
            record.pending = matches!(status, ToolCallStatus::Pending | ToolCallStatus::InProgress);
            record.success = matches!(status, ToolCallStatus::Completed);
        }
        if let Some(code) = exit_code.and_then(|code| i32::try_from(code).ok()) {
            record.exit_code = Some(code);
        }
        match fields.status {
            Some(ToolCallStatus::Failed) => {
                record.error_kind = Some(failure_kind(
                    meta,
                    record.exit_code,
                    failure_text.as_deref(),
                ));
            }
            Some(ToolCallStatus::Completed) => record.error_kind = None,
            _ => {}
        }
        if let Some(slot) = self.tools.get_mut(id) {
            slot.title_is_command = title_is_command;
            slot.command_from_input = command_from_input;
        }
        if let Some(name) = meta.and_then(native_tool_name) {
            self.tool_names.insert(slot.result, name);
        }
        if let Some(locations) = &fields.locations {
            record.changed_paths = locations
                .iter()
                .map(|location| location.path.display().to_string())
                .collect();
        }
    }

    fn plan(&mut self, plan: &Plan) {
        let content = plan_checklist(plan);
        if let Some(index) = self.plan {
            self.history[index].content = content;
            return;
        }
        if let Some(reply) = self.take_reply() {
            self.history.push(reply);
        }
        let mut message = ChatMessage::new("tool", content);
        message.tool_call_id = Some(format!("{PLAN_ID_PREFIX}{}", self.history.len()));
        message.tool_result = Some(ToolResultRecord {
            tool_name: PLAN_TOOL.to_owned(),
            success: true,
            ..ToolResultRecord::default()
        });
        self.history.push(message);
        self.plan = Some(self.history.len() - 1);
    }

    pub(crate) fn push_user(&mut self, text: &str) {
        if !self.live {
            self.tool_metrics.clear();
            self.tool_names.clear();
        }
        self.end_reply_keeping_pending();
        self.plan = None;
        self.live = true;
        self.history.push(ChatMessage::new("user", text.to_owned()));
    }

    /// Whether a prompt turn is in flight: from its prompt until its reply ends.
    pub(crate) fn is_live(&self) -> bool {
        self.live
    }

    /// Whether the turn in flight is the user's `/compact` command (with or
    /// without instructions after it). A harness's compaction report does not
    /// always say what started it, and a failed one never does.
    pub(crate) fn turn_is_compact_command(&self) -> bool {
        self.live
            && self
                .history
                .iter()
                .rev()
                .find(|message| message.role == "user")
                .and_then(|message| message.content.trim_start().strip_prefix("/compact"))
                .is_some_and(|rest| rest.is_empty() || rest.starts_with(char::is_whitespace))
    }

    pub(crate) fn interrupted_tool_updates(&self) -> Vec<SessionUpdate> {
        let mut pending = self
            .tools
            .iter()
            .filter(|(_, slot)| {
                self.history[slot.result]
                    .tool_result
                    .as_ref()
                    .is_some_and(|result| result.pending)
            })
            .collect::<Vec<_>>();
        pending.sort_by_key(|(_, slot)| slot.result);
        pending
            .into_iter()
            .map(|(id, _)| {
                let meta: Meta = [(
                    "rustcode".to_owned(),
                    serde_json::json!({"outputDelta": format!("\n{INTERRUPTED_TOOL_DETAIL}")}),
                )]
                .into_iter()
                .collect();
                SessionUpdate::ToolCallUpdate(
                    ToolCallUpdate::new(
                        id.clone(),
                        ToolCallUpdateFields::new().status(ToolCallStatus::Failed),
                    )
                    .meta(meta),
                )
            })
            .collect()
    }

    /// The turn ended: record its text, and a call that never finished as
    /// failed, so a replay shows no card still running.
    #[cfg(test)]
    pub(crate) fn end_reply(&mut self) {
        self.finish_reply(None);
    }

    /// The turn ended with measured timing: attach `timing` to the final
    /// assistant reply, or to a timing-only assistant message when the turn
    /// recorded work after `history_from` without trailing prose.
    pub(crate) fn end_reply_with_timing(
        &mut self,
        history_from: usize,
        timing: rustcode_core::TurnTiming,
    ) {
        self.finish_reply(Some((history_from, timing)));
    }

    fn finish_reply(&mut self, timing: Option<(usize, rustcode_core::TurnTiming)>) {
        self.live = false;
        if let Some(mut reply) = self.take_reply() {
            reply.turn = timing.map(|(_, timing)| timing);
            self.history.push(reply);
        } else if let Some((history_from, timing)) = timing
            && self.history.len() > history_from
        {
            let mut marker = ChatMessage::new("assistant", "");
            marker.turn = Some(timing);
            self.history.push(marker);
        }
        for (_, slot) in self.tools.drain() {
            finalize_tool_message(&mut self.history[slot.result]);
        }
    }

    /// The turn parked while background tool calls keep running: record its
    /// text and finalize calls that already completed, while keeping pending
    /// calls tracked so later completion updates modify them in place instead
    /// of duplicating or marking them interrupted.
    pub(crate) fn end_reply_keeping_pending(&mut self) {
        self.live = false;
        if let Some(reply) = self.take_reply() {
            self.history.push(reply);
        }
        let finished: Vec<String> = self
            .tools
            .iter()
            .filter(|(_, slot)| {
                !self.history[slot.result]
                    .tool_result
                    .as_ref()
                    .is_some_and(|result| result.pending)
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in finished {
            if let Some(slot) = self.tools.remove(&id) {
                finalize_tool_message(&mut self.history[slot.result]);
            }
        }
    }

    fn take_reply(&mut self) -> Option<ChatMessage> {
        let reply = self.reply_so_far();
        self.reply.clear();
        self.thought.clear();
        reply
    }

    fn reply_so_far(&self) -> Option<ChatMessage> {
        if self.reply.is_empty() && self.thought.is_empty() {
            return None;
        }
        let content = if self.thought.trim().is_empty() {
            self.reply.clone()
        } else {
            format!("<think>{}</think>{}", self.thought, self.reply)
        };
        Some(ChatMessage::new("assistant", content))
    }

    /// The history as it would read if the turn stopped now: the reply so far
    /// appended and every call still running marked interrupted. What a
    /// thread reopened after the engine died mid-turn shows. The live
    /// transcript is left as it is.
    pub(crate) fn checkpoint(&self) -> Vec<ChatMessage> {
        let mut history = self.history.clone();
        for slot in self.tools.values() {
            if let Some(record) = history
                .get_mut(slot.result)
                .and_then(|message| message.tool_result.as_mut())
                && record.pending
            {
                record.pending = false;
                record.success = false;
                record
                    .error_kind
                    .get_or_insert_with(|| "interrupted".to_owned());
            }
        }
        if let Some(mut partial) = self.reply_so_far() {
            if !self.reply.trim().is_empty() {
                let start = partial.content.len() - self.reply.len();
                partial.content.insert_str(start, "*Partial reply*\n\n");
            }
            history.push(partial);
        }
        history
    }
}

fn kind_name(kind: ToolKind) -> String {
    serde_json::to_value(kind)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_else(|| "other".to_owned())
}

fn parse_kind(name: &str) -> ToolKind {
    serde_json::from_value(serde_json::Value::String(name.to_owned())).unwrap_or(ToolKind::Other)
}

/// The text a tool card showed. Not capped here: the message is bounded once,
/// when the turn ends, so the full text can reach its artifact.
fn summary(content: &[ToolCallContent]) -> String {
    let mut parts = Vec::new();
    for item in content {
        match item {
            ToolCallContent::Content(content) => match &content.content {
                ContentBlock::Text(text) => parts.push(text.text.clone()),
                ContentBlock::Image(_) => parts.push("[image]".to_owned()),
                ContentBlock::ResourceLink(link) => parts.push(link.uri.clone()),
                _ => {}
            },
            ToolCallContent::Diff(diff) => parts.push(format!("Edited {}", diff.path.display())),
            _ => {}
        }
    }
    parts.join("\n")
}

/// `_meta.terminal_output.data`: the next chunk of a shell command's output,
/// as the harness streams it.
fn terminal_output(meta: &Meta) -> Option<String> {
    meta.get("terminal_output")?
        .get("data")?
        .as_str()
        .map(str::to_owned)
        .filter(|data| !data.is_empty())
}

/// `_meta.terminal_exit.exit_code`: how the command ended.
fn terminal_exit(meta: &Meta) -> Option<i64> {
    meta.get("terminal_exit")?
        .get("exit_code")
        .and_then(Value::as_i64)
}

/// The harness's own name for a tool call, from its `_meta`: Claude Code's
/// `claudeCode.toolName`, the ACP adapter's `jetbrains.air.mcp` server and
/// tool, or `rustcode.toolName` that the Codex bridge sets.
pub(crate) fn native_tool_name(meta: &Meta) -> Option<String> {
    let named = |value: Option<&Value>| {
        value
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_owned)
    };
    if let Some(name) = named(
        meta.get("claudeCode")
            .and_then(|claude| claude.get("toolName")),
    ) {
        return Some(name);
    }
    if let Some(name) = named(
        meta.get("rustcode")
            .and_then(|rustcode| rustcode.get("toolName")),
    ) {
        return Some(name);
    }
    let mcp = meta.get("jetbrains")?.get("air")?.get("mcp")?;
    let server = named(mcp.get("server"))?;
    let tool = named(mcp.get("tool"))?;
    Some(format!("mcp__{server}__{tool}"))
}

/// Why a tool call failed, as a short kind for the data store; never the
/// message itself.
///
/// - `permission_denied`: the harness or its permission check refused it
///   (Claude Code's `toolResponse.decisionReasonType`, a "Permission denied" or
///   "user rejected" result).
/// - `guard_refused`: RustCode's command guard refused it.
/// - `exit_status`: a command that ran and exited non-zero.
/// - `timeout`: the harness reports it timed out.
/// - `failed`: anything else.
fn failure_kind(meta: Option<&Meta>, exit_code: Option<i32>, text: Option<&str>) -> String {
    let decided = meta
        .and_then(|meta| meta.get("claudeCode"))
        .and_then(|claude| claude.get("toolResponse"))
        .and_then(|response| response.get("decisionReasonType"))
        .is_some();
    let text = text.unwrap_or_default();
    let head: String = text
        .chars()
        .take(400)
        .collect::<String>()
        .to_ascii_lowercase();
    let kind = if head.contains("command guard") {
        "guard_refused"
    } else if decided
        || head.contains("permission denied")
        || head.contains("user rejected")
        || head.contains("user denied")
        || head.contains("doesn't want to proceed")
    {
        "permission_denied"
    } else if exit_code.is_some_and(|code| code != 0) {
        "exit_status"
    } else if head.contains("timed out") || head.contains("timeout") {
        "timeout"
    } else {
        "failed"
    };
    kind.to_owned()
}

/// The exit code Claude Code writes at the head of a failed Bash result
/// (`Exit code 1`).
fn text_exit_code(text: &str) -> Option<i64> {
    let text = text.trim_start().trim_start_matches("```").trim_start();
    text.strip_prefix("Exit code ")?
        .split(|ch: char| !ch.is_ascii_digit() && ch != '-')
        .next()?
        .parse()
        .ok()
}

/// Where Antigravity saved a tool's whole output when it cut the result down
/// to a preview (#4098): "The tool's output was truncated due to being too
/// long. You can find the full output in a file at file:///…/output.txt."
pub(crate) fn saved_output_path(text: &str) -> Option<String> {
    const MARKER: &str = "You can find the full output in a file at ";
    let head = text.get(..text.len().min(1024))?;
    let start = head.find(MARKER)? + MARKER.len();
    let rest = &text[start..];
    let line = rest.lines().next()?.trim_end();
    let line = line.strip_suffix('.').unwrap_or(line);
    let path = line.strip_prefix("file://").unwrap_or(line);
    let path = percent_decode(path);
    // `file:///C:/…` on Windows leaves `/C:/…`.
    let path = match path.as_bytes() {
        [b'/', drive, b':', ..] if drive.is_ascii_alphabetic() => path[1..].to_owned(),
        _ => path,
    };
    (path.starts_with('/') || std::path::Path::new(&path).is_absolute()).then_some(path)
}

/// `_meta.rustcode.fullOutputArtifact`: where the app opens a tool's whole
/// output from, when the row holds only a preview.
pub(crate) fn full_output_meta(path: &str) -> Meta {
    Meta::from_iter([(
        "rustcode".to_owned(),
        serde_json::json!({ "fullOutputArtifact": path }),
    )])
}

/// `%20` and the like in a `file://` URL, back to the bytes they stand for.
fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && let Some(hex) = text.get(index + 1..index + 3)
            && let Ok(byte) = u8::from_str_radix(hex, 16)
        {
            out.push(byte);
            index += 3;
            continue;
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| text.to_owned())
}

/// The exit code a structured `rawOutput` carries (`exitCode` or
/// `exit_code`), for a harness that does not use terminal meta.
pub(super) fn raw_exit_code(raw: &Value) -> Option<i64> {
    ["exitCode", "exit_code", "exit"]
        .iter()
        .find_map(|key| raw.get(*key).and_then(Value::as_i64))
}

/// The text inside a structured `rawOutput`.
///
/// Codex sends an MCP tool's result there, Claude Code sends a tool result's
/// content blocks, and Pi sends a tool's structured result. Only text is
/// taken: images, audio and other binary blocks are skipped rather than
/// stringified.
fn raw_output_text(raw: &Value) -> Option<String> {
    let mut parts = Vec::new();
    let mut binary = false;
    collect_raw_text(raw, &mut parts, 0, &mut binary);
    let text = parts.join("\n");
    if !text.trim().is_empty() {
        return Some(text);
    }
    // A payload that was only an image or a blob has no text to keep.
    if binary {
        return None;
    }
    // A small status object with no text of its own still tells the reader
    // what happened; anything larger is left out.
    let compact = serde_json::to_string(raw).ok()?;
    (compact.len() <= 4 * 1024).then_some(compact)
}

fn collect_raw_text(value: &Value, parts: &mut Vec<String>, depth: usize, binary: &mut bool) {
    if depth > 6 || parts.len() >= 64 {
        return;
    }
    match value {
        Value::String(text) => {
            if looks_binary(text) {
                *binary = true;
            } else if !text.trim().is_empty() {
                parts.push(text.clone());
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_raw_text(item, parts, depth + 1, binary);
            }
        }
        Value::Object(map) => {
            let kind = map.get("type").and_then(Value::as_str).unwrap_or("");
            if matches!(kind, "image" | "audio" | "blob") {
                *binary = true;
                return;
            }
            for key in [
                "text",
                "content",
                "output",
                "stdout",
                "stderr",
                "aggregatedOutput",
                "result",
                "data",
                "message",
                "error",
            ] {
                if let Some(inner) = map.get(key) {
                    collect_raw_text(inner, parts, depth + 1, binary);
                }
            }
        }
        _ => {}
    }
}

/// A string that is mostly base64 or a data URL is binary payload, not text.
fn looks_binary(text: &str) -> bool {
    if text.starts_with("data:") && text.contains(";base64,") {
        return true;
    }
    let sample: String = text.chars().take(4_096).collect();
    !sample.is_empty() && sample.bytes().filter(|byte| *byte == b'=').count() > sample.len() / 8
}

/// Appends `text`, stopping at `limit` with one truncation marker.
fn append_capped(target: &mut String, text: &str, limit: usize) {
    if target.len() >= limit {
        return;
    }
    if target.len() + text.len() <= limit {
        target.push_str(text);
        return;
    }
    let mut room = limit - target.len();
    while room > 0 && !text.is_char_boundary(room) {
        room -= 1;
    }
    target.push_str(&text[..room]);
    target.push_str("\n… (truncated)");
}

const INTERRUPTED_TOOL_DETAIL: &str = "Interrupted before the harness reported completion.";

/// Bounds a finished tool message the way a built-in tool result is bounded:
/// one message, long output cut to the shared limits with the full text saved
/// under `tool_output/`, so a replay and the search index stay the same size
/// as for a native turn.
fn finalize_tool_message(message: &mut ChatMessage) {
    if let Some(record) = message.tool_result.as_mut()
        && record.pending
    {
        record.pending = false;
        record.success = false;
        record
            .error_kind
            .get_or_insert_with(|| "interrupted".to_owned());
    }
    if message.content.is_empty() {
        return;
    }
    let name = message
        .tool_result
        .as_ref()
        .map(|record| record.tool_name.as_str())
        .unwrap_or("tool");
    let bounded = crate::network::output::truncate_tool_output_for_message(
        name,
        std::mem::take(&mut message.content),
        "",
    );
    message.content = bounded.content;
    if let Some(record) = message.tool_result.as_mut() {
        record.truncated |= bounded.truncated;
        record.payload_truncated |= bounded.truncated;
        if record.full_output_artifact.is_none() {
            record.full_output_artifact = bounded.full_output_artifact;
        }
    }
}

fn plan_checklist(plan: &Plan) -> String {
    plan.entries
        .iter()
        .map(|entry| {
            let mark = match entry.status {
                PlanEntryStatus::Completed => "[x]",
                PlanEntryStatus::InProgress => "[~]",
                _ => "[ ]",
            };
            format!("- {mark} {}", entry.content.replace('\n', " "))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn parse_checklist(text: &str) -> Plan {
    let entries = text
        .lines()
        .filter_map(|line| {
            let line = line.strip_prefix("- ")?;
            let (status, content) = if let Some(rest) = line.strip_prefix("[x] ") {
                (PlanEntryStatus::Completed, rest)
            } else if let Some(rest) = line.strip_prefix("[~] ") {
                (PlanEntryStatus::InProgress, rest)
            } else {
                (PlanEntryStatus::Pending, line.strip_prefix("[ ] ")?)
            };
            Some(PlanEntry::new(content, PlanEntryPriority::Medium, status))
        })
        .collect();
    Plan::new(entries)
}

/// The history without the startup banner older Pi threads recorded as their
/// first reply: its version, context files and every skill path.
pub(crate) fn without_startup_banner(history: &[ChatMessage]) -> &[ChatMessage] {
    match history.first() {
        Some(first)
            if first.role == "assistant"
                && first.content.starts_with("pi v")
                && first.content.contains("\n## Skills\n") =>
        {
            &history[1..]
        }
        _ => history,
    }
}

pub(crate) fn latest_plan(history: &[ChatMessage]) -> Option<Plan> {
    history.iter().rev().find_map(|message| {
        let record = message.tool_result.as_ref()?;
        (record.tool_name == PLAN_TOOL).then(|| parse_checklist(&message.content))
    })
}

/// The updates that show a recorded external transcript again: text as the
/// built-in replay sends it, each tool call as one finished card, each plan
/// as a `plan`.
pub(crate) fn replay(history: &[ChatMessage], cwd: Option<&std::path::Path>) -> Vec<SessionUpdate> {
    let titles = history
        .iter()
        .flat_map(|message| &message.tool_calls)
        .map(|call| (call.id.as_str(), call))
        .collect::<HashMap<_, _>>();
    let mut updates = Vec::new();
    let history = without_startup_banner(history);
    for (index, message) in history.iter().enumerate() {
        match (
            message.role.as_str(),
            &message.tool_result,
            &message.tool_call_id,
        ) {
            (super::handoff::ROLE, _, _) => updates.extend(super::handoff::divider(message)),
            (super::switch::ROLE, _, _) => updates.extend(super::switch::divider(message)),
            ("tool", Some(record), Some(_)) if record.tool_name == PLAN_TOOL => {
                updates.push(SessionUpdate::Plan(parse_checklist(&message.content)));
            }
            ("tool", Some(record), Some(id)) => {
                let reference = titles.get(id.as_str());
                if record.tool_name == "think"
                    && super::compaction::is_compaction_tool(
                        None,
                        reference.map(|call| call.name.as_str()),
                    )
                {
                    if record.success && !record.pending {
                        updates.push(super::compaction::completed_notice());
                    } else {
                        updates.push(super::compaction::failed_notice(Some(&message.content)));
                    }
                    continue;
                }
                let mut call = ToolCall::new(
                    id.clone(),
                    reference.map_or_else(|| "Tool".to_owned(), |call| call.name.clone()),
                )
                .kind(parse_kind(&record.tool_name))
                .status(if record.success && !record.pending {
                    ToolCallStatus::Completed
                } else {
                    ToolCallStatus::Failed
                })
                .locations(
                    record
                        .changed_paths
                        .iter()
                        .map(ToolCallLocation::new)
                        .collect(),
                );
                if let Some(code) = record.exit_code {
                    call = call.raw_output(serde_json::json!({"exitCode": code}));
                }
                if let Some(path) = &record.full_output_artifact {
                    call = call.meta(full_output_meta(path));
                }
                let text = if record.error_kind.as_deref() == Some("interrupted") {
                    format!("{}\n{INTERRUPTED_TOOL_DETAIL}", message.content)
                        .trim_start()
                        .to_owned()
                } else {
                    message.content.clone()
                };
                let mut content = Vec::new();
                if !text.is_empty() {
                    content.push(ToolCallContent::from(ContentBlock::Text(TextContent::new(
                        text,
                    ))));
                }
                content.extend(super::tool_images::replay(&record.images));
                if !content.is_empty() {
                    call = call.content(content);
                }
                if let Some(input) = reference
                    .and_then(|call| {
                        serde_json::from_str::<serde_json::Value>(&call.arguments).ok()
                    })
                    .filter(|input| input.as_object().is_none_or(|object| !object.is_empty()))
                {
                    call = call.raw_input(input);
                }
                updates.push(SessionUpdate::ToolCall(call));
            }
            ("assistant", _, _)
                if history[..index].last().is_some_and(|previous| {
                    previous.role == "user"
                        && previous.content.split_whitespace().next() == Some("/compact")
                }) && message.tool_calls.is_empty()
                    && super::compaction::is_legacy_pi_reply(&message.content) =>
            {
                updates.push(super::compaction::completed_notice());
            }
            ("assistant", _, _) if !message.tool_calls.is_empty() => {
                if !message.content.is_empty() {
                    let mut text = message.clone();
                    text.tool_calls.clear();
                    updates.extend(crate::acp::replay_history_updates(&[text], cwd));
                }
            }
            _ => updates.extend(crate::acp::replay_history_updates(
                std::slice::from_ref(message),
                cwd,
            )),
        }
    }
    updates
}

#[cfg(test)]
#[path = "replay_tests.rs"]
mod replay_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn antigravity_saved_output_is_kept_on_the_tool_row() {
        let text = "The tool's output was truncated due to being too long. You can find the full \
                    output in a file at file:///home/u/.gemini/antigravity-cli/brain/7a/.system_generated/steps/18/output.txt.\n\n\
                    Here is a preview with the middle of the output truncated:\nCommand output:\nok";
        assert_eq!(
            saved_output_path(text).as_deref(),
            Some("/home/u/.gemini/antigravity-cli/brain/7a/.system_generated/steps/18/output.txt")
        );
        assert_eq!(
            saved_output_path("You can find the full output in a file at file:///a%20b/out.txt.")
                .as_deref(),
            Some("/a b/out.txt")
        );
        assert_eq!(saved_output_path("plain output"), None);
        assert_eq!(
            saved_output_path("You can find the full output in a file at relative.txt."),
            None
        );

        let mut transcript = Transcript::default();
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("big", "ls -la")
                .kind(ToolKind::Execute)
                .status(ToolCallStatus::InProgress),
        ));
        transcript.observe(&SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
            "big",
            ToolCallUpdateFields::new()
                .status(ToolCallStatus::Completed)
                .content(vec![ToolCallContent::from(ContentBlock::Text(
                    TextContent::new(text),
                ))]),
        )));
        transcript.end_reply();
        let record = transcript
            .history
            .iter()
            .find_map(|message| message.tool_result.as_ref())
            .expect("tool row");
        assert!(record.truncated);
        assert_eq!(
            record.full_output_artifact.as_deref(),
            Some("/home/u/.gemini/antigravity-cli/brain/7a/.system_generated/steps/18/output.txt")
        );
        let updates = serde_json::to_value(replay(&transcript.history, None)).unwrap();
        let update = updates
            .as_array()
            .unwrap()
            .iter()
            .find(|update| update["sessionUpdate"] == "tool_call")
            .expect("replayed update");
        assert_eq!(
            update["_meta"]["rustcode"]["fullOutputArtifact"],
            "/home/u/.gemini/antigravity-cli/brain/7a/.system_generated/steps/18/output.txt"
        );
    }

    #[test]
    fn interruption_closes_only_unfinished_tools_without_an_exit_code() {
        let mut transcript = Transcript::default();
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("running", "Run checks")
                .kind(ToolKind::Execute)
                .status(ToolCallStatus::InProgress),
        ));
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("done", "Read file").status(ToolCallStatus::Completed),
        ));
        let updates = serde_json::to_value(transcript.interrupted_tool_updates()).unwrap();
        assert_eq!(updates.as_array().unwrap().len(), 1);
        assert_eq!(updates[0]["toolCallId"], "running");
        assert_eq!(updates[0]["status"], "failed");
        assert!(updates[0].get("rawOutput").is_none());
        transcript.end_reply();
        let updates = serde_json::to_value(replay(&transcript.history, None)).unwrap();
        assert_eq!(updates[0]["kind"], "execute");
        assert_eq!(
            updates[0]["content"][0]["content"]["text"],
            INTERRUPTED_TOOL_DETAIL
        );
        assert!(updates[0].get("rawOutput").is_none());
    }

    #[test]
    fn a_compact_command_turn_is_recognised_while_it_runs() {
        let mut transcript = Transcript::default();
        assert!(!transcript.turn_is_compact_command());
        transcript.push_user("/compact");
        assert!(transcript.turn_is_compact_command());
        transcript.push_user("  /compact keep the API notes");
        assert!(transcript.turn_is_compact_command());
        transcript.end_reply();
        assert!(!transcript.turn_is_compact_command(), "the turn ended");
        transcript.push_user("/compactor");
        assert!(!transcript.turn_is_compact_command());
        transcript.push_user("please /compact");
        assert!(!transcript.turn_is_compact_command());
    }

    #[test]
    fn a_failed_claude_bash_call_keeps_its_name_exit_code_and_kind() {
        let mut transcript = Transcript::default();
        transcript.push_user("go");
        let mut meta = Meta::new();
        meta.insert(
            "claudeCode".to_owned(),
            serde_json::json!({"toolName": "Bash"}),
        );
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("t", "cargo check")
                .kind(ToolKind::Execute)
                .raw_input(serde_json::json!({"command": "cd repo && cargo check"}))
                .status(ToolCallStatus::InProgress)
                .meta(meta),
        ));
        transcript.observe(&SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
            "t",
            ToolCallUpdateFields::new()
                .status(ToolCallStatus::Failed)
                .content(vec![ToolCallContent::from(ContentBlock::Text(
                    TextContent::new("```\nExit code 101\nerror[E0425]\n```"),
                ))]),
        )));
        let index = transcript.history.len() - 1;
        let record = transcript.history[index].tool_result.as_ref().unwrap();
        assert_eq!(record.tool_name, "execute");
        assert_eq!(record.exit_code, Some(101));
        assert_eq!(record.error_kind.as_deref(), Some("exit_status"));
        assert_eq!(
            transcript.tool_names.get(&index).map(String::as_str),
            Some("Bash")
        );
    }

    #[test]
    fn mcp_names_and_failure_kinds_come_from_meta_and_text() {
        let mut meta = Meta::new();
        meta.insert(
            "jetbrains".to_owned(),
            serde_json::json!({"air": {"mcp": {"server": "rustcode", "tool": "wait_session"}}}),
        );
        assert_eq!(
            native_tool_name(&meta).as_deref(),
            Some("mcp__rustcode__wait_session")
        );
        let mut codex = Meta::new();
        codex.insert(
            "rustcode".to_owned(),
            serde_json::json!({"toolName": "commandExecution"}),
        );
        assert_eq!(
            native_tool_name(&codex).as_deref(),
            Some("commandExecution")
        );
        assert_eq!(native_tool_name(&Meta::new()), None);

        let mut denied = Meta::new();
        denied.insert(
            "claudeCode".to_owned(),
            serde_json::json!({"toolResponse": {"decisionReasonType": "classifier"}}),
        );
        assert_eq!(
            failure_kind(Some(&denied), None, Some("no verdict")),
            "permission_denied"
        );
        assert_eq!(
            failure_kind(
                None,
                None,
                Some("Command guard: rule `no-git-stash` refused")
            ),
            "guard_refused"
        );
        assert_eq!(
            failure_kind(None, Some(2), Some("Exit code 2")),
            "exit_status"
        );
        assert_eq!(failure_kind(None, None, Some("something broke")), "failed");
        assert_eq!(text_exit_code("Exit code 1\nboom"), Some(1));
        assert_eq!(text_exit_code("no code here"), None);
    }

    #[test]
    fn a_call_cut_off_by_the_turn_end_is_interrupted() {
        let mut transcript = Transcript::default();
        transcript.push_user("go");
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("t", "sleep 60")
                .kind(ToolKind::Execute)
                .status(ToolCallStatus::InProgress),
        ));
        transcript.end_reply();
        let record = transcript
            .history
            .last()
            .unwrap()
            .tool_result
            .as_ref()
            .unwrap();
        assert!(!record.success);
        assert_eq!(record.error_kind.as_deref(), Some("interrupted"));
    }

    #[test]
    fn live_tool_metrics_keep_first_terminal_and_command() {
        let mut transcript = Transcript::default();
        transcript.push_user("go");
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("t", "Run command")
                .kind(ToolKind::Execute)
                .raw_input(serde_json::json!({"command": "nice -n 10 cargo check"}))
                .status(ToolCallStatus::InProgress),
        ));
        let finish = SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
            "t",
            ToolCallUpdateFields::new()
                .status(ToolCallStatus::Completed)
                .raw_output(serde_json::json!({"durationMs": 1234})),
        ));
        transcript.observe(&finish);
        let metrics = transcript.tool_metrics.clone();
        transcript.observe(&SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
            "t",
            ToolCallUpdateFields::new()
                .status(ToolCallStatus::Completed)
                .raw_output(serde_json::json!({"durationMs": 9999})),
        )));
        assert_eq!(transcript.tool_metrics, metrics);
        assert_eq!(metrics.values().next().unwrap().1, 1234);
        let record = transcript
            .history
            .last()
            .unwrap()
            .tool_result
            .as_ref()
            .unwrap();
        assert_eq!(
            record
                .command
                .as_deref()
                .and_then(crate::command_guard::command_name)
                .as_deref(),
            Some("cargo")
        );
        transcript.end_reply();
        assert_eq!(transcript.tool_metrics, metrics);
    }

    #[test]
    fn acp_failure_measures_elapsed_time() {
        let mut transcript = Transcript::default();
        transcript.push_user("go");
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("t", "Run command").status(ToolCallStatus::InProgress),
        ));
        let slot = transcript.tools.get_mut("t").unwrap();
        slot.started.as_mut().unwrap().0 -= std::time::Duration::from_millis(250);
        transcript.observe(&SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
            "t",
            ToolCallUpdateFields::new().status(ToolCallStatus::Failed),
        )));
        assert!(transcript.tool_metrics.values().next().unwrap().1 >= 250);
    }

    #[test]
    fn replay_does_not_measure_tools() {
        let mut transcript = Transcript::default();
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("old", "Read").status(ToolCallStatus::InProgress),
        ));
        transcript.observe(&SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
            "old",
            ToolCallUpdateFields::new().status(ToolCallStatus::Failed),
        )));
        assert!(transcript.tool_metrics.is_empty());
    }

    #[test]
    fn a_call_still_running_when_the_turn_ends_replays_as_failed() {
        let mut transcript = Transcript::default();
        transcript.push_user("go");
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("t1", "Run tests")
                .kind(ToolKind::Execute)
                .status(ToolCallStatus::InProgress),
        ));
        transcript.end_reply();
        let replayed = serde_json::to_value(replay(&transcript.history, None)).unwrap();
        assert_eq!(replayed[1]["sessionUpdate"], "tool_call");
        assert_eq!(replayed[1]["title"], "Run tests");
        assert_eq!(replayed[1]["status"], "failed");
    }

    #[test]
    fn plans_round_trip_through_their_checklist() {
        let plan = Plan::new(vec![
            PlanEntry::new(
                "Read",
                PlanEntryPriority::Medium,
                PlanEntryStatus::Completed,
            ),
            PlanEntry::new(
                "Fix\nit",
                PlanEntryPriority::Medium,
                PlanEntryStatus::InProgress,
            ),
            PlanEntry::new("Ship", PlanEntryPriority::Medium, PlanEntryStatus::Pending),
        ]);
        let text = plan_checklist(&plan);
        assert_eq!(text, "- [x] Read\n- [~] Fix it\n- [ ] Ship");
        let back = parse_checklist(&text);
        assert_eq!(back.entries.len(), 3);
        assert_eq!(back.entries[1].status, PlanEntryStatus::InProgress);
        assert_eq!(back.entries[2].content, "Ship");
    }

    #[test]
    fn a_compaction_shown_while_it_runs_is_not_recorded_in_the_reply() {
        let mut transcript = Transcript::default();
        transcript.push_user("go");
        transcript.observe(&crate::acp::usage::compaction_progress_card(
            crate::acp::usage::CompactionPhase::Started,
            "Compacting context…".to_owned(),
        ));
        transcript.observe(&crate::acp::usage::compaction_progress_card(
            crate::acp::usage::CompactionPhase::Failed,
            "Context compaction failed: x".to_owned(),
        ));
        transcript.end_reply();
        assert_eq!(transcript.history.len(), 1, "{:?}", transcript.history);
    }

    fn tool_update(fields: ToolCallUpdateFields) -> SessionUpdate {
        SessionUpdate::ToolCallUpdate(ToolCallUpdate::new("t1", fields))
    }

    /// Pi's shell command: the output only ever arrives as terminal deltas,
    /// with the exit code in its own meta object.
    #[test]
    fn pi_terminal_deltas_become_the_tool_row_output() {
        let mut transcript = Transcript::default();
        transcript.push_user("go");
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("t1", "echo hello-from-tool")
                .kind(ToolKind::Execute)
                .status(ToolCallStatus::Pending)
                .content(vec![ToolCallContent::Terminal(
                    agent_client_protocol::schema::v1::Terminal::new("t1"),
                )])
                .meta(Meta::from_iter([(
                    "terminal_info".to_owned(),
                    serde_json::json!({"terminal_id": "t1", "cwd": "/tmp"}),
                )])),
        ));
        let mut delta = |data: &str| {
            transcript.observe(&SessionUpdate::ToolCallUpdate(
                ToolCallUpdate::new(
                    "t1",
                    ToolCallUpdateFields::new().status(ToolCallStatus::InProgress),
                )
                .meta(Meta::from_iter([(
                    "terminal_output".to_owned(),
                    serde_json::json!({"terminal_id": "t1", "data": data}),
                )])),
            ));
        };
        delta("hello-");
        delta("from-tool\n");
        transcript.observe(&SessionUpdate::ToolCallUpdate(
            ToolCallUpdate::new(
                "t1",
                ToolCallUpdateFields::new().status(ToolCallStatus::Completed),
            )
            .meta(Meta::from_iter([(
                "terminal_exit".to_owned(),
                serde_json::json!({"terminal_id": "t1", "exit_code": 0, "signal": null}),
            )])),
        ));
        transcript.end_reply();

        let message = &transcript.history[2];
        assert_eq!(message.role, "tool");
        assert_eq!(message.content, "hello-from-tool\n");
        let record = message.tool_result.as_ref().unwrap();
        assert_eq!(record.exit_code, Some(0));
        assert!(record.success);

        let replayed = serde_json::to_value(replay(&transcript.history, None)).unwrap();
        let card = replayed
            .as_array()
            .unwrap()
            .iter()
            .find(|update| update["sessionUpdate"] == "tool_call")
            .expect("the call replays");
        assert_eq!(card["content"][0]["content"]["text"], "hello-from-tool\n");
    }

    /// Pi's bash call never carries raw input: the title is `bash` until the
    /// arguments stream in, then the command. That command is recorded.
    #[test]
    fn pi_shell_command_comes_from_the_title() {
        let mut transcript = Transcript::default();
        transcript.push_user("go");
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("t1", "bash")
                .kind(ToolKind::Execute)
                .status(ToolCallStatus::Pending)
                .meta(Meta::from_iter([(
                    "terminal_info".to_owned(),
                    serde_json::json!({"terminal_id": "t1", "cwd": "/tmp"}),
                )])),
        ));
        transcript.observe(&tool_update(
            ToolCallUpdateFields::new()
                .title("cd /repo && timeout 120 git fetch")
                .status(ToolCallStatus::InProgress),
        ));
        transcript.observe(&tool_update(
            ToolCallUpdateFields::new().status(ToolCallStatus::Completed),
        ));
        transcript.end_reply();
        let record = transcript.history[2].tool_result.as_ref().unwrap();
        assert_eq!(
            record.command.as_deref(),
            Some("cd /repo && timeout 120 git fetch")
        );
        assert_eq!(
            record
                .command
                .as_deref()
                .and_then(crate::command_guard::command_name)
                .as_deref(),
            Some("git")
        );
    }

    /// A call whose raw input names the command keeps it, whatever the title.
    #[test]
    fn raw_input_command_wins_over_a_terminal_title() {
        let mut transcript = Transcript::default();
        transcript.push_user("go");
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("t1", "Run the checks")
                .kind(ToolKind::Execute)
                .raw_input(serde_json::json!({"command": "cargo check"}))
                .meta(Meta::from_iter([(
                    "terminal_info".to_owned(),
                    serde_json::json!({"terminal_id": "t1"}),
                )])),
        ));
        transcript.observe(&tool_update(
            ToolCallUpdateFields::new()
                .title("Still running the checks")
                .status(ToolCallStatus::Completed),
        ));
        transcript.end_reply();
        let record = transcript.history[2].tool_result.as_ref().unwrap();
        assert_eq!(record.command.as_deref(), Some("cargo check"));
    }

    /// A call that is not terminal-backed does not take its title as a command.
    #[test]
    fn plain_tool_title_is_not_a_command() {
        let mut transcript = Transcript::default();
        transcript.push_user("go");
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("t1", "Read file").kind(ToolKind::Read),
        ));
        transcript.observe(&tool_update(
            ToolCallUpdateFields::new().status(ToolCallStatus::Completed),
        ));
        transcript.end_reply();
        let record = transcript.history[2].tool_result.as_ref().unwrap();
        assert_eq!(record.command, None);
    }

    /// Pi's non-shell tools send the full output as card content each time.
    #[test]
    fn pi_content_snapshot_replaces_the_earlier_output() {
        let text = |text: &str| {
            ToolCallUpdateFields::new()
                .status(ToolCallStatus::Completed)
                .content(vec![ToolCallContent::from(ContentBlock::Text(
                    TextContent::new(text),
                ))])
        };
        let mut transcript = Transcript::default();
        transcript.push_user("go");
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("t1", "read").kind(ToolKind::Read),
        ));
        transcript.observe(&tool_update(text("partial")));
        transcript.observe(&tool_update(text("the whole file")));
        transcript.end_reply();
        assert_eq!(transcript.history[2].content, "the whole file");
    }

    /// Codex's `mcpToolCall`: no card content, the result in `rawOutput`.
    #[test]
    fn codex_mcp_raw_output_becomes_the_tool_row_output() {
        let mut transcript = Transcript::default();
        transcript.push_user("go");
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("t1", "search_sessions").kind(ToolKind::Other),
        ));
        transcript.observe(&tool_update(
            ToolCallUpdateFields::new()
                .status(ToolCallStatus::Completed)
                .raw_output(serde_json::json!({
                    "content": [{"type": "text", "text": "found two threads"}],
                    "isError": false,
                })),
        ));
        transcript.end_reply();
        assert_eq!(transcript.history[2].content, "found two threads");
    }

    /// Codex's `commandExecution`: content text plus a `rawOutput` with the
    /// exit code. The text wins; the code is kept.
    #[test]
    fn codex_command_output_and_exit_code_are_kept() {
        let mut transcript = Transcript::default();
        transcript.push_user("go");
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("t1", "cargo test").kind(ToolKind::Execute),
        ));
        transcript.observe(&tool_update(
            ToolCallUpdateFields::new()
                .status(ToolCallStatus::Failed)
                .content(vec![ToolCallContent::from(ContentBlock::Text(
                    TextContent::new("test failed"),
                ))])
                .raw_output(serde_json::json!({"exitCode": 101, "output": "test failed"})),
        ));
        transcript.end_reply();
        let record = transcript.history[2].tool_result.as_ref().unwrap();
        assert_eq!(transcript.history[2].content, "test failed");
        assert_eq!(record.exit_code, Some(101));
        assert!(!record.success);
    }

    /// Claude Code's adapter puts a tool result's blocks in `rawOutput`, with
    /// no card content, for calls its renderer does not describe.
    #[test]
    fn claude_raw_output_blocks_are_kept_as_text() {
        let mut transcript = Transcript::default();
        transcript.push_user("go");
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("t1", "Read /repo/AGENTS.md").kind(ToolKind::Read),
        ));
        transcript.observe(&tool_update(
            ToolCallUpdateFields::new()
                .status(ToolCallStatus::Completed)
                .raw_output(serde_json::json!([
                    {"type": "text", "text": "# Rules\nLine one."},
                    {"type": "image", "data": "aGVsbG8=", "mimeType": "image/png"},
                ])),
        ));
        transcript.end_reply();
        assert_eq!(transcript.history[2].content, "# Rules\nLine one.");
    }

    /// Opencode sends its output as card content, which already worked; the
    /// row must keep it and not gain a raw dump on top.
    #[test]
    fn opencode_content_is_kept_without_a_raw_dump() {
        let mut transcript = Transcript::default();
        transcript.push_user("go");
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("t1", "bash").kind(ToolKind::Execute),
        ));
        transcript.observe(&tool_update(
            ToolCallUpdateFields::new()
                .status(ToolCallStatus::Completed)
                .content(vec![ToolCallContent::from(ContentBlock::Text(
                    TextContent::new("done"),
                ))])
                .raw_output(serde_json::json!({"output": "done", "exitCode": 0})),
        ));
        transcript.end_reply();
        assert_eq!(transcript.history[2].content, "done");
        assert_eq!(
            transcript.history[2]
                .tool_result
                .as_ref()
                .unwrap()
                .exit_code,
            Some(0)
        );
    }

    #[test]
    fn an_image_only_raw_output_stores_no_text_and_keeps_the_picture() {
        let mut transcript = Transcript::default();
        transcript.push_user("go");
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("t1", "screenshot").kind(ToolKind::Other),
        ));
        transcript.observe(&tool_update(
            ToolCallUpdateFields::new()
                .status(ToolCallStatus::Completed)
                .raw_output(serde_json::json!({"content": [
                    {"type": "image", "data": "aGVsbG8=", "mimeType": "image/png"}
                ]})),
        ));
        transcript.end_reply();
        assert_eq!(transcript.history[2].content, "");
        let images = &transcript.history[2].tool_result.as_ref().unwrap().images;
        assert_eq!(images.len(), 1);
        assert_eq!(std::fs::read(&images[0]).unwrap(), b"hello");
        let replayed = replay(&transcript.history, None);
        let uris: Vec<_> = replayed
            .iter()
            .filter_map(|update| match update {
                SessionUpdate::ToolCall(call) => Some(&call.content),
                _ => None,
            })
            .flatten()
            .filter_map(|content| match content {
                ToolCallContent::Content(content) => match &content.content {
                    ContentBlock::Image(image) => image.uri.clone(),
                    _ => None,
                },
                _ => None,
            })
            .collect();
        assert_eq!(uris, [format!("file://{}", images[0])]);
    }

    /// A command that floods the terminal cannot grow history without bound:
    /// the row keeps the built-in limit and the full text goes to a file.
    #[test]
    fn a_flood_of_terminal_output_is_bounded_with_an_artifact() {
        const MAX_TOOL_OUTPUT_BYTES: usize = 50 * 1024;
        // Artifacts go to the config directory, which a test build keeps to
        // itself; nothing here touches a real one.
        let mut transcript = Transcript::default();
        transcript.push_user("go");
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("t1", "yes").kind(ToolKind::Execute),
        ));
        for _ in 0..8 {
            transcript.observe(&SessionUpdate::ToolCallUpdate(
                ToolCallUpdate::new(
                    "t1",
                    ToolCallUpdateFields::new().status(ToolCallStatus::InProgress),
                )
                .meta(Meta::from_iter([(
                    "terminal_output".to_owned(),
                    serde_json::json!({"data": "x".repeat(30 * 1024)}),
                )])),
            ));
        }
        transcript.end_reply();

        let message = &transcript.history[2];
        let record = message.tool_result.as_ref().unwrap();
        assert!(
            message.content.len() <= MAX_TOOL_OUTPUT_BYTES,
            "message stayed {} bytes",
            message.content.len()
        );
        assert!(record.truncated && record.payload_truncated);
        let artifact = record.full_output_artifact.as_ref().expect("artifact");
        let saved = std::fs::read_to_string(artifact).unwrap();
        assert_eq!(saved.len(), 8 * 30 * 1024, "the whole flood was saved");
        assert!(message.content.contains("Full output saved to"));
    }

    #[test]
    fn usage_is_only_available_to_the_turn_that_observed_it() {
        let mut transcript = Transcript::default();
        let update: SessionUpdate = serde_json::from_value(serde_json::json!({
            "sessionUpdate": "usage_update", "used": 900, "size": 200000
        }))
        .unwrap();
        let first = transcript.usage_revision;
        transcript.observe(&update);
        assert!(transcript.usage_since(first).is_some());
        let next = transcript.usage_revision;
        assert!(transcript.usage_since(next).is_none());
        // Identical updates are still new reports.
        transcript.observe(&update);
        assert!(transcript.usage_since(next).is_some());
    }

    #[test]
    fn a_turn_with_no_output_keeps_an_empty_row() {
        let mut transcript = Transcript::default();
        transcript.push_user("go");
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("t1", "sleep").kind(ToolKind::Other),
        ));
        transcript.observe(&tool_update(
            ToolCallUpdateFields::new().status(ToolCallStatus::Completed),
        ));
        transcript.end_reply();
        assert_eq!(transcript.history[2].content, "");
        assert!(transcript.history[2].tool_result.as_ref().unwrap().success);
    }

    #[test]
    fn pending_tools_survive_end_reply_keeping_pending_and_update_in_place() {
        let mut transcript = Transcript::default();
        transcript.push_user("run checks");
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("bg-1", "cargo check")
                .kind(ToolKind::Execute)
                .status(ToolCallStatus::InProgress),
        ));
        transcript.observe(&SessionUpdate::AgentMessageChunk(
            serde_json::from_value(serde_json::json!({
                "content": {"type": "text", "text": "Running in background."}
            }))
            .unwrap(),
        ));
        transcript.end_reply_keeping_pending();

        // The reply was flushed, and `bg-1` stayed pending rather than interrupted.
        let tool_rows: Vec<_> = transcript
            .history
            .iter()
            .filter(|m| m.role == "tool")
            .collect();
        assert_eq!(tool_rows.len(), 1);
        let record = tool_rows[0].tool_result.as_ref().unwrap();
        assert!(record.pending);
        assert!(record.error_kind.is_none());

        // Later completion updates the original tool row in place without duplicating it.
        transcript.observe(&SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
            "bg-1",
            ToolCallUpdateFields::new()
                .title("cargo check")
                .status(ToolCallStatus::Completed),
        )));
        transcript.observe(&SessionUpdate::AgentMessageChunk(
            serde_json::from_value(serde_json::json!({
                "content": {"type": "text", "text": "Checks passed."}
            }))
            .unwrap(),
        ));
        transcript.end_reply();

        let tool_rows: Vec<_> = transcript
            .history
            .iter()
            .filter(|m| m.role == "tool")
            .collect();
        assert_eq!(tool_rows.len(), 1);
        let record = tool_rows[0].tool_result.as_ref().unwrap();
        assert!(!record.pending);
        assert!(record.success);
        assert!(record.error_kind.is_none());
        assert_eq!(transcript.history.last().unwrap().content, "Checks passed.");
    }

    #[test]
    fn end_reply_with_timing_attaches_timing_to_final_reply() {
        let mut transcript = Transcript::default();
        let history_from = transcript.history.len();
        transcript.push_user("fix it");
        transcript.observe(&SessionUpdate::AgentMessageChunk(
            serde_json::from_value(serde_json::json!({
                "content": {"type": "text", "text": "Fixed."}
            }))
            .unwrap(),
        ));
        let timing = rustcode_core::TurnTiming {
            turn_id: "turn:1".into(),
            started_at: Some("2026-12-14T17:22:12Z".into()),
            ended_at: Some("2026-12-14T17:26:55Z".into()),
            elapsed_work_ms: Some(283_565),
            outcome: Some(rustcode_core::TurnOutcome::Completed),
        };
        transcript.end_reply_with_timing(history_from, timing.clone());

        let last = transcript.history.last().unwrap();
        assert_eq!(last.role, "assistant");
        assert_eq!(last.content, "Fixed.");
        assert_eq!(last.turn.as_ref(), Some(&timing));
    }

    #[test]
    fn end_reply_with_timing_handles_prose_free_and_unstarted_turns() {
        let mut transcript = Transcript::default();
        let timing = rustcode_core::TurnTiming {
            turn_id: "turn:2".into(),
            started_at: Some("2026-12-14T17:22:12Z".into()),
            ended_at: Some("2026-12-14T17:22:24Z".into()),
            elapsed_work_ms: Some(12_000),
            outcome: Some(rustcode_core::TurnOutcome::Cancelled),
        };

        transcript.end_reply_with_timing(0, timing.clone());
        assert!(transcript.history.is_empty());

        let history_from = transcript.history.len();
        transcript.push_user("run");
        transcript.observe(&SessionUpdate::ToolCall(
            ToolCall::new("t1", "sleep").kind(ToolKind::Execute),
        ));
        transcript.end_reply_with_timing(history_from, timing.clone());

        let last = transcript.history.last().unwrap();
        assert_eq!(last.role, "assistant");
        assert_eq!(last.content, "");
        assert!(last.tool_calls.is_empty());
        assert_eq!(last.turn.as_ref(), Some(&timing));
    }
}
