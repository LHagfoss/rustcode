use super::*;

#[test]
fn high_verbosity_hides_generic_tool_details() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "mcp_custom_tool".to_owned(),
            arguments: r#"{"path":"src"}"#.to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new("tool", "mcp_custom_tool: completed\nline 1\nline 2")
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "mcp_custom_tool".to_owned(),
                arguments_hash: String::new(),
                success: true,
                ..Default::default()
            }),
    );

    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();

    assert_eq!(rendered[0], "• Ran");
    assert!(
        rendered
            .iter()
            .any(|line| line.starts_with("  ✓ McpCustomTool")
                || line.starts_with("  ✓ McpCustomTool"))
    );
    assert!(rendered.iter().any(|line| line.contains("McpCustomTool")));
    assert!(!rendered.iter().any(|line| line.contains("completed")));
    assert!(!rendered.iter().any(|line| line.contains("line 2")));
    assert!(!rendered.iter().any(|line| line.contains("ctrl+o")));
}

#[test]
fn generic_tool_output_follows_verbosity_without_mutating_history() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "mcp_custom_tool".to_owned(),
            arguments: r#"{"path":"src"}"#.to_owned(),
        }]),
    );
    let body = (0..50)
        .map(|line| format!("line {line}"))
        .collect::<Vec<_>>()
        .join("\n");
    state.history.push(
        ChatMessage::new("tool", format!("mcp_custom_tool: completed\n{body}"))
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "mcp_custom_tool".to_owned(),
                success: true,
                ..Default::default()
            }),
    );
    let history = state.history.clone();

    let render = |state: &RenderState| {
        crate::ui::render_committed_tool_result_group(state, &[1], 80, false)
            .into_iter()
            .map(|line| line.to_string())
            .collect::<Vec<_>>()
    };
    state.verbosity = Verbosity::Low;
    let low = render(&state);
    state.verbosity = Verbosity::High;
    let high = render(&state);

    // Every level shows a lone call as its row alone; low folds only runs.
    assert_eq!(high.len(), 2, "{high:?}");
    assert_eq!(low, high);
    assert!(!high.iter().any(|line| line.contains("line 49")));
    // Opened, it shows everything it returned.
    state.expanded_thoughts.insert(1);
    let opened = render(&state);
    assert!(
        opened.iter().any(|line| line.contains("line 25")),
        "{opened:?}"
    );
    assert!(
        opened.iter().any(|line| line.contains("line 49")),
        "{opened:?}"
    );
    assert!(state.history == history);
}

#[test]
fn generic_output_opens_and_wraps_when_narrow() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "mcp_custom_tool".to_owned(),
            arguments: r#"{"path":"src"}"#.to_owned(),
        }]),
    );
    let long_line = "result line with enough words to exceed a narrow terminal width";
    state.history.push(
        ChatMessage::new("tool", format!("mcp_custom_tool: {long_line}"))
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "mcp_custom_tool".to_owned(),
                success: true,
                ..Default::default()
            }),
    );

    // Closed, the call is its row alone.
    let collapsed = crate::ui::render_committed_tool_result_group(&state, &[1], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert_eq!(collapsed.len(), 2, "{collapsed:?}");
    assert_eq!(collapsed[0], "• Ran");
    assert!(collapsed[1].contains("McpCustomTool"), "{collapsed:?}");

    state.expanded_thoughts.insert(1);
    let expanded = crate::ui::render_committed_tool_result_group(&state, &[1], 30, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert!(expanded.iter().any(|line| line.contains("result line")));
    assert!(
        expanded.iter().all(|line| line.chars().count() <= 30),
        "the body wraps to the terminal width: {expanded:?}"
    );
}

#[test]
fn collapsed_tool_bodies_cap_wrapped_unicode_output_at_five_rows() {
    use rustcode::controller::Verbosity;
    use unicode_width::UnicodeWidthStr;

    let body = (0..8)
        .map(|index| Line::from(format!("{index}: {}", "日本語の出力".repeat(5))))
        .collect::<Vec<_>>();
    let width = 24;

    let generic =
        crate::ui::indent_generic_tool_body(body.clone(), &Verbosity::Low, width, false, false);
    let command =
        crate::ui::indent_tool_result_body(body, "run_command", &Verbosity::Low, width, false);

    for (kind, rendered) in [("generic", generic), ("command", command)] {
        assert!(
            rendered.len() <= 5,
            "collapsed {kind} output must occupy at most five visual rows: {rendered:?}"
        );
        assert!(
            rendered
                .iter()
                .all(|line| line.to_string().width() <= width as usize),
            "collapsed {kind} output must wrap to the terminal width: {rendered:?}"
        );
        assert!(
            rendered.iter().any(|line| line.to_string().contains('日')),
            "Unicode output remains intact: {rendered:?}"
        );
    }
}

#[test]
fn committed_shell_output_is_one_row_when_closed_and_complete_when_expanded() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "run_command".to_owned(),
            arguments: r#"{"command":"spotify-cli p --help"}"#.to_owned(),
        }]),
    );
    let body = (0..12)
        .map(|index| format!("status {index}: {}", "日本語の出力".repeat(5)))
        .collect::<Vec<_>>()
        .join("\n");
    state.history.push(
        ChatMessage::new(
            "tool",
            format!("run_command: exit code: 0\nstdout:\n{body}"),
        )
        .answering(Some("call-1".to_owned()))
        .with_tool_result(ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: "run_command".to_owned(),
            success: true,
            exit_code: Some(0),
            ..Default::default()
        }),
    );

    let collapsed = crate::ui::render_committed_tool_result_group(&state, &[1], 36, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert_eq!(collapsed.len(), 2, "{collapsed:?}");
    assert!(!collapsed.iter().any(|line| line.contains('日')));

    state.expanded_thoughts.insert(1);
    let expanded = crate::ui::render_committed_tool_result_group(&state, &[1], 36, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    for index in 0..12 {
        assert!(
            expanded
                .iter()
                .any(|line| line.contains(&format!("status {index}:"))),
            "expanded output preserves status {index}: {expanded:?}"
        );
    }
    assert!(!expanded.iter().any(|line| line.contains("(ctrl+o all")));
}

#[test]
fn closed_command_keeps_errors_and_exit_status_visible() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "run_command".to_owned(),
            arguments: r#"{"command":"cargo check --tests"}"#.to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new(
            "tool",
            "run_command: exit code: 1\nstdout:\ncompiling\nstderr:\nerror: build failed",
        )
        .answering(Some("call-1".to_owned()))
        .with_tool_result(ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: "run_command".to_owned(),
            success: false,
            exit_code: Some(1),
            ..Default::default()
        }),
    );

    // The shell invocation and exit status stay visible while output is
    // collapsed; expanding reveals stderr without protocol noise (#1568).
    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert!(
        rendered.iter().any(|line| line.contains("exit 1")),
        "exit status stays: {rendered:?}"
    );
    assert!(
        !rendered.iter().any(|line| line.contains("(ctrl+o all")),
        "fully visible shell output needs no expansion hint: {rendered:?}"
    );
    assert!(
        rendered.iter().any(|line| line.contains("✗")),
        "the row shows the call failed: {rendered:?}"
    );

    state.expanded_thoughts.insert(1);
    let expanded = crate::ui::render_committed_tool_result_group(&state, &[1], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert!(
        expanded.iter().any(|line| line.contains("build failed")),
        "expanded shell result reveals stderr: {expanded:?}"
    );
    assert!(
        !expanded.iter().any(|line| line.contains("stdout:")),
        "protocol labels are stripped: {rendered:?}"
    );
}

