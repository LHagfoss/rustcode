//! Auto-compaction the engine runs itself.
//!
//! The desktop app decides when a thread compacts
//! (`apps/desktop/src/state/autoCompact.ts`). With no app attached nobody did,
//! so a thread that worked overnight kept its whole context. The engine then
//! applies the same size rule as a turn ends. The threshold also reaches the
//! harnesses that can compact inside a turn ([`claude_window`], Codex's
//! `model_auto_compact_token_limit`), since the rule only looks between turns.

use agent_client_protocol::schema::v1::{ContentBlock, TextContent};
use serde_json::{Map, Value};

/// Claude Code compacts this far below the window it is given: the reply it
/// reserves and its own margin.
const CLAUDE_MARGIN: u64 = 33_000;
/// The smallest window Claude Code accepts.
const CLAUDE_MIN_WINDOW: u64 = 100_000;
pub(crate) const CLAUDE_WINDOW_ENV: &str = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";

/// The context size at which `session_id` compacts, when the user chose a mode
/// and it is on. A machine that never set one compacts nothing by itself.
pub(crate) fn threshold(session_id: &str) -> Option<u64> {
    let mode = crate::acp::settings::chosen_for_session("auto-compact-mode", session_id)?;
    matches!(mode.as_str(), Some("size" | "cache"))
        .then(|| crate::acp::settings::value_for_session("auto-compact-threshold", session_id))?
        .and_then(|value| value.as_f64())
        .map(|tokens| tokens as u64)
        .filter(|tokens| *tokens > 0)
}

/// The window that makes Claude Code compact at about `threshold` tokens.
pub(crate) fn claude_window(threshold: u64) -> u64 {
    (threshold + CLAUDE_MARGIN).max(CLAUDE_MIN_WINDOW)
}

/// The thread's own switch, as the app sends it with each prompt.
pub(crate) fn off_in(meta: Option<&Map<String, Value>>) -> Option<bool> {
    meta?.get("rustcode")?.get("autoCompactOff")?.as_bool()
}

pub(crate) fn prompt() -> Vec<ContentBlock> {
    vec![ContentBlock::Text(TextContent::new("/compact"))]
}

/// What a thread is like as its turn ends.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Facts<'a> {
    pub harness: &'a str,
    pub used: u64,
    pub threshold: u64,
    pub app_attached: bool,
    pub switched_off: bool,
    pub settled: bool,
    pub delegate: bool,
    pub requested: bool,
}

/// `Err` names why the thread is left alone.
pub(crate) fn decide(facts: Facts<'_>) -> Result<(), &'static str> {
    if facts.used < facts.threshold {
        return Err("below the threshold");
    }
    if facts.app_attached {
        return Err("the app decides");
    }
    if facts.switched_off {
        return Err("off for this thread");
    }
    if !matches!(
        facts.harness,
        "claude-code" | "codex" | "antigravity" | "pi"
    ) {
        return Err("harness cannot compact");
    }
    if facts.settled {
        return Err("thread settled");
    }
    if facts.delegate {
        return Err("delegate");
    }
    if facts.requested {
        return Err("already requested");
    }
    Ok(())
}

/// `_rustcode/session/compactionSkipped`: the app left a thread over its
/// threshold alone, and why. Kept in the thread's log.
pub(crate) fn log_app_skip(params: &Value) {
    let text = |key: &str| params.get(key).and_then(Value::as_str);
    let (Some(session), Some(reason)) = (text("sessionId"), text("reason")) else {
        return;
    };
    log(session, "app", params["used"].as_u64().unwrap_or(0), reason);
}

pub(crate) fn log(session: &str, by: &str, used: u64, outcome: &str) {
    crate::logger::operational_event(
        "auto_compact",
        serde_json::json!({"session_id": session, "by": by, "used": used, "outcome": outcome}),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const LONG_THREAD: Facts<'_> = Facts {
        harness: "claude-code",
        used: 362_000,
        threshold: 200_000,
        app_attached: false,
        switched_off: false,
        settled: false,
        delegate: false,
        requested: false,
    };

    #[test]
    fn a_long_thread_compacts_only_when_no_app_does_it() {
        assert_eq!(decide(LONG_THREAD), Ok(()));
        let refused = [
            Facts {
                used: 199_999,
                ..LONG_THREAD
            },
            Facts {
                app_attached: true,
                ..LONG_THREAD
            },
            Facts {
                switched_off: true,
                ..LONG_THREAD
            },
            Facts {
                harness: "rustcode",
                ..LONG_THREAD
            },
            Facts {
                settled: true,
                ..LONG_THREAD
            },
            Facts {
                delegate: true,
                ..LONG_THREAD
            },
            Facts {
                requested: true,
                ..LONG_THREAD
            },
        ];
        for facts in refused {
            assert!(decide(facts).is_err(), "{facts:?}");
        }
    }

    #[test]
    fn claude_gets_a_window_it_accepts_that_compacts_at_the_threshold() {
        assert_eq!(claude_window(200_000), 233_000);
        assert_eq!(claude_window(20_000), 100_000);
    }

    #[test]
    fn the_threads_switch_is_read_only_when_the_app_sent_it() {
        let meta = json!({"rustcode": {"autoCompactOff": true}});
        assert_eq!(off_in(meta.as_object()), Some(true));
        assert_eq!(off_in(json!({"rustcode": {}}).as_object()), None);
        assert_eq!(off_in(None), None);
    }
}
