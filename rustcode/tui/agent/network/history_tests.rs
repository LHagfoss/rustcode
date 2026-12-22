use super::*;
use crate::config::ToolProtocol;

#[test]
fn calls_with_ids_replay_as_structured_messages() {
    let history = vec![
        ChatMessage::new("user", "find the config"),
        ChatMessage::new("assistant", "```tool\n{\"name\": \"grep\"}\n```").with_tool_calls(vec![
            crate::app::ToolCallRef {
                id: "call_abc".to_string(),
                name: "grep".to_string(),
                arguments: "{\"pattern\":\"config\"}".to_string(),
            },
        ]),
        ChatMessage::new("tool", "grep: src/config.rs:1").answering(Some("call_abc".to_string())),
    ];

    let msgs = to_messages(&history, "sys");

    assert_eq!(msgs[1]["role"], "user");
    assert_eq!(msgs[2]["role"], "assistant");
    assert!(
        msgs[2]["content"]
            .as_str()
            .unwrap()
            .contains("attempted `grep`")
    );
    assert_eq!(msgs[2]["tool_calls"][0]["id"], "call_abc");
    assert_eq!(msgs[2]["tool_calls"][0]["function"]["name"], "grep");
    assert_eq!(
        msgs[2]["tool_calls"][0]["function"]["arguments"],
        "{\"pattern\":\"config\"}"
    );
    assert_eq!(msgs[3]["role"], "tool");
    assert_eq!(msgs[3]["tool_call_id"], "call_abc");
    assert_eq!(msgs[3]["content"], "src/config.rs:1");
}

#[test]
fn the_models_own_words_survive_alongside_its_calls() {
    let history = vec![
            ChatMessage::new("user", "add the comment"),
            ChatMessage::new(
                "assistant",
                "The comment is already on line 1, so nothing needs adding.\n\n```tool\n{\"name\": \"view_file\"}\n```",
            )
            .with_tool_calls(vec![crate::app::ToolCallRef {
                id: "call_1".to_string(),
                name: "view_file".to_string(),
                arguments: "{}".to_string(),
            }]),
            ChatMessage::new("tool", "view_file: 1: // scratch").answering(Some("call_1".to_string())),
        ];

    let msgs = to_messages(&history, "sys");

    let content = msgs[2]["content"].as_str().expect("prose is kept");
    assert!(content.contains("already on line 1"), "got: {content}");
    assert!(!content.contains("```tool"), "got: {content}");
    assert_eq!(msgs[2]["tool_calls"][0]["id"], "call_1");
}

#[test]
fn think_only_tool_turns_get_safe_cross_round_continuity() {
    let history = vec![
        ChatMessage::new("user", "fix the parser"),
        ChatMessage::new(
            "assistant",
            "<think>I found the bug. After this read I must edit the parser and test it.</think>",
        )
        .with_tool_calls(vec![crate::app::ToolCallRef {
            id: "call_read".to_string(),
            name: "view_file".to_string(),
            arguments: r#"{"path":"src/parser.rs"}"#.to_string(),
        }]),
        ChatMessage::new("tool", "view_file: parser source")
            .answering(Some("call_read".to_string())),
    ];

    let msgs = to_messages(&history, "sys");
    let content = msgs[2]["content"].as_str().expect("continuity note");
    assert!(content.contains("attempted `view_file`"), "got: {content}");
    assert!(
        content.contains("continue the pending task"),
        "got: {content}"
    );
    assert!(!content.contains("I found the bug"), "got: {content}");
    assert_eq!(msgs[2]["tool_calls"][0]["id"], "call_read");
    assert_eq!(msgs[3]["tool_call_id"], "call_read");
}

#[test]
fn think_only_tool_continuity_is_bounded_on_utf8_boundaries() {
    let history = vec![
        ChatMessage::new("user", "continue"),
        ChatMessage::new("assistant", "<think>private plan</think>").with_tool_calls(vec![
            crate::app::ToolCallRef {
                id: "call_large".to_string(),
                name: format!("inspect_{}", "🦀".repeat(MAX_TOOL_CONTINUITY_CHARS)),
                arguments: "{}".to_string(),
            },
        ]),
        ChatMessage::new("tool", "inspect: done").answering(Some("call_large".to_string())),
    ];

    let msgs = to_messages(&history, "sys");
    let content = msgs[2]["content"].as_str().expect("continuity note");
    assert!(content.len() <= MAX_TOOL_CONTINUITY_CHARS);
    assert!(content.ends_with("continue from the tool result.]"));
    assert_eq!(msgs[2]["tool_calls"][0]["id"], "call_large");
}

#[test]
fn calls_the_turn_never_ran_are_answered_in_the_request() {
    let history = vec![
        ChatMessage::new("user", "go"),
        ChatMessage::new("assistant", "```tool\n{}\n```").with_tool_calls(vec![
            crate::app::ToolCallRef {
                id: "call_dead".to_string(),
                name: "run_command".to_string(),
                arguments: "{}".to_string(),
            },
        ]),
        ChatMessage::new("user", "what happened"),
    ];

    let msgs = to_messages(&history, "sys");

    assert_eq!(msgs[2]["tool_calls"][0]["id"], "call_dead");
    assert_eq!(msgs[3]["role"], "tool");
    assert_eq!(msgs[3]["tool_call_id"], "call_dead");
    assert!(msgs[3]["content"].as_str().unwrap().contains("did not run"));
    assert_eq!(msgs[4]["content"], "what happened");
}

#[test]
fn results_for_forgotten_calls_fall_back_to_text() {
    let history = vec![
        ChatMessage::new("user", "go"),
        ChatMessage::new("tool", "grep: found it").answering(Some("call_gone".to_string())),
    ];

    let msgs = to_messages(&history, "sys");

    assert_eq!(msgs[2]["role"], "user");
    assert!(msgs[2]["tool_call_id"].is_null());
    assert!(
        msgs[2]["content"]
            .as_str()
            .unwrap()
            .contains("<tool_result>")
    );
}

