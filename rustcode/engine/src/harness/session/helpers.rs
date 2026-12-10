//! Prompt text formatting, error text, account directory lookup, command-guard
//! refusal handling, and session-info title filtering.

use crate::harness::store::HarnessRecord;
use agent_client_protocol::schema::v1::{
    ContentBlock, RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse,
    SessionUpdate, TextContent,
};
use std::path::{Path, PathBuf};
use std::time::Duration;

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
pub(super) fn unsupported_option(harness: &str, id: &str, error: String) -> String {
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
pub(crate) fn compaction_error_kind(error: Option<&str>) -> String {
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
pub(super) fn waited(timeout: Duration) -> String {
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
    let dir = crate::harness::config::config_dir().ok()?;
    crate::harness::config::load_accounts_in(&dir)
        .into_iter()
        .find(|known| known.id == account && known.harness == harness)
        .map(|known| known.resolved_dir())
}

/// The answer to an approval request for a shell command the project's command
/// policy refuses: the harness's reject option, with the violation counted
/// against the thread. `None` for anything else, which goes on to the user.
pub(super) fn guard_refusal(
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

/// A harness's update without a title it gave the thread. RustCode owns the
/// thread's name (the first prompt, its generated title, a rename by the user
/// or by `update_session`), but Claude Code renames its session as it works
/// and sends each name on: the sidebar row then changed with what the agent
/// was doing, and went back to the saved title on the next list. The rest of
/// the update goes on; one that held only a title is dropped.
pub(super) fn without_harness_title(update: SessionUpdate) -> Option<SessionUpdate> {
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
