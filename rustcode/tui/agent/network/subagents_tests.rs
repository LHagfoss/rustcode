use super::*;

#[test]
fn wait_targets_come_from_ids_or_id_without_duplicates() {
    let ids = |args: serde_json::Value| agent_ids_arg(&args);
    assert_eq!(ids(serde_json::json!({"id": 3})), [3]);
    assert_eq!(ids(serde_json::json!({"id": "4"})), [4]);
    assert_eq!(ids(serde_json::json!({"ids": [2, "5", 2]})), [2, 5]);
    assert_eq!(ids(serde_json::json!({"ids": [2], "id": 7})), [2, 7]);
    assert!(ids(serde_json::json!({"ids": ["x"], "timeout_ms": 5})).is_empty());
}

#[tokio::test]
async fn nested_depth_limit_rejects_before_creating_or_launching_another_child() {
    let mut s = AppState::new();
    s.delegation_active = true;
    let controller = crate::app::SubagentController;
    let first = controller.spawn(&mut s, "first", None, None, false, Vec::new(), None, None);
    let second = controller.spawn(
        &mut s,
        "second",
        None,
        Some(first),
        false,
        Vec::new(),
        None,
        None,
    );
    let third = controller.spawn(
        &mut s,
        "third",
        None,
        Some(second),
        false,
        Vec::new(),
        None,
        None,
    );
    assert_eq!(s.subagents[2].depth, 3);
    assert_eq!(s.subagents[2].root_id, Some(first.raw()));
    let state = Arc::new(Mutex::new(s));
    let result = handle_agent_tool_for_parent(
        &reqwest::Client::new(),
        &state,
        &tokio_util::sync::CancellationToken::new(),
        "spawn_agent",
        &serde_json::json!({"task":"fourth"}),
        Some(third.raw()),
    )
    .await;
    assert!(!result.success);
    assert!(result.content.contains("depth"));
    assert_eq!(state.lock().await.subagents.len(), 3);
}

#[tokio::test]
async fn wait_timeout_preserves_active_agent_and_idle_mail_delivers_before_followup() {
    let mut s = AppState::new();
    s.delegation_active = true;
    let id = crate::app::SubagentController.spawn(
        &mut s,
        "original",
        None,
        None,
        false,
        Vec::new(),
        None,
        None,
    );
    let supervisor = s.subagent_supervisor.clone();
    supervisor
        .spawn(
            id,
            tokio_util::sync::CancellationToken::new(),
            std::future::pending(),
        )
        .unwrap();
    let state = Arc::new(Mutex::new(s));
    let result = handle_agent_tool(
        &reqwest::Client::new(),
        &state,
        &tokio_util::sync::CancellationToken::new(),
        "wait_agent",
        &serde_json::json!({"id":id.raw(),"timeout_ms":1}),
    )
    .await;
    assert!(result.success && result.content.contains("timed out"));
    assert!(supervisor.is_active(id));
    supervisor.shutdown_and_wait().await;
    let mut s = state.lock().await;
    crate::app::SubagentController
        .set_status(&mut s, id, crate::app::SubAgentStatus::Completed)
        .unwrap();
    s.subagents[0].mailbox.push_back("older evidence".into());
    crate::app::SubagentController
        .send_input(&mut s, id, "followup")
        .unwrap();
    assert_eq!(
        s.subagents[0]
            .history
            .iter()
            .map(|message| message.content.as_str())
            .collect::<Vec<_>>(),
        ["original", "older evidence", "followup"]
    );
}

#[test]
fn structured_completion_is_bounded_after_json_escaping() {
    let output = "\n\t".repeat(20_000);
    let (result, truncated) =
        bounded_completion_output(1, "completed", &output, false, &"handoff".repeat(1000));
    assert!(truncated);
    assert!(result.len() <= 8192);
    let value: serde_json::Value =
        serde_json::from_str(result.split_once('\n').unwrap().1).unwrap();
    assert_eq!(value["status"], "completed");
    assert_eq!(value["truncated"], true);
}

