//! Unit tests for tool transcript formatting, caching, notices, and row layout.

use super::cache::{TOOL_RESULT_CACHE, cached_file_edit_diff, tool_result_status};
use super::entry::{
    ToolTranscriptEntry, ToolTranscriptKind, tool_call_arguments, tool_transcript_entry,
};
use super::layout::{
    append_tool_preview, call_summary, cap_collapsed_tool_body, collapse_command_preview,
    command_child_lines, indent_generic_tool_body, tool_child_line, tool_preview_window,
    tool_status_glyph,
};
use super::separators::{is_hidden_system_notice, system_notice_for_display};

#[test]
fn running_tool_result_uses_the_shared_small_status_marker() {
    let entry = ToolTranscriptEntry {
        message_index: 0,
        tool_name: "run_command".to_owned(),
        action: "Bash".to_owned(),
        target: "cargo test".to_owned(),
        success: false,
        status: "running".to_owned(),
        body: Vec::new(),
        kind: ToolTranscriptKind::Command,
        diff_counts: None,
        earlier: 0,
        earlier_failed: 0,
        target_is_note: false,
        summary: None,
    };
    assert_eq!(tool_status_glyph(&entry), '○');

    let mut completed = entry;
    completed.status = "completed".to_owned();
    completed.success = true;
    assert_eq!(tool_status_glyph(&completed), '✓');
}

#[test]
fn legacy_arguments_skip_prose_without_losing_supported_call_encodings() {
    use rustcode::controller::{ChatMessage, ToolProtocol};
    for protocol in [
        ToolProtocol::Native,
        ToolProtocol::Json,
        ToolProtocol::ApiNative,
    ] {
        for content in [
            r#"{"name":"run_command","arguments":{"command":"cargo test"}}"#,
            "```tool\n{\"name\":\"run_command\",\"arguments\":{\"command\":\"cargo test\"}}\n```",
            "[TOOL_CALLS]run_command {\"command\":\"cargo test\"}",
        ] {
            let mut state = RenderState::new();
            state.active_tool_protocol = protocol;
            let call = ChatMessage::new("assistant", content);
            let expected = rustcode_tool_protocol::resolve_tool_calls(&call, protocol);
            assert_eq!(expected.len(), 1, "fixture {content}");
            state.history.push(call);
            for _ in 0..100 {
                state
                    .history
                    .push(ChatMessage::new("assistant", "Ordinary prose 日本語"));
            }
            state
                .history
                .push(ChatMessage::new("tool", "run_command: done"));
            let snapshot = crate::ui::render_snapshot::render_snapshot(&state);
            assert_eq!(
                tool_call_arguments(&snapshot, 101, "run_command"),
                expected[0].arguments
            );
        }
    }
}

#[test]
fn inline_diff_reuses_cached_rows_and_keys_file_language_and_width() {
    let _theme_guard = crate::ui::tests::lock_theme_test();
    TOOL_RESULT_CACHE.with(|cache| cache.borrow_mut().entries.clear());
    let diff = "@@ -1 +1 @@\n+fn main() { let answer = 42; }\n";
    let first = cached_file_edit_diff(diff, "main.rs", 40, false);
    let second = cached_file_edit_diff(diff, "main.rs", 40, false);
    assert_eq!(first, second);
    TOOL_RESULT_CACHE.with(|cache| assert_eq!(cache.borrow().entries.len(), 1));
    cached_file_edit_diff(diff, "main.py", 40, false);
    cached_file_edit_diff(diff, "main.rs", 20, false);
    cached_file_edit_diff(diff, "main.rs", 40, true);
    cached_file_edit_diff("@@ -1 +1 @@\n+changed\n", "main.rs", 40, false);
    TOOL_RESULT_CACHE.with(|cache| assert_eq!(cache.borrow().entries.len(), 5));
}

use rustcode::controller::RenderState;

#[test]
fn raw_deferred_batch_notice_is_hidden_from_model_cells() {
    assert!(is_hidden_system_notice(
        "[The model emitted 4 tool calls. Only one was executed this round; the remaining calls (grep, write_to_file) were not executed or scheduled.]"
    ));
    assert!(!is_hidden_system_notice("Notice: background task finished"));
}

#[test]
fn deferred_tool_batch_notice_does_not_look_like_a_failure() {
    assert_eq!(
        system_notice_for_display(
            "[The model emitted 5 tool calls. 4 were executed this round; the remaining calls (get_status (call_123)) were not executed or scheduled. Reissue deferred calls only after reviewing the real results.]"
        ),
        Some("Tool calls were deferred by the scheduler; they did not run.")
    );
}

#[test]
fn scheduler_queued_notice_is_not_shown() {
    assert_eq!(
        system_notice_for_display(
            "[The model emitted 2 tool calls. 1 were executed this round. The scheduler held 1 over the per-response workspace-change limit and queued them for automatic execution in a later round (run_command (call_123)); do not reissue them, their real results arrive without another request from you.]"
        ),
        None,
        "calls the harness runs by itself need no notice"
    );
}