#[test]
fn low_verbosity_long_generic_body_is_shown_in_full_when_expanded() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::Low;
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "mcp_custom_tool".to_owned(),
            arguments: r#"{"path":"src"}"#.to_owned(),
        }]),
    );
    let body = (0..50)
        .map(|i| format!("line {i}"))
        .collect::<Vec<_>>()
        .join("\n");
    state.history.push(
        ChatMessage::new("tool", format!("mcp_custom_tool: completed\n{body}"))
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "mcp_custom_tool".to_owned(),
                success: true,
                ..Default::default()
            }),
    );

    state.expanded_thoughts.insert(1);
    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    for shown in ["line 0", "line 25", "line 49"] {
        assert!(rendered.iter().any(|line| line.contains(shown)), "{shown}");
    }
    assert!(
        !rendered
            .iter()
            .any(|line| line.contains("+") && line.contains("lines")),
        "no omission marker when expanded: {rendered:?}"
    );
}

#[test]
fn expanded_command_body_renders_full_not_window() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    state
        .history
        .push(ChatMessage::new("assistant", "").with_tool_calls(vec![
            ToolCallRef {
                id: "call-1".to_owned(),
                name: "run_command".to_owned(),
                arguments: r#"{"command":"make test"}"#.to_owned(),
            },
            ToolCallRef {
                id: "call-2".to_owned(),
                name: "get_time".to_owned(),
                arguments: "{}".to_owned(),
            },
        ]));
    let body = (0..30)
        .map(|i| format!("output line {i}"))
        .collect::<Vec<_>>()
        .join("\n");
    state.history.push(
        ChatMessage::new(
            "tool",
            format!("run_command: exit code: 0\nstdout:\n{body}"),
        )
        .answering(Some("call-1".to_owned()))
        .with_tool_result(ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: "run_command".to_owned(),
            success: true,
            exit_code: Some(0),
            ..Default::default()
        }),
    );
    state.history.push(
        ChatMessage::new("tool", "get_time: Thursday, 08:30")
            .answering(Some("call-2".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "get_time".to_owned(),
                success: true,
                ..Default::default()
            }),
    );

    // Collapsed: the row alone.
    let collapsed = crate::ui::render_committed_tool_result_group(&state, &[1, 2], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert!(
        !collapsed.iter().any(|line| line.contains("output line 15")),
        "collapsed command hides body: {collapsed:?}"
    );

    // Expanded: full body, no omission marker.
    state.expanded_thoughts.insert(1);
    let expanded = crate::ui::render_committed_tool_result_group(&state, &[1, 2], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    for i in 0..30 {
        assert!(
            expanded
                .iter()
                .any(|line| line.contains(&format!("output line {i}"))),
            "line {i} present when expanded: {expanded:?}"
        );
    }
    assert!(
        !expanded
            .iter()
            .any(|line| line.contains("+") && line.contains("lines")),
        "no omission marker when expanded: {expanded:?}"
    );
}

#[test]
fn homogeneous_command_batch_stays_closed_and_expands_fully() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "run_command".to_owned(),
            arguments: r#"{"command":"make test"}"#.to_owned(),
        }]),
    );
    let body = (0..20)
        .map(|i| format!("homo line {i}"))
        .collect::<Vec<_>>()
        .join("\n");
    state.history.push(
        ChatMessage::new(
            "tool",
            format!("run_command: exit code: 0\nstdout:\n{body}"),
        )
        .answering(Some("call-1".to_owned()))
        .with_tool_result(ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: "run_command".to_owned(),
            success: true,
            exit_code: Some(0),
            ..Default::default()
        }),
    );

    // Command output stays closed until the user expands it.
    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert!(!rendered.iter().any(|line| line.contains("homo line 0")));

    state.expanded_thoughts.insert(1);
    let expanded = crate::ui::render_committed_tool_result_group(&state, &[1], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    for i in 0..20 {
        assert!(
            expanded
                .iter()
                .any(|line| line.contains(&format!("homo line {i}"))),
            "expanded line {i} is present: {expanded:?}"
        );
    }
}