#[test]
fn subagent_context_defaults_to_session_source_and_prefers_agent_workspace() {
    let source = tempfile::tempdir().unwrap();
    let agent_workspace = tempfile::tempdir().unwrap();
    let state = crate::app::AppState::new_with_workspace_session(
        source.path(),
        Some("subagent-source-context"),
    );

    assert_eq!(
        subagent_context_workspace_root(&state, None).as_deref(),
        Some(source.path())
    );
    assert_eq!(
        subagent_context_workspace_root(&state, Some(agent_workspace.path().to_path_buf()))
            .as_deref(),
        Some(agent_workspace.path())
    );
}

async fn gated_subagent_server() -> (
    String,
    tokio::sync::oneshot::Receiver<()>,
    tokio::sync::oneshot::Sender<()>,
) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (accepted_tx, accepted_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        let mut buffer = [0_u8; 4096];
        loop {
            let read = socket.read(&mut buffer).await.unwrap();
            if read == 0 {
                break;
            }
            request.extend_from_slice(&buffer[..read]);
            let Some(header_end) = request.windows(4).position(|bytes| bytes == b"\r\n\r\n") else {
                continue;
            };
            let headers = String::from_utf8_lossy(&request[..header_end]);
            let content_length = headers
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().ok())
                        .flatten()
                })
                .unwrap_or(0);
            if request.len() >= header_end + 4 + content_length {
                break;
            }
        }
        let _ = accepted_tx.send(());
        let _ = release_rx.await;
        let chunk = serde_json::json!({
            "choices": [{"delta": {"content": "child finished"}, "finish_reason": "stop"}]
        });
        let body = format!("data: {chunk}\n\ndata: [DONE]\n\n");
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = socket.write_all(response.as_bytes()).await;
    });
    (format!("http://{address}"), accepted_rx, release_tx)
}

async fn delegated_test_state(url: String) -> Arc<Mutex<AppState>> {
    let mut state = AppState::new();
    state.api_base_url = url;
    state.model_name = "subagent-test-model".to_owned();
    state.delegation_active = true;
    Arc::new(Mutex::new(state))
}

#[test]
fn subagent_id_parser_accepts_decimal_ids_and_rejects_agent_names() {
    for (value, expected) in [
        (serde_json::json!(1), Some(1)),
        (serde_json::json!("1"), Some(1)),
        (serde_json::json!(0), Some(0)),
        (serde_json::json!("agent-1"), None),
    ] {
        assert_eq!(agent_id_arg(&serde_json::json!({"id": value})), expected);
    }
}

#[test]
fn read_only_subagent_gate_allows_inspection_shells_and_rejects_mutation_controls() {
    let call = |arguments| crate::tools::ToolCall {
        name: "run_command".to_owned(),
        arguments,
        call_id: None,
    };

    assert!(is_read_only_subagent_call(&call(
        serde_json::json!({"command":"gh pr list --limit 15 --state open"})
    )));
    for arguments in [
        serde_json::json!({"command":"cargo test"}),
        serde_json::json!({"command":"echo x > /tmp/out"}),
        serde_json::json!({"command":"gh pr list", "env":{"BASH_ENV":"/tmp/hook"}}),
        serde_json::json!({"command":"gh pr list", "background":true}),
        serde_json::json!({"command":"gh pr list", "background":"true"}),
        serde_json::json!({"command":"gh pr list", "detached":true}),
        serde_json::json!({"command":"gh pr list", "detached":"true"}),
        serde_json::json!({"command":"gh pr list", "network_access":true}),
        serde_json::json!({"command":"gh pr list", "network_access":"false"}),
        serde_json::json!({"command":"gh pr list", "filesystem_write_path":"/tmp"}),
        serde_json::json!({"command":"tail -f file &"}),
    ] {
        assert!(
            !is_read_only_subagent_call(&call(arguments.clone())),
            "read-only agent must reject {arguments}"
        );
    }
}

