use super::*;

#[test]
fn spawn_agent_row_names_the_child_its_task_model_and_status() {
    use rustcode::controller::{ChatMessage, ToolCallRef, ToolResultRecord};

    let args = serde_json::json!({
        "task": "Check the latest PRs\nand report which ones touch the sandbox",
        "agent_type": "explorer",
        "model": "local-small",
    });
    // While the call runs there is no child yet: the row is the request.
    assert_eq!(
        crate::ui::format_pi_tool_action("spawn_agent", &args, None),
        (
            "SpawnAgent".to_owned(),
            "explorer · Check the latest PRs · local-small".to_owned()
        )
    );
    assert_eq!(
        crate::ui::spawn_agent_target(&serde_json::json!({}), None),
        "agent task"
    );

    let mut state = RenderState::new();
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "spawn_agent".to_owned(),
            arguments: serde_json::json!({"task": "Check the latest PRs"}).to_string(),
        }]),
    );
    state.history.push(
        ChatMessage::new(
            "tool",
            r#"spawn_agent: {"agent_id":3,"agent_type":"default","model":"gpt-main","nickname":"agent-3","status":"queued"}"#,
        )
        .answering(Some("call-1".to_owned()))
        .with_tool_result(ToolResultRecord {
            tool_name: "spawn_agent".to_owned(),
            success: true,
            ..Default::default()
        }),
    );
    let entry = crate::ui::tool_transcript_entry(&render_snapshot(&state), 1, 80, false)
        .expect("a spawn has a transcript row");
    assert_eq!(entry.action, "SpawnAgent");
    // The model comes from the receipt: the call named none.
    assert_eq!(
        entry.target,
        "agent-3 · Check the latest PRs · gpt-main · queued"
    );
    assert!(entry.success);

    // A spawn that failed keeps the request and its failed state.
    state.history[1] = ChatMessage::new("tool", "spawn_agent: error: unknown model 'x'")
        .answering(Some("call-1".to_owned()))
        .with_tool_result(ToolResultRecord {
            tool_name: "spawn_agent".to_owned(),
            success: false,
            ..Default::default()
        });
    let entry = crate::ui::tool_transcript_entry(&render_snapshot(&state), 1, 80, false).unwrap();
    assert_eq!(entry.target, "Check the latest PRs");
    assert_eq!((entry.success, entry.status.as_str()), (false, "failed"));
}

fn spawned_agent(
    id: u32,
    status: rustcode::controller::SubAgentStatus,
    elapsed_ms: u64,
) -> rustcode::controller::SubAgentView {
    rustcode::controller::SubAgentView {
        id,
        name: format!("agent-{id}"),
        task: "Check the latest PRs".to_owned(),
        history: std::sync::Arc::new(Vec::new()),
        status,
        active_turn: false,
        parent_id: None,
        model: None,
        elapsed_ms,
    }
}

