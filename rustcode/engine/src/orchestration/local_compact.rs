//! `compact_session` with no app attached: the engine compacts the thread
//! after its turn, and continues the task when asked.

use std::collections::HashSet;
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};

use serde_json::{Value, json};

const CONTINUE: &str = "Continued after compaction\n\nYour context was compacted. Nothing you were doing was cancelled: continue the task where you left off.\n\n<!-- rustcode:continued -->";

/// Threads whose compaction waits for their turn to end.
static REQUESTED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Mutex::default);

fn requested() -> MutexGuard<'static, HashSet<String>> {
    REQUESTED.lock().unwrap_or_else(PoisonError::into_inner)
}

pub(crate) fn is_requested(thread: &str) -> bool {
    requested().contains(thread)
}

fn error(code: &str, message: impl Into<String>) -> Value {
    json!({ "error": { "code": code, "message": message.into() } })
}

/// Whether the app's answer to `tool` is that it went away before answering.
pub(super) fn app_went_away(tool: &str, success: bool, content: &str) -> bool {
    tool == super::COMPACT_SESSION && !success && content.contains("incoming_transport_closed")
}

pub(super) fn answer(caller: &str, args: &Value) -> Value {
    if let Err(remote) = super::local::local_machine(args) {
        return remote;
    }
    let target = args
        .get("session_id")
        .and_then(Value::as_str)
        .map(super::local::strip_own_host)
        .filter(|id| !id.is_empty())
        .unwrap_or(caller);
    let resume = args.get("resume").and_then(Value::as_bool) == Some(true);
    if target != caller {
        if let Err(refusal) = super::local_threads::delegation(caller, super::COMPACT_SESSION) {
            return refusal;
        }
        let reachable = crate::sessions::session_meta_by_id(target)
            .is_some_and(|meta| super::local::may_reach(caller, target, &meta));
        if !reachable {
            return error("not_allowed", super::local::reach_refused());
        }
    }
    if crate::harness::store::load(target).is_none() {
        return error(
            "not_allowed",
            "this harness does not support native compaction",
        );
    }
    if resume && !super::local_threads::wakes_without_app(target) {
        return error(
            "unavailable",
            "resume needs the RustCode app open while the thread is at Ask access: nobody could approve what it does next. Nothing was sent.",
        );
    }
    if !requested().insert(target.to_owned()) {
        return error(
            "not_allowed",
            "a compaction is already requested for this thread",
        );
    }
    let thread = target.to_owned();
    tokio::spawn(async move {
        let compacted = super::local_threads::deliver_notice(&thread, "/compact").await;
        requested().remove(&thread);
        let delivered = match compacted {
            Ok(()) if resume => super::local_threads::deliver_notice(&thread, CONTINUE).await,
            other => other,
        };
        if let Err(why) = delivered {
            crate::dbg_log!("compaction of {thread} was not completed: {why}");
        }
    });
    json!({ "session_id": target, "status": "scheduled", "resume": resume })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_compaction_the_app_never_answered_falls_to_the_engine() {
        let closed = r#"error: compact_thread failed: {"reason": "incoming_transport_closed"}"#;
        let tool = crate::orchestration::COMPACT_SESSION;
        assert!(app_went_away(tool, false, closed));
        assert!(!app_went_away(tool, false, "error: not_allowed"));
        assert!(!app_went_away(tool, true, closed));
        assert!(!app_went_away("message_session", false, closed));
    }

    #[test]
    fn a_thread_on_no_harness_is_refused() {
        let answer = answer("no-such-thread", &json!({}));
        assert_eq!(answer["error"]["code"], "not_allowed");
        assert!(!is_requested("no-such-thread"));
    }
}