#[test]
fn subagent_batches_are_truncated_and_validated_before_execution() {
    let call = |name: &str, arguments: serde_json::Value| crate::tools::ToolCall {
        name: name.to_owned(),
        arguments,
        call_id: None,
    };
    let mut calls = vec![
        (call("grep", serde_json::json!({"pattern": "TODO"})), None),
        (
            call("run_command", serde_json::json!({"command": "cargo test"})),
            None,
        ),
        (
            call(
                "run_command",
                serde_json::json!({"command": "cargo test -- --nocapture"}),
            ),
            None,
        ),
    ];

    let (requested, dropped, validation) = prepare_subagent_tool_batch(&mut calls, 1);
    assert_eq!((requested, calls.len(), dropped), (3, 2, 1));
    assert!(validation.is_ok());

    calls.push((
        call(
            "run_command",
            serde_json::json!({"command": "cargo test -- --nocapture"}),
        ),
        None,
    ));
    let (requested, dropped, validation) = prepare_subagent_tool_batch(&mut calls, 2);
    assert_eq!((requested, calls.len(), dropped), (3, 3, 0));
    assert!(validation.is_ok());
}

#[test]
fn subagent_batch_retains_reads_after_a_dropped_mutation() {
    let mut calls = vec![
        (
            crate::tools::ToolCall {
                name: "run_command".to_owned(),
                arguments: serde_json::json!({"command": "cargo test"}),
                call_id: None,
            },
            None,
        ),
        (
            crate::tools::ToolCall {
                name: "write_to_file".to_owned(),
                arguments: serde_json::json!({"path": "x", "content": "x"}),
                call_id: None,
            },
            None,
        ),
        (
            crate::tools::ToolCall {
                name: "grep".to_owned(),
                arguments: serde_json::json!({"pattern": "x"}),
                call_id: None,
            },
            None,
        ),
    ];

    let (requested, dropped, validation) = prepare_subagent_tool_batch(&mut calls, 1);

    assert_eq!((requested, calls.len(), dropped), (3, 2, 1));
    assert_eq!(calls[1].0.name, "grep");
    assert!(validation.is_ok());
}

#[test]
fn native_subagent_history_keeps_call_and_result_ids_structured() {
    let assistant = ChatMessage::new("assistant", "").with_tool_calls(vec![
        crate::app::ToolCallRef {
            id: "call-1".to_string(),
            name: "view_file".to_string(),
            arguments: r#"{"path":"src/lib.rs"}"#.to_string(),
        },
        crate::app::ToolCallRef {
            id: "call-2".to_string(),
            name: "grep".to_string(),
            arguments: r#"{"pattern":"TODO"}"#.to_string(),
        },
    ]);
    let result = ChatMessage::new("tool", "view_file: content")
        .answering(Some("call-1".to_string()))
        .with_tool_result(crate::app::ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: "view_file".to_string(),
            truncated: true,
            completeness: rustcode_core::ToolResultCompleteness::ByteTruncated,
            ..Default::default()
        });

    let assistant_message =
        subagent_history_message(&assistant, crate::config::ToolProtocol::ApiNative);
    let result_message = subagent_history_message(&result, crate::config::ToolProtocol::ApiNative);

    assert_eq!(assistant_message["role"], "assistant");
    assert_eq!(assistant_message["tool_calls"].as_array().unwrap().len(), 2);
    assert_eq!(assistant_message["tool_calls"][1]["id"], "call-2");
    assert_eq!(result_message["role"], "tool");
    assert_eq!(result_message["tool_call_id"], "call-1");
    assert!(
        result_message["content"]
            .as_str()
            .unwrap()
            .contains("content")
    );
    assert!(
        result_message["content"]
            .as_str()
            .unwrap()
            .contains("result_metadata")
    );
    assert!(
        result_message["content"]
            .as_str()
            .unwrap()
            .contains("byte_truncated")
    );
}