#[test]
fn low_verbosity_folds_the_run_and_high_shows_each_row() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::Low;
    let calls = [
        (
            "call-read",
            "view_file",
            r#"{"TargetFile":"src/read.rs"}"#,
            "view_file: read-payload-marker",
        ),
        (
            "call-mcp",
            "mcp_custom_tool",
            r#"{"query":"lookup"}"#,
            "mcp_custom_tool: mcp-payload-marker",
        ),
        (
            "call-skill",
            "use_skill",
            r#"{"name":"test-skill"}"#,
            "use_skill: skill-payload-marker",
        ),
        (
            "call-bash",
            "run_command",
            r#"{"command":"printf bash-output-marker"}"#,
            "run_command: exit code: 0\nbash-output-marker",
        ),
        (
            "call-edit",
            "write_to_file",
            r#"{"path":"src/added.rs","content":"edit-diff-marker"}"#,
            "write_to_file: wrote 'src/added.rs' (1 lines, 15 bytes)",
        ),
    ];
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(
            calls
                .iter()
                .map(|(id, name, arguments, _)| ToolCallRef {
                    id: (*id).to_owned(),
                    name: (*name).to_owned(),
                    arguments: (*arguments).to_owned(),
                })
                .collect(),
        ),
    );
    for (id, name, _, result) in &calls {
        let mut record = ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: (*name).to_owned(),
            success: true,
            ..Default::default()
        };
        if *name == "write_to_file" {
            record.changed_paths = vec!["src/added.rs".to_owned()];
        }
        if *name == "mcp_custom_tool" {
            record.success = false;
        }
        state.history.push(
            ChatMessage::new("tool", *result)
                .answering(Some((*id).to_owned()))
                .with_tool_result(record),
        );
    }

    let payloads = [
        "read-payload-marker",
        "mcp-payload-marker",
        "skill-payload-marker",
        "bash-output-marker",
        "edit-diff-marker",
    ];

    // High shows each row alone, with its status.
    state.verbosity = Verbosity::High;
    let high = render_state_to_text(&mut state, 100, 40);
    for payload in [
        "read-payload-marker",
        "mcp-payload-marker",
        "skill-payload-marker",
        "edit-diff-marker",
    ] {
        assert!(!high.contains(payload), "{payload}: {high}");
    }
    assert!(
        high.contains("failed"),
        "failure status stays visible: {high}"
    );

    // Low folds the run into one row that counts the calls and failures.
    state.verbosity = Verbosity::Low;
    let folded = render_state_to_text(&mut state, 100, 40);
    assert!(folded.contains("▸ 5 tool calls · 1 failed"), "{folded}");
    for payload in payloads {
        assert!(!folded.contains(payload), "{payload}: {folded}");
    }
    assert!(!folded.contains("Bash printf"), "{folded}");

    // Opened, the run lists its calls as high does, and each one opens.
    state.expanded_tool_runs.insert(1);
    let opened = render_state_to_text(&mut state, 100, 40);
    assert!(opened.contains("▾ 5 tool calls"), "{opened}");
    assert!(opened.contains("Bash printf"), "{opened}");
    let candidates = crate::ui::collapsible_tool_indices(&render_snapshot(&state), 100);
    assert_eq!(candidates, [1, 2, 3, 4, 5], "every tool result expands");
    state.expanded_thoughts.extend(candidates);
    let expanded = render_state_to_text(&mut state, 100, 40);
    for payload in payloads {
        assert!(expanded.contains(payload), "{payload}: {expanded}");
    }
    state.expanded_tool_runs.clear();

    // Edits keeps every row closed except the file edit, which starts open;
    // a stored toggle on it closes it again.
    // Edits folds the other calls too; the file edit stays out of the run,
    // open.
    state.expanded_thoughts.clear();
    state.verbosity = Verbosity::Edits;
    let edits = render_state_to_text(&mut state, 100, 40);
    assert!(edits.contains("▸ 4 tool calls · 1 failed"), "{edits}");
    assert!(edits.contains("edit-diff-marker"), "{edits}");
    for payload in [
        "read-payload-marker",
        "mcp-payload-marker",
        "skill-payload-marker",
    ] {
        assert!(!edits.contains(payload), "{payload}: {edits}");
    }
    let snapshot = render_snapshot(&state);
    assert_eq!(crate::ui::collapsible_edit_indices(&snapshot, 100), [5]);
    assert_eq!(crate::ui::expand_progress(&snapshot, 100), (1, 5));
    state.expanded_thoughts.insert(5);
    let closed = render_state_to_text(&mut state, 100, 40);
    assert!(!closed.contains("edit-diff-marker"), "{closed}");
}

