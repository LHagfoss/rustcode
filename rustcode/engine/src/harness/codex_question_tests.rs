use super::*;
use crate::harness::session::test_support::pipe;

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