#[test]
fn api_native_subagent_ignores_text_tool_syntax_without_native_calls() {
    let calls = parse_subagent_tool_calls(
        "```tool\n{\"name\":\"grep\",\"arguments\":{\"pattern\":\"decoy\"}}\n```",
        crate::config::ToolProtocol::ApiNative,
        Vec::new(),
    );

    assert!(calls.is_empty());
}

#[test]
fn text_protocol_subagent_still_parses_tool_syntax() {
    let calls = parse_subagent_tool_calls(
        "```tool\n{\"name\":\"grep\",\"arguments\":{\"pattern\":\"needle\"}}\n```",
        crate::config::ToolProtocol::Json,
        Vec::new(),
    );

    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].0.name, "grep");
    assert_eq!(calls[0].0.arguments["pattern"], "needle");
    assert!(calls[0].1.is_none());
}

#[tokio::test]
async fn spawn_tool_returns_while_child_runs_and_wait_delivers_once() {
    let (url, accepted, release) = gated_subagent_server().await;
    let state = delegated_test_state(url).await;
    let cancel = tokio_util::sync::CancellationToken::new();

    let spawned = handle_agent_tool(
        &reqwest::Client::new(),
        &state,
        &cancel,
        "spawn_agent",
        &serde_json::json!({"task": "inspect the code"}),
    )
    .await;
    assert!(spawned.success);
    let receipt: serde_json::Value = serde_json::from_str(&spawned.content).unwrap();
    assert_eq!(
        receipt,
        serde_json::json!({
            "agent_id": 1,
            "nickname": "agent-1",
            "agent_type": "default",
            "model": "subagent-test-model",
            "status": "queued",
        })
    );
    tokio::time::timeout(std::time::Duration::from_secs(5), accepted)
        .await
        .unwrap()
        .unwrap();
    assert!(state.lock().await.subagents[0].active_turn);

    release.send(()).unwrap();
    let waited = handle_agent_tool(
        &reqwest::Client::new(),
        &state,
        &cancel,
        "wait_agent",
        &serde_json::json!({"id": 1}),
    )
    .await;
    let replayed = handle_agent_tool(
        &reqwest::Client::new(),
        &state,
        &cancel,
        "wait_agent",
        &serde_json::json!({"id": 1}),
    )
    .await;
    assert!(waited.success, "{}", waited.content);
    assert_eq!(waited.content, replayed.content);
    assert!(waited.content.contains("child finished"));
}

#[tokio::test]
async fn wait_agent_with_ids_returns_the_child_that_finishes_first() {
    let mut s = AppState::new();
    s.delegation_active = true;
    let controller = crate::app::SubagentController;
    let slow = controller.spawn(&mut s, "slow", None, None, false, Vec::new(), None, None);
    let fast = controller.spawn(&mut s, "fast", None, None, false, Vec::new(), None, None);
    let supervisor = s.subagent_supervisor.clone();
    let parent = tokio_util::sync::CancellationToken::new();
    supervisor
        .spawn(slow, parent.clone(), std::future::pending())
        .unwrap();
    supervisor
        .spawn(fast, parent.clone(), async { Ok("fast result".to_owned()) })
        .unwrap();
    let state = Arc::new(Mutex::new(s));

    let waited = handle_agent_tool(
        &reqwest::Client::new(),
        &state,
        &parent,
        "wait_agent",
        &serde_json::json!({"ids": [slow.raw(), fast.raw()], "timeout_ms": 900_000}),
    )
    .await;
    assert!(waited.success, "{}", waited.content);
    assert!(
        waited
            .content
            .starts_with(&format!("subagent {} completed", fast.raw()))
    );
    assert!(waited.content.contains("fast result"));
    assert!(supervisor.is_active(slow));

    let single = handle_agent_tool(
        &reqwest::Client::new(),
        &state,
        &parent,
        "wait_agent",
        &serde_json::json!({"id": fast.raw()}),
    )
    .await;
    assert_eq!(single.content, waited.content);
    supervisor.shutdown_and_wait().await;
}

