//! Forking a thread into a new one beside it (`_rustcode/session/fork`).
//!
//! Mirrors T3 Code's fork execution policy: when forking at the latest turn on
//! a harness whose live adapter supports native fork (Codex `thread/fork`, ACP
//! `session/fork`), the fork reuses the provider's native session state. For
//! every other harness, for an earlier turn, or when native fork is unavailable
//! or fails, the fork copies the conversation history (up to the requested
//! turn) and hands it off via `HarnessRecord.handoff_from` so the first prompt
//! in the fork carries budgeted portable context.

use agent_client_protocol::Error;
use rustcode_core::ChatMessage;
use rustcode_session::{SessionRelationship, SessionWorkspace};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::PathBuf;

pub(crate) const FORK_CAPABILITY_VERSION: u64 = 1;

#[derive(Debug, Clone, Serialize, Deserialize, agent_client_protocol::JsonRpcRequest)]
#[request(method = "_rustcode/session/fork", response = serde_json::Value)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ForkSessionRequest {
    pub session_id: String,
    /// Optional 0-based index of the last user turn to include in the fork.
    /// Omit to fork the full conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub up_to_user_turn: Option<usize>,
    /// Optional title for the forked thread; defaults to `<source title> (fork)`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

/// Truncate `history` so it ends right before the `(up_to_user_turn + 1)`-th
/// non-empty user message. Returns `(truncated, at_head)`, where `at_head` is
/// true when `up_to_user_turn` is the last user turn in `history`.
pub(crate) fn truncate_history_after_user_turn(
    history: &[ChatMessage],
    up_to_user_turn: usize,
) -> Option<(Vec<ChatMessage>, bool)> {
    let user_positions: Vec<usize> = history
        .iter()
        .enumerate()
        .filter_map(|(index, message)| {
            (message.role == "user" && !message.content.trim().is_empty()).then_some(index)
        })
        .collect();
    if up_to_user_turn >= user_positions.len() {
        return None;
    }
    let at_head = up_to_user_turn + 1 == user_positions.len();
    let end = if at_head {
        history.len()
    } else {
        user_positions[up_to_user_turn + 1]
    };
    Some((history[..end].to_vec(), at_head))
}

fn default_fork_title(source_title: Option<&str>) -> String {
    source_title
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .map(|title| format!("{title} (fork)"))
        .unwrap_or_else(|| "Forked chat".to_owned())
}

fn fork_workspace(
    source_session_id: &str,
    fallback_cwd: Option<PathBuf>,
) -> Option<SessionWorkspace> {
    crate::sessions::load_session_workspace(source_session_id)
        .map(|workspace| SessionWorkspace {
            task_workspace_id: None,
            ..workspace
        })
        .or_else(|| {
            fallback_cwd.map(|cwd| SessionWorkspace {
                cwd,
                additional_directories: Vec::new(),
                task_workspace_id: None,
            })
        })
}

fn account_display_name(harness: &str, account_id: Option<&str>) -> Option<String> {
    let account_id = account_id?;
    let dir = crate::harness::config::config_dir().ok()?;
    let accounts = crate::harness::config::load_accounts_in(&dir);
    accounts
        .iter()
        .find(|known| known.harness == harness && known.id == account_id)
        .map(|known| known.display_name().to_owned())
}

