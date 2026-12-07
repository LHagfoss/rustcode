use super::*;

#[test]
fn visible_transcript_groups_tools_from_one_batch_under_one_heading() {
    use rustcode::controller::{ToolCallRef, ToolResultRecord};

    let mut state = RenderState::new();
    state
        .history
        .push(ChatMessage::new("assistant", "").with_tool_calls(vec![
            ToolCallRef {
                id: "call-1".to_owned(),
                name: "run_command".to_owned(),
                arguments: r#"{"command":"echo ready"}"#.to_owned(),
            },
            ToolCallRef {
                id: "call-2".to_owned(),
                name: "list_emails".to_owned(),
                arguments: "{}".to_owned(),
            },
        ]));
    for (id, name) in [("call-1", "run_command"), ("call-2", "list_emails")] {
        state.history.push(
            ChatMessage::new("tool", format!("{name}: ok"))
                .answering(Some(id.to_owned()))
                .with_tool_result(ToolResultRecord {
                    workspace_generation: None,
                    workspace_epoch: None,
                    evidence_hash: None,
                    tool_name: name.to_owned(),
                    success: true,
                    ..Default::default()
                }),
        );
    }
    let snapshot = crate::ui::render_snapshot::render_snapshot(&state);
    let mut transcript = TranscriptState::default();
    let rendered =
        crate::ui::render_visible_conversation_with_transcript(&snapshot, 80, 20, &mut transcript)
            .into_iter()
            .map(|line| line.to_string())
            .collect::<Vec<_>>();

    assert_eq!(
        rendered
            .iter()
            .filter(|line| line.contains("• Ran"))
            .count(),
        1
    );
    assert!(rendered.iter().any(|line| line.contains("Bash echo ready")));
    assert!(rendered.iter().any(|line| line.contains("ListEmails")));
}

// Regression: the tool-result cache used to `clear()` the whole map at the
// cap, throwing away every still-visible result and forcing a full
// re-render on the next frame. It now drops a single cold entry.
#[test]
fn tool_result_cache_evicts_one_lru_entry_at_cap() {
    use crate::ui::{TOOL_RESULT_CACHE_CAP, lru::LruCache, tool_transcript::cached_tool_result_in};

    let cap = TOOL_RESULT_CACHE_CAP;
    let cache = std::cell::RefCell::new(LruCache::new(cap));
    for i in 0..cap {
        cached_tool_result_in(&cache, i as u64, || vec![Line::from(format!("result {i}"))]);
    }
    assert_eq!(cache.borrow().entries.len(), cap);

    // Read the oldest entry so it becomes the most recently used one; a hit
    // must refresh recency.
    let oldest = 0;
    cached_tool_result_in(&cache, oldest, || panic!("cache hit must not render"));

    // Exceed the cap by one: exactly one entry is evicted, and it is the
    // least recently used one rather than the entry just read.
    let overflow = cap as u64;
    cached_tool_result_in(&cache, overflow, || vec![Line::from("overflow")]);
    let cache = cache.borrow();
    assert_eq!(cache.entries.len(), cap, "cap must hold after overflow");
    assert!(
        cache.entries.contains_key(&oldest),
        "entry read just before the insert must survive"
    );
    assert!(
        !cache.entries.contains_key(&1),
        "the least recently used entry is the eviction victim"
    );
    assert!(
        cache.entries.contains_key(&overflow),
        "the new entry must be cached"
    );
}

#[test]
fn theme_change_changes_cache_keys() {
    use crate::ui::{theme, tool_result_cache_key};

    let _theme_guard = lock_theme_test();

    let verbosity = rustcode::controller::Verbosity::Low;
    theme::set_active_theme("default");
    let key1 = tool_result_cache_key("Bash", "result 0", 80, &verbosity, false);
    theme::set_active_theme("nord");
    let key2 = tool_result_cache_key("Bash", "result 0", 80, &verbosity, false);

    assert_ne!(
        key1, key2,
        "cache key must differ when active theme changes"
    );
    theme::set_active_theme("default");
}

#[test]
fn cached_expand_progress_follows_expansion_and_history_changes() {
    use rustcode::controller::ToolCallRef;

    fn round(state: &mut RenderState, id: &str) {
        state.history.push(
            ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
                id: id.to_owned(),
                name: "run_command".to_owned(),
                arguments: format!("{{\"command\":\"cargo test {id}\"}}"),
            }]),
        );
        let body = (0..40)
            .map(|line| format!("line {line} of {id}"))
            .collect::<Vec<_>>()
            .join("\n");
        state.history.push(
            ChatMessage::new("tool", format!("run_command: {body}")).answering(Some(id.to_owned())),
        );
    }

    let mut state = RenderState::new();
    state
        .history
        .push(ChatMessage::new("user", "run the tests"));
    round(&mut state, "one");
    round(&mut state, "two");
    let mut transcript = crate::ui::history_cell::TranscriptState::default();

    let snapshot = crate::ui::render_snapshot::render_snapshot(&state);
    let direct = crate::ui::tool_transcript::expand_progress(&snapshot, 80);
    assert_eq!(direct, (0, 2), "both command results are collapsible");
    assert_eq!(transcript.expand_progress(&snapshot, 80), direct);
    assert_eq!(transcript.expand_progress(&snapshot, 80), direct);

    state.expanded_thoughts.insert(2);
    let snapshot = crate::ui::render_snapshot::render_snapshot(&state);
    assert_eq!(transcript.expand_progress(&snapshot, 80), (1, 2));

    round(&mut state, "three");
    let snapshot = crate::ui::render_snapshot::render_snapshot(&state);
    assert_eq!(transcript.expand_progress(&snapshot, 80), (1, 3));
}

