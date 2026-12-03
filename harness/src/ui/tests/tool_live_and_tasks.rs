use super::*;
use crate::ui::render_snapshot::set_current_response;

#[test]
fn active_tool_does_not_repeat_a_committed_thought() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    let thought = "<think>Plan the shell command.</think>";
    state.history.push(ChatMessage::new("assistant", thought));
    set_current_response(&mut state, thought);
    state.status = AppStatus::Streaming;
    std::sync::Arc::make_mut(&mut state.live_tool_calls).push(
        rustcode::controller::LiveToolCall::new("call-1", None, "run_command", "Bash", "sleep 10"),
    );
    let rendered = render_state_to_text(&mut state, 100, 24);
    assert_eq!(
        rendered.matches("Plan the shell command.").count(),
        1,
        "rendered: {rendered:?}"
    );
}

#[test]
fn running_block_names_each_call_and_puts_its_state_behind_it() {
    let now = std::time::Instant::now();
    let mut running = rustcode::controller::LiveToolCall::new(
        "local:1",
        None,
        "run_command",
        "Bash",
        "cargo test --workspace",
    );
    running.execution_started = true;
    running.started_at = now - std::time::Duration::from_secs(12);
    let mut waiting = rustcode::controller::LiveToolCall::new(
        "local:2",
        None,
        "view_file",
        "Read",
        "src/main.rs",
    );
    waiting.execution_started = false;
    let rows = crate::ui::history_cell::render_live_tool_cell_at(
        &[running, waiting],
        80,
        &rustcode::controller::Verbosity::High,
        false,
        now,
        None,
    )
    .into_iter()
    .map(|line| line.to_string())
    .collect::<Vec<_>>();
    assert_eq!(
        rows,
        [
            "• Ran",
            "  ○ Bash cargo test --workspace · 12s",
            "  ○ Read src/main.rs",
        ]
    );
}

#[test]
fn high_verbosity_names_the_running_call_in_the_transcript() {
    let mut state = RenderState::new();
    let mut call = rustcode::controller::LiveToolCall::new(
        "local:1",
        None,
        "run_command",
        "Bash",
        "cargo test --workspace",
    );
    call.execution_started = true;
    std::sync::Arc::make_mut(&mut state.live_tool_calls).push(call);

    // The call is named in the chat; the status row by the composer only
    // carries the state of the turn.
    let tail = crate::ui::render_live_tail(&state, 80, 24)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        tail.contains("cargo test --workspace"),
        "rendered: {tail:?}"
    );
}

#[test]
fn live_tool_projection_does_not_hide_partial_assistant_stream() {
    let mut state = RenderState::new();
    state.verbosity = rustcode::controller::Verbosity::Low;
    state.status = AppStatus::Streaming;
    set_current_response(&mut state, "partial assistant response");
    std::sync::Arc::make_mut(&mut state.live_tool_calls).push(
        rustcode::controller::LiveToolCall::new(
            "local:1",
            None,
            "view_file",
            "Read",
            "src/main.rs",
        ),
    );

    let text = crate::ui::render_live_tail(&state, 80, 24)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>()
        .join("\n");

    assert!(text.contains("src/main.rs"), "rendered: {text:?}");
    assert!(
        text.contains("partial assistant response"),
        "rendered: {text:?}"
    );
}

#[test]
fn live_tool_projection_hides_streamed_code_edit_call_syntax() {
    let mut state = RenderState::new();
    state.verbosity = rustcode::controller::Verbosity::Low;
    state.status = AppStatus::Streaming;
    set_current_response(
        &mut state,
        concat!(
            "The edit is in progress.\n\n```tool\n",
            r#"{"name":"replace_file_content","arguments":{"path":"src/main.rs","target_content":"old","replacement":"new"}}"#
        ),
    );
    assert!(
        rustcode_tool_protocol::parse_tool_call(
            &state.current_response,
            state.active_tool_protocol
        )
        .is_some()
    );
    assert!(
        crate::ui::scrollback::mutable_stream_text(&state.current_response)
            .contains("target_content")
    );
    std::sync::Arc::make_mut(&mut state.live_tool_calls).push(
        rustcode::controller::LiveToolCall::new(
            "local:1",
            None,
            "replace_file_content",
            "Edit",
            "src/main.rs",
        ),
    );

    let text = crate::ui::render_live_tail(&state, 100, 24)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>()
        .join("\n");

    // The streamed call syntax stays hidden, but the live tool identity
    // names its target.
    assert!(text.contains("src/main.rs"), "rendered: {text:?}");
    assert!(!text.contains("target_content"), "rendered: {text:?}");
    assert!(!text.contains("replacement"), "rendered: {text:?}");
}