#[test]
fn scheduler_mixed_and_unscheduled_notices_preserve_their_action() {
    assert_eq!(
        system_notice_for_display(
            "[The model emitted 3 tool calls. 1 were executed this round. The scheduler held 1 over the per-response workspace-change limit and queued them for automatic execution in a later round (write_to_file (call_2)); do not reissue them. The harness did not schedule 1 call(s) (grep (call_3)); reissue them only after reviewing the real results. The remaining 2 call(s) were not executed: review the real results above.]"
        ),
        Some("Some tool calls were queued; review the other results above.")
    );
    assert_eq!(
        system_notice_for_display(
            "[The model emitted 2 tool calls. 1 were executed this round. The harness did not schedule 1 call(s) (grep (call_2)); reissue them only after reviewing the real results. The remaining 1 call(s) were not executed: review the real results above.]"
        ),
        Some("Some tool calls were not run; review the results above.")
    );
}

#[test]
fn deferred_tool_result_is_not_rendered_as_a_failed_call() {
    let mut state = RenderState::new();
    state.history.push(rustcode::controller::ChatMessage::new(
        "tool",
        "read_email: error: intentionally deferred by the scheduler; reissue it only if still needed after reviewing the executed results",
    ));
    let snapshot = crate::ui::render_snapshot::render_snapshot(&state);
    assert!(tool_transcript_entry(&snapshot, 0, 80, false).is_none());
}

#[test]
fn queued_tool_result_hides_synthetic_error_but_keeps_canonical_detail() {
    use rustcode::controller::ToolResultRecord;

    let mut state = RenderState::new();
    let mut message = rustcode::controller::ChatMessage::new(
        "tool",
        "run_command: error: held by the harness and queued for automatic execution in a later round; do not reissue it",
    );
    message.tool_result = Some(ToolResultRecord {
        tool_name: "run_command".to_owned(),
        success: false,
        error_kind: Some("Deferred".to_owned()),
        ..ToolResultRecord::default()
    });
    state.history.push(message);

    let snapshot = crate::ui::render_snapshot::render_snapshot(&state);
    assert!(
        tool_transcript_entry(&snapshot, 0, 80, false).is_none(),
        "synthetic queue acknowledgements should not look like command failures"
    );
    assert!(
        snapshot.active_history()[0]
            .content
            .contains("do not reissue it")
    );
}

#[test]
fn validation_rejection_notice_has_a_compact_ui_projection() {
    let detailed = "[Tool call rejected before execution: invalid arguments for 'reply_to_chat_message'. Schema path: $.message_id is required. Expected arguments for 'reply_to_chat_message' use these keys: [\"chat_name\", \"confirm\", \"message\", \"message_id\"]. Example: {...}] Emit one corrected tool call. Batch independent read-only calls freely.";
    assert_eq!(
        system_notice_for_display(detailed),
        Some("[Warning, check debug for more info]")
    );
    assert!(!is_hidden_system_notice(detailed));
}

fn tool_message_with_record(
    record: rustcode::controller::ToolResultRecord,
) -> rustcode::controller::ChatMessage {
    let mut message =
        rustcode::controller::ChatMessage::new("tool", "run_command: Task started in background.");
    message.tool_result = Some(record);
    message
}

#[test]
fn pending_background_launch_renders_running_not_failed() {
    let message = tool_message_with_record(rustcode::controller::ToolResultRecord {
        workspace_generation: None,
        workspace_epoch: None,
        evidence_hash: None,
        tool_name: "run_command".to_owned(),
        success: false,
        pending: true,
        ..Default::default()
    });
    assert_eq!(
        tool_result_status(&message, "run_command", "Task started in background."),
        (true, "background".to_owned())
    );
}

#[test]
fn cancelled_background_task_renders_cancelled_not_failed() {
    let message = tool_message_with_record(rustcode::controller::ToolResultRecord {
        workspace_generation: None,
        workspace_epoch: None,
        evidence_hash: None,
        tool_name: "background_task".to_owned(),
        success: false,
        error_kind: Some("Cancelled".to_owned()),
        ..Default::default()
    });
    assert_eq!(
        tool_result_status(&message, "background_task", "background task cancelled"),
        (false, "cancelled".to_owned())
    );
}

#[test]
fn completed_exit_zero_still_renders_exit_status() {
    let message = tool_message_with_record(rustcode::controller::ToolResultRecord {
        workspace_generation: None,
        workspace_epoch: None,
        evidence_hash: None,
        tool_name: "run_command".to_owned(),
        success: true,
        exit_code: Some(0),
        ..Default::default()
    });
    assert_eq!(
        tool_result_status(&message, "run_command", "exit code: 0"),
        (true, "exit 0".to_owned())
    );
}

#[test]
fn command_preview_collapses_whitespace_and_truncates() {
    use unicode_width::UnicodeWidthStr;
    assert_eq!(collapse_command_preview("ls -la", 20), "ls -la");
    let collapsed = collapse_command_preview("echo a;\n  echo b", 20);
    assert!(!collapsed.contains('\n'), "{collapsed:?}");
    let long = collapse_command_preview("curl -sS https://example.com/very/long/path", 20);
    assert!(long.ends_with('…'), "{long:?}");
    assert!(long.width() <= 20, "{long:?}");
}