#[test]
fn palette_for_matches_get_palette_for_active_and_inactive_themes() {
    use crate::ui::theme;

    let _theme_guard = lock_theme_test();

    theme::set_active_theme("sky");
    assert_eq!(theme::palette_for("sky"), theme::get_palette("sky"));
    assert_eq!(theme::palette_for("nord"), theme::get_palette("nord"));
}

#[test]
fn sky_theme_loads_and_updates_syntax_highlighting() {
    use crate::ui::theme;

    let _theme_guard = lock_theme_test();

    let sky = theme::get_palette("sky");
    assert_eq!(sky.name, "sky");
    assert_eq!(sky.primary, ratatui::style::Color::Rgb(56, 148, 240));
    assert_eq!(sky.secondary, ratatui::style::Color::Rgb(136, 196, 56));
    assert_eq!(sky.panel, ratatui::style::Color::Rgb(22, 32, 50));

    theme::set_active_theme("sky");
    assert_eq!(
        crate::ui::COLOR_PRIMARY(),
        ratatui::style::Color::Rgb(56, 148, 240)
    );
    assert_eq!(
        crate::ui::COLOR_SECONDARY(),
        ratatui::style::Color::Rgb(136, 196, 56)
    );

    let spans = crate::ui::highlight_code_line("let x = 42;", "rust", false);
    assert!(!spans.is_empty());

    // Restore default theme
    theme::set_active_theme("default");
}

#[test]
fn custom_tools_render_pascalcase_with_param() {
    use crate::ui::{format_pi_tool_action, to_pascal_case};

    assert_eq!(to_pascal_case("use_skill"), "UseSkill");
    assert_eq!(to_pascal_case("complete_task"), "CompleteTask");
    assert_eq!(to_pascal_case("git-feature-workflow"), "GitFeatureWorkflow");

    let (label, arg) = format_pi_tool_action(
        "use_skill",
        &serde_json::json!({"name": "git-feature-workflow"}),
        None,
    );
    assert_eq!(label, "UseSkill");
    assert_eq!(arg, "git-feature-workflow");

    let (label, arg) = format_pi_tool_action(
        "complete_task",
        &serde_json::json!({"result": "done"}),
        None,
    );
    assert_eq!(label, "CompleteTask");
    assert_eq!(arg, "result=\"done\"");

    let (label, arg) = format_pi_tool_action("complete_task", &serde_json::json!({}), None);
    assert_eq!(label, "CompleteTask");
    assert_eq!(arg, "");

    // Built-in aliases are unchanged.
    let (label, _) =
        format_pi_tool_action("run_command", &serde_json::json!({"command": "ls"}), None);
    assert_eq!(label, "Bash");
}

#[test]
fn mcp_tools_render_with_server_and_tool_name() {
    let (label, arg) = crate::ui::format_pi_tool_action(
        "mcp__mail_mcp__SearchEmails",
        &serde_json::json!({"query": "*"}),
        None,
    );
    assert_eq!(label, "mail_mcp.SearchEmails");
    assert_eq!(arg, "query=\"*\"");
}

#[test]
fn tool_path_formatting_uses_captured_snapshot_home() {
    let state = RenderState::new();
    let snapshot = render_snapshot(&state);
    let Some(home) = snapshot.home_path() else {
        return;
    };
    let path = format!("{home}/project/file.rs");

    let (_, rendered) = format_pi_tool_action(
        "view_file",
        &serde_json::json!({"path": path}),
        snapshot.home_path(),
    );

    assert_eq!(rendered, "~/project/file.rs");
}

#[test]
fn committed_exploration_summary_matches_live_safe_parameters() {
    let args = serde_json::json!({
        "path": "/workspace/src/lib.rs",
        "start_line": 10,
        "end_line": 20,
        "content": "secret source must not be shown"
    });
    let (_, rendered) = crate::ui::format_pi_tool_action("view_file", &args, Some("/workspace"));
    assert_eq!(rendered, "~/src/lib.rs (lines 10-20)");
    assert!(!rendered.contains("secret"));
}

#[test]
fn persisted_edit_result_resolves_tool_name_without_previous_call() {
    let result = "replace_file_content: successfully replaced target_content\n\n```diff\n@@ -1 +1 @@\n-old\n+new\n```";
    let tool_name = crate::ui::resolve_tool_result_name(None, Some("replace_file_content"), result);

    assert_eq!(tool_name.as_deref(), Some("replace_file_content"));
    assert!(
        crate::ui::render_tool_result(
            tool_name.as_deref().unwrap(),
            result.strip_prefix("replace_file_content: ").unwrap(),
            80,
            &rustcode::controller::Verbosity::Low,
            false,
        )
        .iter()
        .any(|line| line.spans.iter().any(|span| span.content.contains("new")))
    );
}

#[test]
fn committed_tool_result_shows_action_status_and_indented_output() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    state.expanded_thoughts.insert(1);
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "run_command".to_owned(),
            arguments: r#"{"command":"cargo test"}"#.to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new("tool", "run_command: exit code: 0\n504 passed")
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

    let rendered = crate::ui::render_committed_history_block(&state, 1, 80)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();

    assert!(
        rendered
            .iter()
            .any(|line| line.contains("✓ Bash cargo test"))
    );
    assert!(
        rendered.iter().any(|line| line.contains("504 passed")),
        "command output must be rendered beneath its header: {rendered:?}"
    );
}

