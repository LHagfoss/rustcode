//! A `/compact` the harness refuses because there is nothing to summarise is a
//! no-op, not a failed turn. Pi answers the prompt with an RPC error ("Nothing
//! to compact (session too small)", "Already compacted"), which reached the
//! thread as an error banner with Try again, even on RustCode's own automatic
//! compaction of a thread whose context is mostly tool declarations.

use crate::acp::usage::{CompactionPhase, compaction_progress_card};
use agent_client_protocol::schema::v1::{ContentBlock, SessionUpdate};

/// What the thread says instead of the error.
pub(crate) const NOTHING_TO_COMPACT: &str = "Nothing to compact yet.";

const REFUSALS: [&str; 3] = [
    "nothing to compact",
    "already compacted",
    "not enough messages to compact",
];

/// Whether the prompt is the `/compact` command. RustCode's setup text may
/// follow it on a thread's first prompt.
pub(crate) fn is_compact_command(prompt: &[ContentBlock]) -> bool {
    super::session::prompt_text(prompt)
        .split_whitespace()
        .next()
        == Some("/compact")
}

fn is_refusal(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    REFUSALS.iter().any(|refusal| error.contains(refusal))
}

/// The message that ends a `/compact` turn when `error` is the harness
/// declining it because there is nothing to summarise.
pub(crate) fn nothing_to_compact(error: &str) -> Option<SessionUpdate> {
    is_refusal(error)
        .then(|| compaction_progress_card(CompactionPhase::Skipped, NOTHING_TO_COMPACT.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol::schema::v1::TextContent;

    fn text(text: &str) -> Vec<ContentBlock> {
        vec![ContentBlock::Text(TextContent::new(text))]
    }

    #[test]
    fn pis_refusals_of_compact_end_the_turn_without_an_error() {
        let pi = r#"Internal error: {"details":"pi compact failed: Nothing to compact (session too small)"}"#;
        let update = serde_json::to_value(nothing_to_compact(pi).unwrap()).unwrap();
        assert_eq!(update["_meta"]["rustcode"]["phase"], "skipped");
        assert_eq!(update["content"]["text"], NOTHING_TO_COMPACT);
        let again = r#"Internal error: {"details":"pi compact failed: Already compacted"}"#;
        assert!(nothing_to_compact(again).is_some());
        assert!(is_compact_command(&text("/compact")));
        assert!(is_compact_command(&text("/compact keep the plan")));
        assert!(is_compact_command(&text("/compact\n\n<setup>…</setup>")));
    }

    #[test]
    fn other_failures_and_other_prompts_stay_errors() {
        let timeout = r#"Internal error: {"details":"pi compact failed: request timed out"}"#;
        assert!(nothing_to_compact(timeout).is_none());
        assert!(!is_compact_command(&text("what is /compact?")));
        assert!(!is_compact_command(&text("/compaction")));
    }
}