#[test]
fn default_verbosity_is_high() {
    assert_eq!(
        rustcode::controller::Verbosity::default(),
        rustcode::controller::Verbosity::High
    );
}

#[test]
fn opened_command_keeps_the_output_tail() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "run_command".to_owned(),
            arguments: r#"{"command":"cargo test"}"#.to_owned(),
        }]),
    );
    let body = (0..20)
        .map(|index| format!("line {index}"))
        .chain(std::iter::once("error: build failed".to_owned()))
        .collect::<Vec<_>>()
        .join("\n");
    state.history.push(
        ChatMessage::new(
            "tool",
            format!("run_command: exit code: 1\nstderr:\n{body}"),
        )
        .answering(Some("call-1".to_owned()))
        .with_tool_result(ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: "run_command".to_owned(),
            arguments_hash: String::new(),
            success: false,
            exit_code: Some(1),
            changed_paths: Vec::new(),
            truncated: false,
            full_output_artifact: None,
            ..Default::default()
        }),
    );

    let rendered = crate::ui::render_committed_history_block(&state, 1, 80)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();

    // Closed, the row says the command failed and shows none of its output.
    assert!(
        rendered.iter().any(|line| line.contains("exit 1")),
        "{rendered:?}"
    );
    assert!(!rendered.iter().any(|line| line.contains("line 0")));

    state.expanded_thoughts.insert(1);
    let expanded = crate::ui::render_committed_history_block(&state, 1, 80)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    for index in 0..20 {
        assert!(
            expanded
                .iter()
                .any(|line| line.contains(&format!("line {index}"))),
            "expanded output keeps line {index}: {expanded:?}"
        );
    }
    assert!(
        expanded
            .iter()
            .any(|line| line.contains("error: build failed"))
    );
}

#[test]
fn expanded_generic_tool_shows_its_result_under_the_action_row() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::Low;
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "custom_lookup".to_owned(),
            arguments: r#"{"query":"renderer"}"#.to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new("tool", "custom_lookup: first result\nsecond result")
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "custom_lookup".to_owned(),
                arguments_hash: String::new(),
                success: true,
                exit_code: None,
                changed_paths: Vec::new(),
                truncated: false,
                full_output_artifact: None,
                ..Default::default()
            }),
    );
    state.expanded_thoughts.insert(1);

    let rendered = crate::ui::render_committed_history_block(&state, 1, 80)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();

    assert!(
        rendered
            .iter()
            .any(|line| line.contains("CustomLookup query=\"renderer\"")),
        "the compact generic action row remains: {rendered:?}"
    );
    assert!(rendered.iter().any(|line| line.contains("first result")));
    assert!(rendered.iter().any(|line| line.contains("second result")));
}

#[test]
fn mixed_batch_command_entry_opens_on_its_own_row() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    state
        .history
        .push(ChatMessage::new("assistant", "").with_tool_calls(vec![
            ToolCallRef {
                id: "call-1".to_owned(),
                name: "run_command".to_owned(),
                arguments: r#"{"command":"git status --short"}"#.to_owned(),
            },
            ToolCallRef {
                id: "call-2".to_owned(),
                name: "get_time".to_owned(),
                arguments: "{}".to_owned(),
            },
        ]));
    state.history.push(
        ChatMessage::new("tool", "run_command: exit code: 0\nstdout:\nM src/main.rs")
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "run_command".to_owned(),
                success: true,
                exit_code: Some(0),
                ..Default::default()
            }),
    );
    state.history.push(
        ChatMessage::new("tool", "get_time: Thursday, 08:30")
            .answering(Some("call-2".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "get_time".to_owned(),
                success: true,
                ..Default::default()
            }),
    );

    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1, 2], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert!(
        !rendered
            .iter()
            .any(|line| line.contains("Bash") && line.contains("(ctrl+o all")),
        "fully visible command needs no expansion hint: {rendered:?}"
    );

    assert_eq!(
        rendered,
        ["• Ran", "  ✓ Bash git status --short", "  ✓ GetTime"],
        "closed rows: {rendered:?}"
    );
    assert!(
        !rendered
            .iter()
            .any(|line| line.trim_start().starts_with("(ctrl+o")),
        "the hint must never occupy a row of its own: {rendered:?}"
    );

    state.expanded_thoughts.insert(1);
    let expanded = crate::ui::render_committed_tool_result_group(&state, &[1, 2], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert!(
        expanded.iter().any(|line| line.contains("M src/main.rs")),
        "expanded command should reveal its body: {expanded:?}"
    );
    assert!(
        !expanded
            .iter()
            .any(|line| line.contains("Bash") && line.contains("(ctrl+o all")),
        "an already expanded row must not advertise the expand hint: {expanded:?}"
    );
}