#[test]
fn committed_tool_result_shows_failure_status() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::Low;
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "run_command".to_owned(),
            arguments: r#"{"command":"cargo test"}"#.to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new(
            "tool",
            "run_command: exit code: 1\nstderr:\npermission denied",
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

    assert!(
        rendered
            .iter()
            .any(|line| line.contains("Bash cargo test · exit 1"))
    );
}

#[test]
fn ask_question_renders_prompt_and_answer_in_committed_history() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::Low;
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "ask_question".to_owned(),
            arguments: r#"{"question":"Where should the version data come from?","options":["CHANGELOG.md","Releases API"]}"#.to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new(
            "tool",
            "ask_question: User selected: Releases API is the source, and it should include all data from the organization's release record without synthesizing a separate summary; preserve the full response.",
        )
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None, evidence_hash: None,                tool_name: "ask_question".to_owned(),
                arguments_hash: String::new(),
                success: true,
                exit_code: None,
                changed_paths: Vec::new(),
                truncated: false,
                full_output_artifact: None,
                ..Default::default()
            }),
    );

    // The question/answer pair must survive as a transcript entry: hiding it
    // left users with no trace of what they were asked or what they chose.
    let entry = crate::ui::tool_transcript_entry(&render_snapshot(&state), 1, 80, false)
        .expect("ask_question must not be hidden from the transcript");
    assert_eq!(entry.action, "Asked");
    assert!(
        entry
            .target
            .contains("Where should the version data come from?"),
        "question missing from headline: {}",
        entry.target
    );
    assert!(
        entry.target.contains("Releases API"),
        "answer missing from headline: {}",
        entry.target
    );
    let full_answer = entry
        .body
        .iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        full_answer.contains("preserve the full response"),
        "expanded body retains the full human answer: {full_answer:?}"
    );

    let rendered = crate::ui::render_committed_history_block(&state, 1, 80)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert!(
        rendered.iter().any(|line| line.contains("Asked")
            && line.contains("Where should the version data come from?")),
        "question headline missing: {rendered:?}"
    );
    assert!(
        rendered.iter().any(|line| line.contains("Releases API")),
        "answer missing from transcript: {rendered:?}"
    );
}

#[test]
fn ask_question_cancellation_renders_visibly() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::Low;
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "ask_question".to_owned(),
            arguments: r#"{"question":"Proceed?","options":["Yes","No"]}"#.to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new(
            "tool",
            "ask_question: User cancelled or provided no selection.",
        )
        .answering(Some("call-1".to_owned()))
        .with_tool_result(ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: "ask_question".to_owned(),
            arguments_hash: String::new(),
            success: false,
            exit_code: None,
            changed_paths: Vec::new(),
            truncated: false,
            full_output_artifact: None,
            ..Default::default()
        }),
    );

    let entry = crate::ui::tool_transcript_entry(&render_snapshot(&state), 1, 80, false)
        .expect("cancelled ask_question must stay visible");
    assert!(
        entry.target.contains("Proceed?"),
        "question missing after cancellation: {}",
        entry.target
    );
    assert!(!entry.success, "cancellation must not render as success");
}

#[test]
fn chained_ask_question_renders_count_and_every_answer() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::Low;
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "ask_question".to_owned(),
            arguments: r#"{"questions": [{"header": "Source", "question": "Where from?", "options": ["A", "B"]}, {"header": "Count", "question": "How many?", "options": ["1", "2"]}]}"#.to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new(
            "tool",
            "ask_question: User answers:\n[Source] Where from? → A\n[Count] How many? → 2",
        )
        .answering(Some("call-1".to_owned()))
        .with_tool_result(ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: "ask_question".to_owned(),
            arguments_hash: String::new(),
            success: true,
            exit_code: None,
            changed_paths: Vec::new(),
            truncated: false,
            full_output_artifact: None,
            ..Default::default()
        }),
    );

    let entry = crate::ui::tool_transcript_entry(&render_snapshot(&state), 1, 80, false)
        .expect("chained ask_question must stay visible");
    assert_eq!(entry.action, "Asked");
    assert!(
        entry.target.contains("2 questions"),
        "chain count missing: {}",
        entry.target
    );
    assert!(
        entry.target.contains("Where from?"),
        "first answer missing: {}",
        entry.target
    );

    let rendered = crate::ui::render_committed_history_block(&state, 1, 80)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    // The headline may wrap across rows; check the count and the answers on
    // the joined transcript.
    assert!(
        rendered.iter().any(|line| line.contains("2 questions")),
        "chain count missing: {rendered:?}"
    );
    let joined = rendered.join("\n");
    assert!(
        joined.contains("Where from?") && joined.contains("How many?"),
        "chain answers missing: {rendered:?}"
    );
}

#[test]
fn use_skill_renders_in_committed_history() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord};

    let mut state = RenderState::new();
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "use_skill".to_owned(),
            arguments: r#"{"name":"clockify"}"#.to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new("tool", "use_skill: <skill_content>...</skill_content>")
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "use_skill".to_owned(),
                arguments_hash: String::new(),
                success: true,
                exit_code: None,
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

    assert_eq!(rendered[0], "• Ran");
    assert!(rendered.iter().any(|line| line == "  ✓ UseSkill clockify"));
}

