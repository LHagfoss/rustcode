use super::*;

#[test]
fn edits_verbosity_frame_keeps_hierarchy_and_diff_visible() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};
    let _theme_guard = lock_theme_test();

    let mut state = RenderState::new();
    state.verbosity = Verbosity::Edits;
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "write_to_file".to_owned(),
            arguments: r#"{"path":"src/new.rs","content":"pub fn new() {}"}"#.to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new(
            "tool",
            "write_to_file: wrote 'src/new.rs' (1 lines, 15 bytes)",
        )
        .answering(Some("call-1".to_owned()))
        .with_tool_result(ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: "write_to_file".to_owned(),
            success: true,
            changed_paths: vec!["src/new.rs".to_owned()],
            ..Default::default()
        }),
    );

    // Inspect an actual rendered terminal frame (not just the group block):
    // hierarchy (Ran heading + Write child), diff content, and no high-
    // verbosity JSON/protocol noise (#1568).
    let rendered = render_state_to_text(&mut state, 80, 24);
    assert!(rendered.contains("• Ran"), "{rendered}");
    assert!(rendered.contains("Write src/new.rs"), "{rendered}");
    assert!(rendered.contains("src/new.rs"), "{rendered}");
    assert!(rendered.contains("pub fn new"), "{rendered}");
}

#[test]
fn completed_edits_have_a_distinct_transcript_heading() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord};

    let mut state = RenderState::new();
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "replace_file_content".to_owned(),
            arguments: r#"{"path":"src/main.rs"}"#.to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new("tool", "replace_file_content: successfully edited")
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "replace_file_content".to_owned(),
                arguments_hash: String::new(),
                success: true,
                changed_paths: vec!["src/main.rs".to_owned()],
                ..Default::default()
            }),
    );

    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();

    assert_eq!(rendered[0], "• Ran");
    assert_eq!(rendered[1], "  ✓ Edit src/main.rs");
}

#[test]
fn deleted_text_file_renders_removed_lines_in_red() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "delete_file".to_owned(),
            arguments: r#"{"path":"src/removed.txt"}"#.to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new("tool", "delete_file: deleted 'src/removed.txt'")
            .answering(Some("call-1".to_owned()))
            .with_diff(Some(
                "--- a/src/removed.txt\n+++ b/src/removed.txt\n@@ -1,2 +0,0 @@\n-first removed line\n-second removed line\n".to_owned(),
            ))
            .with_tool_result(ToolResultRecord {
                tool_name: "delete_file".to_owned(),
                success: true,
                changed_paths: vec!["src/removed.txt".to_owned()],
                ..Default::default()
            }),
    );

    // High verbosity shows the row alone until the entry is opened.
    state.expanded_thoughts.insert(1);
    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1], 80, false);
    assert_eq!(rendered[0].to_string(), "• Ran");
    assert!(
        rendered.iter().any(|line| {
            line.to_string().contains("first removed line")
                && line
                    .spans
                    .iter()
                    .any(|span| span.style.bg == Some(crate::ui::COLOR_DIFF_REMOVE_BG()))
        }),
        "{rendered:?}"
    );
}

#[test]
fn committed_file_write_is_labeled_as_a_write() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord};

    let mut state = RenderState::new();
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "write_to_file".to_owned(),
            arguments: r#"{"path":"src/new.rs","content":"pub fn new() {}"}"#.to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new("tool", "write_to_file: wrote src/new.rs")
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "write_to_file".to_owned(),
                success: true,
                changed_paths: vec!["src/new.rs".to_owned()],
                ..Default::default()
            }),
    );

    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();

    assert_eq!(rendered, ["• Ran", "  ✓ Write src/new.rs"]);
}