#[test]
fn ctrl_o_round_trips_the_last_collapsed_tool_body() {
    use rustcode::controller::{
        ChatMessage, ExpandOutcome, ToolCallRef, ToolResultRecord, Verbosity,
    };

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    state
        .history
        .push(ChatMessage::new("assistant", "").with_tool_calls(vec![
            ToolCallRef {
                id: "call-1".to_owned(),
                name: "run_command".to_owned(),
                arguments: r#"{"command":"git status --short"}"#.to_owned(),
            },
            ToolCallRef {
                id: "call-2".to_owned(),
                name: "get_time".to_owned(),
                arguments: "{}".to_owned(),
            },
        ]));
    state.history.push(
        ChatMessage::new("tool", "run_command: exit code: 0\nstdout:\nM src/main.rs")
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "run_command".to_owned(),
                success: true,
                exit_code: Some(0),
                ..Default::default()
            }),
    );
    state.history.push(
        ChatMessage::new("tool", "get_time: ")
            .answering(Some("call-2".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "get_time".to_owned(),
                success: true,
                ..Default::default()
            }),
    );

    let render = |state: &RenderState| {
        crate::ui::render_committed_tool_result_group(state, &[1, 2], 80, false)
            .into_iter()
            .map(|line| line.to_string())
            .collect::<Vec<_>>()
    };
    let candidates = crate::ui::collapsible_tool_indices(&render_snapshot(&state), 80);
    assert_eq!(
        candidates,
        [1],
        "a result with no output has nothing to open"
    );
    assert!(
        !render(&state)
            .iter()
            .any(|line| line.contains("M src/main.rs")),
        "the command body starts collapsed"
    );

    // The press runs through the seam against the expand state this view
    // already carries: the engine owns the transition, the render layer only
    // holds the set and the focus it reports back (#1431).
    let mut focus = None;
    let (outcome, notice) = rustcode::controller::toggle_expanded_bodies(
        &mut state.expanded_thoughts,
        &mut focus,
        &candidates,
    );
    assert_eq!(outcome, ExpandOutcome::Expanded(1));
    assert_eq!(notice, "Expanded tool output");
    assert_eq!(focus, Some(1));
    let expanded = render(&state);
    assert!(
        expanded.iter().any(|line| line.contains("M src/main.rs")),
        "the expanded command body renders inline: {expanded:?}"
    );
    assert!(
        !expanded
            .iter()
            .any(|line| line.contains("Bash") && line.contains("(ctrl+o all")),
        "an expanded row drops the hint it carried while collapsed: {expanded:?}"
    );

    // Expansion survives new output and scrolling: the expanded set lives in
    // session state, not in the committed scrollback, so neither can reset it.
    state.history.push(ChatMessage::new("user", "and now?"));
    let mut transcript = TranscriptState::default();
    transcript.scroll_up(5);
    assert_eq!(transcript.scroll_rows(), 5);
    assert!(
        render(&state)
            .iter()
            .any(|line| line.contains("M src/main.rs")),
        "expansion survives new output and scrolling"
    );

    let (outcome, notice) = rustcode::controller::toggle_expanded_bodies(
        &mut state.expanded_thoughts,
        &mut focus,
        &candidates,
    );
    assert_eq!(
        outcome,
        ExpandOutcome::Collapsed(1),
        "a second press collapses what the first expanded"
    );
    assert_eq!(notice, "Collapsed tool output");
    assert!(state.expanded_thoughts.is_empty());
    assert_eq!(focus, None);
    assert!(
        !render(&state)
            .iter()
            .any(|line| line.contains("M src/main.rs")),
        "collapsing closes the body again: {:?}",
        render(&state)
    );
}

#[test]
fn homogeneous_command_batch_has_independent_collapsible_candidates() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    state
        .history
        .push(ChatMessage::new("assistant", "").with_tool_calls(vec![
            ToolCallRef {
                id: "call-1".to_owned(),
                name: "run_command".to_owned(),
                arguments: r#"{"command":"git status --short"}"#.to_owned(),
            },
            ToolCallRef {
                id: "call-2".to_owned(),
                name: "run_command".to_owned(),
                arguments: r#"{"command":"cargo check --tests"}"#.to_owned(),
            },
        ]));
    for (id, output) in [
        (
            "call-1",
            "run_command: exit code: 0\nstdout:\nM src/main.rs",
        ),
        ("call-2", "run_command: exit code: 0\nstdout:\nok"),
    ] {
        state.history.push(
            ChatMessage::new("tool", output)
                .answering(Some(id.to_owned()))
                .with_tool_result(ToolResultRecord {
                    workspace_generation: None,
                    workspace_epoch: None,
                    evidence_hash: None,
                    tool_name: "run_command".to_owned(),
                    success: true,
                    exit_code: Some(0),
                    ..Default::default()
                }),
        );
    }

    // Homogeneous command-only batches expose each result as an independent
    // expand candidate, preserving single-entry targeting.
    let candidates = crate::ui::collapsible_tool_indices(&render_snapshot(&state), 80);
    assert!(
        candidates == [1, 2],
        "each command result is independently collapsible: {candidates:?}"
    );

    // Both commands still render stably, one summary each, with an action hint.
    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1, 2], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert_eq!(
        rendered
            .iter()
            .filter(|line| line.starts_with("  ✓ Bash") || line.starts_with("  ✓ Bash"))
            .count(),
        2,
        "each homogeneous command keeps its own summary: {rendered:?}"
    );
    assert!(
        !rendered.iter().any(|line| line.contains("(ctrl+o all")),
        "fully visible commands need no expansion hints: {rendered:?}"
    );
}

