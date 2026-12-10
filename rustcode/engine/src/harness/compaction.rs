use crate::acp::usage::{CompactionPhase, compaction_card, compaction_progress_card};
use agent_client_protocol::schema::v1::{
    ContentBlock, Meta, SessionUpdate, ToolCallContent, ToolCallStatus,
};
use serde_json::Value;
use std::collections::HashMap;

pub(crate) const ROLE: &str = "compaction";
pub(crate) const COMPLETED_TEXT: &str = "Context compacted.";

pub(crate) fn completed_notice() -> SessionUpdate {
    compaction_card(None, None, Some(COMPLETED_TEXT.to_owned()))
}

pub(crate) fn is_legacy_pi_reply(text: &str) -> bool {
    let (header, _) = text.split_once("\n\n").unwrap_or((text, ""));
    let mut lines = header.lines();
    matches!(
        lines.next(),
        Some("Compaction completed." | "Compaction completed. (custom instructions applied)")
    ) && lines.next().is_none_or(|line| {
        line.strip_prefix("Tokens before: ")
            .is_some_and(|tokens| tokens.parse::<u64>().is_ok())
    }) && lines.next().is_none()
}

pub(crate) fn failed_notice(error: Option<&str>) -> SessionUpdate {
    let error = error
        .unwrap_or_default()
        .trim()
        .trim_start_matches("Compaction failed:")
        .trim();
    super::compact_noop::nothing_to_compact(error).unwrap_or_else(|| {
        compaction_progress_card(
            CompactionPhase::Failed,
            if error.is_empty() {
                "Context compaction failed.".to_owned()
            } else {
                format!("Context compaction failed: {error}")
            },
        )
    })
}

pub(crate) fn phase(meta: Option<&Meta>) -> Option<&str> {
    let details = meta?.get("rustcode")?;
    (details.get("kind")?.as_str()? == "compaction").then(|| {
        details
            .get("phase")
            .and_then(Value::as_str)
            .unwrap_or("completed")
    })
}

/// The data-store row for a compaction the adapter itself reports as a card,
/// for a harness that sends no compaction of its own.
pub(crate) fn card_row(
    update: &SessionUpdate,
    thread_id: &str,
    harness: &str,
    tokens_before: Option<i64>,
) -> Option<crate::data_store::CompactionRow> {
    let SessionUpdate::AgentMessageChunk(chunk) = update else {
        return None;
    };
    let success = match phase(chunk.meta.as_ref())? {
        "completed" => true,
        "failed" => false,
        _ => return None,
    };
    let error = match &chunk.content {
        ContentBlock::Text(text) => text.text.strip_prefix("Context compaction failed: "),
        _ => None,
    };
    Some(crate::data_store::CompactionRow {
        thread_id: thread_id.to_owned(),
        turn_id: None,
        harness: Some(harness.to_owned()),
        model: None,
        at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        duration_ms: None,
        trigger: "manual".to_owned(),
        mode: Some("harness_summary".to_owned()),
        tokens_before,
        tokens_after: None,
        messages_before: None,
        messages_after: None,
        idle_secs_before: None,
        count: None,
        success,
        error_kind: (!success).then(|| super::session::compaction_error_kind(error)),
        external_id: None,
        source: Some(harness.to_owned()),
    })
}

pub(crate) fn air_metadata(meta: Option<&Meta>) -> Option<&Value> {
    meta?.get("jetbrains")?.pointer("/air/contextCompaction")
}

pub(crate) fn is_compaction_tool(meta: Option<&Meta>, title: Option<&str>) -> bool {
    title == Some("Compact conversation")
        || air_metadata(meta).is_some()
        || meta
            .and_then(|meta| meta.get("claudeCode"))
            .and_then(|claude| claude.get("toolName"))
            .and_then(Value::as_str)
            == Some("compact")
}

pub(crate) fn tool_error<'a>(
    facts: Option<&'a Value>,
    content: Option<&'a [ToolCallContent]>,
) -> Option<&'a str> {
    facts
        .and_then(|facts| facts.get("error"))
        .and_then(Value::as_str)
        .or_else(|| {
            content?.iter().find_map(|item| match item {
                ToolCallContent::Content(content) => match &content.content {
                    ContentBlock::Text(text) => Some(text.text.as_str()),
                    _ => None,
                },
                _ => None,
            })
        })
}

#[derive(Default)]
pub(crate) struct ToolNotices {
    statuses: HashMap<String, ToolCallStatus>,
}