#[test]
fn history_without_ids_keeps_the_text_rendering() {
    let history = vec![
        ChatMessage::new("user", "hi"),
        ChatMessage::new(
            "assistant",
            "```tool\n{\"name\": \"grep\", \"arguments\": {}}\n```",
        ),
        ChatMessage::new("tool", "grep: no matches"),
    ];

    let msgs = to_messages(&history, "sys");

    assert_eq!(msgs.len(), history.len() + 1);
    assert_eq!(msgs[2]["role"], "assistant");
    assert!(msgs[2]["tool_calls"].is_null());
    assert_eq!(msgs[3]["role"], "user");
    assert!(
        msgs[3]["content"]
            .as_str()
            .unwrap()
            .contains("<tool_result>")
    );
}

#[test]
fn preserves_system_user_and_tool_message_contracts() {
    let history = vec![
        ChatMessage::new("user", "inspect this"),
        ChatMessage::new("assistant", "I will check."),
        ChatMessage::new("tool", "grep: found a match"),
    ];

    let messages = to_messages(&history, "system prompt");

    assert_eq!(messages[0]["role"], "system");
    assert_eq!(messages[1]["role"], "user");
    assert_eq!(messages[2]["role"], "assistant");
    assert_eq!(messages[3]["role"], "user");
    assert_eq!(
        messages[3]["content"],
        "<tool_result>\ngrep: found a match\n</tool_result>"
    );
}

#[test]
fn immutable_instructions_are_typed_once_and_runtime_notices_keep_order() {
    let history = vec![
        ChatMessage::new("user", "inspect"),
        ChatMessage::new("system", "[Loop warning: use existing evidence]"),
        ChatMessage::new(
            "tool",
            "run_command: verified\n[Output truncated: 4 bytes total]",
        ),
        ChatMessage::new(
            "system",
            format!(
                "{}\ncompleted earlier work",
                crate::network::compaction::SUMMARY_MARKER
            ),
        ),
    ];

    let messages = to_messages_with_instructions(
        &history,
        RequestInstructions::new("base", Some("developer")),
    );

    assert_eq!(
        messages[0],
        serde_json::json!({"role": "system", "content": "base"})
    );
    assert_eq!(
        messages[1],
        serde_json::json!({"role": "developer", "content": "developer"})
    );
    assert_eq!(
        messages.iter().filter(|m| m["content"] == "base").count(),
        1
    );
    assert_eq!(
        messages
            .iter()
            .filter(|m| m["content"] == "developer")
            .count(),
        1
    );
    assert_eq!(messages[2]["content"], "inspect");
    assert_eq!(messages[3]["role"], "user");
    assert!(
        messages[3]["content"]
            .as_str()
            .unwrap()
            .contains("Loop warning")
    );
    assert!(
        messages[4]["content"]
            .as_str()
            .unwrap()
            .contains("verified")
    );
    assert!(
        messages[4]["content"]
            .as_str()
            .unwrap()
            .contains("Output truncated")
    );
    assert_eq!(messages[5]["role"], "user");
    assert!(
        messages[5]["content"]
            .as_str()
            .unwrap()
            .contains("completed earlier work")
    );
}

#[test]
fn retry_and_resume_reconstruct_the_same_single_instruction_prefix() {
    let stored = vec![
        ChatMessage::new("system", "[Session History Summary]\nprior work"),
        ChatMessage::new("user", "continue"),
        ChatMessage::new("system", "[Recovery: answer from the evidence]"),
    ];
    let serialized = serde_json::to_string(&stored).unwrap();
    let resumed: Vec<ChatMessage> = serde_json::from_str(&serialized).unwrap();
    let instructions = RequestInstructions::new("base", Some("project rules"));

    let first = to_messages_with_instructions(&stored, instructions);
    let retry = to_messages_with_instructions(&stored, instructions);
    let resume = to_messages_with_instructions(&resumed, instructions);

    assert_eq!(first, retry);
    assert_eq!(first, resume);
    assert_eq!(first.iter().filter(|m| m["role"] == "system").count(), 1);
    assert_eq!(first.iter().filter(|m| m["role"] == "developer").count(), 1);
    assert_eq!(
        first
            .iter()
            .filter(|m| m["content"]
                .as_str()
                .is_some_and(|c| c.contains("Recovery:")))
            .count(),
        1
    );
}

#[test]
fn immutable_instruction_inputs_render_exactly_once() {
    let history = vec![
        ChatMessage::new("system", "[Loop warning: inspect a different range]"),
        ChatMessage::new("user", "continue"),
    ];
    let messages = to_messages_with_instructions(
        &history,
        RequestInstructions::new("BASE-RULE", Some("DEVELOPER-RULE")),
    );
    let rendered = serde_json::to_string(&messages).unwrap();

    assert_eq!(rendered.matches("BASE-RULE").count(), 1);
    assert_eq!(rendered.matches("DEVELOPER-RULE").count(), 1);
    assert_eq!(messages[0]["role"], "system");
    assert_eq!(messages[1]["role"], "developer");
    assert_eq!(messages[1]["content"], "DEVELOPER-RULE");
    assert_eq!(messages[2]["role"], "user");
    assert!(
        messages[2]["content"]
            .as_str()
            .unwrap()
            .contains("provenance=\"lifecycle\"")
    );
}