#[test]
fn later_command_only_group_is_independently_expandable_after_edit() {
    use rustcode::controller::{
        ChatMessage, ExpandOutcome, ToolCallRef, ToolResultRecord, Verbosity,
    };

    let mut state = RenderState::new();
    state.verbosity = Verbosity::Low;
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "write_to_file".to_owned(),
            arguments: r#"{"path":"src/earlier.rs","content":"fn earlier() {\n}"}"#.to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new(
            "tool",
            "write_to_file: wrote 'src/earlier.rs' (1 lines, 14 bytes)",
        )
        .answering(Some("call-1".to_owned()))
        .with_tool_result(ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: "write_to_file".to_owned(),
            success: true,
            changed_paths: vec!["src/earlier.rs".to_owned()],
            ..Default::default()
        }),
    );
    state.history.push(ChatMessage::new("user", "and then?"));
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-2".to_owned(),
            name: "run_command".to_owned(),
            arguments: r#"{"command":"git status --short"}"#.to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new("tool", "run_command: exit code: 0\nstdout:\nM src/main.rs")
            .answering(Some("call-2".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "run_command".to_owned(),
                success: true,
                exit_code: Some(0),
                ..Default::default()
            }),
    );

    // Both edit and command bodies are candidates, and the existing no-focus
    // rule targets the newest one. The earlier edit remains independently
    // addressable.
    let candidates = crate::ui::collapsible_tool_indices(&render_snapshot(&state), 80);
    assert_eq!(candidates, [1, 4], "candidate ordering is stable");

    let mut focus = None;
    let (outcome, _) = rustcode::controller::toggle_expanded_bodies(
        &mut state.expanded_thoughts,
        &mut focus,
        &candidates,
    );
    assert_eq!(outcome, ExpandOutcome::Expanded(4));
    let rendered = crate::ui::render_committed_tool_result_group(&state, &[4], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert!(
        rendered.iter().any(|line| line.contains("M src/main.rs")),
        "expanding reveals the later command body: {rendered:?}"
    );
    assert!(state.expanded_thoughts.contains(&4));
    assert!(!state.expanded_thoughts.contains(&1));
}

#[test]
fn mixed_batch_keeps_command_collapsible_alongside_generic() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::Low;
    state
        .history
        .push(ChatMessage::new("assistant", "").with_tool_calls(vec![
            ToolCallRef {
                id: "call-1".to_owned(),
                name: "run_command".to_owned(),
                arguments: r#"{"command":"git status --short"}"#.to_owned(),
            },
            ToolCallRef {
                id: "call-2".to_owned(),
                name: "get_time".to_owned(),
                arguments: "{}".to_owned(),
            },
        ]));
    state.history.push(
        ChatMessage::new("tool", "run_command: exit code: 0\nstdout:\nM src/main.rs")
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "run_command".to_owned(),
                success: true,
                exit_code: Some(0),
                ..Default::default()
            }),
    );
    state.history.push(
        ChatMessage::new("tool", "get_time: Thursday, 08:30")
            .answering(Some("call-2".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "get_time".to_owned(),
                success: true,
                ..Default::default()
            }),
    );

    // Both entries of a mixed batch can be opened.
    let candidates = crate::ui::collapsible_tool_indices(&render_snapshot(&state), 80);
    assert_eq!(candidates, [1, 2]);
    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1, 2], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert!(
        !rendered
            .iter()
            .any(|line| line.contains("Bash") && line.contains("ctrl+o")),
        "fully visible mixed command needs no hint: {rendered:?}"
    );
    assert!(
        !rendered
            .iter()
            .any(|line| line.contains("GetTime") && line.contains("ctrl+o")),
        "fully visible mixed generic output needs no hint: {rendered:?}"
    );
}

#[test]
fn ctrl_o_without_a_collapsed_body_reports_it_instead_of_doing_nothing() {
    use rustcode::controller::ChatMessage;
    let _theme_guard = lock_theme_test();

    let mut state = RenderState::new();
    state.history.push(ChatMessage::new("user", "hello"));
    let mut expanded = std::collections::HashSet::new();
    let mut focus = None;

    let (outcome, notice) =
        rustcode::controller::toggle_expanded_bodies(&mut expanded, &mut focus, &[]);

    assert_eq!(
        outcome,
        rustcode::controller::ExpandOutcome::NothingToExpand
    );
    assert_eq!(
        notice, "Nothing to expand",
        "an empty press must still say something"
    );
    assert!(expanded.is_empty());

    // The notice is the press's only visible effect, so it has to reach the
    // frame: the frontend installs it on the view the next render reads.
    state.transient_notice = Some(notice.to_owned());
    let rendered = render_state_to_text(&mut state, 80, 24);
    assert!(rendered.contains("Nothing to expand"), "{rendered}");
}