#[test]
fn incremental_tool_round_continuation_has_no_second_group_heading() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord};

    let mut state = RenderState::new();
    state.history.extend([
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "view_file".to_owned(),
            arguments: r#"{"TargetFile":"index.html"}"#.to_owned(),
        }]),
        ChatMessage::new("tool", "view_file: first read")
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "view_file".to_owned(),
                success: true,
                ..Default::default()
            }),
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-2".to_owned(),
            name: "view_file".to_owned(),
            arguments: r#"{"TargetFile":"js/app.js"}"#.to_owned(),
        }]),
        ChatMessage::new("tool", "view_file: second read")
            .answering(Some("call-2".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "view_file".to_owned(),
                success: true,
                ..Default::default()
            }),
    ]);

    let snapshot = render_snapshot(&state);
    let continuation =
        crate::ui::render_committed_tool_result_continuation_snapshot(&snapshot, &[3], 80, false)
            .into_iter()
            .map(|line| line.to_string())
            .collect::<Vec<_>>();

    assert!(continuation.iter().any(|line| line.contains("Read")));
    assert!(!continuation.iter().any(|line| line.contains("Explored")));
}

#[test]
fn tool_rounds_in_one_block_render_without_a_spacer_row() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord};

    let call = |id: &str, file: &str| ToolCallRef {
        id: id.to_owned(),
        name: "view_file".to_owned(),
        arguments: format!(r#"{{"TargetFile":"{file}"}}"#),
    };
    let result = |id: &str| {
        ChatMessage::new("tool", "view_file: read")
            .answering(Some(id.to_owned()))
            .with_tool_result(ToolResultRecord {
                tool_name: "view_file".to_owned(),
                success: true,
                ..Default::default()
            })
    };
    let mut state = RenderState::new();
    state.history.extend([
        ChatMessage::new("assistant", "").with_tool_calls(vec![call("1", "a.rs")]),
        result("1"),
        // Single-call rounds back to back stay compact.
        ChatMessage::new("assistant", "").with_tool_calls(vec![call("2", "b.rs")]),
        result("2"),
        ChatMessage::new("assistant", "")
            .with_tool_calls(vec![call("3", "c.rs"), call("4", "d.rs")]),
        result("3"),
        result("4"),
    ]);
    let snapshot = render_snapshot(&state);
    let text = |lines: Vec<ratatui::text::Line<'static>>| {
        lines
            .into_iter()
            .map(|line| line.to_string())
            .collect::<Vec<_>>()
    };

    let joined = text(crate::ui::render_committed_tool_result_group_snapshot(
        &snapshot,
        &[1, 3, 5, 6],
        80,
        false,
    ));
    // A lone spine between rounds read as a stray line, so the rounds of one
    // block stay one unbroken column.
    assert!(!joined.iter().any(|line| line.trim() == "│"), "{joined:?}");
    let row_of = |file: &str| joined.iter().position(|line| line.contains(file)).unwrap();
    assert_eq!(row_of("c.rs"), row_of("b.rs") + 1, "{joined:?}");

    let continuation = text(
        crate::ui::render_committed_tool_result_continuation_snapshot(
            &snapshot,
            &[5, 6],
            80,
            false,
        ),
    );
    assert!(continuation[0].contains("c.rs"), "{continuation:?}");
}

#[test]
fn high_verbosity_keeps_tool_call_summaries_visible() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "use_skill".to_owned(),
            arguments: r#"{"name":"clockify"}"#.to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new("tool", "use_skill: loaded clockify")
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "use_skill".to_owned(),
                arguments_hash: String::new(),
                success: true,
                exit_code: None,
                changed_paths: Vec::new(),
                truncated: false,
                full_output_artifact: None,
                ..Default::default()
            }),
    );

    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();

    assert_eq!(rendered, ["• Ran", "  ✓ UseSkill clockify"]);
}

#[test]
fn completed_generic_tool_uses_ran_heading_and_indented_child() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord};

    let mut state = RenderState::new();
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "get_time".to_owned(),
            arguments: "{}".to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new("tool", "get_time: Thursday, 08:30")
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "get_time".to_owned(),
                success: true,
                ..Default::default()
            }),
    );

    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();

    assert_eq!(rendered, ["• Ran", "  ✓ GetTime"]);
}

#[test]
fn high_verbosity_batches_consecutive_commands_under_one_heading() {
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
    for (id, command) in [
        ("call-1", "git status --short"),
        ("call-2", "cargo check --tests"),
    ] {
        state.history.push(
            ChatMessage::new(
                "tool",
                format!("run_command: exit code: 0\n{command} output"),
            )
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

    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1, 2], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();

    assert_eq!(
        rendered,
        [
            "• Ran",
            "  ✓ Bash git status --short",
            "  ✓ Bash cargo check --tests"
        ]
    );
    assert!(!rendered.iter().any(|line| line.contains("output")));
}

#[test]
fn high_verbosity_keeps_mixed_provider_batch_under_one_ran_heading() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord, Verbosity};

    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    state
        .history
        .push(ChatMessage::new("assistant", "").with_tool_calls(vec![
            ToolCallRef {
                id: "call-1".to_owned(),
                name: "get_time".to_owned(),
                arguments: "{}".to_owned(),
            },
            ToolCallRef {
                id: "call-2".to_owned(),
                name: "run_command".to_owned(),
                arguments: r#"{"command":"git status --short"}"#.to_owned(),
            },
        ]));
    state.history.push(
        ChatMessage::new("tool", "get_time: Thursday, 08:30")
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "get_time".to_owned(),
                success: true,
                ..Default::default()
            }),
    );
    state.history.push(
        ChatMessage::new("tool", "run_command: exit code: 0")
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

    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1, 2], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();

    assert_eq!(
        rendered,
        ["• Ran", "  ✓ GetTime", "  ✓ Bash git status --short"]
    );
}