#[test]
fn live_tool_and_assistant_cells_update_and_clear_independently() {
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    set_current_response(&mut state, "partial response");
    std::sync::Arc::make_mut(&mut state.live_tool_calls).push(
        rustcode::controller::LiveToolCall::new(
            "local:1",
            None,
            "view_file",
            "Read",
            "src/main.rs",
        ),
    );
    let mut transcript = crate::ui::TranscriptState::default();

    let first = crate::ui::render_live_tail_with_transcript(
        &render_snapshot(&state),
        80,
        24,
        &mut transcript,
    )
    .into_iter()
    .map(|line| line.to_string())
    .collect::<Vec<_>>()
    .join("\n");
    let repeated = crate::ui::render_live_tail_with_transcript(
        &render_snapshot(&state),
        80,
        24,
        &mut transcript,
    )
    .into_iter()
    .map(|line| line.to_string())
    .collect::<Vec<_>>()
    .join("\n");
    assert_eq!(first, repeated, "unchanged projections must not duplicate");

    std::sync::Arc::make_mut(&mut state.live_tool_calls).clear();
    let assistant_only = crate::ui::render_live_tail_with_transcript(
        &render_snapshot(&state),
        80,
        24,
        &mut transcript,
    )
    .into_iter()
    .map(|line| line.to_string())
    .collect::<Vec<_>>()
    .join("\n");
    assert!(assistant_only.contains("partial response"));
    assert!(!assistant_only.contains("src/main.rs"));

    set_current_response(&mut state, "");
    let tools_and_assistant_cleared = crate::ui::render_live_tail_with_transcript(
        &render_snapshot(&state),
        80,
        24,
        &mut transcript,
    )
    .into_iter()
    .map(|line| line.to_string())
    .collect::<Vec<_>>()
    .join("\n");
    assert!(!tools_and_assistant_cleared.contains("partial response"));
    assert!(!tools_and_assistant_cleared.contains("src/main.rs"));
}

#[test]
fn speculative_tool_without_target_is_not_rendered() {
    let mut call = rustcode::controller::LiveToolCall::new("local:1", None, "list", "List", "");
    call.execution_started = false;

    let rendered = crate::ui::history_cell::render_live_tool_cell(&[call], 80, false);

    assert!(rendered.is_empty());
}

#[test]
fn low_verbosity_live_tools_show_only_the_current_call() {
    use rustcode::controller::{LiveToolCall, Verbosity};
    let _theme_guard = lock_theme_test();

    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    for (id, target) in [("call-1", "first-target"), ("call-2", "second-target")] {
        let mut call = LiveToolCall::new(id, None, "run_command", "Bash", target);
        call.execution_started = true;
        std::sync::Arc::make_mut(&mut state.live_tool_calls).push(call);
    }
    state.verbosity = Verbosity::High;
    let high = render_state_to_text(&mut state, 80, 20);
    assert!(
        high.contains("first-target") && high.contains("second-target"),
        "{high}"
    );
    state.verbosity = Verbosity::Low;
    let low = render_state_to_text(&mut state, 80, 20);
    assert!(!low.contains("first-target"), "{low}");
    assert!(low.contains("second-target"), "{low}");
}

#[test]
fn live_tool_output_shows_latest_at_low_verbosity() {
    use rustcode::controller::{LiveToolCall, LiveToolOutputChunk, Verbosity};

    for (name, action, target, payload, shown_at_low) in [
        (
            "run_command",
            "Bash",
            "printf output",
            "live-bash-payload",
            true,
        ),
        (
            "view_file",
            "Read",
            "src/main.rs",
            "live-read-payload",
            true,
        ),
        (
            "mcp_custom_tool",
            "Lookup",
            "query",
            "live-mcp-payload",
            true,
        ),
        (
            "use_skill",
            "UseSkill",
            "release-automation",
            "live-skill-payload",
            true,
        ),
    ] {
        let mut call = LiveToolCall::new("live:1", None, name, action, target);
        call.execution_started = true;
        call.output.push_back(LiveToolOutputChunk {
            stderr: false,
            text: payload.to_owned(),
        });

        let low = crate::ui::history_cell::render_live_tool_cell_with_verbosity(
            &[call.clone()],
            80,
            &Verbosity::Low,
            true,
            None,
        )
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>()
        .join("\n");
        assert_eq!(
            low.contains(payload),
            shown_at_low,
            "low verbosity output for {name}: {low}"
        );

        let high = crate::ui::history_cell::render_live_tool_cell_with_verbosity(
            &[call],
            80,
            &Verbosity::High,
            true,
            None,
        )
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>()
        .join("\n");
        assert!(
            !high.contains(payload),
            "high verbosity output for {name}: {high}"
        );
    }
}