#[test]
fn request_projection_keeps_recent_evidence_and_drops_stale_mechanics() {
    let old_call = ChatMessage::new("assistant", "old tool call").with_tool_calls(vec![
        crate::app::ToolCallRef {
            id: "old-call".into(),
            name: "run_command".into(),
            arguments: "{\"command\":\"old\"}".into(),
        },
    ]);
    let old_result =
        ChatMessage::new("tool", "run_command: OLD RAW OUTPUT").answering(Some("old-call".into()));
    let previous_call = ChatMessage::new("assistant", "previous tool call").with_tool_calls(vec![
        crate::app::ToolCallRef {
            id: "previous-call".into(),
            name: "view_file".into(),
            arguments: "{\"path\":\"src/lib.rs\"}".into(),
        },
    ]);
    let previous_result = ChatMessage::new("tool", "view_file: PREVIOUS INSPECTION EVIDENCE")
        .answering(Some("previous-call".into()));
    let history = vec![
        ChatMessage::new("user", "old task"),
        old_call,
        old_result,
        ChatMessage::new("system", "[old recovery: use another step]"),
        ChatMessage::new("assistant", "old task finished"),
        ChatMessage::new("user", "previous task"),
        previous_call,
        previous_result,
        ChatMessage::new("system", "[previous recovery: retry]"),
        ChatMessage::new("assistant", "previous task inspected the file"),
        ChatMessage::new("user", "current task"),
        ChatMessage::new("system", "[current recovery: inspect the actual error]"),
    ];
    let stored = serde_json::to_string(&history).expect("serialize history");

    let messages = to_messages_for_request_with_scope(
        &history,
        RequestInstructions::new("base", Some("developer")),
        RequestHistoryScope::RecentTurns,
    );
    let rendered = serde_json::to_string(&messages).expect("render request");

    assert!(rendered.contains("old task finished"));
    assert!(!rendered.contains("OLD RAW OUTPUT"));
    assert!(!rendered.contains("old-call"));
    assert!(rendered.contains("PREVIOUS INSPECTION EVIDENCE"));
    assert!(rendered.contains("previous-call"));
    assert!(!rendered.contains("previous recovery"));
    assert!(rendered.contains("current recovery"));
    assert_eq!(serde_json::to_string(&history).unwrap(), stored);
}

#[test]
fn request_projection_keeps_older_tool_mechanics_when_budget_has_not_required_projection() {
    let old_call = ChatMessage::new("assistant", "older tool reasoning").with_tool_calls(vec![
        crate::app::ToolCallRef {
            id: "older-call".into(),
            name: "run_command".into(),
            arguments: r#"{"command":"npm run build"}"#.into(),
        },
    ]);
    let history = vec![
        ChatMessage::new("user", "first task"),
        old_call,
        ChatMessage::new("tool", "run_command: build output from earlier")
            .answering(Some("older-call".into())),
        ChatMessage::new("assistant", "first task done"),
        ChatMessage::new("user", "second task"),
        ChatMessage::new("assistant", "second task done"),
        ChatMessage::new("user", "third task"),
        ChatMessage::new("assistant", "third task done"),
        ChatMessage::new("user", "follow up task"),
        ChatMessage::new("assistant", "continuing with the old build result"),
    ];

    let rendered = serde_json::to_string(&to_messages_for_request(
        &history,
        RequestInstructions::new("base", None),
    ))
    .expect("render request");

    assert!(rendered.contains("older-call"));
    assert!(rendered.contains("build output from earlier"));
}

#[test]
fn full_request_history_keeps_older_duplicate_tool_results_before_budget_pressure() {
    let (older_call, older_result) =
        structured_read("old-read", "view_file: [File: src/lib.rs]\n1: same body");
    let (newer_call, newer_result) =
        structured_read("new-read", "view_file: [File: src/lib.rs]\n1: same body");
    let mut history = vec![
        ChatMessage::new("user", "inspect this file"),
        older_call,
        older_result,
    ];
    for index in 0..12 {
        history.push(ChatMessage::new("assistant", format!("progress {index}")));
    }
    history.push(newer_call);
    history.push(newer_result);
    history.push(ChatMessage::new("user", "keep both observations"));

    let rendered = serde_json::to_string(&to_messages_for_request(
        &history,
        RequestInstructions::new("base", None),
    ))
    .expect("render full history");

    assert!(rendered.contains("old-read"));
    assert!(rendered.contains("new-read"));
    assert_eq!(rendered.matches("1: same body").count(), 2);
}

#[test]
fn request_projection_does_not_use_an_out_of_scope_result_to_answer_a_call() {
    let call_id = "reused-view-call";
    let current_call =
        ChatMessage::new("assistant", "read the current file").with_tool_calls(vec![
            crate::app::ToolCallRef {
                id: call_id.to_string(),
                name: "view_file".to_string(),
                arguments: r#"{"path":"src/current.rs"}"#.to_string(),
            },
        ]);
    let history = vec![
        ChatMessage::new("user", "old task"),
        ChatMessage::new("tool", "view_file: old result").answering(Some(call_id.into())),
        ChatMessage::new("assistant", "old task complete"),
        ChatMessage::new("user", "previous task"),
        ChatMessage::new("assistant", "previous task complete"),
        ChatMessage::new("user", "current task"),
        current_call,
    ];

    let messages = to_messages_for_request_with_scope(
        &history,
        RequestInstructions::new("base", None),
        RequestHistoryScope::RecentTurns,
    );
    let assistant_index = messages
        .iter()
        .position(|message| message.get("tool_calls").is_some())
        .expect("current structured call is retained");
    let result = messages
        .get(assistant_index + 1)
        .expect("retained call has a following result");

    assert_eq!(result["role"], "tool");
    assert_eq!(result["tool_call_id"], call_id);
    assert!(
        result["content"]
            .as_str()
            .is_some_and(|content| content.contains("did not run"))
    );
    assert!(!messages.iter().any(|message| {
        message["content"]
            .as_str()
            .is_some_and(|content| content.contains("old result"))
    }));
}

