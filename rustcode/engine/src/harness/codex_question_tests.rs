use super::*;
use crate::harness::session::test_support::pipe;

#[test]
fn question_field_keeps_each_question_and_its_options_in_order() {
    let state = Mutex::new(State {
        codex_thread_id: Some("thr_1".to_owned()),
        turn_id: Some("turn_1".to_owned()),
        ..State::default()
    });
    let batch = questions::async_question_batch(
        &state,
        "item/completed",
        &json!({"threadId": "thr_1", "turnId": "turn_1", "item": {
            "type": "agentMessage", "id": "m1", "text": "Choose both",
            "questions": [
                {"id": "database", "title": "Database?", "options": ["Postgres", "SQLite"]},
                {"id": "tests", "question": "Tests?", "options": [
                    {"label": "Yes", "description": "Run tests"},
                    {"label": "No", "description": "Skip tests"}
                ]}
            ]
        }}),
    )
    .unwrap();
    assert_eq!(batch.question_ids, ["database", "tests"]);
    assert_eq!(batch.prompts[0].text, "Database?");
    assert_eq!(batch.prompts[1].text, "Tests?");
    assert_eq!(batch.prompts[0].options, ["Postgres", "SQLite"]);
    assert_eq!(batch.prompts[1].options, ["Yes", "No"]);
    assert_eq!(batch.prompts[1].descriptions, ["Run tests", "Skip tests"]);
}

#[tokio::test]
async fn live_question_batch_reaches_codex_with_each_id_and_answer() {
    use agent_client_protocol::schema::v1::{ContentBlock, StopReason, TextContent};

    let (mut thread, mut seen) = super::tests::start(
        super::tests::Script::AsyncQuestionBatch,
        Some("question_option_0"),
        super::super::session::StartOptions::default(),
    )
    .await;
    let prompt = vec![ContentBlock::Text(TextContent::new("choose"))];
    assert_eq!(
        thread.session.prompt(prompt).await.unwrap(),
        StopReason::EndTurn
    );
    let first = serde_json::to_value(thread.permissions.try_recv().unwrap()).unwrap();
    let second = serde_json::to_value(thread.permissions.try_recv().unwrap()).unwrap();
    assert_eq!(
        first["toolCall"]["rawInput"]["options"],
        json!(["Postgres", "SQLite"])
    );
    assert_eq!(
        second["toolCall"]["rawInput"]["options"],
        json!(["Yes", "No"])
    );
    let mut steers = Vec::new();
    while let Ok((method, params)) = seen.try_recv() {
        if method == "turn/steer" {
            steers.push(params);
        }
    }
    assert_eq!(steers.len(), 1);
    assert_eq!(
        steers[0]["input"][0]["text"],
        "Database? [database]: Postgres\nTests? [tests]: Yes"
    );
    assert!(
        crate::harness::session::test_support::drain(&mut thread.updates)
            .iter()
            .all(|update| update
                .pointer("/_meta/rustcode/followUpQuestions")
                .is_none())
    );
}