#[test]
fn live_shell_output_wraps_japanese_and_keeps_omission_inside_five_rows() {
    use unicode_width::UnicodeWidthStr;

    let mut call = rustcode::controller::LiveToolCall::new(
        "local:1",
        None,
        "run_command",
        "Bash",
        "spotify-cli p status",
    );
    call.output
        .push_back(rustcode::controller::LiveToolOutputChunk {
            stderr: false,
            text: format!(
                "{}\n{}\n",
                "日本語の長い状態".repeat(8),
                "次の状態".repeat(8)
            ),
        });
    call.omitted_output_bytes = 2048;

    let rendered = crate::ui::history_cell::render_live_tool_cell(&[call], 24, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    let body_start = rendered
        .iter()
        .position(|line| line.contains('日'))
        .unwrap();
    assert!(
        rendered.len() - body_start <= 5,
        "live body rows: {rendered:?}"
    );
    assert!(rendered.iter().any(|line| line.contains('日')));
    assert!(rendered.iter().any(|line| line.contains("2K")));
    assert!(
        rendered.iter().all(|line| line.width() <= 24),
        "live Japanese output wraps by display width: {rendered:?}"
    );
}

#[test]
fn committed_thought_is_not_repeated_while_an_mcp_call_is_still_invisible() {
    // #1770: an argument-less MCP call has no target until it starts, so the
    // live cell is hidden while `current_response` still holds the thought
    // that history already committed. The thought painted twice.
    let _theme_guard = lock_theme_test();
    let thought = "<think>List the Teams chats.</think>";
    for started in [false, true] {
        let mut state = RenderState::new();
        state.history.push(ChatMessage::new("user", "teams?"));
        state.history.push(ChatMessage::new("assistant", thought));
        set_current_response(&mut state, thought);
        state.status = AppStatus::Streaming;
        let mut call = rustcode::controller::LiveToolCall::new(
            "call-1",
            None,
            "mcp__teams__list_chats",
            "teams.list_chats",
            "?",
        );
        call.execution_started = started;
        std::sync::Arc::make_mut(&mut state.live_tool_calls).push(call);
        let rendered = render_state_to_text(&mut state, 100, 24);
        assert_eq!(
            rendered.matches("Thought for").count()
                + rendered.matches("List the Teams chats.").count(),
            1,
            "started={started}: {rendered}"
        );
    }
}

fn background_launch_message(task_id: &str, command: &str) -> rustcode::controller::ChatMessage {
    use rustcode::controller::{ChatMessage, ToolResultRecord};
    ChatMessage::new(
        "tool",
        format!(
            "run_command: Task started in background. Task ID: {task_id}. Status: Pending. Command: {command}. Completion notification: enabled."
        ),
    )
    .with_tool_result(ToolResultRecord {
        tool_name: "run_command".into(),
        success: true,
        pending: true,
        command: Some(command.into()),
        ..Default::default()
    })
}

fn task_completion_message(
    task_id: &str,
    command: &str,
    exit_code: Option<i32>,
    error_kind: Option<&str>,
    output: &str,
) -> rustcode::controller::ChatMessage {
    use rustcode::controller::{ChatMessage, ToolResultRecord};
    ChatMessage::new(
        "tool",
        format!("background_task: Task {task_id} completed. Command: {command}. Output:\n{output}"),
    )
    .with_tool_result(ToolResultRecord {
        tool_name: "background_task".into(),
        success: exit_code == Some(0) && error_kind.is_none(),
        exit_code,
        error_kind: error_kind.map(str::to_owned),
        command: Some(command.into()),
        ..Default::default()
    })
}

fn tool_group_text(state: &RenderState, indices: &[usize]) -> String {
    crate::ui::render_committed_tool_result_group(state, indices, 80, false)
        .iter()
        .map(Line::to_string)
        .collect::<Vec<_>>()
        .join("\n")
}

#[test]
fn background_launch_row_follows_the_task_to_its_end() {
    use rustcode::controller::{ChatMessage, ToolCallRef};
    let launch = || {
        let mut state = RenderState::new();
        state.history.push(
            ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
                id: "call-1".to_owned(),
                name: "run_command".to_owned(),
                arguments: r#"{"command":"cargo build","background":true}"#.to_owned(),
            }]),
        );
        state.history.push(
            background_launch_message("task-1", "cargo build").answering(Some("call-1".to_owned())),
        );
        state
    };

    // No completion in history: the task is still running.
    let state = launch();
    let running = tool_group_text(&state, &[1]);
    assert!(
        running.contains("✓ Bash cargo build · background"),
        "{running}"
    );

    // A completion for another task changes nothing.
    let mut state = launch();
    state.history.push(task_completion_message(
        "task-11",
        "sleep 1",
        Some(1),
        None,
        "exit code: 1",
    ));
    let other = tool_group_text(&state, &[1]);
    assert!(other.contains("Bash cargo build · background"), "{other}");

    for (exit_code, error_kind, expected) in [
        (Some(0), None, "  ✓ Bash cargo build"),
        (Some(101), None, "  ✗ Bash cargo build · exit 101"),
        (None, Some("Execution"), "  ✗ Bash cargo build · failed"),
        (None, Some("Cancelled"), "  ✗ Bash cargo build · cancelled"),
    ] {
        let mut state = launch();
        state
            .history
            .push(ChatMessage::new("assistant", "Started."));
        state.history.push(task_completion_message(
            "task-1",
            "cargo build",
            exit_code,
            error_kind,
            "done",
        ));
        let text = tool_group_text(&state, &[1]);
        let row = text
            .lines()
            .find(|line| line.contains("Bash cargo build"))
            .unwrap_or_else(|| panic!("{text}"));
        assert_eq!(row.trim_end(), expected, "{text}");
        assert!(!text.contains("background"), "{text}");
    }

    // A result the model read through `manage_task` `wait` never becomes a
    // `background_task` message, so the wait result settles the row.
    let mut state = launch();
    state.history.push(ChatMessage::new(
        "tool",
        "manage_task: Task 'task-1' failed (exit code 2). Started at 1 ms; ended at 2 ms. Command: cargo build. Output:\nboom",
    ));
    let waited = tool_group_text(&state, &[1]);
    assert!(waited.contains("✗ Bash cargo build · exit 2"), "{waited}");
}

