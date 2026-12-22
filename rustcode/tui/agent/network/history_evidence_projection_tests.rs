use super::*;
#[test]
fn pressure_reclaims_stale_evidence_without_breaking_native_pairs_or_pins() {
    let history = vec![
        ChatMessage::new("user", "Preserve cancellation safety"),
        ChatMessage::new("assistant", "").with_tool_calls(vec![crate::app::ToolCallRef {
            id: "read".into(),
            name: "view_file".into(),
            arguments: "{}".into(),
        }]),
        ChatMessage::new("tool", format!("view_file: {}", "old source".repeat(5000)))
            .answering(Some("read".into()))
            .with_tool_result(ToolResultRecord {
                tool_name: "view_file".into(),
                success: true,
                workspace_generation: Some(1),
                workspace_epoch: None,
                evidence_hash: Some("hash".into()),
                ..Default::default()
            }),
    ];
    let mut instructions = RequestInstructions::new("Project instructions", None);
    instructions.generation = Some(2);
    let before = serde_json::to_vec(&history).unwrap();
    let full = to_messages_for_request(&history, instructions);
    let reduced = to_messages_for_request_with_scope(
        &history,
        instructions,
        RequestHistoryScope::RecentTurns,
    );
    validate_native_tool_messages(&reduced).unwrap();
    assert!(reduced.iter().any(|m| {
        m["content"]
            .as_str()
            .is_some_and(|s| s.contains("Preserve cancellation safety"))
    }));
    assert!(reduced.iter().any(|m| {
        m["content"]
            .as_str()
            .is_some_and(|s| s.contains("Recoverable evidence"))
    }));
    assert!(
        serde_json::to_vec(&reduced).unwrap().len() * 10 < serde_json::to_vec(&full).unwrap().len()
    );
    assert_eq!(serde_json::to_vec(&history).unwrap(), before);
}