/// History with one batch: a command with output and a file read.
#[cfg(test)]
fn state_with_one_tool_batch() -> RenderState {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord};

    let mut state = RenderState::new();
    state
        .history
        .push(ChatMessage::new("assistant", "").with_tool_calls(vec![
            ToolCallRef {
                id: "call-1".to_owned(),
                name: "run_command".to_owned(),
                arguments: r#"{"command":"cargo test"}"#.to_owned(),
            },
            ToolCallRef {
                id: "call-2".to_owned(),
                name: "view_file".to_owned(),
                arguments: r#"{"path":"src/main.rs"}"#.to_owned(),
            },
        ]));
    let output = (1..=9)
        .map(|line| format!("line {line}"))
        .collect::<Vec<_>>()
        .join("\n");
    state.history.push(
        ChatMessage::new("tool", format!("run_command: exit code: 0\n{output}"))
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
                tool_name: "run_command".to_owned(),
                success: true,
                ..Default::default()
            }),
    );
    state.history.push(
        ChatMessage::new("tool", "view_file: [File: src/main.rs]\nfn main() {}")
            .answering(Some("call-2".to_owned()))
            .with_tool_result(ToolResultRecord {
                tool_name: "view_file".to_owned(),
                success: true,
                ..Default::default()
            }),
    );
    state
}

#[test]
fn verbosity_sets_whether_output_starts_open_and_opening_an_entry_shows_it_all() {
    let render = |state: &RenderState| {
        crate::ui::render_committed_tool_result_group(state, &[1, 2], 80, false)
            .into_iter()
            .map(|line| line.to_string().trim_end().to_owned())
            .collect::<Vec<_>>()
    };
    let mut state = state_with_one_tool_batch();

    // High: the calls, each named, and nothing else.
    assert_eq!(
        render(&state),
        ["• Ran", "  ✓ Bash cargo test", "  ✓ Read src/main.rs"]
    );

    // Low: the run folds into one row.
    state.verbosity = rustcode::controller::Verbosity::Low;
    assert_eq!(
        render(&state),
        ["• Ran", "  ▸ 2 tool calls (click to show)"]
    );

    // Opened: all of it, at either verbosity.
    state.expanded_tool_runs.insert(1);
    for verbosity in [
        rustcode::controller::Verbosity::Low,
        rustcode::controller::Verbosity::High,
    ] {
        state.verbosity = verbosity;
        state.expanded_thoughts.insert(1);
        let open = render(&state);
        for line in 1..=9 {
            assert!(open.contains(&format!("  │ line {line}")), "{open:?}");
        }
    }
}

#[test]
fn command_child_lines_wrap_with_indentation() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    let long_cmd = "curl -sS https://example.com/api/v1/organizations/test -H 'Authorization: Bearer test_token' --data '{\"field\":\"very long content here\"}'";
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "run_command".to_owned(),
            arguments: serde_json::json!({"command": long_cmd}).to_string(),
        }]),
    );
    state.history.push(
        ChatMessage::new("tool", "ok")
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "run_command".to_owned(),
                arguments_hash: String::new(),
                success: true,
                exit_code: Some(0),
                changed_paths: Vec::new(),
                truncated: false,
                full_output_artifact: None,
                ..Default::default()
            }),
    );

    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1], 40, false);
    // Long chained commands collapse to a bounded preview (Codex-style,
    // max 2 visual lines) instead of flooding scrollback.
    assert!(
        rendered.len() <= 3,
        "long command should collapse to a bounded preview: {rendered:?}"
    );
    assert!(rendered[0].to_string().starts_with("• Ran"));
    assert!(rendered[1].to_string().starts_with("  ✓ Bash"));
    assert!(
        rendered.iter().any(|line| line.to_string().contains('…')),
        "collapsed preview should carry an ellipsis: {rendered:?}"
    );
    // Continuation lines hang under the side spine ("  │ ") or, for the last
    // child's wrapped title, the matching blank indent ("    ").
    for line in &rendered[2..] {
        let text = line.to_string();
        assert!(
            text.starts_with("  │ ") || text.starts_with("    ") || text.is_empty(),
            "wrapped line must hang under the tree indent: {text:?}"
        );
    }
}