#[test]
fn consecutive_task_completions_fold_into_the_latest_row() {
    let mut state = RenderState::new();
    for index in 0..3 {
        state.history.push(task_completion_message(
            &format!("task-{index}"),
            &format!("make step{index}"),
            Some(if index == 1 { 2 } else { 0 }),
            None,
            &format!("exit code: 0\nstdout:\noutput of step{index}"),
        ));
    }
    let text = tool_group_text(&state, &[0, 1, 2]);
    let rows = text
        .lines()
        .filter(|line| line.contains(" Task "))
        .collect::<Vec<_>>();
    assert_eq!(rows.len(), 1, "{text}");
    assert!(rows[0].contains("✓ Task make step2"), "{text}");
    assert!(rows[0].contains("+2 earlier (1 failed)"), "{text}");
    assert!(!text.contains("step0") && !text.contains("step1"), "{text}");
    // Closed until opened: one row, no preview.
    assert!(!text.contains("output of step2"), "{text}");

    // The expand key and a click see exactly the row that is drawn.
    let snapshot = render_snapshot(&state);
    assert_eq!(crate::ui::collapsible_tool_indices(&snapshot, 80), vec![2]);
    state.expanded_thoughts.insert(2);
    let opened = tool_group_text(&state, &[0, 1, 2]);
    assert!(opened.contains("output of step2"), "{opened}");
    assert!(!opened.contains("output of step1"), "{opened}");

    // One completion alone carries no count.
    let mut single = RenderState::new();
    single.history.push(task_completion_message(
        "task-9",
        "make all",
        Some(0),
        None,
        "exit code: 0",
    ));
    let text = tool_group_text(&single, &[0]);
    assert!(text.contains("✓ Task make all"), "{text}");
    assert!(!text.contains("earlier"), "{text}");
}

#[test]
fn task_completions_split_by_another_tool_do_not_fold() {
    use rustcode::controller::{ChatMessage, ToolResultRecord};
    let mut state = RenderState::new();
    state.history.push(task_completion_message(
        "task-1",
        "make a",
        Some(0),
        None,
        "exit code: 0",
    ));
    state.history.push(
        ChatMessage::new("tool", "get_time: 12:00").with_tool_result(ToolResultRecord {
            tool_name: "get_time".into(),
            success: true,
            ..Default::default()
        }),
    );
    state.history.push(task_completion_message(
        "task-2",
        "make b",
        Some(0),
        None,
        "exit code: 0",
    ));
    let text = tool_group_text(&state, &[0, 1, 2]);
    assert_eq!(text.matches(" Task make ").count(), 2, "{text}");
    assert!(!text.contains("earlier"), "{text}");
}

const LONG_BACKGROUND_COMMAND: &str = r#"for d in "$HOME/Library/Group Containers" "$HOME/Library/Application Support" "$HOME/Library/Containers" "$HOME/code"; do du -sh "$d" 2>/dev/null; done"#;

const MULTI_LINE_COMMAND: &str = "set -euo pipefail\ncargo build --release --workspace --all-features\ncargo test --workspace -- --nocapture\n";

const LONG_PATH: &str =
    "/Users/lagos/code/rustcode/rustcode/tui/src/ui/some/deeply/nested/module/tool_transcript.rs";

fn run_command_call(id: &str, command: &str) -> rustcode::controller::ToolCallRef {
    rustcode::controller::ToolCallRef {
        id: id.to_owned(),
        name: "run_command".to_owned(),
        arguments: serde_json::json!({"command": command, "background": true}).to_string(),
    }
}