#[tokio::test]
async fn spawn_roles_preset_write_access_without_bypassing_its_checks() {
    use crate::app::subagent_context::AgentRole;

    assert_eq!(AgentRole::Default.write_access(None), Ok(false));
    assert_eq!(AgentRole::Default.write_access(Some(true)), Ok(true));
    assert_eq!(AgentRole::Explorer.write_access(Some(false)), Ok(false));
    assert_eq!(AgentRole::Worker.write_access(None), Ok(true));
    assert!(AgentRole::Explorer.write_access(Some(true)).is_err());
    assert!(AgentRole::Worker.write_access(Some(false)).is_err());

    let (url, accepted, release) = gated_subagent_server().await;
    let state = delegated_test_state(url).await;
    let cancel = tokio_util::sync::CancellationToken::new();
    let spawn = |args: serde_json::Value, parent: Option<u32>| {
        let state = Arc::clone(&state);
        let cancel = cancel.clone();
        async move {
            handle_agent_tool_for_parent(
                &reqwest::Client::new(),
                &state,
                &cancel,
                "spawn_agent",
                &args,
                parent,
            )
            .await
        }
    };

    let unknown = spawn(
        serde_json::json!({"task": "t", "agent_type": "reviewer"}),
        None,
    )
    .await;
    assert!(!unknown.success);
    assert!(unknown.content.contains("unknown agent_type 'reviewer'"));
    assert!(unknown.content.contains("default, explorer, worker"));

    let contradiction = spawn(
            serde_json::json!({"task": "t", "agent_type": "explorer", "write_access": true, "allowed_paths": ["src/"]}),
            None,
        )
        .await;
    assert!(!contradiction.success);
    assert!(contradiction.content.contains("explorer is read-only"));

    let unscoped = spawn(
        serde_json::json!({"task": "t", "agent_type": "worker"}),
        None,
    )
    .await;
    assert!(!unscoped.success);
    assert!(unscoped.content.contains("allowed_paths"));
    assert!(state.lock().await.subagents.is_empty());

    let explorer = spawn(
        serde_json::json!({"task": "look", "agent_type": "explorer"}),
        None,
    )
    .await;
    assert!(explorer.success, "{}", explorer.content);
    let receipt: serde_json::Value = serde_json::from_str(&explorer.content).unwrap();
    assert_eq!(receipt["agent_type"], "explorer");
    tokio::time::timeout(std::time::Duration::from_secs(5), accepted)
        .await
        .unwrap()
        .unwrap();
    {
        let s = state.lock().await;
        assert_eq!(s.subagents[0].agent_type, AgentRole::Explorer);
        assert!(!s.subagents[0].write_access);
    }

    let nested = spawn(
        serde_json::json!({"task": "t", "agent_type": "worker", "allowed_paths": ["src/"]}),
        Some(1),
    )
    .await;
    assert!(!nested.success);
    assert!(nested.content.contains("nested delegation is read-only"));
    assert_eq!(state.lock().await.subagents.len(), 1);

    let supervisor = state.lock().await.subagent_supervisor.clone();
    supervisor.shutdown_and_wait().await;
    let _ = release.send(());
}