#[test]
fn opened_write_shows_added_lines() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    state.expanded_thoughts.insert(1);
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "write_to_file".to_owned(),
            arguments: r#"{"path":"src/new.rs","content":"pub fn new() {}\npub fn old() {}"}"#
                .to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new(
            "tool",
            "write_to_file: wrote 'src/new.rs' (2 lines, 30 bytes)",
        )
        .answering(Some("call-1".to_owned()))
        .with_tool_result(ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: "write_to_file".to_owned(),
            success: true,
            changed_paths: vec!["src/new.rs".to_owned()],
            ..Default::default()
        }),
    );

    // An opened write keeps the path label and shows the added lines
    // instead of only the filename/count summary (#1567).
    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert_eq!(rendered[0], "• Ran");
    assert!(
        rendered.iter().any(|line| line.contains("src/new.rs")),
        "path label stays: {rendered:?}"
    );
    assert!(
        rendered.iter().any(|line| line.contains("pub fn new")),
        "added content renders inline: {rendered:?}"
    );
    let candidates = crate::ui::collapsible_tool_indices(&render_snapshot(&state), 80);
    assert_eq!(candidates, [1]);
}

#[test]
fn write_diff_stays_closed_and_expands_completely() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    let content = (1..=12)
        .map(|index| format!("pub fn item_{index}() {{}}"))
        .collect::<Vec<_>>()
        .join("\n");
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "write_to_file".to_owned(),
            arguments: serde_json::json!({"path":"src/new.rs", "content":content}).to_string(),
        }]),
    );
    state.history.push(
        ChatMessage::new("tool", "write_to_file: wrote 'src/new.rs' (12 lines)")
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
                tool_name: "write_to_file".to_owned(),
                success: true,
                changed_paths: vec!["src/new.rs".to_owned()],
                ..Default::default()
            }),
    );

    let collapsed = crate::ui::render_committed_tool_result_group(&state, &[1], 100, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert!(
        !collapsed.iter().any(|line| line.contains("item_1")),
        "{collapsed:?}"
    );

    state.expanded_thoughts.insert(1);
    let expanded = crate::ui::render_committed_tool_result_group(&state, &[1], 100, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    for index in 1..=12 {
        assert!(
            expanded
                .iter()
                .any(|line| line.contains(&format!("item_{index}"))),
            "{expanded:?}"
        );
    }
}

#[test]
fn write_and_edit_render_the_same_diff_body_when_collapsed_and_expanded() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let diff = "--- a/src/main.rs\n+++ b/src/main.rs\n@@ -1,2 +1,3 @@\n-let old_value = 1;\n+let value = 2;\n+let second_value = 3;\n+let third_value = 4;\n+let fourth_value = 5;\n+let fifth_value = 6;\n";
    let render = |tool_name: &str, result: &str, expanded: bool| {
        let mut state = RenderState::new();
        state.verbosity = Verbosity::High;
        state.history.push(
            ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
                id: "call-1".to_owned(),
                name: tool_name.to_owned(),
                arguments: r#"{"path":"src/main.rs","content":"let value = 2;"}"#.to_owned(),
            }]),
        );
        state.history.push(
            ChatMessage::new("tool", format!("{tool_name}: {result}"))
                .answering(Some("call-1".to_owned()))
                .with_diff(Some(diff.to_owned()))
                .with_tool_result(ToolResultRecord {
                    tool_name: tool_name.to_owned(),
                    success: true,
                    changed_paths: vec!["src/main.rs".to_owned()],
                    ..Default::default()
                }),
        );
        if expanded {
            state.expanded_thoughts.insert(1);
        }

        crate::ui::render_committed_tool_result_group(&state, &[1], 100, false)
            .into_iter()
            .map(|line| line.to_string())
            .collect::<Vec<_>>()
    };

    for expanded in [false, true] {
        let wrote = render("write_to_file", "wrote 'src/main.rs'", expanded);
        let edited = render("replace_file_content", "successfully edited", expanded);
        assert_eq!(wrote[0], "• Ran");
        assert_eq!(edited[0], "• Ran");
        assert!(wrote[1].starts_with("  ✓ Write src/main.rs"), "{wrote:?}");
        assert!(edited[1].starts_with("  ✓ Edit src/main.rs"), "{edited:?}");
        assert_eq!(
            &wrote[2..],
            &edited[2..],
            "Write and Edit should render the same diff rows when expanded={expanded}"
        );
        if !expanded {
            assert_eq!(wrote.len(), 2, "a closed write is its row alone: {wrote:?}");
            continue;
        }
        assert!(wrote.iter().any(|line| line.contains("old_value = 1;")));
        for value in [2, 3, 4, 5, 6] {
            assert!(
                wrote
                    .iter()
                    .any(|line| line.contains(&format!("value = {value};"))),
                "{wrote:?}"
            );
        }
        assert!(!wrote.iter().any(|line| line.contains("… +")), "{wrote:?}");
    }
}