/// A block holding every kind of row with a state behind it, each with a
/// target far wider than a terminal. Returns the state and its tool indices.
fn long_row_block() -> (RenderState, Vec<usize>) {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord};
    let mut state = RenderState::new();
    state.history.push(ChatMessage::new("user", "go"));
    state
        .history
        .push(ChatMessage::new("assistant", "").with_tool_calls(vec![
            run_command_call("call-bg", LONG_BACKGROUND_COMMAND),
            ToolCallRef {
                id: "call-fail".to_owned(),
                name: "run_command".to_owned(),
                arguments: serde_json::json!({"command": MULTI_LINE_COMMAND}).to_string(),
            },
            ToolCallRef {
                id: "call-read".to_owned(),
                name: "view_file".to_owned(),
                arguments: serde_json::json!({"path": LONG_PATH}).to_string(),
            },
            ToolCallRef {
                id: "call-edit".to_owned(),
                name: "replace_file_content".to_owned(),
                arguments: serde_json::json!({"path": LONG_PATH}).to_string(),
            },
            ToolCallRef {
                id: "call-mcp".to_owned(),
                name: "mcp__github__create_pull_request".to_owned(),
                arguments: serde_json::json!({
                    "title": "a pull request title that goes on for a while",
                    "repository": "LHagfoss/rustcode",
                    "base": "main",
                })
                .to_string(),
            },
        ]));
    state.history.push(
        background_launch_message("task-1", LONG_BACKGROUND_COMMAND)
            .answering(Some("call-bg".to_owned())),
    );
    state.history.push(
        ChatMessage::new(
            "tool",
            format!(
                "run_command: exit code: 1\nstdout:\n{}",
                (0..12)
                    .map(|row| format!("output row {row} {}", "x".repeat(60)))
                    .collect::<Vec<_>>()
                    .join("\n")
            ),
        )
        .answering(Some("call-fail".to_owned()))
        .with_tool_result(ToolResultRecord {
            tool_name: "run_command".into(),
            success: false,
            exit_code: Some(1),
            command: Some(MULTI_LINE_COMMAND.into()),
            ..Default::default()
        }),
    );
    for (id, name) in [
        ("call-read", "view_file"),
        ("call-edit", "replace_file_content"),
        ("call-mcp", "mcp__github__create_pull_request"),
    ] {
        state.history.push(
            ChatMessage::new("tool", format!("{name}: error: it did not work"))
                .answering(Some(id.to_owned()))
                .with_tool_result(ToolResultRecord {
                    tool_name: name.into(),
                    success: false,
                    ..Default::default()
                }),
        );
    }
    for index in 0..3 {
        state.history.push(task_completion_message(
            &format!("task-{}", index + 10),
            &format!("{LONG_BACKGROUND_COMMAND} # {index}"),
            Some(if index == 1 { 2 } else { 0 }),
            None,
            "exit code: 0\nstdout:\ndone",
        ));
    }
    let indices = (2..state.history.len()).collect();
    (state, indices)
}

fn is_row_line(line: &str) -> bool {
    ["  ✓ ", "  ✗ "].iter().any(|lead| line.starts_with(lead))
}

#[test]
fn tool_rows_keep_their_state_on_the_row_at_every_width() {
    use rustcode::controller::Verbosity;
    let (mut state, indices) = long_row_block();
    // Low opens its folded run to the same rows high shows.
    state.expanded_tool_runs.insert(indices[0]);
    for verbosity in [Verbosity::High, Verbosity::Low] {
        state.verbosity = verbosity;
        for width in [20u16, 40, 80, 120, 200] {
            let lines =
                crate::ui::render_committed_tool_result_group(&state, &indices, width, false);
            let text = lines
                .iter()
                .map(Line::to_string)
                .collect::<Vec<_>>()
                .join("\n");
            for line in &lines {
                assert!(
                    line.width() <= usize::from(width),
                    "width {width}: {line} is {} wide\n{text}",
                    line.width()
                );
            }
            // Every line is the heading, a row, or output on the spine: a
            // state that wrapped would be none of them.
            let mut rows = Vec::new();
            for (index, line) in text.lines().enumerate() {
                if is_row_line(line) {
                    rows.push(line);
                } else {
                    assert!(
                        (index == 0 && line == "• Ran")
                            || line.starts_with("  │")
                            || line.starts_with("  ▾ "),
                        "width {width}: stray line {line:?}\n{text}"
                    );
                }
            }
            let expected = [
                ("  ✓ Ba", " · background"),
                ("  ✗ Bash", " · exit 1"),
                ("  ✗ Read", " · failed"),
                ("  ✗ Edit", " · failed"),
                ("  ✗ Mcp ", " · failed"),
                ("  ✓ Task", ""),
            ];
            assert_eq!(rows.len(), expected.len(), "width {width}\n{text}");
            for (row, (label, state_text)) in rows.iter().zip(expected) {
                assert!(row.starts_with(label), "width {width}: {row:?}\n{text}");
                assert!(row.ends_with(state_text), "width {width}: {row:?}\n{text}");
            }
            if width >= 40 {
                assert!(rows[0].starts_with("  ✓ Bash for d in"), "{text}");
                assert!(rows[1].starts_with("  ✗ Bash set -euo"), "{text}");
                assert!(rows[2].contains("tool_transcript.rs · failed"), "{text}");
                assert!(rows[5].contains(" · +2 earlier (1 failed)"), "{text}");
            }
            // The launch receipt is for the model; the row says what it says.
            assert!(!text.contains("Task started in background"), "{text}");
        }
    }
}