#[test]
fn worked_separator_labels_all_known_work_durations() {
    use rustcode::controller::{ChatMessage, ToolResultRecord};

    let mut state = RenderState::new();
    state.history.push(ChatMessage::new("user", "fix it"));
    state.history.push(
        ChatMessage::new("tool", "run_command: exit code: 0").with_tool_result(ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: "run_command".to_owned(),
            success: true,
            ..Default::default()
        }),
    );
    let mut assistant = ChatMessage::new("assistant", "Done.");
    assistant.response_time_ms = Some(125_000);
    state.history.push(assistant);

    let separator = crate::ui::render_work_separator_before_assistant(&state, 2, 80);
    assert_eq!(separator.len(), 2);
    assert!(
        separator[0]
            .to_string()
            .starts_with("─ Worked for 2m 05s ─")
    );
    assert!(separator[1].to_string().is_empty());

    for (duration_ms, expected) in [
        (0, "<1s"),
        (999, "<1s"),
        (1_000, "1s"),
        (12_000, "12s"),
        (60_000, "1m 00s"),
    ] {
        state.history[2].response_time_ms = Some(duration_ms);
        assert!(
            crate::ui::render_work_separator_before_assistant(&state, 2, 80)[0]
                .to_string()
                .starts_with(&format!("─ Worked for {expected} ─")),
            "duration {duration_ms} ms should render as {expected}"
        );
    }
    state.history[2].response_time_ms = None;
    assert!(
        !crate::ui::render_work_separator_before_assistant(&state, 2, 80)[0]
            .to_string()
            .contains("Worked for")
    );
    assert!(crate::ui::render_work_separator_before_assistant(&state, 0, 80).is_empty());
}

#[test]
fn work_separator_follows_tool_with_padding_gap() {
    use rustcode::controller::{ChatMessage, ToolResultRecord};

    let mut state = RenderState::new();
    state.history.push(ChatMessage::new("user", "explore"));
    state.history.push(
        ChatMessage::new("tool", "view_file: read main.rs").with_tool_result(ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: "view_file".to_owned(),
            success: true,
            ..Default::default()
        }),
    );
    let mut assistant = ChatMessage::new("assistant", "Found it.");
    assistant.response_time_ms = Some(254_000);
    state.history.push(assistant);

    let separator = crate::ui::render_work_separator_before_assistant(&state, 2, 80);
    assert_eq!(separator.len(), 2);
    assert!(
        separator[0]
            .to_string()
            .starts_with("─ Worked for 4m 14s ─")
    );
    assert_eq!(separator[1].to_string(), "");
}

#[test]
fn committed_batched_edits_with_casing_aliases_group_under_edited() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord};

    let mut state = RenderState::new();
    state
        .history
        .push(ChatMessage::new("assistant", "").with_tool_calls(vec![
            ToolCallRef {
                id: "call-1".to_owned(),
                name: "replace_file_content".to_owned(),
                arguments: r#"{"TargetFile":"src/game/engine.ts"}"#.to_owned(),
            },
            ToolCallRef {
                id: "call-2".to_owned(),
                name: "WriteFile".to_owned(),
                arguments: r#"{"path":"src/App.tsx"}"#.to_owned(),
            },
        ]));
    state.history.push(
        ChatMessage::new("tool", "replace_file_content: ok")
            .answering(Some("call-1".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "replace_file_content".to_owned(),
                success: true,
                changed_paths: vec!["src/game/engine.ts".to_owned()],
                ..Default::default()
            }),
    );
    state.history.push(
        ChatMessage::new("tool", "WriteFile: ok")
            .answering(Some("call-2".to_owned()))
            .with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "WriteFile".to_owned(),
                success: true,
                changed_paths: vec!["src/App.tsx".to_owned()],
                ..Default::default()
            }),
    );

    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1, 2], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();

    assert_eq!(rendered[0], "• Ran");
    assert_eq!(rendered[1], "  ✓ Edit src/game/engine.ts");
    assert_eq!(rendered[2], "  ✓ Write src/App.tsx");
}

#[test]
fn exploration_results_group_and_deduplicate_child_rows() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord};

    let mut state = RenderState::new();
    state
        .history
        .push(ChatMessage::new("assistant", "").with_tool_calls(vec![
            ToolCallRef {
                id: "call-list-1".to_owned(),
                name: "list_directory".to_owned(),
                arguments: r#"{"path":"src"}"#.to_owned(),
            },
            ToolCallRef {
                id: "call-search".to_owned(),
                name: "grep".to_owned(),
                arguments: r#"{"pattern":"renderer","path":"src"}"#.to_owned(),
            },
            ToolCallRef {
                id: "call-list-2".to_owned(),
                name: "list_directory".to_owned(),
                arguments: r#"{"path":"src"}"#.to_owned(),
            },
        ]));
    for (id, name, content) in [
        ("call-list-1", "list_directory", "list_directory: ui/"),
        ("call-search", "grep", "grep: src/ui/mod.rs:1"),
        ("call-list-2", "list_directory", "list_directory: ui/"),
    ] {
        state.history.push(
            ChatMessage::new("tool", content)
                .answering(Some(id.to_owned()))
                .with_tool_result(ToolResultRecord {
                    workspace_generation: None,
                    workspace_epoch: None,
                    evidence_hash: None,
                    tool_name: name.to_owned(),
                    arguments_hash: String::new(),
                    success: true,
                    exit_code: None,
                    changed_paths: Vec::new(),
                    truncated: false,
                    full_output_artifact: None,
                    ..Default::default()
                }),
        );
    }

    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1, 2, 3], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();

    assert_eq!(rendered[0], "• Ran");
    assert_eq!(
        rendered
            .iter()
            .filter(|line| *line == "  ✓ List src")
            .count(),
        1
    );
    assert!(
        rendered
            .iter()
            .any(|line| line == "  ✓ Search renderer in src")
    );
}