impl ToolNotices {
    pub(crate) fn normalize(&mut self, update: &mut SessionUpdate) -> bool {
        let (id, status, meta, title, facts, content) = match &*update {
            SessionUpdate::ToolCall(call) => (
                call.tool_call_id.0.as_ref(),
                Some(call.status),
                call.meta.as_ref(),
                Some(call.title.as_str()),
                call.raw_output.as_ref(),
                Some(call.content.as_slice()),
            ),
            SessionUpdate::ToolCallUpdate(update) => (
                update.tool_call_id.0.as_ref(),
                update.fields.status,
                update.meta.as_ref(),
                update.fields.title.as_deref(),
                update.fields.raw_output.as_ref(),
                update.fields.content.as_deref(),
            ),
            _ => return true,
        };
        let previous = self.statuses.get(id).copied();
        if previous.is_none() && !is_compaction_tool(meta, title) {
            return true;
        }
        let Some(status) = status else {
            return false;
        };
        if matches!(
            previous,
            Some(ToolCallStatus::Completed | ToolCallStatus::Failed)
        ) {
            return false;
        }
        let status = match status {
            ToolCallStatus::Pending | ToolCallStatus::InProgress => ToolCallStatus::InProgress,
            other => other,
        };
        if previous == Some(status) {
            return false;
        }
        self.statuses.insert(id.to_owned(), status);
        *update = match status {
            ToolCallStatus::InProgress => {
                compaction_progress_card(CompactionPhase::Started, "Compacting context…".to_owned())
            }
            ToolCallStatus::Completed => completed_notice(),
            ToolCallStatus::Failed => {
                failed_notice(tool_error(air_metadata(meta).or(facts), content))
            }
            _ => return false,
        };
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::harness::transcript::{Transcript, replay};
    use serde_json::json;

    fn update(value: Value) -> SessionUpdate {
        serde_json::from_value(value).unwrap()
    }

    fn wire(update: SessionUpdate) -> Value {
        serde_json::to_value(update).unwrap()
    }

    #[test]
    fn a_card_is_recorded_with_how_the_compaction_ended() {
        let done = card_row(&completed_notice(), "t", "antigravity", Some(483_049)).unwrap();
        assert!(done.success);
        assert_eq!(done.tokens_before, Some(483_049));
        let failed = failed_notice(Some("Individual quota reached."));
        let failed = card_row(&failed, "t", "antigravity", None).unwrap();
        assert!(!failed.success);
        assert_eq!(
            failed.error_kind.as_deref(),
            Some("individual_quota_reached")
        );
        let started = compaction_progress_card(CompactionPhase::Started, "…".to_owned());
        assert!(card_row(&started, "t", "antigravity", None).is_none());
    }

    #[test]
    fn claude_compaction_is_one_notice_and_never_a_tool_call() {
        let mut notices = ToolNotices::default();
        let mut transcript = Transcript::default();
        transcript.push_user("continue");
        let text = |text| {
            update(json!({
                "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}
            }))
        };
        transcript.observe(&text("Before"));
        let mut started = update(json!({
            "sessionUpdate": "tool_call", "toolCallId": "compact-1", "status": "in_progress",
            "title": "Compact conversation", "kind": "think",
            "_meta": {"jetbrains": {"air": {"contextCompaction": {"version": 1}}}}
        }));
        assert!(notices.normalize(&mut started));
        assert_eq!(
            wire(started.clone())["_meta"]["rustcode"]["phase"],
            "started"
        );
        transcript.observe(&started);
        let mut completed = update(json!({
            "sessionUpdate": "tool_call_update", "toolCallId": "compact-1", "status": "completed"
        }));
        assert!(notices.normalize(&mut completed));
        assert_eq!(
            wire(completed.clone())["_meta"]["rustcode"]["phase"],
            "completed"
        );
        transcript.observe(&completed);
        let mut later_facts = update(json!({
            "sessionUpdate": "tool_call_update", "toolCallId": "compact-1",
            "_meta": {"jetbrains": {"air": {"contextCompaction": {"preTokens": 1234}}}}
        }));
        assert!(!notices.normalize(&mut later_facts));
        transcript.observe(&text("After"));
        transcript.end_reply();

        let chunks: Vec<_> = replay(&transcript.history, None)
            .into_iter()
            .map(wire)
            .collect();
        let texts: Vec<_> = chunks
            .iter()
            .filter_map(|chunk| chunk["content"]["text"].as_str())
            .collect();
        assert_eq!(texts, ["continue", "Before", COMPLETED_TEXT, "After"]);
        assert_eq!(chunks[2]["_meta"]["rustcode"]["phase"], "completed");
    }

    #[test]
    fn replay_converts_the_old_pi_summary_only_after_a_compact_command() {
        use rustcode_core::ChatMessage;

        let old_reply = "Compaction completed. (custom instructions applied)\nTokens before: 60000\n\nGenerated summary.";
        let history = [
            ChatMessage::new("user", "/compact keep API notes"),
            ChatMessage::new("assistant", old_reply),
            ChatMessage::new("user", "Quote the example"),
            ChatMessage::new("assistant", old_reply),
        ];
        let chunks: Vec<_> = replay(&history, None).into_iter().map(wire).collect();
        assert_eq!(chunks[1]["_meta"]["rustcode"]["phase"], "completed");
        assert_eq!(chunks[1]["content"]["text"], COMPLETED_TEXT);
        assert_eq!(chunks[3]["content"]["text"], old_reply);
    }

    #[test]
    fn claude_compaction_failure_keeps_its_reason_and_distinguishes_a_noop() {
        let mut notices = ToolNotices::default();
        for (id, error, phase, text) in [
            (
                "failed",
                "API overloaded",
                "failed",
                "Context compaction failed: API overloaded",
            ),
            (
                "skipped",
                "Not enough messages to compact.",
                "skipped",
                "Nothing to compact yet.",
            ),
        ] {
            let mut failed = update(json!({
                "sessionUpdate": "tool_call_update", "toolCallId": id, "status": "failed",
                "rawOutput": {"error": error}, "_meta": {"claudeCode": {"toolName": "compact"}}
            }));
            assert!(notices.normalize(&mut failed));
            let result = wire(failed);
            assert_eq!(result["_meta"]["rustcode"]["phase"], phase);
            assert_eq!(result["content"]["text"], text);
        }
    }
}