#[test]
fn live_rows_keep_their_state_on_the_row_at_every_width() {
    use rustcode::controller::{LiveToolCall, Verbosity};
    let mut bash = LiveToolCall::new(
        "local:1",
        None,
        "run_command",
        "Bash",
        LONG_BACKGROUND_COMMAND,
    );
    bash.execution_started = true;
    let mut multi_line =
        LiveToolCall::new("local:2", None, "run_command", "Bash", MULTI_LINE_COMMAND);
    multi_line.execution_started = false;
    let mut read = LiveToolCall::new("local:3", None, "view_file", "Read", LONG_PATH);
    read.execution_started = false;
    let now = bash.started_at + std::time::Duration::from_secs(75);
    let calls = [bash, multi_line, read];
    for width in [10u16, 20, 40, 80, 120, 200] {
        let lines = crate::ui::history_cell::render_live_tool_cell_at(
            &calls,
            width,
            &Verbosity::High,
            false,
            now,
            None,
        );
        let text = lines.iter().map(Line::to_string).collect::<Vec<_>>();
        assert_eq!(text.len(), 4, "width {width}: {text:#?}");
        for line in &lines {
            assert!(
                line.width() <= usize::from(width),
                "width {width}: {text:#?}"
            );
        }
        if width >= 20 {
            assert!(text[1].starts_with("  ○ Bash"), "{text:#?}");
            assert!(text[1].ends_with(" · 1m 15s"), "{text:#?}");
            // A waiting call is in flight like a running one: no state word.
            assert!(!text[2].contains("waiting"), "{text:#?}");
            assert!(text[3].starts_with("  ○ Read"), "{text:#?}");
            assert!(!text[3].contains("waiting"), "{text:#?}");
        }
        if width >= 40 {
            assert!(text[1].starts_with("  ○ Bash for d in"), "{text:#?}");
            assert!(
                text[2].starts_with("  ○ Bash set -euo pipefail "),
                "{text:#?}"
            );
            assert!(text[3].ends_with("tool_transcript.rs"), "{text:#?}");
        }
    }
}

/// History of a turn in which the scheduler held the second of two background
/// commands and ran it in the next round, beside that round's own command.
fn held_call_history(held_record: rustcode::controller::ToolResultRecord) -> RenderState {
    use rustcode::controller::{ChatMessage, ToolResultRecord};
    let mut state = RenderState::new();
    state.history.push(ChatMessage::new("user", "go"));
    state
        .history
        .push(ChatMessage::new("assistant", "").with_tool_calls(vec![
            run_command_call("call-a", "sleep 100"),
            run_command_call("call-b", "make held"),
        ]));
    state.history.push(
        background_launch_message("task-1", "sleep 100").answering(Some("call-a".to_owned())),
    );
    state.history.push(
        ChatMessage::new(
            "tool",
            "run_command: error: held by the harness and queued for automatic execution in a later round; do not reissue it",
        )
        .answering(Some("call-b".to_owned()))
        .with_tool_result(ToolResultRecord {
            tool_name: "run_command".into(),
            success: false,
            error_kind: Some("Deferred".into()),
            ..Default::default()
        }),
    );
    state.history.push(ChatMessage::new(
        "system",
        "[The model emitted 2 tool calls. 1 were executed this round.]",
    ));
    state.history.push(
        ChatMessage::new("assistant", "")
            .with_tool_calls(vec![run_command_call("call-c", "sleep 300")]),
    );
    state.history.push(
        background_launch_message("task-2", "sleep 300").answering(Some("call-c".to_owned())),
    );
    // The held call's result: appended to the later round, with no call id.
    state.history.push(
        ChatMessage::new(
            "tool",
            "run_command: Task started in background. Task ID: task-3. Status: Pending.",
        )
        .with_tool_result(held_record),
    );
    state
}

#[test]
fn held_call_result_shows_the_command_of_the_call_that_announced_it() {
    use rustcode::controller::ToolResultRecord;
    // The record names its call by the hash of the arguments, nothing else.
    let state = held_call_history(ToolResultRecord {
        tool_name: "run_command".into(),
        success: true,
        pending: true,
        arguments_hash: rustcode::controller::tool_arguments_hash(
            &serde_json::json!({"command": "make held", "background": true}),
        ),
        ..Default::default()
    });
    let text = tool_group_text(&state, &[2, 3, 6, 7]);
    let rows = text
        .lines()
        .filter(|line| is_row_line(line))
        .collect::<Vec<_>>();
    assert_eq!(
        rows,
        [
            "  ✓ Bash sleep 100 · background",
            "  ✓ Bash sleep 300 · background",
            "  ✓ Bash make held · background",
        ],
        "{text}"
    );
}