#[test]
fn a_call_summary_follows_the_target_only_when_it_fits() {
    let entry = ToolTranscriptEntry {
        message_index: 0,
        tool_name: "web_search".to_owned(),
        action: "Search".to_owned(),
        target: "lhagfoss".to_owned(),
        success: true,
        status: "completed".to_owned(),
        body: Vec::new(),
        kind: ToolTranscriptKind::Tool,
        diff_counts: None,
        earlier: 0,
        earlier_failed: 0,
        target_is_note: false,
        summary: call_summary(
            &serde_json::json!({"summary": "  Finding public profiles\nignored"}),
        ),
    };
    let wide = tool_child_line(&entry, true, false, 80, false)[0].to_string();
    assert!(
        wide.contains("Search lhagfoss · Finding public profiles"),
        "{wide:?}"
    );
    // Too narrow for the whole summary: the target keeps the room.
    let narrow = tool_child_line(&entry, true, false, 30, false)[0].to_string();
    assert!(narrow.contains("lhagfoss"), "{narrow:?}");
    assert!(!narrow.contains("Finding"), "{narrow:?}");
}

#[test]
fn fitting_generic_tool_title_keeps_hint_inline() {
    let entry = ToolTranscriptEntry {
        message_index: 0,
        tool_name: "get_time".to_owned(),
        action: "GetTime".to_owned(),
        target: "".to_owned(),
        success: true,
        status: "completed".to_owned(),
        body: (0..10)
            .map(|i| ratatui::text::Line::from(format!("output {i}")))
            .collect(),
        kind: ToolTranscriptKind::Tool,
        diff_counts: None,
        earlier: 0,
        earlier_failed: 0,
        target_is_note: false,
        summary: None,
    };
    let title = tool_child_line(&entry, true, false, 80, false);
    let body = indent_generic_tool_body(
        entry.body.clone(),
        &rustcode::controller::Verbosity::Low,
        80,
        false,
        false,
    );
    let mut lines = Vec::new();
    append_tool_preview(&mut lines, title, body, &entry, true, 80, false);
    assert!(lines[0].to_string().contains("GetTime (ctrl+o all"));
    assert_eq!(lines.len(), 6);
    assert!(lines.last().unwrap().to_string().contains("output 9"));
}

#[test]
fn narrow_command_preview_keeps_compact_expand_hint_inside_its_row() {
    use ratatui::{
        buffer::Buffer,
        layout::Rect,
        widgets::{Paragraph, Widget},
    };

    let entry = ToolTranscriptEntry {
        message_index: 0,
        tool_name: "run_command".to_owned(),
        action: "Run".to_owned(),
        target: "echo this command has a longer target".to_owned(),
        success: true,
        status: "exit 0".to_owned(),
        body: Vec::new(),
        kind: ToolTranscriptKind::Command,
        diff_counts: None,
        earlier: 0,
        earlier_failed: 0,
        target_is_note: false,
        summary: None,
    };
    let width = 24;
    let lines = command_child_lines(&entry, true, true, width, false);
    assert!(
        lines.iter().all(|line| line.width() <= usize::from(width)),
        "wrapped command rows plus expand hint must stay within the terminal width: {lines:?}"
    );
    assert!(lines[0].to_string().contains("(ctrl+o all)"), "{lines:?}");
    assert!(!lines[0].to_string().contains("to expand"), "{lines:?}");

    let area = Rect::new(0, 0, width, lines.len() as u16);
    let mut buffer = Buffer::empty(area);
    Paragraph::new(lines).render(area, &mut buffer);
    let first_row = (0..width)
        .map(|column| buffer[(column, 0)].symbol())
        .collect::<String>();
    assert!(first_row.contains("(ctrl+o all)"), "{first_row:?}");
}

#[test]
fn tool_preview_window_preserves_head_tail_and_forced_markers() {
    use ratatui::text::Line;

    let overflow = tool_preview_window(9, false).expect("overflow marker");
    assert_eq!(
        (
            overflow.head_rows,
            overflow.tail_rows,
            overflow.omitted_rows
        ),
        (2, 2, 5)
    );
    let rows = (0..9)
        .map(|row| Line::from(format!("row {row}")))
        .collect::<Vec<_>>();
    let capped = cap_collapsed_tool_body(rows, false)
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>();
    assert_eq!(
        capped,
        ["row 0", "row 1", "  │ … +5 lines", "row 7", "row 8"]
    );

    let forced_marker = tool_preview_window(4, true).expect("byte marker");
    assert_eq!(
        (
            forced_marker.head_rows,
            forced_marker.tail_rows,
            forced_marker.omitted_rows
        ),
        (4, 0, 0)
    );

    assert!(tool_preview_window(5, false).is_none());
    let full_with_forced_marker =
        tool_preview_window(5, true).expect("marker occupies one preview row");
    assert_eq!(
        (
            full_with_forced_marker.head_rows,
            full_with_forced_marker.tail_rows,
            full_with_forced_marker.omitted_rows
        ),
        (2, 2, 1)
    );
}