/// #1593: an expanded body is bounded, and collapsing it restores exactly the
/// collapsed rows. Nothing is appended anywhere, so there is nothing to orphan.
#[test]
fn expanded_bodies_are_bounded_and_collapsing_restores_the_collapsed_rows() {
    use rustcode::controller::{ExpandOutcome, Verbosity};
    let _theme_guard = lock_theme_test();
    let mut state = state_with_a_scrollable_transcript();
    state.verbosity = Verbosity::High;
    // Only commands and edit diffs expose expandable tool bodies.
    let call = &mut state.history[24].tool_calls[0];
    call.name = "run_command".to_owned();
    call.arguments = r#"{"command":"seq 0 399"}"#.to_owned();
    state.history[25].content = state.history[25]
        .content
        .replacen("get_time:", "run_command:", 1);
    state.history[25].tool_result.as_mut().unwrap().tool_name = "run_command".to_owned();
    let mut transcript = TranscriptState::default();

    let collapsed = render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 30);
    assert!(
        !collapsed.contains("row 300"),
        "the collapsed window hides the body: {collapsed}"
    );

    let candidates = crate::ui::collapsible_tool_indices(&render_snapshot(&state), 80);
    assert_eq!(candidates, [25], "the long command body is the candidate");
    let mut expanded = std::collections::HashSet::new();
    let (outcome, _) = rustcode::controller::toggle_all_expanded_bodies(&mut expanded, &candidates);
    assert_eq!(outcome, ExpandOutcome::ExpandedAll { count: 1 });
    state.expanded_thoughts = expanded;

    let expanded = render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 30);
    assert!(
        !expanded.contains("(ctrl+o all"),
        "an expanded row drops its hint: {expanded}"
    );
    assert!(
        expanded.lines().count() <= 30,
        "the viewport, not the body, decides how much is visible"
    );

    // The cap is a property of the block, not of the viewport: even scrolled to
    // the very top of the expansion the body cannot claim unbounded rows, and
    // it says how many it dropped instead of pretending to be whole (#1593).
    let block = crate::ui::render_committed_tool_result_group(&state, &[25], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert!(
        block.len() <= crate::ui::tool_result::TOOL_RESULT_TRANSCRIPT_MAX_LINES + 8,
        "an expanded body stays bounded: {} rows",
        block.len()
    );
    assert!(
        block
            .iter()
            .any(|line| line.contains("more lines · full output in the session log")),
        "a body past the cap says so: {block:?}"
    );

    // Collapsing again paints the collapsed rows and nothing else: the frame is
    // rebuilt from the snapshot, so an expanded body can never leave a residue
    // behind the way an append-only scrollback could.
    let (outcome, _) =
        rustcode::controller::toggle_all_expanded_bodies(&mut state.expanded_thoughts, &candidates);
    assert_eq!(outcome, ExpandOutcome::CollapsedAll { count: 1 });
    assert!(state.expanded_thoughts.is_empty());
    let recollapsed = render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 30);
    assert_eq!(recollapsed, collapsed, "collapse is exactly the inverse");
}

/// #1594: one press moves the whole transcript, and the readout says how much
/// of it is open.
#[test]
fn ctrl_o_moves_every_collapsed_body_and_the_readout_counts_them() {
    use rustcode::controller::{ExpandOutcome, ToolCallRef, ToolResultRecord, Verbosity};
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.verbosity = Verbosity::Low;
    let fixtures = [
        (
            "run_command",
            r#"{"command":"printf first"}"#,
            "run_command: exit code: 0\nstdout:\nfirst detail row",
            None,
        ),
        (
            "run_command",
            r#"{"command":"printf second"}"#,
            "run_command: exit code: 0\nstdout:\nsecond detail row",
            None,
        ),
        (
            "write_to_file",
            r#"{"path":"src/added.rs","content":"fn added() {\n}"}"#,
            "write_to_file: wrote 'src/added.rs' (1 lines, 14 bytes)",
            Some("src/added.rs"),
        ),
    ];
    for (index, (name, arguments, result, changed_path)) in fixtures.iter().enumerate() {
        let call = format!("call-{index}");
        state.history.push(
            ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
                id: call.clone(),
                name: (*name).to_owned(),
                arguments: (*arguments).to_owned(),
            }]),
        );
        let mut record = ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: (*name).to_owned(),
            success: true,
            ..Default::default()
        };
        if let Some(path) = changed_path {
            record.changed_paths = vec![(*path).to_owned()];
        }
        state.history.push(
            ChatMessage::new("tool", *result)
                .answering(Some(call))
                .with_tool_result(record),
        );
    }
    let mut transcript = TranscriptState::default();

    let collapsed = render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 24);
    assert!(!collapsed.contains("expanded ·"), "{collapsed}");

    let candidates = crate::ui::collapsible_tool_indices(&render_snapshot(&state), 80);
    assert_eq!(
        candidates,
        [1, 3, 5],
        "every command/edit body is a candidate"
    );
    let (outcome, notice) =
        rustcode::controller::toggle_all_expanded_bodies(&mut state.expanded_thoughts, &candidates);
    assert_eq!(outcome, ExpandOutcome::ExpandedAll { count: 3 });
    assert_eq!(notice, "Expanded all tool output");

    let expanded = render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 24);
    assert!(
        expanded.contains("3/3 expanded · ctrl+o all · ctrl+d edits · ctrl+shift+o step"),
        "the whole-transcript state is visible while reading: {expanded}"
    );
    assert!(!expanded.contains("(ctrl+o all"), "{expanded}");

    let (outcome, _) =
        rustcode::controller::toggle_all_expanded_bodies(&mut state.expanded_thoughts, &candidates);
    assert_eq!(outcome, ExpandOutcome::CollapsedAll { count: 3 });
    assert!(state.expanded_thoughts.is_empty());
    let recollapsed = render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 24);
    assert!(!recollapsed.contains("expanded ·"), "{recollapsed}");
    assert!(!recollapsed.contains("(ctrl+o all"), "{recollapsed}");

    // `edits` opens file changes by default; that default view is not a toggle
    // the reader made, so it does not claim the row above the composer.
    state.verbosity = rustcode::controller::Verbosity::Edits;
    let edits_default = render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 24);
    assert!(!edits_default.contains("expanded ·"), "{edits_default}");
}