#[test]
fn command_row_without_a_findable_call_still_says_what_ran() {
    use rustcode::controller::{ChatMessage, ToolResultRecord};
    // No hash to match on: the result records the command itself.
    let state = held_call_history(ToolResultRecord {
        tool_name: "run_command".into(),
        success: true,
        pending: true,
        command: Some("make held".into()),
        ..Default::default()
    });
    let text = tool_group_text(&state, &[2, 3, 6, 7]);
    assert!(text.contains("  ✓ Bash make held · background"), "{text}");

    // Nothing recorded: a launch receipt quotes its command.
    let mut state = RenderState::new();
    state.history.push(ChatMessage::new(
        "tool",
        "run_command: Task started in background. Task ID: task-4. Status: Pending. Command: make quoted. Completion notification: enabled. Use manage_task action 'wait'.",
    ));
    // No command anywhere: the task is still named.
    state.history.push(
        ChatMessage::new(
            "tool",
            "run_command: Task started in background. Task ID: task-5. Status: Pending.",
        )
        .with_tool_result(ToolResultRecord {
            tool_name: "run_command".into(),
            success: true,
            pending: true,
            ..Default::default()
        }),
    );
    // A finished command nothing is known about.
    state
        .history
        .push(ChatMessage::new("tool", "run_command: exit code: 3"));
    let text = tool_group_text(&state, &[0, 1, 2]);
    let rows = text
        .lines()
        .filter(|line| is_row_line(line))
        .collect::<Vec<_>>();
    assert_eq!(
        rows,
        [
            "  ✓ Bash make quoted",
            "  ✓ Bash (task task-5) · background",
            "  ✗ Bash (command not recorded) · exit 3",
        ],
        "{text}"
    );
}

#[test]
fn task_row_is_never_a_bare_label() {
    use rustcode::controller::{ChatMessage, ToolResultRecord};
    let completion = |content: &str| {
        ChatMessage::new("tool", content).with_tool_result(ToolResultRecord {
            tool_name: "background_task".into(),
            success: true,
            exit_code: Some(0),
            ..Default::default()
        })
    };
    let mut state = RenderState::new();
    // No command in the record or the text: the task id names the row.
    state.history.push(completion(
        "background_task: Task task-7 completed. Output:\nexit code: 0",
    ));
    state.history.push(ChatMessage::new("assistant", "Noted."));
    // The command only in the text.
    state.history.push(completion(
        "background_task: Task task-8 completed. Command: make docs. Output:\nexit code: 0",
    ));
    state.history.push(ChatMessage::new("assistant", "Noted."));
    // Nothing to go on at all.
    state.history.push(completion("background_task: finished"));
    for (index, expected) in [
        (0, "  ✓ Task task-7"),
        (2, "  ✓ Task make docs"),
        (4, "  ✓ Task (command not recorded)"),
    ] {
        let text = tool_group_text(&state, &[index]);
        let row = text
            .lines()
            .find(|line| is_row_line(line))
            .unwrap_or_else(|| panic!("{text}"));
        assert!(row.starts_with(expected), "{row:?}\n{text}");
        assert!(!text.contains("TaskDone"), "{text}");
    }
}

// A call still in flight is the next row of the tool block that ends the
// transcript: one heading, finished rows then running rows, nothing between.
#[test]
fn live_calls_continue_the_committed_tool_block_under_one_heading() {
    use rustcode::controller::{ToolCallRef, ToolResultRecord};
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    state.config.reduced_motion = true;
    state.history.push(ChatMessage::new("user", "look around"));
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-0".into(),
            name: "view_file".into(),
            arguments: serde_json::json!({ "path": "src/a.rs" }).to_string(),
        }]),
    );
    state.history.push(
        ChatMessage::new("tool", "view_file: [File: src/a.rs]\nfn main() {}")
            .answering(Some("call-0".into()))
            .with_tool_result(ToolResultRecord {
                tool_name: "view_file".into(),
                success: true,
                ..Default::default()
            }),
    );
    let block = |state: &mut RenderState| {
        let rendered = render_state_to_text(state, 100, 30);
        let rows = rendered.lines().map(str::trim_end).collect::<Vec<_>>();
        let start = rows
            .iter()
            .position(|row| *row == "• Ran")
            .unwrap_or_else(|| panic!("no tool block: {rendered}"));
        rows[start..]
            .iter()
            .take(4)
            .map(|row| (*row).to_owned())
            .collect::<Vec<_>>()
    };

    // Nothing in flight: the block closes with its blank row.
    assert_eq!(block(&mut state)[..3], ["• Ran", "  ✓ Read src/a.rs", ""]);

    let mut running = rustcode::controller::LiveToolCall::new(
        "local:1",
        None,
        "run_command",
        "Bash",
        "cargo build",
    );
    running.execution_started = true;
    state.live_tool_calls = std::sync::Arc::new(vec![running]);
    let rows = block(&mut state);
    assert_eq!(
        rows[..3],
        ["• Ran", "  ✓ Read src/a.rs", "  ○ Bash cargo build"],
        "{rows:#?}"
    );
    assert!(!rows.iter().any(|row| row.contains("Running")), "{rows:#?}");
}