#[test]
fn exploration_results_match_repeated_calls_without_ids_in_order() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord};

    let mut state = RenderState::new();
    state
        .history
        .push(ChatMessage::new("assistant", "").with_tool_calls(vec![
            ToolCallRef {
                id: "unused-1".to_owned(),
                name: "list_directory".to_owned(),
                arguments: r#"{"path":"src"}"#.to_owned(),
            },
            ToolCallRef {
                id: "unused-2".to_owned(),
                name: "list_directory".to_owned(),
                arguments: r#"{"path":"tests"}"#.to_owned(),
            },
        ]));
    for content in ["list_directory: ui/", "list_directory: fixtures/"] {
        state.history.push(
            ChatMessage::new("tool", content).with_tool_result(ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "list_directory".to_owned(),
                arguments_hash: String::new(),
                success: true,
                exit_code: None,
                changed_paths: Vec::new(),
                truncated: false,
                full_output_artifact: None,
                ..Default::default()
            }),
        );
    }

    let rendered = crate::ui::render_committed_tool_result_group(&state, &[1, 2], 80, false)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();

    assert!(rendered.iter().any(|line| line == "  ✓ List src"));
    assert!(rendered.iter().any(|line| line == "  ✓ List tests"));
}

#[test]
fn test_tool_result_follows_skips_hidden_notices() {
    use crate::ui::tool_result_follows;
    use rustcode::controller::ChatMessage;

    let history = vec![
        ChatMessage::new("assistant", "calling tool"),
        ChatMessage::new("system", "[harness: stopped after 13 tool round(s)]"),
        ChatMessage::new("tool", "tool output"),
    ];
    assert!(tool_result_follows(&history, 0));

    let history_direct = vec![
        ChatMessage::new("assistant", "calling tool"),
        ChatMessage::new("tool", "tool output"),
    ];
    assert!(tool_result_follows(&history_direct, 0));

    let history_no_tool = vec![
        ChatMessage::new("assistant", "calling tool"),
        ChatMessage::new("user", "hello"),
    ];
    assert!(!tool_result_follows(&history_no_tool, 0));
}

#[test]
fn tool_result_spacing_targets_next_assistant() {
    use crate::ui::tool_result_needs_assistant_gap;
    use rustcode::controller::ChatMessage;

    let direct_assistant = vec![
        ChatMessage::new("tool", "tool output"),
        ChatMessage::new("assistant", "<think>planning</think>answer"),
    ];
    assert!(tool_result_needs_assistant_gap(&direct_assistant, 0));

    let hidden_notice_then_assistant = vec![
        ChatMessage::new("tool", "tool output"),
        ChatMessage::new("system", "[harness: stopped after 1 tool round(s)]"),
        ChatMessage::new("assistant", "<think>planning</think>answer"),
    ];
    assert!(tool_result_needs_assistant_gap(
        &hidden_notice_then_assistant,
        0
    ));

    let user_follows = vec![
        ChatMessage::new("tool", "tool output"),
        ChatMessage::new("user", "next prompt"),
    ];
    assert!(!tool_result_needs_assistant_gap(&user_follows, 0));

    let consecutive_tools = vec![
        ChatMessage::new("tool", "first output"),
        ChatMessage::new("tool", "second output"),
    ];
    assert!(!tool_result_needs_assistant_gap(&consecutive_tools, 0));
}

#[test]
fn tool_action_formats_generic_args_and_omits_empty() {
    use crate::ui::format_pi_tool_action;

    let (action, arg) = format_pi_tool_action(
        "manage_task",
        &serde_json::json!({"Action": "status", "TaskId": "task-123"}),
        None,
    );
    assert_eq!(action, "ManageTask");
    assert_eq!(arg, "status task-123");

    let (action_list, arg_list) =
        format_pi_tool_action("manage_task", &serde_json::json!({"Action": "list"}), None);
    assert_eq!(action_list, "ManageTask");
    assert_eq!(arg_list, "list");

    let (action_bg, arg_bg) = format_pi_tool_action(
        "background_task",
        &serde_json::json!({"TaskId": "task-456"}),
        None,
    );
    assert_eq!(action_bg, "Task");
    assert_eq!(arg_bg, "task-456");

    let (action2, arg2) = format_pi_tool_action("get_date", &serde_json::json!({}), None);
    assert_eq!(action2, "GetDate");
    assert_eq!(arg2, "");
}