#[tokio::test]
async fn followup_with_interrupt_stops_the_running_turn_and_redirects_the_child() {
    let (url, accepted, release) = gated_subagent_server().await;
    let state = delegated_test_state(url).await;
    let cancel = tokio_util::sync::CancellationToken::new();
    let call = |name: &'static str, args: serde_json::Value, parent: Option<u32>| {
        let state = Arc::clone(&state);
        let cancel = cancel.clone();
        async move {
            handle_agent_tool_for_parent(
                &reqwest::Client::new(),
                &state,
                &cancel,
                name,
                &args,
                parent,
            )
            .await
        }
    };
    call(
        "spawn_agent",
        serde_json::json!({"task": "old direction"}),
        None,
    )
    .await;
    tokio::time::timeout(std::time::Duration::from_secs(5), accepted)
        .await
        .unwrap()
        .unwrap();
    let supervisor = state.lock().await.subagent_supervisor.clone();

    let queue_only = call(
        "send_message",
        serde_json::json!({"id": 1, "message": "note", "interrupt": true}),
        None,
    )
    .await;
    assert!(!queue_only.success);
    let own_turn = call(
        "followup_task",
        serde_json::json!({"id": 1, "message": "note", "interrupt": true}),
        Some(1),
    )
    .await;
    assert!(!own_turn.success);
    assert!(own_turn.content.contains("itself or an ancestor"));
    assert_eq!(
        state.lock().await.subagents[0].status,
        crate::app::SubAgentStatus::Running
    );

    let redirected = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        call(
            "followup_task",
            serde_json::json!({"id": 1, "message": "new direction", "interrupt": true}),
            None,
        ),
    )
    .await
    .unwrap();
    assert!(redirected.success, "{}", redirected.content);
    assert!(redirected.content.contains("interrupted and redirected"));
    {
        let s = state.lock().await;
        let agent = &s.subagents[0];
        assert!(agent.active_turn);
        assert!(agent.mailbox.is_empty());
        assert!(agent.completion.is_none());
        assert!(matches!(
            agent.status,
            crate::app::SubAgentStatus::Queued | crate::app::SubAgentStatus::Running
        ));
        assert_eq!(
            agent
                .history
                .iter()
                .map(|message| (message.role.as_str(), message.content.as_str()))
                .collect::<Vec<_>>(),
            [("user", "old direction"), ("user", "new direction")]
        );
    }
    assert!(supervisor.is_active(crate::app::SubagentId::from_raw(1)));
    assert!(supervisor.root_messages().is_empty());

    supervisor.shutdown_and_wait().await;
    let _ = release.send(());
}

#[tokio::test]
async fn running_child_accepts_message_and_cancel_tool_stops_it() {
    let (url, accepted, release) = gated_subagent_server().await;
    let state = delegated_test_state(url).await;
    let cancel = tokio_util::sync::CancellationToken::new();
    handle_agent_tool(
        &reqwest::Client::new(),
        &state,
        &cancel,
        "spawn_agent",
        &serde_json::json!({"task": "keep working"}),
    )
    .await;
    tokio::time::timeout(std::time::Duration::from_secs(5), accepted)
        .await
        .unwrap()
        .unwrap();

    let sent = handle_agent_tool(
        &reqwest::Client::new(),
        &state,
        &cancel,
        "send_agent",
        &serde_json::json!({"id": 1, "message": "duplicate turn"}),
    )
    .await;
    assert!(sent.success);
    assert!(sent.content.contains("queued"));
    assert_eq!(
        state.lock().await.subagents[0]
            .mailbox
            .front()
            .map(String::as_str),
        Some("duplicate turn")
    );

    let cancelled = handle_agent_tool(
        &reqwest::Client::new(),
        &state,
        &cancel,
        "cancel_agent",
        &serde_json::json!({"id": 1}),
    )
    .await;
    assert!(cancelled.success);
    let waited = handle_agent_tool(
        &reqwest::Client::new(),
        &state,
        &cancel,
        "wait_agent",
        &serde_json::json!({"id": 1}),
    )
    .await;
    assert!(!waited.success);
    assert!(waited.content.contains("cancelled"));
    let _ = release.send(());
    assert_eq!(
        state.lock().await.subagents[0].status,
        crate::app::SubAgentStatus::Cancelled
    );
}
