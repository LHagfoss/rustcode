use super::{ContentBlock, ExternalSession, SessionUpdate};
use crate::acp::questions::{question_permission_request, question_reply};
use crate::controller::{QuestionPrompt, QuestionReply};
use tokio::sync::Notify;

#[derive(Default)]
pub(super) struct Detector {
    tail: String,
    reported: bool,
}

impl Detector {
    pub(super) fn observe(&mut self, update: &SessionUpdate) -> Option<String> {
        if self.reported {
            return None;
        }
        let SessionUpdate::AgentMessageChunk(chunk) = update else {
            return None;
        };
        let ContentBlock::Text(text) = &chunk.content else {
            return None;
        };
        self.tail.push_str(&text.text);
        let start = self
            .tail
            .floor_char_boundary(self.tail.len().saturating_sub(2048));
        self.tail.drain(..start);
        let (prefix, notice) = self.tail.rsplit_once("**Model fallback:** ")?;
        if !matches!(prefix.rsplit('\n').next()?.trim(), ">" | "") {
            return None;
        }
        let (reason, retry) = notice.split_once("; retried with ")?;
        if !reason.contains(" declined this request") {
            return None;
        }
        let (model, outcome) = retry.split_once(". ")?;
        let end = outcome
            .find(".\n")
            .or_else(|| outcome.strip_suffix('.').map(str::len))?;
        let outcome = &outcome[..end];
        if !outcome.starts_with("The session ") && !outcome.starts_with("Only that response ") {
            return None;
        }
        self.reported = true;
        Some(
            format!("{reason}. Claude Code retried with {model}. {outcome}.")
                .chars()
                .take(700)
                .collect(),
        )
    }
}

impl ExternalSession {
    pub(super) fn model_blocked(&self) -> bool {
        self.harness.id == "claude-code"
            && self
                .record
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .pending_model_notice
                .is_some()
    }

    pub(super) fn block_model(&self, message: String) {
        self.save_record(|record| record.pending_model_notice = Some(message));
    }

    pub(super) async fn confirm_model(&self, cancel: &Notify) -> bool {
        let Some(message) = self.record().pending_model_notice else {
            return false;
        };
        let allow = "Allow future prompts";
        let prompt = QuestionPrompt {
            header: "Claude Code stopped".into(),
            text: format!("{message} Allow more prompts in this session?"),
            options: vec!["Keep stopped".into(), allow.into()],
            descriptions: vec![
                "Keep this thread paused until you approve.".into(),
                "Allow pending and future prompts. The stopped turn will not be retried.".into(),
            ],
            multiple: false,
        };
        let id = format!("model-notice-{:016x}", rand::random::<u64>());
        let request = question_permission_request(&self.id, &id, &prompt);
        let response = tokio::select! {
            response = (self.question_asker())(request) => response,
            () = cancel.notified() => None,
        };
        if matches!(response.and_then(|r| question_reply(&r, &prompt)), Some(QuestionReply::Options(labels)) if labels.len() == 1 && labels[0] == allow)
        {
            self.save_record(|record| record.pending_model_notice = None);
            return true;
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::harness::{HarnessKind, session::test_support};

    #[tokio::test]
    async fn fallback_stops_and_survives_reload_until_explicit_consent() {
        let harness = test_support::harness("claude-code", HarnessKind::Acp);
        let thread = test_support::thread(&harness, None);
        for text in [
            "\n> **Model fall",
            "back:** claude-opus-5-5 declined this request (cyber); retried with claude-opus-4-8. The session will continue on claude-opus-4-8.\n",
        ] {
            let update = serde_json::from_value(serde_json::json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}})).unwrap();
            assert!(
                thread
                    .session
                    .out
                    .send(super::super::Output::Update(update))
                    .is_ok()
            );
        }
        thread.session.flush().await;
        assert!(thread.session.model_blocked());
        let saved = serde_json::to_string(&thread.session.record()).unwrap();
        for (choice, approved) in [
            (None, false),
            (Some("question_option_0"), false),
            (Some("question_option_1"), true),
        ] {
            let mut restored =
                test_support::with_record(&harness, serde_json::from_str(&saved).unwrap(), choice);
            assert_eq!(
                restored.session.confirm_model(&Notify::new()).await,
                approved
            );
            let request = restored.permissions.try_recv().unwrap();
            let card = serde_json::to_string(&request).unwrap();
            assert!(
                card.contains("claude-opus-5-5")
                    && card.contains("claude-opus-4-8")
                    && card.contains("cyber")
            );
            assert_eq!(restored.session.model_blocked(), !approved);
        }
    }
}