#[test]
fn expanded_file_diff_rows_are_adjacent_at_every_verbosity() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let long = "word ".repeat(30);
    // One removed row, a real blank added row, and one row long enough to wrap.
    let diff = format!(
        "--- a/notes.md\n+++ b/notes.md\n@@ -98,3 +98,4 @@\n context\n-old line\n+new line\n+\n+{long}\n context after\n"
    );
    for verbosity in [Verbosity::Low, Verbosity::High] {
        let mut state = RenderState::new();
        state.verbosity = verbosity;
        state.history.push(
            ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
                id: "call-1".to_owned(),
                name: "write_to_file".to_owned(),
                arguments: r#"{"path":"notes.md","content":"new line"}"#.to_owned(),
            }]),
        );
        state.history.push(
            ChatMessage::new("tool", "write_to_file: wrote 'notes.md'")
                .answering(Some("call-1".to_owned()))
                .with_diff(Some(diff.clone()))
                .with_tool_result(ToolResultRecord {
                    tool_name: "write_to_file".to_owned(),
                    success: true,
                    changed_paths: vec!["notes.md".to_owned()],
                    ..Default::default()
                }),
        );
        state.expanded_thoughts.insert(1);

        let width = 80;
        let lines = crate::ui::render_committed_tool_result_group(&state, &[1], width, false);
        let rows: Vec<String> = lines[2..].iter().map(|line| line.to_string()).collect();
        let body: Vec<&str> = rows
            .iter()
            .map(|row| row.strip_prefix("  │ ").expect("spine").trim_end())
            .collect();
        assert_eq!(
            body,
            [
                " 98  context",
                " 99 -old line",
                " 99 +new line",
                "100 +",
                "101 +word word word word word word word word word word word word word word",
                "     word word word word word word word word word word word word word word",
                "     word word",
                "102  context after",
            ],
            "{rows:#?}"
        );
        // Every row is a full-width band that fits the terminal: a row one
        // cell too wide wraps its padding onto a row of its own.
        for line in &lines[2..] {
            assert_eq!(line.width(), usize::from(width), "{rows:#?}");
        }
    }
}

#[test]
fn expanded_synthesized_write_preview_has_no_rows_between_its_lines() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::Low;
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "write_to_file".to_owned(),
            arguments: r#"{"path":"notes.md","content":"a\n\nb\nc\nd\ne\nf\n"}"#.to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new(
            "tool",
            "write_to_file: wrote 'notes.md' (7 lines, 13 bytes)",
        )
        .answering(Some("call-1".to_owned()))
        .with_tool_result(ToolResultRecord {
            tool_name: "write_to_file".to_owned(),
            success: true,
            changed_paths: vec!["notes.md".to_owned()],
            ..Default::default()
        }),
    );
    state.expanded_thoughts.insert(1);

    let rows: Vec<String> = crate::ui::render_committed_tool_result_group(&state, &[1], 80, false)
        [2..]
        .iter()
        .map(|line| line.to_string().trim_end().to_owned())
        .collect();
    assert_eq!(
        rows,
        [
            "  │     1 + a",
            "  │     2 +",
            "  │     3 + b",
            "  │     4 + c",
            "  │     5 + d",
            "  │     6 + e",
            "  │     7 + f",
        ]
    );
}

