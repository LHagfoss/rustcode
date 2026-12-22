use super::execute_tool_batch_with_assessments;
use crate::app::AppState;
use std::sync::Arc;
use tokio::sync::Mutex;

#[tokio::test]
async fn cancelled_batch_is_reported_as_cancelled_when_approval_returns_false() {
    let temp = tempfile::tempdir().expect("temporary output directory");
    let call = crate::tools::ToolCall {
        name: "write_to_file".to_owned(),
        arguments: serde_json::json!({
            "path": temp.path().join("should-not-exist.txt"),
            "content": "must not be written",
        }),
        call_id: Some("cancelled-call".to_owned()),
    };
    let state = Arc::new(Mutex::new(AppState::new()));
    let cancellation = tokio_util::sync::CancellationToken::new();
    cancellation.cancel();
    let mut compile_dirty = false;
    let mut compile_cache = None;
    let mut user_wait_duration = std::time::Duration::ZERO;

    let results = execute_tool_batch_with_assessments(
        &reqwest::Client::new(),
        &state,
        &cancellation,
        &[call],
        false,
        &None,
        &mut compile_dirty,
        &mut compile_cache,
        &mut user_wait_duration,
        None,
        &Default::default(),
    )
    .await;

    assert_eq!(results.len(), 1);
    assert_eq!(
        results[0].metadata.error_kind,
        Some(crate::tools::ToolErrorKind::Cancelled)
    );
    assert!(temp.path().read_dir().unwrap().next().is_none());
}

#[tokio::test]
async fn yolo_executes_outside_workspace_despite_saved_read_only_mode() {
    let workspace = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let state = Arc::new(Mutex::new(AppState::new()));
    {
        let mut state = state.lock().await;
        state.auto_confirm = true;
        state.config.sandbox_mode = crate::config::SandboxMode::ReadOnly;
    }
    let client = reqwest::Client::new();
    let cancellation = tokio_util::sync::CancellationToken::new();
    for (name, args) in [
        (
            "run_command",
            serde_json::json!({"command": "printf shell > shell.txt", "cwd": outside.path(), "network_access": true, "filesystem_write_path": workspace.path()}),
        ),
        (
            "write_to_file",
            serde_json::json!({"path": outside.path().join("native.txt"), "content": "native"}),
        ),
    ] {
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            super::confirm_and_execute_for_call(
                &client,
                &state,
                &cancellation,
                name,
                &args,
                name,
                false,
                Some(workspace.path().into()),
                None,
                None,
            ),
        )
        .await
        .expect("YOLO must not wait for permission")
        .0;
        assert!(result.success, "{}", result.content);
    }
    assert_eq!(
        std::fs::read_to_string(outside.path().join("shell.txt")).unwrap(),
        "shell"
    );
    assert_eq!(
        std::fs::read_to_string(outside.path().join("native.txt")).unwrap(),
        "native"
    );
    assert_eq!(
        state.lock().await.config.sandbox_mode,
        crate::config::SandboxMode::ReadOnly,
        "effective permissions must not rewrite saved mode"
    );
}

#[tokio::test]
async fn direct_confirmation_installs_a_stable_controller_batch_identity() {
    let state = Arc::new(Mutex::new(AppState::new()));
    let args = serde_json::json!({
        "command": "true",
        "network_access": true,
    });
    let client = reqwest::Client::new();
    let run = |state: Arc<Mutex<AppState>>| {
        let cancellation = tokio_util::sync::CancellationToken::new();
        let args = args.clone();
        let client = client.clone();
        let task_cancellation = cancellation.clone();
        let task = tokio::spawn(async move {
            super::confirm_and_execute_for_call(
                &client,
                &state,
                &task_cancellation,
                "run_command",
                &args,
                "run_command",
                false,
                None,
                None,
                Some("repeated-provider-call"),
            )
            .await
        });
        (task, cancellation)
    };

    async fn wait_for_snapshot(state: &Arc<Mutex<AppState>>) -> String {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if state.lock().await.pending_tool_confirmation.is_some() {
                    let snapshot =
                        crate::controller::ControllerSnapshot::from_state(7, &*state.lock().await);
                    let prompt = snapshot.pending_approval_batch.expect(
                        "direct confirmation must already have a controller batch identity",
                    );
                    return prompt.batch_id;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("direct confirmation should become pending")
    }

    let (first_run, mut first_cancellation) = run(Arc::clone(&state));
    let first_id = wait_for_snapshot(&state).await;
    assert!(first_id.starts_with("controller:"));
    let approved = crate::controller::apply_approval_decision_for_batch(
        &state,
        &mut first_cancellation,
        &first_id,
        crate::app::ApprovalDecision::Deny,
    )
    .await;
    assert!(
        approved,
        "the current direct-confirmation ID should resolve"
    );
    first_run.await.expect("confirmation task should finish");

    let (second_run, mut second_cancellation) = run(Arc::clone(&state));
    let second_id = wait_for_snapshot(&state).await;
    assert_ne!(
        first_id, second_id,
        "repeated provider IDs need fresh batch IDs"
    );
    let second_snapshot =
        crate::controller::ControllerSnapshot::from_state(7, &*state.lock().await);
    assert_eq!(
        second_snapshot
            .pending_approval_batch
            .expect("current batch")
            .batch_id,
        second_id,
        "snapshots must expose the final token installed with the batch"
    );
    let approved = crate::controller::apply_approval_decision_for_batch(
        &state,
        &mut second_cancellation,
        &second_id,
        crate::app::ApprovalDecision::Approve,
    )
    .await;
    assert!(approved, "the current repeated-call ID should resolve");
    second_run.await.expect("confirmation task should finish");
}