#[test]
fn request_projection_bounds_a_growing_tool_loop_without_losing_dialogue() {
    let mut history = Vec::new();
    for turn in 0..8 {
        history.push(ChatMessage::new("user", format!("task turn {turn}")));
        if turn == 0 {
            history.push(ChatMessage::new(
                "system",
                "[Evidence-based recovery: stale instruction from turn zero]",
            ));
        }
        history.push(
            ChatMessage::new(
                "assistant",
                format!("planning turn {turn}\n```tool\n{{}}\n```"),
            )
            .with_tool_calls(vec![crate::app::ToolCallRef {
                id: format!("loop-call-{turn}"),
                name: "view_file".to_string(),
                arguments: format!(r###"{{"path":"src/loop_{turn}.rs"}}"###),
            }]),
        );
        history.push(
            ChatMessage::new(
                "tool",
                format!(
                    "view_file: repeated raw loop output {turn} {}",
                    "x".repeat(512)
                ),
            )
            .answering(Some(format!("loop-call-{turn}"))),
        );
        history.push(ChatMessage::new(
            "assistant",
            format!("turn {turn} is understood"),
        ));
    }
    history.push(ChatMessage::new("user", "continue the current task"));
    history.push(ChatMessage::new(
        "system",
        "[Evidence-based recovery: take one different action]",
    ));

    let rendered = serde_json::to_string(&to_messages_for_request_with_scope(
        &history,
        RequestInstructions::new("base", None),
        RequestHistoryScope::RecentTurns,
    ))
    .expect("render request");

    assert!(rendered.contains("task turn 0"));
    assert!(rendered.contains("turn 7 is understood"));
    assert!(rendered.contains("continue the current task"));
    assert!(rendered.contains("repeated raw loop output 7"));
    assert!(!rendered.contains("repeated raw loop output 0"));
    assert!(!rendered.contains("loop-call-0"));
    assert!(rendered.contains("Evidence-based recovery: take one different action"));
    assert!(!rendered.contains("stale instruction from turn zero"));
    assert!(rendered.len() < 10_000);
}

#[test]
fn compaction_and_truncation_guidance_are_bounded_runtime_context() {
    let history = vec![
        ChatMessage::new(
            "system",
            format!(
                "{}\n{}",
                crate::network::compaction::SUMMARY_MARKER,
                "x".repeat(MAX_CONTEXT_FRAGMENT_CHARS + 100)
            ),
        ),
        ChatMessage::new("system", "[tool_result_incomplete: request the next range]"),
        ChatMessage::new("tool", "view_file: successful source evidence"),
    ];
    let messages = to_messages_with_instructions(
        &history,
        RequestInstructions::new("base", Some("developer")),
    );
    let rendered = serde_json::to_string(&messages).unwrap();

    assert!(rendered.contains("provenance=\\\"compaction\\\""));
    assert!(rendered.contains("runtime notice truncated"));
    assert!(rendered.contains("tool_result_incomplete"));
    assert!(rendered.contains("successful source evidence"));
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["role"] == "system")
            .count(),
        1
    );
}

#[test]
fn reconstructed_requests_do_not_accumulate_instruction_history() {
    let history = vec![
        ChatMessage::new("system", "[Session resumed]"),
        ChatMessage::new("user", "finish the review"),
    ];
    let instructions = RequestInstructions::new("base", Some("developer"));

    let retry = to_messages_with_instructions(&history, instructions);
    let after_resume = to_messages_with_instructions(&history, instructions);

    assert_eq!(retry, after_resume);
    assert_eq!(
        retry
            .iter()
            .filter(|message| message["role"] == "system")
            .count(),
        1
    );
    assert_eq!(
        retry
            .iter()
            .filter(|message| message["content"]
                .as_str()
                .is_some_and(|content| content.contains("Session resumed")))
            .count(),
        1
    );
}

#[test]
fn normalizes_tool_calls_and_results_into_typed_entries() {
    let history = vec![
        ChatMessage::new("user", "inspect this"),
        ChatMessage::new(
            "assistant",
            "```tool\n{\"name\":\"grep\",\"arguments\":{\"pattern\":\"TODO\"}}\n```",
        ),
        ChatMessage::new("tool", "grep: found a match"),
    ];
    let entries: Vec<_> = normalize_history(&history).collect();
    assert!(matches!(entries[1], HistoryEntry::ToolCall(_)));
    assert!(matches!(
        entries[2],
        HistoryEntry::ToolResult { metadata: None, .. }
    ));
    let messages = to_messages_for_request_with_scope(
        &history,
        RequestInstructions::new("system", None),
        RequestHistoryScope::RecentTurns,
    );
    assert_eq!(messages[3]["role"], "user");
    assert!(messages[3]["content"].as_str().unwrap().contains("grep:"));
}

#[test]
fn native_tool_calls_never_resurrect_as_text_fences() {
    let batch = ChatMessage::new("assistant", "reading two files").with_tool_calls(vec![
        crate::app::ToolCallRef {
            id: "call-a".into(),
            name: "view_file".into(),
            arguments: "{}".into(),
        },
        crate::app::ToolCallRef {
            id: "call-b".into(),
            name: "view_file".into(),
            arguments: "{}".into(),
        },
    ]);
    let entries: Vec<_> = normalize_history(std::slice::from_ref(&batch)).collect();
    assert!(
        matches!(entries[0], HistoryEntry::Assistant(_)),
        "batched native calls must not truncate to one text fence"
    );

    let single = ChatMessage::new("assistant", "reading one file").with_tool_calls(vec![
        crate::app::ToolCallRef {
            id: "call-a".into(),
            name: "view_file".into(),
            arguments: "{}".into(),
        },
    ]);
    let entries: Vec<_> = normalize_history(std::slice::from_ref(&single)).collect();
    assert!(
        matches!(entries[0], HistoryEntry::Assistant(_)),
        "structured calls are owned by the structured renderer"
    );
}

#[test]
fn failed_textual_tool_checkpoint_replays_as_unexecuted_assistant_text() {
    let partial = "[TOOL_CALLS]write_to_file[ARGS]{\"path\":\"x\",\"content\":\"partial";
    let history = vec![
        ChatMessage::new("user", "write the file"),
        ChatMessage::new("assistant", partial).as_unexecuted_tool_call_checkpoint(),
    ];

    let entries: Vec<_> = normalize_history(&history).collect();
    assert!(matches!(entries[1], HistoryEntry::Assistant(_)));

    let messages = to_messages_for_request_with_scope(
        &history,
        RequestInstructions::new("system", None),
        RequestHistoryScope::RecentTurns,
    );
    assert_eq!(messages[2]["role"], "assistant");
    assert!(messages[2]["tool_calls"].is_null());
    assert_eq!(messages[2]["content"], partial);
}