#[test]
fn high_verbosity_shows_the_file_diff_once_opened() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "write_to_file".to_owned(),
            arguments: r#"{"path":"src/main.rs","content":"let value = 2;"}"#.to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new("tool", "write_to_file: wrote 'src/main.rs'")
            .answering(Some("call-1".to_owned()))
            .with_diff(Some(
                "--- a/src/main.rs\n+++ b/src/main.rs\n@@ -20 +20 @@\n-let value = 1;\n+let value = 2;\n".to_owned(),
            ))
            .with_tool_result(ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None, evidence_hash: None,                tool_name: "write_to_file".to_owned(),
                success: true,
                changed_paths: vec!["src/main.rs".to_owned()],
                ..Default::default()
            }),
    );

    let closed = crate::ui::render_committed_tool_result_group(&state, &[1], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert_eq!(closed, ["• Ran", "  ✓ Write src/main.rs (+1 -1)"]);

    state.expanded_thoughts.insert(1);
    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert!(
        rendered
            .iter()
            .any(|line| line.contains("src/main.rs (+1 -1)")),
        "{rendered:?}"
    );
    assert!(
        rendered
            .iter()
            .any(|line| line.contains("20 -let value = 1;")),
        "{rendered:?}"
    );
    assert!(
        rendered
            .iter()
            .any(|line| line.contains("20 +let value = 2;")),
        "{rendered:?}"
    );
    assert!(
        !rendered
            .iter()
            .any(|line| line.contains("@@") || line.contains("wrote")),
        "{rendered:?}"
    );
}

#[test]
fn write_expand_round_trip_opens_the_body() {
    use rustcode::controller::{
        ChatMessage, ExpandOutcome, ToolCallRef, ToolResultRecord, Verbosity,
    };

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    let content = (0..20)
        .map(|i| format!("line {i}"))
        .collect::<Vec<_>>()
        .join("\\n");
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "write_to_file".to_owned(),
            arguments: format!(r#"{{"path":"src/big.rs","content":"{content}"}}"#),
        }]),
    );
    state.history.push(
        ChatMessage::new(
            "tool",
            "write_to_file: wrote 'src/big.rs' (20 lines, 100 bytes)",
        )
        .answering(Some("call-1".to_owned()))
        .with_tool_result(ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: "write_to_file".to_owned(),
            success: true,
            changed_paths: vec!["src/big.rs".to_owned()],
            ..Default::default()
        }),
    );

    let render = |state: &RenderState| {
        crate::ui::render_committed_tool_result_group(state, &[1], 80, false)
            .into_iter()
            .map(|line| line.to_string())
            .collect::<Vec<_>>()
    };
    let collapsed = render(&state);
    assert_eq!(
        collapsed.len(),
        2,
        "a closed write is its row: {collapsed:?}"
    );

    let mut focus = None;
    let candidates = crate::ui::collapsible_tool_indices(&render_snapshot(&state), 80);
    let (outcome, _) = rustcode::controller::toggle_expanded_bodies(
        &mut state.expanded_thoughts,
        &mut focus,
        &candidates,
    );
    assert_eq!(outcome, ExpandOutcome::Expanded(1));
    let expanded = render(&state);
    assert!(
        expanded.iter().any(|line| line.contains("line 19")),
        "expanded body reveals the tail: {expanded:?}"
    );
    assert!(
        !expanded.iter().any(|line| line.contains("ctrl+o")),
        "expanded body drops the hint: {expanded:?}"
    );
    assert!(
        expanded.len() > collapsed.len(),
        "expand visibly changes the body: {collapsed:?} -> {expanded:?}"
    );
}