// The step that asked for a call is in the transcript before the call runs.
// A silent step must not split the live row from the block it continues; a
// step that says something is a boundary, and the live row opens a new block.
#[test]
fn a_call_in_flight_joins_the_block_across_the_step_that_asked_for_it() {
    use rustcode::controller::{ToolCallRef, ToolResultRecord};
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    state.config.reduced_motion = true;
    state.history.push(ChatMessage::new("user", "look around"));
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-0".into(),
            name: "view_file".into(),
            arguments: serde_json::json!({ "path": "src/a.rs" }).to_string(),
        }]),
    );
    state.history.push(
        ChatMessage::new("tool", "view_file: [File: src/a.rs]\nfn main() {}")
            .answering(Some("call-0".into()))
            .with_tool_result(ToolResultRecord {
                tool_name: "view_file".into(),
                success: true,
                ..Default::default()
            }),
    );
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".into(),
            name: "run_command".into(),
            arguments: serde_json::json!({ "command": "cargo build" }).to_string(),
        }]),
    );
    let mut running = rustcode::controller::LiveToolCall::new(
        "local:1",
        None,
        "run_command",
        "Bash",
        "cargo build",
    );
    running.execution_started = true;
    state.live_tool_calls = std::sync::Arc::new(vec![running]);

    let rendered = render_state_to_text(&mut state, 100, 30);
    let rows = rendered.lines().map(str::trim_end).collect::<Vec<_>>();
    let start = rows
        .iter()
        .position(|row| *row == "• Ran")
        .unwrap_or_else(|| panic!("no tool block: {rendered}"));
    assert_eq!(
        rows[start..start + 3],
        ["• Ran", "  ✓ Read src/a.rs", "  ○ Bash cargo build"],
        "{rendered}"
    );
    assert_eq!(rendered.matches("• Ran").count(), 1, "{rendered}");

    state.history.last_mut().unwrap().content = "Building it now.".to_owned();
    let rendered = render_state_to_text(&mut state, 100, 30);
    let rows = rendered
        .lines()
        .map(str::trim_end)
        .filter(|row| !row.is_empty())
        .collect::<Vec<_>>();
    let start = rows
        .iter()
        .position(|row| *row == "• Ran")
        .unwrap_or_else(|| panic!("no tool block: {rendered}"));
    assert_eq!(
        rows[start..start + 5],
        [
            "• Ran",
            "  ✓ Read src/a.rs",
            "• Building it now.",
            "• Ran",
            "  ○ Bash cargo build"
        ],
        "{rendered}"
    );
}

// A call that has ended but is not in history yet keeps its row, with its
// final glyph, next to the calls of the batch that are still running.
#[test]
fn a_finished_call_keeps_its_row_until_the_batch_is_recorded() {
    let now = std::time::Instant::now();
    let mut done = rustcode::controller::LiveToolCall::new(
        "local:1",
        None,
        "run_command",
        "Bash",
        "cargo build",
    );
    done.started_at = now - std::time::Duration::from_secs(9);
    done.finished = Some(rustcode::controller::LiveToolFinish {
        success: true,
        elapsed: std::time::Duration::from_secs(4),
    });
    let mut failed = done.clone();
    failed.key = "local:2".into();
    failed.target = "cargo test".into();
    failed.finished = Some(rustcode::controller::LiveToolFinish {
        success: false,
        elapsed: std::time::Duration::from_secs(3),
    });
    let mut running = rustcode::controller::LiveToolCall::new(
        "local:3",
        None,
        "run_command",
        "Bash",
        "cargo clippy",
    );
    running.started_at = now - std::time::Duration::from_secs(2);
    let rows = crate::ui::history_cell::render_live_tool_cell_at(
        &[done, failed, running],
        80,
        &rustcode::controller::Verbosity::High,
        false,
        now,
        None,
    )
    .into_iter()
    .map(|line| line.to_string())
    .collect::<Vec<_>>();
    assert_eq!(
        rows,
        [
            "• Ran",
            "  ✓ Bash cargo build",
            "  ✗ Bash cargo test",
            "  ○ Bash cargo clippy · 2s",
        ]
    );
}