#[test]
fn tool_calls_are_hover_and_click_targets_one_by_one_and_prose_is_not() {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord};

    let mut state = RenderState::new();
    state
        .history
        .push(ChatMessage::new("user", "check the tree"));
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
                arguments: r#"{"command":"git log --oneline"}"#.to_owned(),
            },
        ]));
    for (id, output) in [("call-1", "some output"), ("call-2", "abc123 first")] {
        state.history.push(
            ChatMessage::new("tool", format!("run_command: exit code: 0\n{output}"))
                .answering(Some(id.to_owned()))
                .with_tool_result(ToolResultRecord {
                    tool_name: "run_command".to_owned(),
                    success: true,
                    ..Default::default()
                }),
        );
    }
    state
        .history
        .push(ChatMessage::new("assistant", "The tree is clean."));
    let mut transcript = TranscriptState::default();
    let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();
    let row_text = |row: u16| {
        (0..80)
            .map(|column| terminal.backend().buffer()[(column, row)].symbol())
            .collect::<String>()
    };
    let row_of = |needle: &str| {
        (0..24)
            .find(|&row| row_text(row).contains(needle))
            .unwrap_or_else(|| panic!("{needle:?} is not painted"))
    };

    // Each call is its own target; the heading they share belongs to
    // neither.
    let heading = row_of("• Ran");
    let call = row_of("Bash git status --short");
    let second = row_of("Bash git log --oneline");
    assert_eq!(transcript.tool_block_at(4, call), Some((2, 3)));
    assert_eq!(transcript.tool_block_at(4, second), Some((3, 4)));
    assert_eq!(transcript.tool_block_at(4, heading), None);
    assert_eq!(
        transcript.tool_block_at(4, row_of("The tree is clean.")),
        None
    );
    assert_eq!(transcript.tool_block_at(4, row_of("check the tree")), None);
    // The spacer under the block belongs to it but is not a target.
    assert_eq!(transcript.tool_block_at(4, second + 1), None);

    // Hover changes only when the pointer reaches or leaves a call.
    assert!(transcript.hover_at(4, call));
    assert!(!transcript.hover_at(9, call));
    assert!(transcript.hover_at(4, second));
    assert!(transcript.hover_at(4, heading));
    assert!(transcript.hover_at(4, row_of("The tree is clean.")));

    // A right-click copies the call and what it returned.
    assert_eq!(
        crate::ui::tool_call_copy_text(&render_snapshot(&state), 3).as_deref(),
        Some("git log --oneline\n\nrun_command: exit code: 0\nabc123 first")
    );
}

#[test]
fn committed_mixed_batch_marks_success_failure_cancel_and_background() {
    use rustcode::controller::{ToolResultRecord, Verbosity};
    let mut state = RenderState::new();
    state.verbosity = Verbosity::High;
    for (name, success, error, pending) in [
        ("get_time", true, None, false),
        ("mcp__mail__search", false, Some("Execution"), false),
        ("spawn_agent", false, Some("Cancelled"), false),
        ("run_command", true, None, true),
    ] {
        state.history.push(
            ChatMessage::new("tool", format!("{name}: result")).with_tool_result(
                ToolResultRecord {
                    tool_name: name.into(),
                    success,
                    error_kind: error.map(str::to_owned),
                    pending,
                    ..Default::default()
                },
            ),
        );
    }
    for width in [24, 80] {
        let lines =
            crate::ui::render_committed_tool_result_group(&state, &[0, 1, 2, 3], width, false);
        let text = lines
            .iter()
            .map(Line::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        // Markers must be anchored to child rows, not matched anywhere in the
        // text: each child is indented under the heading and leads with its
        // marker; a wrapped row continues four columns in.
        let children = text
            .lines()
            .filter(|line| line.starts_with("  ") && !line.starts_with("    "))
            .collect::<Vec<_>>();
        assert_eq!(children.len(), 4, "{text}");
        for child in children {
            assert!(
                ["✓", "✗", "○"].iter().any(|marker| child.contains(marker)),
                "child row needs its state marker: {child:?} in {text}"
            );
        }
        assert!(text.contains("cancelled"), "{text}");
        assert!(text.contains("· background"), "{text}");
        assert!(!text.contains('├') && !text.contains('└'), "{text}");
        assert!(
            lines.iter().all(|line| line.width() <= usize::from(width)),
            "{text}"
        );
    }
}

#[test]
fn low_verbosity_command_batch_keeps_one_group_and_per_call_outcomes() {
    use rustcode::controller::{ToolResultRecord, Verbosity};
    let mut state = RenderState::new();
    state.verbosity = Verbosity::Low;
    state.history.push(ChatMessage::new("assistant", "").with_tool_calls((0..2).map(|code| rustcode::controller::ToolCallRef {
        id: format!("command-{code}"), name: "run_command".into(),
        arguments: serde_json::json!({"command": format!("cargo test --package package-{code}")}).to_string(),
    }).collect()));
    for (success, code) in [(true, 0), (false, 1)] {
        state.history.push(
            ChatMessage::new("tool", format!("run_command: exit code: {code}"))
                .answering(Some(format!("command-{code}")))
                .with_tool_result(ToolResultRecord {
                    tool_name: "run_command".into(),
                    command: Some(format!("cargo test --package package-{code}")),
                    success,
                    exit_code: Some(code),
                    ..Default::default()
                }),
        );
    }
    let folded = crate::ui::render_committed_tool_result_group(&state, &[1, 2], 80, false);
    assert!(
        folded[1].to_string().contains("▸ 2 tool calls · 1 failed"),
        "{folded:?}"
    );
    state.expanded_tool_runs.insert(1);
    let lines = crate::ui::render_committed_tool_result_group(&state, &[1, 2], 80, false);
    let text = lines
        .iter()
        .map(Line::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    assert_eq!(
        text.lines()
            .filter(|line| line.starts_with("• Ran"))
            .count(),
        1,
        "{text}"
    );
    assert!(
        text.contains("  ✓ Bash cargo test --package package-0"),
        "{text}"
    );
    assert!(
        text.contains("  ✗ Bash cargo test --package package-1 · exit 1"),
        "{text}"
    );
}

#[test]
fn committed_mcp_row_names_the_kind_of_call() {
    use rustcode::controller::ToolResultRecord;
    // #1770: `• Ran` over a bare `  ✓ teams.list_chats` read as a broken row.
    let mut state = RenderState::new();
    state.history.push(
        ChatMessage::new("tool", "mcp__teams__list_chats: []").with_tool_result(ToolResultRecord {
            tool_name: "mcp__teams__list_chats".into(),
            success: true,
            ..Default::default()
        }),
    );
    let text = crate::ui::render_committed_tool_result_group(&state, &[0], 80, false)
        .iter()
        .map(Line::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    assert!(text.contains("  ✓ Mcp teams.list_chats"), "{text}");
}

#[test]
fn tool_rounds_chain_under_one_heading() {
    use rustcode::controller::{ToolCallRef, ToolResultRecord};
    // One-tool-per-round orchestration: each round is an empty assistant call
    // plus its result. Nothing visible sits between the rounds, so they share
    // one heading and the last child closes the tree.
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.history.push(ChatMessage::new("user", "look around"));
    for (round, path) in ["src/a.rs", "src/b.rs", "src/c.rs"].into_iter().enumerate() {
        let id = format!("call-{round}");
        state.history.push(
            ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
                id: id.clone(),
                name: "view_file".into(),
                arguments: serde_json::json!({ "path": path }).to_string(),
            }]),
        );
        state.history.push(
            ChatMessage::new("tool", format!("view_file: [File: {path}]\nfn main() {{}}"))
                .answering(Some(id))
                .with_tool_result(ToolResultRecord {
                    tool_name: "view_file".into(),
                    success: true,
                    ..Default::default()
                }),
        );
    }
    let rendered = render_state_to_text(&mut state, 100, 30);
    let tree = rendered
        .lines()
        .map(str::trim_end)
        .filter(|line| line.starts_with('•') || line.starts_with("  ✓"))
        .collect::<Vec<_>>();
    assert_eq!(
        tree,
        [
            "• Ran",
            "  ✓ Read src/a.rs",
            "  ✓ Read src/b.rs",
            "  ✓ Read src/c.rs"
        ],
        "{rendered}"
    );
}