#[test]
fn failed_native_tool_checkpoint_replays_as_plain_diagnostic_text() {
    let checkpoint = "[Partial ApiNative tool-call checkpoint: call id=call-write; tool=write_to_file; arguments incomplete; no tool was executed.]";
    let history = vec![
        ChatMessage::new("user", "write the file"),
        ChatMessage::new("assistant", checkpoint).as_unexecuted_tool_call_checkpoint(),
    ];

    let messages = to_messages(&history, "system");
    assert_eq!(messages[2]["role"], "assistant");
    assert!(messages[2]["tool_calls"].is_null());
    assert!(
        messages[2]["content"]
            .as_str()
            .unwrap()
            .contains("call-write")
    );
    assert!(resolve_tool_calls(&history[1], ToolProtocol::ApiNative).is_empty());
}

#[test]
fn does_not_replay_ui_conversation_recaps_to_the_model() {
    let history = vec![
        ChatMessage::new("user", "inspect this"),
        ChatMessage::new("assistant", "short recap").as_conversation_recap(),
        ChatMessage::new("assistant", "I inspected it."),
    ];

    let messages = to_messages(&history, "system");
    assert_eq!(messages.len(), 3);
    assert_eq!(messages[2]["content"], "I inspected it.");
}

#[test]
fn bounds_context_fragments_and_total_tail() {
    let fragment = ContextFragment::new("large", "x".repeat(MAX_CONTEXT_FRAGMENT_CHARS + 100));
    let rendered = render_context_fragments(&[fragment]);
    assert!(rendered.len() <= MAX_CONTEXT_FRAGMENT_CHARS + 32);
    assert!(rendered.contains("context fragment truncated"));
}

#[test]
fn context_fragment_truncation_preserves_utf8_boundaries() {
    for character in ["é", "界", "🦀"] {
        for split in 1..character.len() {
            let prefix = "x".repeat(MAX_CONTEXT_FRAGMENT_CHARS - split);
            let fragment = ContextFragment::new("unicode", prefix.clone() + character);
            assert_eq!(fragment.render(), prefix + "\n[context fragment truncated]");
        }
    }
}

#[test]
fn context_tail_truncation_preserves_utf8_boundaries() {
    for character in ["é", "界", "🦀"] {
        for split in 1..character.len() {
            let fragments = [
                ContextFragment::new("first", "a".repeat(MAX_CONTEXT_FRAGMENT_CHARS)),
                ContextFragment::new("second", "b".repeat(MAX_CONTEXT_FRAGMENT_CHARS)),
                ContextFragment::new(
                    "third",
                    "c".repeat(MAX_CONTEXT_FRAGMENT_CHARS - 4 - split) + character,
                ),
            ];
            let rendered = render_context_fragments(&fragments);
            let suffix = "\n[context tail truncated]";
            assert!(rendered.ends_with(suffix));
            assert_eq!(
                rendered.len(),
                MAX_CONTEXT_TAIL_CHARS - split + suffix.len()
            );
            assert!(rendered.trim_end_matches(suffix).ends_with('c'));
        }
    }
}

#[test]
fn preserves_structured_tool_metadata_in_provider_context() {
    let message = ChatMessage::new("tool", "grep: found").with_tool_result(ToolResultRecord {
        workspace_generation: None,
        workspace_epoch: None,
        evidence_hash: None,
        tool_name: "grep".to_string(),
        arguments_hash: "abc".to_string(),
        success: true,
        exit_code: Some(0),
        changed_paths: Vec::new(),
        truncated: false,
        full_output_artifact: None,
        ..Default::default()
    });
    let entries: Vec<_> = normalize_history(std::slice::from_ref(&message)).collect();
    assert!(matches!(
        entries[0],
        HistoryEntry::ToolResult {
            metadata: Some(_),
            ..
        }
    ));
    let messages = to_messages(&[message], "system");
    let content = messages[1]["content"].as_str().unwrap();
    assert!(content.contains("metadata:"));
    assert!(content.contains("completeness"));
    assert!(content.contains("arguments_hash"));
}

fn structured_read(id: &str, content: &str) -> (ChatMessage, ChatMessage) {
    let assistant = ChatMessage::new("assistant", "reading the file").with_tool_calls(vec![
        crate::app::ToolCallRef {
            id: id.to_string(),
            name: "view_file".to_string(),
            arguments: "{}".to_string(),
        },
    ]);
    let result = ChatMessage::new("tool", content).answering(Some(id.to_string()));
    (assistant, result)
}

fn assert_native_tool_call_results(messages: &[serde_json::Value]) {
    validate_native_tool_messages(messages).expect("native call/result sequence is valid");
    let mut calls = std::collections::BTreeMap::new();
    let mut results = std::collections::BTreeMap::new();
    for message in messages {
        if message["role"] == "assistant" {
            for call in message["tool_calls"].as_array().into_iter().flatten() {
                let id = call["id"].as_str().expect("native call id");
                *calls.entry(id.to_owned()).or_insert(0usize) += 1;
            }
        } else if message["role"] == "tool" {
            let id = message["tool_call_id"]
                .as_str()
                .expect("provider result id");
            *results.entry(id.to_owned()).or_insert(0usize) += 1;
        }
    }
    assert_eq!(calls, results, "native tool calls and results diverged");
    assert!(
        calls.values().all(|count| *count == 1),
        "duplicate call ids: {calls:?}"
    );
}