#[test]
fn write_noop_and_failure_keep_truthful_status_without_hint() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    for (name, tool, result, success) in [
        (
            "noop",
            "replace_file_content",
            "replace_file_content: already applied; no changes made to 'src/main.rs'",
            true,
        ),
        (
            "failed",
            "write_to_file",
            "write_to_file: error: cannot write 'src/new.rs': permission denied",
            false,
        ),
    ] {
        let mut state = RenderState::new();
        state.verbosity = Verbosity::Low;
        state.history.push(
            ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
                id: "call-1".to_owned(),
                name: tool.to_owned(),
                arguments: r#"{"path":"src/main.rs","content":"hi"}"#.to_owned(),
            }]),
        );
        state.history.push(
            ChatMessage::new("tool", result)
                .answering(Some("call-1".to_owned()))
                .with_tool_result(ToolResultRecord {
                    workspace_generation: None,
                    workspace_epoch: None,
                    evidence_hash: None,
                    tool_name: tool.to_owned(),
                    success,
                    ..Default::default()
                }),
        );
        let rendered = crate::ui::render_committed_tool_result_group(&state, &[1], 80, false)
            .into_iter()
            .map(|line| line.to_string())
            .collect::<Vec<_>>();
        assert!(
            !rendered.iter().any(|line| line.contains("ctrl+o")),
            "{name} carries no expand hint: {rendered:?}"
        );
        let candidates = crate::ui::collapsible_tool_indices(&render_snapshot(&state), 80);
        assert!(
            candidates.is_empty(),
            "{name} is not an expand candidate: {candidates:?}"
        );
    }
}

#[test]
fn opened_edit_diff_wraps_at_narrow_width() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    state.expanded_thoughts.insert(1);
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "write_to_file".to_owned(),
            arguments: r#"{"path":"src/new.rs","content":"pub fn a_very_long_function_name_that_exceeds_width() {}"}"#
                .to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new(
            "tool",
            "write_to_file: wrote 'src/new.rs' (1 lines, 50 bytes)",
        )
        .answering(Some("call-1".to_owned()))
        .with_tool_result(ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: "write_to_file".to_owned(),
            success: true,
            changed_paths: vec!["src/new.rs".to_owned()],
            ..Default::default()
        }),
    );

    let width = 24u16;
    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1], width, false);
    for line in &rendered {
        let w = line.width();
        assert!(
            w <= width as usize,
            "narrow preview stays within width {width}: {line:?}"
        );
    }
    let joined = rendered
        .iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        joined.contains("src/new.rs"),
        "narrow preview keeps path: {joined:?}"
    );
    assert!(
        joined.contains("pub") && joined.contains("fn"),
        "narrow preview keeps content across wraps: {joined:?}"
    );
}

#[test]
fn command_body_spine_survives_blank_lines_and_stderr() {
    use rustcode::controller::Verbosity;
    // #1725: blank payload rows and stderr lines must not punch holes in the
    // side spine, and stderr keeps its own marker under the line.
    let body = vec![
        Line::from("stdout first"),
        Line::from(""),
        Line::from("  ! stderr failed loudly here"),
    ];
    let lines = crate::ui::indent_tool_result_body(body, "run_command", &Verbosity::Low, 24, true);
    let text = lines
        .iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>()
        .join("\n");
    let rows = lines
        .iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert_eq!(rows[0], "  │ stdout first", "{rows:?}");
    assert!(
        rows[1].trim() == "│",
        "blank payload row keeps the spine: {rows:?}"
    );
    assert!(
        rows[2].starts_with("  │ ! stderr failed"),
        "stderr keeps its marker under the spine: {rows:?}"
    );
    assert!(lines.iter().all(|line| line.width() <= 24), "{text}");
}

