//! Where an external harness's turn went: its tool calls, and the rest, which
//! is the model's. The built-in harness times its model calls itself; an ACP
//! harness only reports when each tool call began and ended, so its model time
//! is the turn's wall time less the stretches a tool was running.

use crate::data_store::ToolCallRow;

/// The turn's time split as `(model_ms, tool_ms)`. Overlapping tool calls
/// count once, so parallel calls are not double-subtracted. `None` when a
/// finished call has no start or end, since then the split would be a guess.
pub(super) fn turn_split(duration_ms: i64, calls: &[ToolCallRow]) -> Option<(i64, i64)> {
    let mut spans = Vec::with_capacity(calls.len());
    for call in calls {
        let start = parse(call.started_at.as_deref()?)?;
        let end = parse(call.at.as_deref()?)?;
        spans.push((start, end.max(start)));
    }
    spans.sort_unstable();
    let mut tool_ms = 0;
    let mut open: Option<(i64, i64)> = None;
    for (start, end) in spans {
        open = match open {
            Some((from, to)) if start <= to => Some((from, to.max(end))),
            Some((from, to)) => {
                tool_ms += to - from;
                Some((start, end))
            }
            None => Some((start, end)),
        };
    }
    if let Some((from, to)) = open {
        tool_ms += to - from;
    }
    let tool_ms = tool_ms.min(duration_ms.max(0));
    Some((duration_ms.max(0) - tool_ms, tool_ms))
}

fn parse(at: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(at)
        .ok()
        .map(|at| at.timestamp_millis())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(started_at: Option<&str>, at: Option<&str>) -> ToolCallRow {
        ToolCallRow {
            tool_name: "execute".to_owned(),
            success: Some(true),
            exit_code: None,
            at: at.map(str::to_owned),
            started_at: started_at.map(str::to_owned),
            duration_ms: None,
            output_bytes: None,
            truncated: None,
            mcp_server: None,
            harness_tool: None,
            command_name: None,
            error_kind: None,
        }
    }

    #[test]
    fn overlapping_calls_count_once_and_the_rest_is_model_time() {
        let calls = [
            call(Some("2026-12-01T10:00:01Z"), Some("2026-12-01T10:00:04Z")),
            call(Some("2026-12-01T10:00:02Z"), Some("2026-12-01T10:00:05Z")),
            call(Some("2026-12-01T10:00:08Z"), Some("2026-12-01T10:00:09Z")),
        ];
        assert_eq!(turn_split(10_000, &calls), Some((5_000, 5_000)));
    }

    #[test]
    fn a_turn_without_tools_is_all_model_time() {
        assert_eq!(turn_split(7_000, &[]), Some((7_000, 0)));
    }

    #[test]
    fn an_untimed_call_leaves_the_split_unknown() {
        let calls = [call(None, Some("2026-12-01T10:00:04Z"))];
        assert_eq!(turn_split(10_000, &calls), None);
    }
}