#[test]
fn native_message_validation_rejects_missing_and_cross_call_results() {
    let call = |id: &str| {
        serde_json::json!({
            "id": id,
            "type": "function",
            "function": {"name": "view_file", "arguments": "{}"}
        })
    };
    let assistant = serde_json::json!({
        "role": "assistant",
        "tool_calls": [call("call_a"), call("call_b")]
    });

    let missing = vec![
        assistant.clone(),
        serde_json::json!({
            "role": "tool", "tool_call_id": "call_a", "content": "done"
        }),
    ];
    let error = validate_native_tool_messages(&missing).unwrap_err();
    assert!(error.contains("call_b"), "unexpected diagnostic: {error}");

    let mismatched = vec![
        assistant,
        serde_json::json!({
            "role": "tool", "tool_call_id": "call_other", "content": "done"
        }),
    ];
    let error = validate_native_tool_messages(&mismatched).unwrap_err();
    assert!(error.contains("call_a"), "unexpected diagnostic: {error}");
    assert!(
        error.contains("call_other"),
        "unexpected diagnostic: {error}"
    );
}

#[test]
fn rendering_and_pruning_leave_stored_bytes_identical() {
    let (first_call, first_read) =
        structured_read("call_old", "view_file: [File: src/lib.rs]\n1: old");
    let (second_call, second_read) =
        structured_read("call_new", "view_file: [File: src/lib.rs]\n1: old");
    let history = vec![
        ChatMessage::new("user", "inspect this"),
        first_call,
        first_read,
        ChatMessage::new("assistant", "<think>scratch</think>done"),
        second_call,
        second_read,
        ChatMessage::new("user", "next"),
    ];
    let before = serde_json::to_string(&history).unwrap();

    crate::network::compaction::prune_duplicate_tool_results(&history, 1);
    crate::network::compaction::prune_historical_tool_outputs(&history, 1);
    crate::network::compaction::prune_historical_reasoning(&history, 1);
    crate::network::compaction::prune_old_tool_outputs(&history, 1);
    let first_render = to_messages(&history, "system");
    let second_render = to_messages(&history, "system");

    assert_eq!(serde_json::to_string(&history).unwrap(), before);
    assert_eq!(first_render, second_render);
}

#[test]
fn render_time_dedup_keeps_newest_and_preserves_call_mapping() {
    let (first_call, first_read) =
        structured_read("call_old", "view_file: [File: src/lib.rs]\n1: old");
    let (second_call, second_read) =
        structured_read("call_new", "view_file: [File: src/lib.rs]\n1: old");
    let mut history = vec![
        ChatMessage::new("user", "inspect this"),
        first_call,
        first_read,
    ];
    for i in 0..11 {
        history.push(ChatMessage::new("assistant", format!("progress note {i}")));
    }
    history.push(ChatMessage::new("assistant", "re-checking"));
    history.push(second_call);
    history.push(second_read);
    let before = serde_json::to_string(&history).unwrap();

    let messages = to_messages_for_request_with_scope(
        &history,
        RequestInstructions::new("system", None),
        RequestHistoryScope::RecentTurns,
    );

    assert_eq!(serde_json::to_string(&history).unwrap(), before);
    let rendered_ids: Vec<&str> = messages
        .iter()
        .filter_map(|message| message.get("tool_call_id").and_then(|id| id.as_str()))
        .collect();
    assert_eq!(rendered_ids, vec!["call_new"]);
    let assistant_ids: Vec<&str> = messages
        .iter()
        .filter_map(|message| {
            message
                .get("tool_calls")
                .and_then(|calls| calls.as_array())
                .and_then(|calls| calls.first())
                .and_then(|call| call.get("id"))
                .and_then(|id| id.as_str())
        })
        .collect();
    assert_eq!(assistant_ids, vec!["call_new"]);
    assert_native_tool_call_results(&messages);
    let bodies: Vec<&str> = messages
        .iter()
        .filter_map(|message| message.get("content").and_then(|c| c.as_str()))
        .collect();
    assert!(
        !bodies.iter().any(|body| body.contains("did not run")),
        "a duplicate that ran must not be reported as never-run: {bodies:?}"
    );
    assert!(
        bodies.iter().any(|body| body.contains("1: old")),
        "the retained read must survive verbatim: {bodies:?}"
    );
}

#[test]
fn compaction_projection_closes_only_the_retained_native_calls() {
    let (old_call, old_result) =
        structured_read("call_compacted", "view_file: [File: src/old.rs]\n1: old");
    let current_call = ChatMessage::new("assistant", "inspect current").with_tool_calls(vec![
        crate::app::ToolCallRef {
            id: "call_current".into(),
            name: "view_file".into(),
            arguments: r#"{"path":"src/current.rs"}"#.into(),
        },
    ]);
    let history = vec![
        ChatMessage::new("user", "old task"),
        old_call,
        old_result,
        ChatMessage::new("assistant", "old task finished"),
        ChatMessage::new("user", "middle task"),
        ChatMessage::new("assistant", "middle task finished"),
        ChatMessage::new("user", "current task"),
        current_call,
    ];

    let messages = to_messages_for_request_with_scope(
        &history,
        RequestInstructions::new("system", None),
        RequestHistoryScope::RecentTurns,
    );

    assert_native_tool_call_results(&messages);
    assert!(!messages.iter().any(|message| {
        message["tool_calls"]
            .as_array()
            .is_some_and(|calls| calls.iter().any(|call| call["id"] == "call_compacted"))
    }));
    assert!(messages.iter().any(|message| {
        message["tool_call_id"] == "call_current"
            && message["content"]
                .as_str()
                .is_some_and(|content| content.contains("did not run"))
    }));
}

#[test]
fn deferred_native_calls_get_one_provider_result_each() {
    let calls = vec![
        crate::app::ToolCallRef {
            id: "call_executed".into(),
            name: "view_file".into(),
            arguments: "{}".into(),
        },
        crate::app::ToolCallRef {
            id: "call_deferred".into(),
            name: "edit_file".into(),
            arguments: "{}".into(),
        },
    ];
    let history = vec![
        ChatMessage::new("user", "do the work"),
        ChatMessage::new("assistant", "run the first call").with_tool_calls(calls),
        ChatMessage::new("tool", "view_file: completed").answering(Some("call_executed".into())),
        ChatMessage::new("user", "continue"),
    ];

    let messages = to_messages(&history, "system");

    assert_native_tool_call_results(&messages);
    assert!(messages.iter().any(|message| {
        message["tool_call_id"] == "call_deferred"
            && message["content"]
                .as_str()
                .is_some_and(|content| content.contains("did not run"))
    }));
}