#[test]
fn edit_diff_bands_span_the_row_and_keep_syntax_colors() {
    // #1728: the write/edit preview painted its added band only behind the
    // text, so short lines left the trailing columns unpainted, and `.ts`
    // sources lost syntax colors because the highlighter only matched tokens.
    let diff = concat!(
        "@@ -0,0 +1,4 @@\n",
        "+import { Database } from \"bun:sqlite\";\n",
        "+\n",
        "+const PORT: number = 3000;\n",
        "+const db = openDatabase(DB_PATH);\n",
    );
    for (path, expect_color) in [
        ("src/index.ts", true),
        ("src/app.tsx", true),
        ("src/mod.mts", true),
        ("src/mod.cts", true),
        ("src/view.jsx", true),
        ("notes.txt", false),
    ] {
        for width in [24usize, 40, 80] {
            let lines =
                crate::ui::tool_result::render_file_edit_diff_for_path(diff, path, width, false);
            assert!(lines.len() >= 4, "{path}: {lines:?}");
            for line in &lines {
                assert_eq!(
                    line.width(),
                    width,
                    "{path} width {width}: band must span the row: {line:?}"
                );
                // The padding is the trailing run of spaces; it must carry a
                // background so the band reaches the right edge.
                let padding_background = line
                    .spans
                    .iter()
                    .rev()
                    .find(|span| !span.content.is_empty() && span.content.trim().is_empty())
                    .and_then(|span| span.style.bg);
                // Rows whose content already fills the width need no padding;
                // the ones that do must carry the band color into it.
                assert!(
                    padding_background.is_none()
                        || matches!(
                            padding_background,
                            Some(color) if color != ratatui::style::Color::Reset
                        ),
                    "{path} width {width}: padding must carry a background: {line:?}"
                );
            }
            // Judge the code spans only: the line number and the +/- sign are
            // always colored, so they cannot stand in for syntax highlighting.
            // Checked at a width where the fixture rows do not wrap, so the
            // first two spans really are the gutter.
            if width == 80 {
                let code_colors = lines
                    .iter()
                    .flat_map(|line| {
                        line.spans
                            .iter()
                            .skip(2)
                            .filter(|span| !span.content.trim().is_empty())
                            .map(|span| format!("{:?}", span.style.fg))
                    })
                    .collect::<std::collections::BTreeSet<_>>();
                assert_eq!(
                    code_colors.len() >= 2,
                    expect_color,
                    "{path}: expected syntax colors={expect_color}, got {code_colors:?}"
                );
            }
        }
    }
}

#[test]
fn tail_truncation_keeps_one_contiguous_tail_and_respects_its_budget() {
    // #1728: the queued-row truncation originally skipped graphemes that did
    // not fit, which spliced unrelated characters together.
    for (text, budget) in [
        ("a日本語", 4),
        ("/Users/lagos/code/src/main.rs", 12),
        ("plain", 5),
    ] {
        let tail = tail_clip(text, budget);
        assert!(tail.width() <= budget, "{text:?} -> {tail:?}");
        assert!(tail.starts_with('…') || text.width() <= budget, "{tail:?}");
        let suffix = tail.trim_start_matches('…');
        assert!(
            text.ends_with(suffix),
            "{text:?} -> {tail:?} must keep the real tail"
        );
    }
    assert_eq!(tail_clip("abc", 0), "");
    assert_eq!(tail_clip("abc", 1), "…");
}

fn tail_clip(text: &str, budget: usize) -> String {
    Line::from(crate::ui::tool_transcript::clip_spans(
        vec![Span::raw(text.to_owned())],
        budget,
        crate::ui::tool_transcript::TargetKeep::Tail,
    ))
    .to_string()
}

#[test]
fn disjoint_hunk_separator_is_padded_like_every_diff_row() {
    // #1728: the `⋮` separator between hunks was emitted unpadded, leaving a
    // 1-column stub inside an otherwise fully banded block.
    let diff = concat!(
        "@@ -1,2 +1,2 @@\n",
        " keep\n",
        "-old\n",
        "@@ -40,2 +40,2 @@\n",
        "+new\n",
        " tail\n",
    );
    for width in [20usize, 40] {
        for line in
            crate::ui::tool_result::render_file_edit_diff_for_path(diff, "src/a.ts", width, false)
        {
            assert_eq!(
                line.width(),
                width,
                "width {width}: every diff row is padded: {line:?}"
            );
        }
    }
}