#[tokio::test]
async fn completed_turn_retains_questions_from_distinct_items_in_order() {
    let ((peer, _our_incoming), (_theirs, _their_incoming)) = pipe();
    let (waiter, ended) = oneshot::channel();
    let state = Arc::new(Mutex::new(State {
        codex_thread_id: Some("thr_1".to_owned()),
        turn_id: Some("turn_1".to_owned()),
        waiter: Some(waiter),
        ..State::default()
    }));
    let (incoming, messages) = mpsc::unbounded_channel();
    let (out, mut outputs) = mpsc::unbounded_channel();
    let task = tokio::spawn(relay(messages, peer, state, out));
    for (item, id, question, options) in [
        ("m1", "database", "Database?", json!(["Postgres", "SQLite"])),
        ("m1", "database", "Database?", json!(["Postgres", "SQLite"])),
        ("m2", "tests", "Tests?", json!(["Yes", "No"])),
    ] {
        incoming
            .send(Incoming::Notification {
                method: "item/completed".to_owned(),
                params: json!({"threadId": "thr_1", "turnId": "turn_1", "item": {
                    "type": "agentMessage", "id": item, "text": question,
                    "questions": [{"id": id, "title": question, "options": options}]
                }}),
            })
            .unwrap();
    }
    incoming
        .send(Incoming::Notification {
            method: "turn/completed".to_owned(),
            params: json!({"threadId": "thr_1", "turn": {"id": "turn_1", "status": "completed"}}),
        })
        .unwrap();
    drop(incoming);
    task.await.unwrap();
    assert!(matches!(ended.await.unwrap(), TurnEnd::Completed));
    let mut batches = Vec::new();
    while let Ok(output) = outputs.try_recv() {
        if let Output::Update(update) = output {
            let value = serde_json::to_value(update).unwrap();
            if let Some(batch) = value.pointer("/_meta/rustcode/followUpQuestions") {
                batches.push(batch.clone());
            }
        }
    }
    assert_eq!(batches.len(), 1);
    let batch = batches[0].as_array().unwrap();
    assert_eq!(batch.len(), 2);
    assert_eq!(
        (batch[0]["id"].as_str(), batch[1]["id"].as_str()),
        (Some("database"), Some("tests"))
    );
    assert_eq!(
        batch[0]["request"]["toolCall"]["rawInput"]["options"],
        json!(["Postgres", "SQLite"])
    );
    assert_eq!(
        batch[1]["request"]["toolCall"]["rawInput"]["options"],
        json!(["Yes", "No"])
    );
    assert_eq!(
        batch[0]["request"]["toolCall"]["toolCallId"],
        "question:m1:0"
    );
    assert_eq!(
        batch[1]["request"]["toolCall"]["toolCallId"],
        "question:m2:0"
    );
}

#[tokio::test]
async fn registered_permission_can_forward_its_answer_after_completion_starts() {
    use agent_client_protocol::schema::v1::{
        RequestPermissionOutcome, RequestPermissionResponse, SelectedPermissionOutcome,
    };
    let ((peer, _our_incoming), (_theirs, _their_incoming)) = pipe();
    let (waiter, _ended) = oneshot::channel();
    let cancel = tokio_util::sync::CancellationToken::new();
    let state = Arc::new(Mutex::new(State {
        codex_thread_id: Some("thr_1".to_owned()),
        turn_id: Some("turn_1".to_owned()),
        waiter: Some(waiter),
        async_question_cancel: cancel.clone(),
        ..State::default()
    }));
    let batch = questions::async_question_batch(
        &state,
        "item/completed",
        &json!({
            "threadId": "thr_1", "turnId": "turn_1", "item": {
                "type": "agentMessage", "id": "m1", "text": "Choose",
                "questions": [{"id": "q1", "title": "Choose", "options": ["One", "Two"]}]
            }
        }),
    )
    .unwrap();
    lock(&state).pending_async_questions.push(batch.clone());
    let (out, mut outputs) = mpsc::unbounded_channel();
    let mut task = Box::pin(questions::ask_async_user(
        peer,
        Arc::clone(&state),
        out,
        batch,
        cancel.clone(),
    ));
    std::future::poll_fn(|cx| {
        assert!(std::future::Future::poll(task.as_mut(), cx).is_pending());
        std::task::Poll::Ready(())
    })
    .await;
    let Output::Permission {
        reply,
        cancellation: Some(cancellation),
        ..
    } = outputs.try_recv().unwrap()
    else {
        panic!("expected a cancellable question");
    };
    cancellation.registered.send(()).unwrap();
    cancel.cancel();
    std::future::poll_fn(|cx| {
        assert!(std::future::Future::poll(task.as_mut(), cx).is_pending());
        std::task::Poll::Ready(())
    })
    .await;
    reply
        .send(RequestPermissionResponse::new(
            RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new("question_option_1")),
        ))
        .unwrap();
    task.await;
    assert_eq!(
        lock(&state).pending_async_questions[0].answers[0].as_deref(),
        Some("Two")
    );
}
