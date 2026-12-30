use super::HarnessMirror;
use crate::remote::ProjectionLimits;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum HarnessPublish {
    None,
    TextDelta(String),
    Snapshot,
}

impl HarnessMirror {
    pub(crate) fn take_publish(&self, limits: &ProjectionLimits) -> HarnessPublish {
        let mut state = self.lock();
        if state.structural_dirty {
            return HarnessPublish::Snapshot;
        }
        if !state.dirty {
            return HarnessPublish::None;
        }
        if state.turn.is_none() || state.live.len() <= state.live_published {
            state.dirty = false;
            return HarnessPublish::None;
        }
        let delta = &state.live[state.live_published..];
        if delta.len() > limits.live_response_bytes {
            return HarnessPublish::Snapshot;
        }
        let text = delta.to_owned();
        state.live_published = state.live.len();
        state.dirty = false;
        HarnessPublish::TextDelta(text)
    }

    pub(crate) fn restore_live_cursor(&self, published: usize) {
        let mut state = self.lock();
        state.live_published = state.live_published.min(published);
        state.dirty = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::ops::SessionRegistration;
    use agent_client_protocol::schema::v1::{
        ContentBlock, ContentChunk, SessionUpdate, TextContent, ToolCallContent, ToolCallStatus,
        ToolCallUpdate, ToolCallUpdateFields,
    };
    use std::path::PathBuf;

    fn mirror() -> HarnessMirror {
        HarnessMirror::new(
            "session-1".into(),
            "codex".into(),
            PathBuf::from("/tmp/repo"),
            "gpt-5".into(),
            "Test".into(),
            Vec::new(),
            true,
        )
    }

    fn registration() -> SessionRegistration {
        SessionRegistration {
            session_id: "session-1".into(),
            registration_epoch: 1,
        }
    }

    fn message_chunk(text: &str) -> SessionUpdate {
        SessionUpdate::AgentMessageChunk(ContentChunk::new(ContentBlock::Text(TextContent::new(
            text,
        ))))
    }

    fn thought_chunk(text: &str) -> SessionUpdate {
        SessionUpdate::AgentThoughtChunk(ContentChunk::new(ContentBlock::Text(TextContent::new(
            text,
        ))))
    }

    #[test]
    fn streaming_assistant_chunks_emit_text_deltas_instead_of_snapshots() {
        let mirror = mirror();
        let limits = ProjectionLimits::default();
        mirror.sync_turn(true);
        assert_eq!(mirror.take_publish(&limits), HarnessPublish::Snapshot);
        let _ = mirror.snapshot(&registration(), 1, &limits);
        assert_eq!(mirror.take_publish(&limits), HarnessPublish::None);

        mirror.observe(&message_chunk("Hello "));
        assert_eq!(
            mirror.take_publish(&limits),
            HarnessPublish::TextDelta("Hello ".into())
        );
        assert_eq!(mirror.take_publish(&limits), HarnessPublish::None);

        mirror.observe(&message_chunk("world!"));
        assert_eq!(
            mirror.take_publish(&limits),
            HarnessPublish::TextDelta("world!".into())
        );

        mirror.sync_turn(false);
        assert_eq!(mirror.take_publish(&limits), HarnessPublish::Snapshot);
        let snap = mirror.snapshot(&registration(), 3, &limits);
        assert_eq!(snap.transcript.last().unwrap().content.text, "Hello world!");
    }

    #[test]
    fn thought_chunks_and_running_tool_output_do_not_trigger_redundant_snapshots() {
        let mirror = mirror();
        let limits = ProjectionLimits::default();
        mirror.sync_turn(true);
        let _ = mirror.snapshot(&registration(), 1, &limits);

        mirror.observe(&thought_chunk("considering options"));
        assert_eq!(mirror.take_publish(&limits), HarnessPublish::None);

        let started = ToolCallUpdate::new(
            "call-1",
            ToolCallUpdateFields::new()
                .title("shell")
                .status(ToolCallStatus::InProgress),
        );
        mirror.observe(&SessionUpdate::ToolCallUpdate(started));
        assert_eq!(mirror.take_publish(&limits), HarnessPublish::Snapshot);
        let _ = mirror.snapshot(&registration(), 1, &limits);

        let progress = ToolCallUpdate::new(
            "call-1",
            ToolCallUpdateFields::new()
                .status(ToolCallStatus::InProgress)
                .content(vec![ToolCallContent::from(ContentBlock::Text(
                    TextContent::new("line 1\n"),
                ))]),
        );
        mirror.observe(&SessionUpdate::ToolCallUpdate(progress));
        assert_eq!(mirror.take_publish(&limits), HarnessPublish::None);

        let done = ToolCallUpdate::new(
            "call-1",
            ToolCallUpdateFields::new()
                .status(ToolCallStatus::Completed)
                .content(vec![ToolCallContent::from(ContentBlock::Text(
                    TextContent::new("line 2"),
                ))]),
        );
        mirror.observe(&SessionUpdate::ToolCallUpdate(done));
        assert_eq!(mirror.take_publish(&limits), HarnessPublish::Snapshot);
    }

    #[test]
    fn snapshot_advances_live_cursor_so_subsequent_deltas_never_repeat() {
        let mirror = mirror();
        let limits = ProjectionLimits::default();
        mirror.sync_turn(true);
        mirror.observe(&message_chunk("part 1 "));
        let snap = mirror.snapshot(&registration(), 1, &limits);
        assert_eq!(snap.turn.unwrap().live_response.text, "part 1 ");
        assert_eq!(mirror.take_publish(&limits), HarnessPublish::None);

        mirror.observe(&message_chunk("part 2"));
        assert_eq!(
            mirror.take_publish(&limits),
            HarnessPublish::TextDelta("part 2".into())
        );
    }
}