#[test]
fn spawn_agent_rows_follow_their_agent_live_and_never_fold() {
    use rustcode::controller::{
        ChatMessage, SubAgentStatus, ToolCallRef, ToolResultRecord, Verbosity,
    };

    let mut state = RenderState::new();
    state.verbosity = Verbosity::Low;
    state.history.push(ChatMessage::new("user", "look into it"));
    state.history.push(ChatMessage::new("assistant", "").with_tool_calls(
        ["call-1", "call-2"]
            .into_iter()
            .map(|id| ToolCallRef {
                id: id.to_owned(),
                name: "spawn_agent".to_owned(),
                arguments: serde_json::json!({"task": "Check the latest PRs", "agent_type": "explorer"})
                    .to_string(),
            })
            .collect(),
    ));
    // The receipt as the engine records it, with a harness note after it,
    // and the plain line older sessions kept.
    for (id, content) in [
        (
            "call-1",
            "spawn_agent: {\"agent_id\":1,\"nickname\":\"agent-1\",\"status\":\"queued\"}\n\n__BUILD_UNVERIFIED__: note",
        ),
        (
            "call-2",
            "spawn_agent: subagent 2 started; use wait_agent to receive its terminal result",
        ),
    ] {
        state.history.push(
            ChatMessage::new("tool", content)
                .answering(Some(id.to_owned()))
                .with_tool_result(ToolResultRecord {
                    tool_name: "spawn_agent".to_owned(),
                    success: true,
                    ..Default::default()
                }),
        );
    }
    state.subagents = vec![
        spawned_agent(1, SubAgentStatus::Running, 3_000),
        spawned_agent(2, SubAgentStatus::Completed, 42_000),
    ];
    let mut transcript = crate::ui::history_cell::TranscriptState::default();
    let rows = |transcript: &mut crate::ui::history_cell::TranscriptState, state: &RenderState| {
        transcript
            .committed_tool_group(&render_snapshot(state), 2, 4, 100)
            .iter()
            .map(|line| {
                line.spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n")
    };
    let text = rows(&mut transcript, &state);
    // At low verbosity the agents stay rows of their own, never `2 tool calls`.
    assert!(!text.contains("tool calls"), "{text}");
    assert!(text.contains("agent-1 · ● running · explorer"), "{text}");
    assert!(text.contains("agent-2 · ✓ done 42s · explorer"), "{text}");

    // The row follows its agent: once it ends, the same transcript redraws it.
    state.subagents[0] = spawned_agent(1, SubAgentStatus::Failed, 65_000);
    let text = rows(&mut transcript, &state);
    assert!(text.contains("agent-1 · ✗ failed 1m 05s"), "{text}");

    // A running agent's clock is not part of the row, so it is not redrawn
    // every second.
    state.subagents[0] = spawned_agent(1, SubAgentStatus::Running, 3_000);
    let first = transcript.committed_tool_group(&render_snapshot(&state), 2, 4, 100);
    state.subagents[0].elapsed_ms = 9_000;
    let again = transcript.committed_tool_group(&render_snapshot(&state), 2, 4, 100);
    assert!(std::sync::Arc::ptr_eq(&first, &again));
}

#[test]
fn footer_says_agents_are_working_only_while_they_are() {
    use rustcode::controller::SubAgentStatus;

    let mut state = RenderState::new();
    state.model_name = "gemini-3.6-flash".to_owned();
    state.cwd_and_branch = "~/code/project:main".to_owned();
    state.subagents = vec![
        spawned_agent(1, SubAgentStatus::Running, 0),
        spawned_agent(2, SubAgentStatus::Queued, 0),
        spawned_agent(3, SubAgentStatus::Completed, 0),
    ];
    let snapshot = render_snapshot(&state);
    let (metadata, posture) = crate::ui::footer_metadata(&snapshot, usize::MAX);
    assert!(
        metadata.starts_with("  ● 2 agents · Build · ask"),
        "{metadata}"
    );
    // The posture's click target is counted in columns, the mark among them.
    assert_eq!(
        metadata.chars().skip(posture).take(5).collect::<String>(),
        "Build"
    );

    state.subagents[0].status = SubAgentStatus::Completed;
    state.subagents[1].status = SubAgentStatus::Cancelled;
    let snapshot = render_snapshot(&state);
    assert_eq!(
        crate::ui::composer_render::agents_working_label(&snapshot),
        None
    );
    assert!(
        crate::ui::footer_metadata(&snapshot, usize::MAX)
            .0
            .starts_with("  Build")
    );
}

#[test]
fn agent_activity_notice_is_clipped_to_one_display_line() {
    let mut lines = Vec::new();
    crate::ui::render_status_panel(
        "agent-1 → grep /Users/lagos/code/rustcode/日本語/very_long_module_name.rs\nmore arguments",
        32,
        false,
        &mut lines,
    );

    assert_eq!(lines.len(), 1);
    assert!(lines[0].width() <= 32);
    let text = lines[0]
        .spans
        .iter()
        .map(|span| span.content.as_ref())
        .collect::<String>();
    assert!(text.starts_with("  Agent 1 · Search "), "{text:?}");
    assert!(text.ends_with('…'), "{text:?}");
}

#[test]
fn agent_spawn_notice_omits_harness_configuration() {
    let mut lines = Vec::new();
    crate::ui::render_status_panel(
        "agent-1 spawned: Check the latest\nPRs (write_access=false, workspace_mode=shared, verify=none)",
        100,
        false,
        &mut lines,
    );

    let text = lines[0]
        .spans
        .iter()
        .map(|span| span.content.as_ref())
        .collect::<String>();
    assert!(text.contains("Agent 1 spawned · Check the latest PRs"));
    assert!(!text.contains("write_access"));
    assert!(!text.contains("workspace_mode"));
}

/// A render-visible subagent row for picker / context-modal fixtures.
///
/// Tests seed the view directly: `SubagentController` mutates a live session,
/// which the render layer cannot name.
fn subagent_row(
    name: &str,
    task: &str,
    history: Vec<ChatMessage>,
    status: rustcode::controller::SubAgentStatus,
    active_turn: bool,
) -> rustcode::controller::SubAgentView {
    rustcode::controller::SubAgentView {
        id: 1,
        name: name.to_owned(),
        task: task.to_owned(),
        history: std::sync::Arc::new(history),
        status,
        active_turn,
        parent_id: None,
        model: None,
        elapsed_ms: 0,
    }
}

#[test]
fn subagent_picker_renders_context_status_and_navigation_hint() {
    let mut state = RenderState::new();
    state.subagents.push(subagent_row(
        "agent-1",
        "inspect the parser",
        Vec::new(),
        rustcode::controller::SubAgentStatus::Running,
        true,
    ));
    state.show_subagent_picker = true;

    let rendered = render_state_to_text(&mut state, 100, 30);

    assert!(rendered.contains("Agent contexts"));
    assert!(rendered.contains("agent-1"));
    assert!(rendered.contains("inspect the parser"));
    assert!(rendered.contains("main"));
}

#[test]
fn selected_subagent_renders_its_transcript_without_replacing_parent_history() {
    let mut state = RenderState::new();
    state.history.push(rustcode::controller::ChatMessage::new(
        "user",
        "parent task",
    ));
    let child = subagent_row(
        "agent-1",
        "child task",
        vec![rustcode::controller::ChatMessage::new(
            "assistant",
            "child result",
        )],
        rustcode::controller::SubAgentStatus::Running,
        true,
    );
    state.subagents.push(child.clone());
    state.selected_subagent = Some(child);
    state.selected_subagent_id = Some(1);

    let rendered = render_state_to_text(&mut state, 100, 30);

    assert!(rendered.contains("agent-1"));
    assert!(rendered.contains("child result"));
    assert_eq!(state.history[0].content, "parent task");
}

#[test]
fn selected_subagent_transcript_scrolls_back_to_its_first_message() {
    let mut state = RenderState::new();
    let history = (0..40)
        .map(|index| ChatMessage::new("assistant", format!("child step {index}")))
        .collect();
    let child = subagent_row(
        "agent-1",
        "child task",
        history,
        rustcode::controller::SubAgentStatus::Completed,
        false,
    );
    state.subagents.push(child.clone());
    state.selected_subagent = Some(child);
    state.selected_subagent_id = Some(1);
    let snapshot = crate::ui::render_snapshot::render_snapshot(&state);
    let mut transcript = TranscriptState::default();
    let text = |lines: Vec<Line<'static>>| {
        lines
            .iter()
            .map(|line| line.to_string())
            .collect::<Vec<_>>()
            .join("\n")
    };

    let tail = text(crate::ui::render_visible_conversation_with_transcript(
        &snapshot,
        80,
        10,
        &mut transcript,
    ));
    assert!(tail.contains("child step 39"));
    assert!(!tail.contains("child step 0\n"));

    transcript.scroll_up(4);
    let scrolled = text(crate::ui::render_visible_conversation_with_transcript(
        &snapshot,
        80,
        10,
        &mut transcript,
    ));
    assert_eq!(transcript.scroll_rows(), 4);
    assert_ne!(scrolled, tail, "scrolling must move the agent transcript");
    assert!(!scrolled.trim().is_empty());

    transcript.scroll_up(10_000);
    let top = text(crate::ui::render_visible_conversation_with_transcript(
        &snapshot,
        80,
        10,
        &mut transcript,
    ));
    assert!(
        top.contains("• Completed agent-1"),
        "the top shows the context header"
    );
    assert!(top.contains("child step 0"));
    assert!(!top.contains("child step 39"));
}

#[test]
fn selected_restored_child_correlates_legacy_tool_results_with_its_history() {
    let mut state = RenderState::new();
    for index in 0..9 {
        state
            .history
            .push(ChatMessage::new("user", format!("parent user {index}")));
        state.history.push(ChatMessage::new(
            "assistant",
            format!("parent answer {index}"),
        ));
    }
    state
        .history
        .push(ChatMessage::new("assistant", "").with_tool_calls(vec![
            rustcode::controller::ToolCallRef {
                id: "parent-call".to_owned(),
                name: "run_command".to_owned(),
                arguments: r#"{"command":"printf parent-only"}"#.to_owned(),
            },
        ]));
    state.history.push(
        ChatMessage::new("tool", "run_command: parent result").with_tool_result(
            rustcode::controller::ToolResultRecord {
                tool_name: "run_command".to_owned(),
                success: true,
                ..Default::default()
            },
        ),
    );
    assert_eq!(state.history.len(), 20);

    let mut child_history = (0..8)
        .flat_map(|index| {
            [
                ChatMessage::new("user", format!("child user {index}")),
                ChatMessage::new("assistant", format!("child answer {index}")),
            ]
        })
        .collect::<Vec<_>>();
    child_history.push(ChatMessage::new("assistant", "").with_tool_calls(vec![
        rustcode::controller::ToolCallRef {
            id: "child-call".to_owned(),
            name: "run_command".to_owned(),
            arguments: r#"{"command":"printf child-only"}"#.to_owned(),
        },
    ]));
    // Older persisted messages can keep the result record without a call id;
    // the renderer then correlates from the selected history's candidates.
    child_history.push(
        ChatMessage::new("tool", "run_command: child result").with_tool_result(
            rustcode::controller::ToolResultRecord {
                tool_name: "run_command".to_owned(),
                success: true,
                ..Default::default()
            },
        ),
    );
    assert_eq!(child_history.len(), 18);

    let child = subagent_row(
        "agent-1",
        "inspect PRs",
        child_history,
        rustcode::controller::SubAgentStatus::Completed,
        false,
    );
    state.subagents.push(child.clone());
    state.selected_subagent = Some(child);
    state.selected_subagent_id = Some(1);

    let rendered = render_state_to_text(&mut state, 120, 30);

    assert!(rendered.contains("child-only"), "{rendered}");
    assert!(!rendered.contains("parent-only"), "{rendered}");
    assert_eq!(state.history.len(), 20);
}

#[test]
fn active_subagent_context_is_named_in_the_composer_footer() {
    let mut state = RenderState::new();
    let child = subagent_row(
        "agent-1",
        "child task",
        Vec::new(),
        rustcode::controller::SubAgentStatus::Running,
        true,
    );
    state.subagents.push(child.clone());
    state.selected_subagent = Some(child);
    state.selected_subagent_id = Some(1);

    state.cwd_and_branch = "~/code/project:main".to_owned();
    let rendered = render_state_to_text(&mut state, 100, 30);

    // The subagent leads the footer, ahead of how many agents work, the
    // posture and the model.
    assert!(
        rendered.contains(&format!(
            "  agent-1 · ● 1 agent · Build · ask · {} · main · ~/code/project",
            state.model_name
        )),
        "{rendered}"
    );
}

#[test]
fn agent_picker_displays_nested_parent_status_model_and_elapsed_time() {
    let mut state = RenderState::new();
    let mut parent = subagent_row(
        "parent",
        "inspect",
        Vec::new(),
        rustcode::controller::SubAgentStatus::Running,
        true,
    );
    parent.id = 1;
    let mut child = subagent_row(
        "nested",
        "child task",
        Vec::new(),
        rustcode::controller::SubAgentStatus::Queued,
        true,
    );
    child.id = 2;
    child.parent_id = Some(1);
    child.model = Some("local-small".into());
    child.elapsed_ms = 62_000;
    state.subagents = vec![parent, child];
    state.show_subagent_picker = true;
    let rendered = render_state_to_text(&mut state, 120, 30);
    assert!(rendered.contains("● parent"));
    assert!(rendered.contains("  ○ nested"));
    assert!(rendered.contains("queued · local-small · 01:02"));
}
