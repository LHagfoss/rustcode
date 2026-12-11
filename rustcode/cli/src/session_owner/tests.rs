use super::*;
use rustcode::app::{AppStatus, ChatMessage, PendingQuestion};
use rustcode::controller::ApprovalChoice;
use rustcode::network::AgentUiEvent;
use rustcode::remote::owner::{GatewayLink, InMemoryConnector, InMemoryGateway, OwnerMessage};
use rustcode::remote::{
    PromptDisposition, REMOTE_PROTOCOL_VERSION, ReceiptState, RemoteErrorCode, RemoteEvent,
    RemoteOperation, RemoteRequest, RemoteResponse, RemoteResult, RemoteSnapshot, ResyncReason,
    SessionCloseReason, SessionRegistration,
};
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const PROVIDER_TEXT: &str = "hello from provider";
const WAIT: Duration = Duration::from_secs(15);

/// A local streaming provider that counts the requests it receives. Every
/// response sends its text, then stays open until `release` is set.
struct FakeProvider {
    endpoint: String,
    requests: Arc<AtomicUsize>,
    release: tokio::sync::watch::Sender<bool>,
}

impl FakeProvider {
    async fn start(held: bool) -> Self {
        Self::start_mode(held, false).await
    }

    async fn start_mode(held: bool, failed: bool) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local provider");
        let endpoint = format!(
            "http://{}/v1/chat/completions",
            listener.local_addr().expect("provider address")
        );
        let requests = Arc::new(AtomicUsize::new(0));
        let (release, released) = tokio::sync::watch::channel(!held);
        let counter = Arc::clone(&requests);
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                counter.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(serve_stream(socket, released.clone(), failed));
            }
        });
        Self {
            endpoint,
            requests,
            release,
        }
    }

    fn requests(&self) -> usize {
        self.requests.load(Ordering::SeqCst)
    }

    fn release(&self) {
        let _ = self.release.send(true);
    }

    fn state(&self) -> AppState {
        use rustcode::config::{ApiProtocol, ModelProfile};
        let mut state = AppState::new();
        state.api_base_url = self.endpoint.clone();
        state.model_name = "remote-bridge-test".to_owned();
        state.config.models = vec![ModelProfile {
            name: state.model_name.clone(),
            url: self.endpoint.clone(),
            model: state.model_name.clone(),
            api_protocol: Some(ApiProtocol::ChatCompletions),
            context_window: Some(8_192),
            ..ModelProfile::default()
        }];
        state.record_function_calling_support(&self.endpoint, false);
        state.config.generate_session_titles = false;
        state
    }
}