#[test]
fn visible_text_or_thought_between_tool_rounds_starts_a_new_group() {
    use rustcode::controller::{ToolCallRef, ToolResultRecord};
    // Chaining only crosses steps that show nothing. Prose or a thought is a
    // boundary: it renders as text and the next round opens its own block.
    // Mixed tool kinds chain under the one heading.
    let _theme_guard = lock_theme_test();
    let round =
        |state: &mut RenderState, id: &str, text: &str, tool: &str, args: serde_json::Value| {
            state
                .history
                .push(
                    ChatMessage::new("assistant", text).with_tool_calls(vec![ToolCallRef {
                        id: id.to_owned(),
                        name: tool.to_owned(),
                        arguments: args.to_string(),
                    }]),
                );
            state.history.push(
                ChatMessage::new("tool", format!("{tool}: ok"))
                    .answering(Some(id.to_owned()))
                    .with_tool_result(ToolResultRecord {
                        tool_name: tool.to_owned(),
                        success: true,
                        exit_code: (tool == "run_command").then_some(0),
                        command: (tool == "run_command").then(|| "cargo check".to_owned()),
                        ..Default::default()
                    }),
            );
        };
    let headings = |state: &mut RenderState| {
        render_state_to_text(state, 100, 40)
            .lines()
            .map(str::trim_end)
            .filter(|line| {
                ["• Ran", "  ✓ "]
                    .iter()
                    .any(|prefix| line.starts_with(prefix))
            })
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };

    let two_rounds = |between: &str| {
        let mut state = RenderState::new();
        state.history.push(ChatMessage::new("user", "look around"));
        round(
            &mut state,
            "a",
            "",
            "view_file",
            serde_json::json!({"path": "src/a.rs"}),
        );
        round(
            &mut state,
            "b",
            between,
            "view_file",
            serde_json::json!({"path": "src/b.rs"}),
        );
        state
    };
    for boundary in [
        "Now the second file.",
        "<think>Check the other file.</think>",
    ] {
        let mut state = two_rounds(boundary);
        assert_eq!(
            headings(&mut state),
            ["• Ran", "  ✓ Read src/a.rs", "• Ran", "  ✓ Read src/b.rs"],
            "{boundary}"
        );
    }
    // The narration is text between the blocks, not a row of either.
    let rendered = render_state_to_text(&mut two_rounds("Now the second file."), 100, 40);
    assert!(rendered.contains("• Now the second file."), "{rendered}");
    assert!(!rendered.contains("  Now the second file."), "{rendered}");

    let mut state = RenderState::new();
    state.history.push(ChatMessage::new("user", "look around"));
    round(
        &mut state,
        "a",
        "",
        "view_file",
        serde_json::json!({"path": "src/a.rs"}),
    );
    round(
        &mut state,
        "b",
        "",
        "run_command",
        serde_json::json!({"command": "cargo check"}),
    );
    let mixed = headings(&mut state);
    assert_eq!(mixed.len(), 3, "{mixed:?}");
    assert_eq!(mixed[0], "• Ran");
    assert!(mixed[1].starts_with("  ✓ Read src/a.rs"), "{mixed:?}");
    assert!(mixed[2].starts_with("  ✓ Bash cargo check"), "{mixed:?}");
}