pub(super) async fn fork_session(
    server: &super::AcpServer,
    request: ForkSessionRequest,
) -> Result<Value, Error> {
    let source_id = request.session_id.trim();
    if !rustcode_session::valid_session_id(source_id) {
        return Err(Error::invalid_params().data("invalid session id"));
    }

    let active_external = super::harnesses::get(&server.external, source_id).await;
    let external_record = match &active_external {
        Some(session) => Some(session.record()),
        None => crate::harness::store::load(source_id),
    };

    let (full_history, builtin_config, fallback_cwd, source_title) =
        if let Some(record) = &external_record {
            let history = match &active_external {
                Some(session) => session.recorded_history(),
                None => crate::sessions::load_session_history_direct(source_id),
            };
            let title = record
                .title
                .clone()
                .or_else(|| crate::sessions::load_session_title(source_id));
            (history, None, Some(record.cwd.clone()), title)
        } else if let Some(agent) = server.builtin_agent(source_id).await {
            let (history, config, root) = agent.fork_snapshot().await;
            let title = crate::sessions::load_session_title(source_id);
            (history, Some(config), root, title)
        } else {
            let history = crate::sessions::load_session_history_direct(source_id);
            let title = crate::sessions::load_session_title(source_id);
            (history, None, None, title)
        };

    if !crate::sessions::session_has_content(&full_history) {
        return Err(Error::invalid_params().data("There is nothing to fork yet."));
    }

    let (history, at_head) = match request.up_to_user_turn {
        Some(turn_index) => truncate_history_after_user_turn(&full_history, turn_index)
            .ok_or_else(|| Error::invalid_params().data("The requested turn is out of range."))?,
        None => (full_history, true),
    };

    let new_id = crate::sessions::create_detached_session();
    if new_id.is_empty() {
        return Err(Error::internal_error()
            .data("Session storage is unavailable, so the chat cannot be forked."));
    }

    let workspace = fork_workspace(source_id, fallback_cwd);
    let fork_cwd = workspace
        .as_ref()
        .map(|ws| ws.cwd.clone())
        .or_else(|| external_record.as_ref().map(|r| r.cwd.clone()))
        .unwrap_or_default();
    if let Some(workspace) = &workspace {
        let _ = crate::sessions::save_session_workspace(&new_id, workspace);
    }

    let title = request
        .title
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| default_fork_title(source_title.as_deref()));
    crate::sessions::save_session_title(&new_id, &title);
    crate::sessions::save_session_history(&new_id, &history);
    crate::threads::parent::record(&new_id, source_id, SessionRelationship::Fork);

    let strategy = if let Some(record) = external_record {
        let native_id = if at_head {
            if let Some(session) = &active_external {
                session.try_native_fork(&fork_cwd).await
            } else {
                None
            }
        } else {
            None
        };
        let now = chrono::Utc::now().to_rfc3339();
        let (native_session_id, handoff_from, strategy) = match native_id {
            Some(id) => (Some(id), None, "native_fork"),
            None => {
                let account_name = account_display_name(&record.harness, record.account.as_deref());
                let from_label =
                    crate::harness::handoff::label(&record.harness, account_name.as_deref());
                (None, Some(from_label), "portable_context")
            }
        };
        let forked_record = crate::harness::store::HarnessRecord {
            harness: record.harness,
            account: record.account,
            native_session_id,
            cwd: fork_cwd,
            title: Some(title.clone()),
            model: record.model,
            pending_model_notice: record.pending_model_notice,
            effort: record.effort,
            fast: record.fast,
            usage: None,
            handoff_from,
            auto_compact_off: record.auto_compact_off,
            created_at: now.clone(),
            updated_at: now,
        };
        crate::harness::store::save(&new_id, &forked_record);
        strategy
    } else {
        if let Some(config) = &builtin_config {
            crate::sessions::record_session_settings(&new_id, config);
        }
        "native_fork"
    };

    crate::sessions::flush_history();
    Ok(json!({
        "sessionId": new_id,
        "title": title,
        "strategy": strategy,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_history() -> Vec<ChatMessage> {
        vec![
            ChatMessage::new("user", "first question"),
            ChatMessage::new("assistant", "first answer"),
            ChatMessage::new("user", "second question"),
            ChatMessage::new("assistant", "second answer"),
            ChatMessage::new("user", "third question"),
            ChatMessage::new("assistant", "third answer"),
        ]
    }

    #[test]
    fn truncates_after_earlier_user_turn_and_marks_non_head() {
        let history = sample_history();
        let (sliced, at_head) = truncate_history_after_user_turn(&history, 0).unwrap();
        assert!(!at_head);
        assert_eq!(sliced.len(), 2);
        assert_eq!(sliced[0].content, "first question");
        assert_eq!(sliced[1].content, "first answer");

        let (sliced, at_head) = truncate_history_after_user_turn(&history, 1).unwrap();
        assert!(!at_head);
        assert_eq!(sliced.len(), 4);
        assert_eq!(sliced[3].content, "second answer");
    }

    #[test]
    fn keeps_full_history_and_marks_head_for_last_user_turn() {
        let history = sample_history();
        let (sliced, at_head) = truncate_history_after_user_turn(&history, 2).unwrap();
        assert!(at_head);
        assert_eq!(sliced.len(), 6);
        assert!(truncate_history_after_user_turn(&history, 3).is_none());
    }

    #[test]
    fn default_title_appends_fork_suffix() {
        assert_eq!(default_fork_title(Some("Fix bug")), "Fix bug (fork)");
        assert_eq!(default_fork_title(Some("   ")), "Forked chat");
        assert_eq!(default_fork_title(None), "Forked chat");
    }
}