#[test]
fn reused_call_id_pairs_with_nearest_announcement() {
    let old_call = ChatMessage::new("assistant", "first attempt").with_tool_calls(vec![
        crate::app::ToolCallRef {
            id: "call-reused".into(),
            name: "view_file".into(),
            arguments: "{}".into(),
        },
    ]);
    let new_call = ChatMessage::new("assistant", "retry attempt").with_tool_calls(vec![
        crate::app::ToolCallRef {
            id: "call-reused".into(),
            name: "view_file".into(),
            arguments: "{}".into(),
        },
    ]);
    let new_result =
        ChatMessage::new("tool", "view_file: fresh content").answering(Some("call-reused".into()));
    let history = vec![
        ChatMessage::new("user", "inspect"),
        old_call,
        ChatMessage::new("assistant", "interrupted"),
        new_call,
        new_result,
        ChatMessage::new("user", "continue"),
    ];

    let messages = to_messages(&history, "system");

    validate_native_tool_messages(&messages).expect("each reused call ID is paired in order");
    let tool_contents: Vec<&str> = messages
        .iter()
        .filter(|message| message["tool_call_id"] == "call-reused")
        .filter_map(|message| message["content"].as_str())
        .collect();
    assert_eq!(tool_contents.len(), 2);
    assert!(
        tool_contents
            .iter()
            .any(|body| body.contains("did not run")),
        "stale reused announcement must be closed: {tool_contents:?}"
    );
    assert!(
        tool_contents
            .iter()
            .any(|body| body.contains("fresh content")),
        "newest result must survive verbatim: {tool_contents:?}"
    );
}

#[test]
fn interrupted_native_calls_keep_their_recorded_results_paired() {
    let calls = vec![
        crate::app::ToolCallRef {
            id: "call_finished_before_interrupt".into(),
            name: "view_file".into(),
            arguments: "{}".into(),
        },
        crate::app::ToolCallRef {
            id: "call_interrupted".into(),
            name: "run_command".into(),
            arguments: "{}".into(),
        },
    ];
    let history = vec![
        ChatMessage::new("user", "inspect and run"),
        ChatMessage::new("assistant", "the provider was interrupted")
            .with_tool_calls(calls)
            .as_unexecuted_tool_call_checkpoint(),
        ChatMessage::new("tool", "view_file: completed")
            .answering(Some("call_finished_before_interrupt".into())),
        ChatMessage::new("tool", "run_command: error: interrupted")
            .answering(Some("call_interrupted".into())),
    ];

    let messages = to_messages(&history, "system");

    assert_native_tool_call_results(&messages);
}

#[test]
fn late_tool_result_after_a_later_turn_does_not_answer_the_earlier_call() {
    let call_id = "call_late";
    let history = vec![
        ChatMessage::new("user", "run the command"),
        ChatMessage::new("assistant", "checking").with_tool_calls(vec![crate::app::ToolCallRef {
            id: call_id.into(),
            name: "run_command".into(),
            arguments: "{}".into(),
        }]),
        ChatMessage::new("user", "status update"),
        ChatMessage::new("assistant", "the task is done"),
        ChatMessage::new("tool", "run_command: completed").answering(Some(call_id.into())),
    ];

    let messages = to_messages(&history, "system");

    assert_native_tool_call_results(&messages);
    let announcement_index = messages
        .iter()
        .position(|message| {
            message["tool_calls"]
                .as_array()
                .is_some_and(|calls| calls.iter().any(|call| call["id"] == call_id))
        })
        .expect("native call announcement");
    assert_eq!(
        messages[announcement_index + 1]["tool_call_id"],
        call_id,
        "every call must be closed before another conversation message"
    );
    assert!(
        messages[announcement_index + 1]["content"]
            .as_str()
            .is_some_and(
                |content| content.contains("result arrived after the conversation moved on")
            )
    );
    assert!(
        !messages
            .iter()
            .any(|message| { message["role"] == "tool" && message["content"] == "completed" })
    );
    assert!(messages.iter().any(|message| {
        message["role"] == "user"
            && message["content"]
                .as_str()
                .is_some_and(|content| content.contains("run_command: completed"))
    }));
}

#[test]
fn render_time_dedup_requires_file_identity_and_complete_content() {
    let history = vec![
        ChatMessage::new("tool", "view_file: [File: src/a.rs]\n1: same"),
        ChatMessage::new("tool", "view_file: [File: src/a.rs]\n1: same"),
        ChatMessage::new("tool", "view_file: [File: src/b.rs]\n1: same"),
        ChatMessage::new("tool", "view_file: error: cannot read 'src/c.rs'"),
        ChatMessage::new(
            "tool",
            "view_file: [File: src/d.rs]\n1: same\n[Truncated: lines 2-2 of 2]",
        ),
        ChatMessage::new("user", "keep recent"),
    ];

    let excluded = redundant_tool_result_indices(&history, 1);

    assert_eq!(excluded, std::collections::HashSet::from([0]));
    let messages = to_messages(&history, "system");
    let rendered: String = serde_json::to_string(&messages).unwrap();
    assert!(rendered.contains("src/b.rs"));
    assert!(rendered.contains("cannot read"));
    assert!(rendered.contains("Truncated"));
}