async fn serve_stream(
    mut socket: tokio::net::TcpStream,
    mut released: tokio::sync::watch::Receiver<bool>,
    failed: bool,
) {
    let mut request = Vec::new();
    let mut buffer = [0_u8; 4_096];
    loop {
        let Ok(read) = socket.read(&mut buffer).await else {
            return;
        };
        if read == 0 {
            break;
        }
        request.extend_from_slice(&buffer[..read]);
        let Some(header_end) = request.windows(4).position(|window| window == b"\r\n\r\n") else {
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
    if failed {
        if released.wait_for(|released| *released).await.is_err() {
            return;
        }
        let body = r#"{"error":{"message":"test provider failure"}}"#;
        let _ = socket.write_all(format!("HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
        return;
    }
    let first =
        format!("data: {{\"choices\":[{{\"delta\":{{\"content\":\"{PROVIDER_TEXT}\"}}}}]}}\n\n");
    let last = concat!(
        "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
        "data: [DONE]\n\n"
    );
    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
    if socket
        .write_all(format!("{head}{:X}\r\n{first}\r\n", first.len()).as_bytes())
        .await
        .is_err()
    {
        return;
    }
    if released.wait_for(|released| *released).await.is_err() {
        return;
    }
    let _ = socket
        .write_all(format!("{:X}\r\n{last}\r\n0\r\n\r\n", last.len()).as_bytes())
        .await;
}

fn shared_owner(state: AppState, outbound_capacity: usize) -> (SessionOwner, InMemoryGateway) {
    let (connector, gateway) = InMemoryConnector::new(outbound_capacity, 4);
    (SessionOwner::new(state, Box::new(connector)), gateway)
}

/// Start a turn on the host.
async fn enter(owner: &mut SessionOwner, line: &str) {
    {
        let mut state = owner.app_state.lock().await;
        state.input_buffer = line.to_owned();
        state.cursor_position = line.len();
    }
    rustcode::app::handle_enter_with_ui_events(
        &owner.app_state,
        &owner.client,
        &mut owner.cancel_token,
        owner.events.clone(),
        &|| Vec::new(),
    )
    .await;
}

/// Register and return the link the gateway was handed, with the snapshot
/// that opened it.
async fn share(
    owner: &mut SessionOwner,
    gateway: &InMemoryGateway,
) -> (SessionRegistration, GatewayLink, Box<RemoteSnapshot>) {
    owner.register().await;
    owner.pass().await;
    let (registration, mut link) = gateway.accept().expect("the owner opened a link");
    let Ok(OwnerMessage::Register {
        registration: registered,
        snapshot,
    }) = link.messages.try_recv()
    else {
        panic!("a link opens with its registration");
    };
    assert_eq!(registered, registration);
    (registration, link, snapshot)
}

fn request(registration: &SessionRegistration, operation: RemoteOperation) -> RemoteRequest {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    RemoteRequest {
        authenticated_device_id: None,
        protocol_version: REMOTE_PROTOCOL_VERSION,
        request_id: format!("req-{}", NEXT.fetch_add(1, Ordering::Relaxed)),
        session_id: Some(registration.session_id.clone()),
        registration_epoch: Some(registration.registration_epoch),
        operation,
    }
}

/// Send `operation` and run the loop once: the owner's decision.
async fn send(
    owner: &mut SessionOwner,
    link: &GatewayLink,
    registration: &SessionRegistration,
    operation: RemoteOperation,
) -> RemoteResponse {
    let response = link
        .try_request(request(registration, operation))
        .expect("the command queue has room");
    owner.pass().await;
    response.await.expect("the owner replied")
}

fn rejection(response: &RemoteResponse) -> RemoteErrorCode {
    assert_eq!(response.receipt, Some(ReceiptState::Rejected));
    match &response.result {
        RemoteResult::Error(error) => error.code,
        other => panic!("expected a rejection, got {other:?}"),
    }
}

fn submit(prompt: &str) -> RemoteOperation {
    RemoteOperation::SubmitPrompt {
        prompt: prompt.to_owned(),
    }
}

/// Run the loop until `done` holds for the messages received so far.
async fn publish_until(
    owner: &mut SessionOwner,
    link: &mut GatewayLink,
    received: &mut Vec<OwnerMessage>,
    done: impl Fn(&[OwnerMessage]) -> bool,
) {
    tokio::time::timeout(WAIT, async {
        loop {
            owner.pass().await;
            while let Ok(message) = link.messages.try_recv() {
                received.push(message);
            }
            if done(received) {
                break;
            }
            tokio::time::sleep(PASS_INTERVAL).await;
        }
    })
    .await
    .expect("the bridge published what the test waits for");
}

fn events(messages: &[OwnerMessage]) -> Vec<(u64, RemoteEvent)> {
    messages
        .iter()
        .filter_map(|message| match message {
            OwnerMessage::Event(frame) => Some((frame.sequence, frame.event.clone())),
            _ => None,
        })
        .collect()
}

fn turn_ended(messages: &[OwnerMessage]) -> bool {
    events(messages)
        .iter()
        .any(|(_, event)| matches!(event, RemoteEvent::TurnFinished { .. }))
}

#[tokio::test]
async fn registering_again_keeps_the_same_registration() {
    let (mut owner, gateway) = shared_owner(AppState::new(), 16);
    let (registration, _link, snapshot) = share(&mut owner, &gateway).await;
    assert_eq!(snapshot.sequence, 0);
    assert_eq!(snapshot.session.session_id, registration.session_id);

    owner.register().await;
    owner.pass().await;
    assert!(gateway.accept().is_none(), "no second link is opened");
    assert_eq!(owner.bridge.registration(), Some(&registration));
}

#[tokio::test]
async fn an_owner_without_a_gateway_says_why_it_is_not_shared() {
    let mut owner = SessionOwner::new(
        AppState::new(),
        Box::new(rustcode::remote::owner::NoGatewayConnector),
    );
    owner.register().await;
    assert!(!owner.bridge.is_shared());
    let reason = owner.bridge.take_stopped().expect("a reason");
    assert!(
        reason.contains("no remote gateway is available"),
        "{reason}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn attaching_during_generation_starts_no_second_turn() {
    let provider = FakeProvider::start(true).await;
    let (mut owner, gateway) = shared_owner(provider.state(), 256);
    enter(&mut owner, "say hello").await;
    tokio::time::timeout(WAIT, async {
        while owner.app_state.lock().await.current_response.is_empty() {
            tokio::time::sleep(PASS_INTERVAL).await;
        }
    })
    .await
    .expect("the terminal's turn is streaming");
    let (session_id, turn_id) = {
        let state = owner.app_state.lock().await;
        (
            state.active_session_id.clone(),
            state.active_turn_id.clone().expect("a running turn"),
        )
    };

    let (registration, mut link, snapshot) = share(&mut owner, &gateway).await;
    assert_eq!(registration.session_id, session_id);
    let turn = snapshot.turn.as_ref().expect("the snapshot shows the turn");
    assert_eq!(turn.turn_id, turn_id);
    assert_eq!(turn.live_response.text, PROVIDER_TEXT);
    {
        let state = owner.app_state.lock().await;
        assert_eq!(state.active_session_id, session_id);
        assert_eq!(state.active_turn_id.as_deref(), Some(turn_id.as_str()));
        assert!(state.orchestrator_running);
    }
    assert_eq!(provider.requests(), 1);

    provider.release();
    let mut received = Vec::new();
    publish_until(&mut owner, &mut link, &mut received, turn_ended).await;
    let published = events(&received);
    assert!(
        !published.iter().any(
            |(_, event)| matches!(event, RemoteEvent::TextDelta { text, .. } if !text.is_empty())
        ),
        "unexpected text after the snapshot: {published:?}"
    );
    let Some((
        _,
        RemoteEvent::TurnFinished {
            turn_id: Some(ended_id),
            timing: Some(timing),
        },
    )) = published.last()
    else {
        panic!("missing terminal timing: {published:?}");
    };
    assert_eq!(ended_id, &turn_id);
    assert_eq!(timing.turn_id, turn_id);
    assert_eq!(
        timing.outcome,
        Some(rustcode::remote::protocol::RemoteTurnOutcome::Completed)
    );
    assert!(
        timing.elapsed_work_ms.is_some()
            && timing.started_at.is_some()
            && timing.ended_at.is_some()
    );
    let registration = owner.bridge.registration().cloned().unwrap();
    let history = send(
        &mut owner,
        &link,
        &registration,
        RemoteOperation::GetHistory {
            cursor: None,
            limit: 40,
        },
    )
    .await;
    let RemoteResult::History(page) = history.result else {
        panic!("history response")
    };
    let assistant = page
        .messages
        .iter()
        .find(|message| message.role == "assistant")
        .unwrap();
    assert_eq!(assistant.turn.as_ref(), Some(timing));
    assert!(assistant.response_time_ms.is_some());
    for (index, (sequence, _)) in published.iter().enumerate() {
        assert_eq!(*sequence, index as u64 + 1);
    }
    assert_eq!(provider.requests(), 1, "one provider request in total");
    assert_eq!(owner.app_state.lock().await.active_session_id, session_id);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_remote_prompt_runs_once() {
    let provider = FakeProvider::start(false).await;
    let (mut owner, gateway) = shared_owner(provider.state(), 256);
    let (registration, mut link, _) = share(&mut owner, &gateway).await;

    let refused = send(&mut owner, &link, &registration, submit("/exit")).await;
    assert_eq!(rejection(&refused), RemoteErrorCode::UnsupportedOperation);
    assert_eq!(provider.requests(), 0);

    let accepted = send(&mut owner, &link, &registration, submit("from the phone")).await;
    assert_eq!(accepted.receipt, Some(ReceiptState::Applied));
    assert_eq!(
        accepted.result,
        RemoteResult::PromptAccepted {
            disposition: PromptDisposition::Started
        }
    );

    let mut received = Vec::new();
    publish_until(&mut owner, &mut link, &mut received, turn_ended).await;
    let published = events(&received);
    let started = published
        .iter()
        .filter(|(_, event)| matches!(event, RemoteEvent::TurnStarted { .. }))
        .count();
    let announced_by_snapshot = received.iter().any(|message| {
        matches!(message, OwnerMessage::Snapshot { snapshot, .. } if snapshot.turn.is_some())
    });
    if started == 1 {
        assert!(matches!(
            published.first(),
            Some((_, RemoteEvent::TurnStarted { turn_id: Some(_), prompt, timing: Some(_), .. })) if prompt.text == "from the phone"
        ));
    } else {
        assert!(started == 0 && announced_by_snapshot, "{published:?}");
    }
    let mut text = String::new();
    let mut deltas = 0;
    let mut after_answer = Vec::new();
    let mut answer_carried = false;
    for message in &received {
        match message {
            OwnerMessage::Snapshot { snapshot, .. } => {
                if let Some(turn) = &snapshot.turn {
                    text = if turn.live_response.text.is_empty() {
                        snapshot
                            .transcript
                            .iter()
                            .rev()
                            .find(|message| {
                                message.role == "assistant"
                                    && message
                                        .turn
                                        .as_ref()
                                        .is_some_and(|recorded| recorded.turn_id == turn.turn_id)
                            })
                            .map(|message| message.content.text.clone())
                            .unwrap_or_default()
                    } else {
                        turn.live_response.text.clone()
                    };
                    if text == PROVIDER_TEXT {
                        answer_carried = true;
                        after_answer.clear();
                    }
                }
            }
            OwnerMessage::Event(frame) => {
                if let RemoteEvent::TextDelta { text: delta, .. } = &frame.event {
                    deltas += 1;
                    if !delta.is_empty() {
                        after_answer.push(delta.clone());
                    }
                    text.push_str(delta);
                }
            }
            _ => {}
        }
    }
    assert!(
        text == PROVIDER_TEXT,
        "the response reached the client once: {text:?} in {deltas} deltas"
    );
    assert!(
        !answer_carried || after_answer.is_empty(),
        "no text followed the snapshot that carried the answer: {after_answer:?}"
    );

    let state = owner.app_state.lock().await;
    assert_eq!(provider.requests(), 1, "the prompt ran exactly once");
    assert_eq!(
        state
            .history
            .iter()
            .filter(|message| message.role == "user" && message.content == "from the phone")
            .count(),
        1
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_provider_failure_retains_authoritative_terminal_timing() {
    let provider = FakeProvider::start_mode(true, true).await;
    let (mut owner, gateway) = shared_owner(provider.state(), 64);
    let (_, mut link, _) = share(&mut owner, &gateway).await;
    enter(&mut owner, "fail this turn").await;
    let started = tokio::time::timeout(WAIT, owner.incoming.recv())
        .await
        .expect("turn starts")
        .expect("UI events open");
    assert!(matches!(started, AgentUiEvent::PromptStarted { .. }));
    owner.bridge.observe(&started);
    owner.pass().await;
    provider.release();
    let mut received = Vec::new();
    tokio::time::timeout(WAIT, async {
        loop {
            while let Ok(message) = link.messages.try_recv() {
                received.push(message);
            }
            if turn_ended(&received) {
                break;
            }
            let event = owner.incoming.recv().await.expect("UI events open");
            owner.bridge.observe(&event);
            owner.pass().await;
        }
    })
    .await
    .expect("failed turn is published");
    let failed = events(&received)
        .into_iter()
        .find_map(|(_, event)| match event {
            RemoteEvent::TurnFinished {
                timing: Some(timing),
                ..
            } => Some(timing),
            _ => None,
        })
        .expect("failed turn exports its timing");
    assert_eq!(
        failed.outcome,
        Some(rustcode::remote::protocol::RemoteTurnOutcome::Failed)
    );
    assert!(failed.ended_at.is_some() && failed.elapsed_work_ms.is_some());
    tokio::time::timeout(WAIT, async {
        while owner.app_state.lock().await.active_turn_id.is_some() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the failed turn releases its identity");
    let state = owner.app_state.lock().await;
    assert!(state.history.iter().any(|message| {
        message.turn.as_ref().is_some_and(|turn| {
            turn.turn_id == failed.turn_id
                && turn.outcome == Some(rustcode::app::TurnOutcome::Failed)
        })
    }));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_queue_and_steer_follow_the_running_turn_rules() {
    let provider = FakeProvider::start(true).await;
    let (mut owner, gateway) = shared_owner(provider.state(), 256);
    let (registration, mut link, _) = share(&mut owner, &gateway).await;
    let queue = || RemoteOperation::Queue {
        prompt: "afterwards".to_owned(),
    };
    let steer = || RemoteOperation::Steer {
        prompt: "change course".to_owned(),
    };

    let idle_queue = send(&mut owner, &link, &registration, queue()).await;
    assert_eq!(rejection(&idle_queue), RemoteErrorCode::NotRunning);
    let idle_steer = send(&mut owner, &link, &registration, steer()).await;
    assert_eq!(rejection(&idle_steer), RemoteErrorCode::NotRunning);

    enter(&mut owner, "terminal prompt").await;
    tokio::time::timeout(WAIT, async {
        while owner.app_state.lock().await.current_response.is_empty() {
            tokio::time::sleep(PASS_INTERVAL).await;
        }
    })
    .await
    .expect("the terminal's turn is streaming");
    let busy = send(&mut owner, &link, &registration, submit("now")).await;
    assert_eq!(rejection(&busy), RemoteErrorCode::Busy);
    let steerable = owner.app_state.lock().await.can_accept_steer();
    let steered = send(&mut owner, &link, &registration, steer()).await;
    if steerable {
        assert_eq!(steered.receipt, Some(ReceiptState::Applied));
    } else {
        assert_eq!(rejection(&steered), RemoteErrorCode::UnsupportedOperation);
        assert!(owner.app_state.lock().await.pending_steers.is_empty());
    }
    let queued = send(&mut owner, &link, &registration, queue()).await;
    assert_eq!(
        queued.result,
        RemoteResult::PromptAccepted {
            disposition: PromptDisposition::Queued
        }
    );
    {
        let state = owner.app_state.lock().await;
        assert_eq!(state.pending_queue, ["afterwards"]);
    }
    assert_eq!(provider.requests(), 1, "queueing starts nothing");

    provider.release();
    let turns = if steerable { 3 } else { 2 };
    let mut received = Vec::new();
    publish_until(&mut owner, &mut link, &mut received, |messages| {
        events(messages)
            .iter()
            .filter(|(_, event)| matches!(event, RemoteEvent::TurnFinished { .. }))
            .count()
            >= turns
    })
    .await;
    let finished = events(&received)
        .iter()
        .filter(|(_, event)| matches!(event, RemoteEvent::TurnFinished { .. }))
        .count();
    assert_eq!(finished, turns, "every accepted prompt ran exactly once");
    assert_eq!(provider.requests(), turns);
    let state = owner.app_state.lock().await;
    let prompts: Vec<&str> = state
        .history
        .iter()
        .filter(|message| message.role == "user")
        .map(|message| message.content.as_str())
        .collect();
    let expected: &[&str] = if steerable {
        &["terminal prompt", "change course", "afterwards"]
    } else {
        &["terminal prompt", "afterwards"]
    };
    assert_eq!(prompts, expected);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_remote_cancel_stops_only_the_turn_it_names() {
    let provider = FakeProvider::start(true).await;
    let (mut owner, gateway) = shared_owner(provider.state(), 256);
    let (registration, mut link, _) = share(&mut owner, &gateway).await;
    let cancel = |turn_id: &str| RemoteOperation::CancelTurn {
        turn_id: turn_id.to_owned(),
    };
    let streaming_turn = |owner: &SessionOwner| {
        let state = Arc::clone(&owner.app_state);
        async move {
            tokio::time::timeout(WAIT, async {
                loop {
                    let state = state.lock().await;
                    if !state.current_response.is_empty()
                        && let Some(turn_id) = state.active_turn_id.clone()
                    {
                        break turn_id;
                    }
                    drop(state);
                    tokio::time::sleep(PASS_INTERVAL).await;
                }
            })
            .await
            .expect("a turn is streaming")
        }
    };

    enter(&mut owner, "first").await;
    let first = streaming_turn(&owner).await;
    let stale = send(&mut owner, &link, &registration, cancel("turn:0:0")).await;
    assert_eq!(rejection(&stale), RemoteErrorCode::StaleTurn);
    assert!(owner.app_state.lock().await.orchestrator_running);

    let cancelled = send(&mut owner, &link, &registration, cancel(&first)).await;
    assert_eq!(cancelled.receipt, Some(ReceiptState::Applied));
    let mut received = Vec::new();
    publish_until(&mut owner, &mut link, &mut received, |messages| {
        events(messages).iter().any(|(_, event)| {
            matches!(event, RemoteEvent::TurnCancelled { turn_id , ..} if turn_id.as_deref() == Some(first.as_str()))
        }) || messages.iter().any(|message| matches!(message,
            OwnerMessage::Snapshot { snapshot, .. } if snapshot.last_turn.as_ref().is_some_and(|turn|
                turn.turn_id == first && turn.outcome == Some(rustcode::remote::protocol::RemoteTurnOutcome::Cancelled))))
    })
    .await;
    {
        let state = owner.app_state.lock().await;
        assert_eq!(state.active_turn_id, None);
    }

    tokio::time::timeout(WAIT, async {
        while owner.app_state.lock().await.orchestrator_running {
            tokio::time::sleep(PASS_INTERVAL).await;
        }
    })
    .await
    .expect("the cancelled turn unwinds");
    enter(&mut owner, "second").await;
    let second = streaming_turn(&owner).await;
    rustcode::app::stop_turn_keeping_draft(&owner.app_state, &mut owner.cancel_token).await;
    let token = owner.cancel_token.clone();
    let late = send(&mut owner, &link, &registration, cancel(&second)).await;
    assert_eq!(rejection(&late), RemoteErrorCode::StaleTurn);
    assert!(!token.is_cancelled());
}

#[tokio::test]
async fn a_full_outbound_queue_resyncs_without_stalling_the_loop() {
    let (mut owner, gateway) = shared_owner(AppState::new(), 3);
    let (_, mut link, _) = share(&mut owner, &gateway).await;
    let ask = |owner: &SessionOwner, text: &str| {
        let question = PendingQuestion::new(text.to_owned(), vec!["Yes".to_owned()], false);
        let id = question.id.clone();
        let state = Arc::clone(&owner.app_state);
        async move {
            state.lock().await.pending_question = Some(question);
            id
        }
    };

    let mut last_question = String::new();
    for round in 0..40 {
        last_question = ask(&owner, &format!("Question {round}?")).await;
        tokio::time::timeout(Duration::from_secs(1), owner.pass())
            .await
            .expect("a full link never blocks the loop");
    }

    let mut delivered = Vec::new();
    while let Ok(message) = link.messages.try_recv() {
        delivered.push(message);
    }
    assert_eq!(delivered.len(), 3, "the queue held its bound");
    let last_delivered = events(&delivered)
        .last()
        .map_or(0, |(sequence, _)| *sequence);

    owner.pass().await;
    let Ok(OwnerMessage::Snapshot { snapshot, resync }) = link.messages.try_recv() else {
        panic!("the owner resyncs with a snapshot");
    };
    assert_eq!(resync, Some(ResyncReason::Lagged));
    assert!(snapshot.sequence > last_delivered + 1);
    assert_eq!(
        snapshot
            .pending_question
            .as_ref()
            .map(|question| question.question_id.as_str()),
        Some(last_question.as_str())
    );
    assert!(link.messages.try_recv().is_err());

    let next_question = ask(&owner, "One more?").await;
    owner.pass().await;
    let mut resumed = Vec::new();
    while let Ok(message) = link.messages.try_recv() {
        resumed.push(message);
    }
    let resumed = events(&resumed);
    assert_eq!(resumed[0].0, snapshot.sequence + 1);
    assert!(matches!(
        &resumed[1],
        (_, RemoteEvent::QuestionRequested { question }) if question.question_id == next_question
    ));
}

#[tokio::test]
async fn closing_drops_the_registration_and_rejects_what_was_queued() {
    let (mut owner, gateway) = shared_owner(AppState::new(), 16);
    let (registration, mut link, _) = share(&mut owner, &gateway).await;

    let queued = link
        .try_request(request(&registration, submit("too late")))
        .expect("queued");
    owner.bridge.close(SessionCloseReason::SharingDisabled);

    let response = queued.await.expect("the owner replied");
    assert_eq!(rejection(&response), RemoteErrorCode::StaleSession);
    assert!(owner.bridge.registration().is_none());
    assert!(owner.app_state.lock().await.pending_queue.is_empty());
    assert_eq!(
        link.messages.recv().await,
        Some(OwnerMessage::Unregister {
            reason: SessionCloseReason::SharingDisabled
        })
    );
    assert_eq!(link.messages.recv().await, None, "the link is closed");
    assert!(
        link.try_request(request(&registration, submit("x")))
            .is_err()
    );

    let (again, new_link, _) = share(&mut owner, &gateway).await;
    assert_eq!(again.session_id, registration.session_id);
    assert!(again.registration_epoch > registration.registration_epoch);
    let old = new_link
        .try_request(request(&registration, submit("old epoch")))
        .expect("queued");
    owner.pass().await;
    assert_eq!(
        rejection(&old.await.expect("the owner replied")),
        RemoteErrorCode::StaleSession
    );
    assert!(owner.app_state.lock().await.pending_queue.is_empty());
}

#[tokio::test]
async fn a_session_switch_drops_the_registration_and_stays_private() {
    let (mut owner, gateway) = shared_owner(AppState::new(), 16);
    let (registration, mut link, _) = share(&mut owner, &gateway).await;

    let queued = link
        .try_request(request(&registration, submit("for the old thread")))
        .expect("queued");
    let new_session = "another-thread".to_owned();
    owner.app_state.lock().await.active_session_id = new_session.clone();
    assert_ne!(new_session, registration.session_id);
    owner.pass().await;

    assert_eq!(
        rejection(&queued.await.expect("the owner replied")),
        RemoteErrorCode::StaleSession
    );
    assert!(owner.app_state.lock().await.pending_queue.is_empty());
    assert!(owner.bridge.registration().is_none());
    assert_eq!(
        link.messages.recv().await,
        Some(OwnerMessage::Unregister {
            reason: SessionCloseReason::SessionChanged
        })
    );
    assert_eq!(link.messages.recv().await, None);

    owner
        .app_state
        .lock()
        .await
        .history
        .push(ChatMessage::new("user", "private"));
    owner.pass().await;
    assert!(gateway.accept().is_none());

    let (again, _link, snapshot) = share(&mut owner, &gateway).await;
    assert_eq!(again.session_id, new_session);
    assert_eq!(snapshot.session.session_id, new_session);
    assert!(again.registration_epoch > registration.registration_epoch);
}

fn pending_question(state: &mut AppState) -> (String, tokio::sync::oneshot::Receiver<String>) {
    let question = PendingQuestion::new(
        "Proceed?".to_owned(),
        vec!["Yes".to_owned(), "No".to_owned()],
        false,
    );
    let id = question.id.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    state.status = AppStatus::AwaitingQuestion;
    state.pending_question = Some(question);
    state.question_response = Some(tx);
    (id, rx)
}

#[tokio::test]
async fn remote_commands_and_question_cancel_pass_through_the_owner_loop() {
    let (mut owner, gateway) = shared_owner(AppState::new(), 64);
    let (registration, link, snapshot) = share(&mut owner, &gateway).await;
    assert!(
        snapshot
            .capabilities
            .iter()
            .any(|value| value == "execute_command")
    );
    let (question_id, answered) = pending_question(&mut *owner.app_state.lock().await);
    let old_token = owner.cancel_token.clone();
    let response = send(
        &mut owner,
        &link,
        &registration,
        RemoteOperation::ExecuteCommand {
            command: "/status".into(),
        },
    )
    .await;
    assert!(matches!(
        response.result,
        RemoteResult::CommandExecuted { output, .. } if output.contains("Turn: active")
    ));
    assert!(owner.app_state.lock().await.pending_question.is_some());
    let response = send(
        &mut owner,
        &link,
        &registration,
        RemoteOperation::CancelQuestion {
            question_id: question_id.clone(),
        },
    )
    .await;
    assert_eq!(response.receipt, Some(ReceiptState::Applied));
    assert!(matches!(
        response.result,
        RemoteResult::QuestionCancelled { .. }
    ));
    assert_eq!(answered.await.unwrap(), "User cancelled prompt.");
    assert!(old_token.is_cancelled());
    assert!(!owner.cancel_token.is_cancelled());
    assert!(owner.app_state.lock().await.pending_question.is_none());
    let stale = send(
        &mut owner,
        &link,
        &registration,
        RemoteOperation::CancelQuestion { question_id },
    )
    .await;
    assert_eq!(rejection(&stale), RemoteErrorCode::StaleQuestion);
}

#[tokio::test]
async fn a_late_denial_cannot_undo_a_remote_approval() {
    let (mut owner, gateway) = shared_owner(AppState::new(), 64);
    let (registration, link, _) = share(&mut owner, &gateway).await;
    let (tx, mut decided) = tokio::sync::oneshot::channel();
    {
        let mut state = owner.app_state.lock().await;
        state.status = AppStatus::AwaitingToolConfirmation;
        state.pending_tool_confirmation = Some(Vec::new());
        state.pending_approval_batch_id = Some("batch-1".to_owned());
        state.tool_confirmation_response = Some(tx);
    }
    let resolve = |choice| RemoteOperation::ResolveApproval {
        batch_id: "batch-1".to_owned(),
        choice,
    };

    let approved = send(
        &mut owner,
        &link,
        &registration,
        resolve(ApprovalChoice::Approve),
    )
    .await;
    assert_eq!(approved.receipt, Some(ReceiptState::Applied));
    let token = owner.cancel_token.clone();
    assert_eq!(
        decided.try_recv(),
        Ok(rustcode::app::ToolConfirmationResponse::Approve)
    );
    let second = send(
        &mut owner,
        &link,
        &registration,
        resolve(ApprovalChoice::Deny),
    )
    .await;
    assert_eq!(rejection(&second), RemoteErrorCode::StaleApproval);
    assert!(!token.is_cancelled(), "the approved turn keeps running");
}