#[test]
fn repeated_turns_replay_a_stable_message_prefix() {
    let turn_one = vec![
        ChatMessage::new("user", "inspect this"),
        ChatMessage::new("assistant", "reading"),
        ChatMessage::new("tool", "view_file: [File: src/lib.rs]\n1: old"),
    ];
    let first_render = to_messages(&turn_one, "system");

    let mut turn_two = turn_one.clone();
    turn_two.push(ChatMessage::new("assistant", "verified"));
    turn_two.push(ChatMessage::new("user", "next step"));
    let before = serde_json::to_string(&turn_two).unwrap();
    crate::network::compaction::prune_duplicate_tool_results(&turn_two, 12);
    crate::network::compaction::prune_historical_tool_outputs(&turn_two, 12);
    crate::network::compaction::prune_historical_reasoning(&turn_two, 12);
    crate::network::compaction::prune_old_tool_outputs(&turn_two, usize::MAX);
    let second_render = to_messages(&turn_two, "system");

    assert_eq!(serde_json::to_string(&turn_two).unwrap(), before);
    assert_eq!(&second_render[..first_render.len()], &first_render[..]);
}

#[test]
fn compact_replayed_read_does_not_replace_the_original_result() {
    let history = vec![
        ChatMessage::new(
            "tool",
            "view_file: [File: src/lib.rs, Lines 1 to 2 of 2]\n1: original\n2: result",
        ),
        ChatMessage::new(
            "tool",
            "view_file: [File: src/lib.rs, Lines 1 to 2 of 2]\n[Unchanged read replay: fingerprint=abc; range=src/lib.rs lines 1 to 2 of 2. The earlier result contains this unchanged output.]",
        ),
    ];

    assert!(redundant_tool_result_indices(&history, 0).is_empty());
    let messages = to_messages(&history, "system");
    let rendered = serde_json::to_string(&messages).expect("render history");
    assert!(rendered.contains("1: original"));
    assert!(rendered.contains("Unchanged read replay"));
}

fn cancelled_history() -> Vec<ChatMessage> {
    let cancelled_result = ChatMessage::new(
        "tool",
        "run_command: error: tool execution cancelled by user",
    )
    .answering(Some("call_cancelled".into()))
    .with_tool_result(crate::app::ToolResultRecord {
        workspace_generation: None,
        workspace_epoch: None,
        evidence_hash: None,
        tool_name: "run_command".into(),
        success: false,
        error_kind: Some("Cancelled".into()),
        ..Default::default()
    });
    vec![
        ChatMessage::new("user", "start the task"),
        ChatMessage::new("assistant", "running a command").with_tool_calls(vec![
            crate::app::ToolCallRef {
                id: "call_cancelled".into(),
                name: "run_command".into(),
                arguments: r#"{"command":"cargo test"}"#.into(),
            },
        ]),
        cancelled_result,
        ChatMessage::new("system", "[harness: turn stopped — cancelled]"),
        ChatMessage::new("user", "actually, do this instead"),
    ]
}

#[test]
fn cancelled_turn_records_are_replaced_in_the_request_but_kept_in_history() {
    let history = cancelled_history();
    let before = serde_json::to_string(&history).expect("serialize history");

    let messages = to_messages(&history, "system");
    let rendered = serde_json::to_string(&messages).expect("render history");

    assert_eq!(serde_json::to_string(&history).unwrap(), before);
    assert!(is_turn_cancelled_marker_message(&history[3]));
    assert!(is_cancelled_tool_result(&history[2]));
    assert!(!rendered.contains("cancelled by user"));
    assert!(!rendered.contains("Cancelled"));
    assert!(!rendered.contains("harness: turn stopped"));
    assert_native_tool_call_results(&messages);
    let answer = messages
        .iter()
        .find(|message| message["tool_call_id"] == "call_cancelled")
        .expect("the cancelled call is still answered");
    assert_eq!(answer["role"], "tool");
    assert_eq!(answer["content"], UNRUN_CALL_RESULT);
}

#[test]
fn a_cancelled_batch_still_pairs_every_announced_call() {
    let executed = ChatMessage::new("tool", "grep: found 3 matches")
        .answering(Some("call_first".into()))
        .with_tool_result(crate::app::ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: "grep".into(),
            success: true,
            ..Default::default()
        });
    let cancelled = ChatMessage::new("tool", "run_command: error: interrupted by the user")
        .answering(Some("call_second".into()))
        .with_tool_result(crate::app::ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: "run_command".into(),
            success: false,
            error_kind: Some("Cancelled".into()),
            ..Default::default()
        });
    let history = vec![
        ChatMessage::new("user", "inspect then build"),
        ChatMessage::new("assistant", "two calls").with_tool_calls(vec![
            crate::app::ToolCallRef {
                id: "call_first".into(),
                name: "grep".into(),
                arguments: "{}".into(),
            },
            crate::app::ToolCallRef {
                id: "call_second".into(),
                name: "run_command".into(),
                arguments: "{}".into(),
            },
        ]),
        executed,
        cancelled,
        ChatMessage::new("user", "stop, do something else"),
    ];

    let messages = to_messages(&history, "system");

    assert_native_tool_call_results(&messages);
    let rendered = serde_json::to_string(&messages).expect("render history");
    assert!(rendered.contains("found 3 matches"));
    assert!(!rendered.contains("interrupted by the user"));
    let first = messages
        .iter()
        .position(|message| message["tool_call_id"] == "call_first")
        .expect("executed answer");
    let second = messages
        .iter()
        .position(|message| message["tool_call_id"] == "call_second")
        .expect("cancelled stub");
    assert!(first < second);
}

#[test]
fn text_protocol_cancelled_results_are_scrubbed_without_a_call_id() {
    let history = vec![
        ChatMessage::new("user", "start"),
        ChatMessage::new(
            "tool",
            "run_command: error: tool call cancelled before execution",
        )
        .with_tool_result(crate::app::ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: "run_command".into(),
            success: false,
            error_kind: Some("Cancelled".into()),
            ..Default::default()
        }),
        ChatMessage::new("user", "next"),
    ];

    let messages = to_messages(&history, "system");
    let rendered = serde_json::to_string(&messages).expect("render history");

    assert!(rendered.contains(UNRUN_CALL_RESULT));
    assert!(!rendered.contains("cancelled before execution"));
    assert!(!rendered.contains("error_kind"));
}
