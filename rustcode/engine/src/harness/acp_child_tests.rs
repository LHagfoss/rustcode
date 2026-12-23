//! The ACP adapter against a fake ACP agent in process.

use super::*;
use crate::harness::HarnessKind;
use crate::harness::session::test_support::{drain, harness, kinds, pipe, thread};
use crate::harness::session::{Adapter, StartOptions};
use agent_client_protocol::schema::v1::TextContent;

fn options(effort: &str) -> Value {
    options_for("sonnet", effort)
}

/// The models the fake agent lists, in its own order.
const CATALOG: [&str; 5] = ["sonnet", "opus", "haiku", "titan", "nova"];

/// The thought levels `model` offers, in the agent's own (unordered) order.
fn efforts_of(model: &str) -> Value {
    match model {
        "opus" => json!([
            {"value": "max", "name": "Max"},
            {"value": "off", "name": "Off"},
            {"value": "default", "name": "Default"}
        ]),
        "haiku" => json!([]),
        "titan" => json!([
            {"value": "low", "name": "Low"},
            {"value": "minimal", "name": "Minimal"}
        ]),
        "nova" => json!([
            {"value": "xhigh", "name": "xHigh"},
            {"value": "high", "name": "High"}
        ]),
        _ => json!([
            {"value": "high", "name": "High"},
            {"value": "medium", "name": "Medium"},
            {"value": "low", "name": "Low"}
        ]),
    }
}

/// The level `model` starts on.
fn starts_at(model: &str) -> &'static str {
    match model {
        "opus" => "default",
        "haiku" => "",
        "titan" => "low",
        "nova" => "high",
        _ => "medium",
    }
}

/// The fake agent's options with `model` running on `effort`, as an ACP agent
/// reports the thought levels of the model the session runs.
fn options_for(model: &str, effort: &str) -> Value {
    let efforts = efforts_of(model);
    let models = CATALOG
        .iter()
        .map(|id| {
            let name = format!("{}{}", id[..1].to_uppercase(), &id[1..]);
            json!({"value": id, "name": name})
        })
        .collect::<Vec<_>>();
    let mut options = vec![json!(
        {"id": "model", "name": "Model", "category": "model", "type": "select",
         "currentValue": model, "options": models}
    )];
    if !efforts.as_array().is_some_and(Vec::is_empty) {
        options.push(json!(
            {"id": "thinking", "name": "Thinking", "category": "thought_level", "type": "select",
             "currentValue": effort, "options": efforts}
        ));
    }
    options.push(json!(
        {"id": "mode", "name": "Mode", "type": "select", "currentValue": "default",
         "options": [{"value": "default", "name": "Default"}]}
    ));
    Value::Array(options)
}

/// What the fake agent advertises and does.
#[derive(Clone, Copy)]
pub(crate) struct Fake {
    /// `sessionCapabilities.systemPrompt`: takes RustCode's text appended to
    /// its own system prompt, as `claude-agent-acp` does.
    system_prompt: bool,
    /// Echo the prompt it was given back as `user_message_chunk`, as pi-acp
    /// and OpenCode do.
    echo: bool,
    prompt_steering: bool,
    legacy_models: bool,
}

impl Fake {
    /// The fake as other test modules use it.
    pub(crate) fn echo(echo: bool) -> Self {
        Self {
            system_prompt: true,
            echo,
            prompt_steering: false,
            legacy_models: false,
        }
    }
}

impl Default for Fake {
    fn default() -> Self {
        Self {
            system_prompt: true,
            echo: false,
            prompt_steering: false,
            legacy_models: false,
        }
    }
}

fn legacy_options(model: &str, effort: &str) -> Value {
    let grok_effort = if model == "grok-4.7" { effort } else { "high" };
    json!({
        "sessionId": "child-1",
        "models": {
            "currentModelId": model,
            "availableModels": [
                {
                    "modelId": "grok-4.7",
                    "name": "Grok 4.7",
                    "_meta": {
                        "supportsReasoningEffort": true,
                        "reasoningEffort": grok_effort,
                        "reasoningEfforts": [
                            {"id": "xhigh", "value": "xhigh", "label": "Extra High"},
                            {"id": "high", "value": "high", "label": "High", "default": true},
                            {"id": "medium", "value": "medium", "label": "Medium"},
                            {"id": "low", "value": "low", "label": "Low"}
                        ]
                    }
                },
                {
                    "modelId": "grok-4.5",
                    "name": "Grok 4.5",
                    "_meta": {"supportsReasoningEffort": false}
                }
            ]
        },
        "configOptions": [
            {
                "id": "model",
                "name": "Model",
                "category": "model",
                "type": "select",
                "currentValue": model,
                "options": [
                    {"value": "grok-4.7", "name": "Grok 4.7"},
                    {"value": "grok-4.5", "name": "Grok 4.5"}
                ]
            }
        ]
    })
}

/// A fake ACP agent. Every request and notification it gets is reported on
/// `seen`; `stubborn` makes it ignore `session/cancel`.
async fn fake_agent(
    peer: Arc<RpcPeer>,
    mut incoming: mpsc::UnboundedReceiver<Incoming>,
    seen: mpsc::UnboundedSender<(String, Value)>,
    fake: Fake,
) {
    let update = |session: &str, update: Value| json!({"sessionId": session, "update": update});
    let mut cancelled = Vec::new();
    // The model the session runs: a real agent reports the thought levels of
    // that model, so an effort change answers with its list, not another's.
    let mut model = "sonnet".to_owned();
    let mut legacy_model = "grok-4.7".to_owned();
    let mut legacy_effort = "high".to_owned();
    while let Some(message) = incoming.recv().await {
        let (id, method, params) = match message {
            Incoming::Request { id, method, params } => (Some(id), method, params),
            Incoming::Notification { method, params } => (None, method, params),
            Incoming::Barrier(done) => {
                let _ = done.send(());
                continue;
            }
        };
        let _ = seen.send((method.clone(), params.clone()));
        let Some(id) = id else {
            if method == "session/cancel" {
                for id in cancelled.drain(..) {
                    peer.respond(id, Ok(json!({"stopReason": "cancelled"})));
                }
            }
            continue;
        };
        match method.as_str() {
            "initialize" => {
                let mut capabilities = json!({
                    "loadSession": true, "promptCapabilities": {"image": true},
                    "mcpCapabilities": {"http": true},
                });
                if fake.system_prompt {
                    capabilities["sessionCapabilities"] = json!({"systemPrompt": {}});
                }
                let mut initialized =
                    json!({"protocolVersion": 1, "agentCapabilities": capabilities});
                if !fake.prompt_steering {
                    initialized["_meta"] = json!({"steering": {"supported": true}});
                }
                peer.respond(id, Ok(initialized));
            }
            // As claude-agent-acp: injected into a running turn, else the
            // client should send a prompt.
            "_session/steering" => peer.respond(
                id,
                Ok(json!({"outcome": if cancelled.is_empty() { "promptRequired" } else { "injected" }})),
            ),
            "session/new" => {
                let payload = if fake.legacy_models {
                    legacy_options(&legacy_model, &legacy_effort)
                } else {
                    json!({"sessionId": "child-1", "configOptions": options("medium")})
                };
                peer.respond(id, Ok(payload));
                // Like Pi, a startup banner outside any turn. It must not reach the thread.
                peer.notify(
                    "session/update",
                    update(
                        "child-1",
                        json!({"sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": "banner"}}),
                    ),
                );
            }
            "session/load" => {
                // A real agent replays the history before answering.
                peer.notify(
                    "session/update",
                    update(
                        "child-1",
                        json!({"sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": "old reply"}}),
                    ),
                );
                peer.respond(id, Ok(json!({"configOptions": options("medium")})));
            }
            "session/set_model" => {
                if fake.legacy_models {
                    if let Some(next) = params["modelId"].as_str() {
                        legacy_model = next.to_owned();
                    }
                    if let Some(effort) = params["_meta"]["reasoningEffort"].as_str() {
                        legacy_effort = effort.to_owned();
                    }
                    peer.respond(id, Ok(json!({})));
                } else {
                    peer.respond(id, Err(RpcError::method_not_found("session/set_model")));
                }
            }
            "session/set_config_option" => {
                let value = params["value"].as_str().unwrap_or("low");
                if fake.legacy_models {
                    if params["configId"] == "model" {
                        legacy_model = value.to_owned();
                        if legacy_model == "grok-4.5" {
                            legacy_effort = "high".to_owned();
                        }
                    }
                    peer.respond(id, Ok(legacy_options(&legacy_model, &legacy_effort)));
                    continue;
                }
                // Another model, as a real agent answers: its own efforts, and
                // the level it starts on.
                let answer = if params["configId"] == "model" {
                    model = value.to_owned();
                    options_for(value, starts_at(value))
                } else {
                    options_for(&model, value)
                };
                peer.respond(id, Ok(json!({"configOptions": answer})))
            }
            "session/prompt" => {
                if fake.prompt_steering && !cancelled.is_empty() {
                    peer.respond(id, Ok(json!({"stopReason": "end_turn"})));
                    continue;
                }
                if fake.echo && let Some(echoed) = params["prompt"][0]["text"].as_str() {
                    peer.notify(
                        "session/update",
                        update(
                            "child-1",
                            json!({"sessionUpdate": "user_message_chunk",
                            "content": {"type": "text", "text": echoed}}),
                        ),
                    );
                }
                let last = params["prompt"].as_array().and_then(|blocks| blocks.last());
                let text = last
                    .and_then(|block| block["text"].as_str())
                    .unwrap_or_default()
                    .to_owned();
                if text == "wait" {
                    cancelled.push(id);
                    continue;
                }
                peer.notify(
                    "session/update",
                    update(
                        "child-1",
                        json!({"sessionUpdate": "agent_thought_chunk",
                        "content": {"type": "text", "text": "hmm"}}),
                    ),
                );
                peer.notify(
                    "session/update",
                    update(
                        "child-1",
                        json!({"sessionUpdate": "tool_call", "toolCallId": "t1",
                        "title": "Write notes.md", "kind": "edit", "status": "pending"}),
                    ),
                );
                let permission = peer
                    .request(
                        "session/request_permission",
                        json!({"sessionId": "child-1",
                            "toolCall": {"toolCallId": "t1", "title": "Write notes.md"},
                            "options": [
                                {"optionId": "allow", "name": "Allow", "kind": "allow_once"},
                                {"optionId": "reject", "name": "Reject", "kind": "reject_once"}]}),
                    )
                    .await;
                let _ = seen.send((
                    "permission answer".into(),
                    permission.unwrap_or(Value::Null),
                ));
                let read = peer
                    .request(
                        "fs/read_text_file",
                        json!({"sessionId": "child-1", "path": "/etc/hosts"}),
                    )
                    .await;
                let _ = seen.send((
                    "fs answer".into(),
                    json!(read.err().map(|error| error.code)),
                ));
                peer.notify(
                    "session/update",
                    update(
                        "child-1",
                        json!({"sessionUpdate": "tool_call_update", "toolCallId": "t1",
                        "status": "completed"}),
                    ),
                );
                peer.notify(
                    "session/update",
                    update(
                        "child-1",
                        json!({"sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": "Wrote it."}}),
                    ),
                );
                peer.notify(
                    "session/update",
                    update(
                        "child-1",
                        json!({"sessionUpdate": "usage_update", "used": 900, "size": 200000}),
                    ),
                );
                peer.respond(id, Ok(json!({"stopReason": "end_turn"})));
            }
            other => peer.respond(id, Err(RpcError::method_not_found(other))),
        }
    }
}

pub(crate) async fn start(
    choice: Option<&str>,
    options: StartOptions,
) -> (
    crate::harness::session::test_support::Thread,
    mpsc::UnboundedReceiver<(String, Value)>,
) {
    start_with(Fake::default(), choice, options).await
}

async fn start_with(
    fake: Fake,
    choice: Option<&str>,
    options: StartOptions,
) -> (
    crate::harness::session::test_support::Thread,
    mpsc::UnboundedReceiver<(String, Value)>,
) {
    start_named("fake-acp", fake, choice, options).await
}

/// A thread on the fake agent under `id`, so tests that read what the engine
/// learned for a harness do not race each other.
async fn start_named(
    id: &str,
    fake: Fake,
    choice: Option<&str>,
    options: StartOptions,
) -> (
    crate::harness::session::test_support::Thread,
    mpsc::UnboundedReceiver<(String, Value)>,
) {
    start_thread(id, "test-thread", fake, choice, options).await
}

/// `start_named` on a thread with a session id of its own, for a test that
/// reads the thread's status while others run beside it.
pub(crate) async fn start_thread(
    id: &str,
    session_id: &str,
    fake: Fake,
    choice: Option<&str>,
    options: StartOptions,
) -> (
    crate::harness::session::test_support::Thread,
    mpsc::UnboundedReceiver<(String, Value)>,
) {
    let harness = harness(id, HarnessKind::Acp);
    let ((ours, our_incoming), (theirs, their_incoming)) = pipe();
    let (seen_tx, seen) = mpsc::unbounded_channel();
    tokio::spawn(fake_agent(theirs, their_incoming, seen_tx, fake));
    let thread = crate::harness::session::test_support::with_record_named(
        &harness,
        session_id,
        crate::harness::store::HarnessRecord::new(&harness.id, std::env::temp_dir()),
        choice,
    );
    let adapter = Adapter::connect(
        &harness,
        ours,
        our_incoming,
        None,
        &std::env::temp_dir(),
        options,
        thread.session.output(),
    )
    .await
    .expect("the fake agent starts");
    thread.session.attach(adapter).await;
    (thread, seen)
}

/// A thread on the fake agent whose client is `wrap`ped, for a test that
/// answers where the client itself does not (a paired device).
pub(crate) async fn start_shared(
    id: &str,
    session_id: &str,
    fake: Fake,
    wrap: impl FnOnce(
        Arc<dyn crate::harness::session::ClientSink>,
    ) -> Arc<dyn crate::harness::session::ClientSink>,
) -> crate::harness::session::test_support::Thread {
    let harness = harness(id, HarnessKind::Acp);
    let ((ours, our_incoming), (theirs, their_incoming)) = pipe();
    let (seen_tx, _seen) = mpsc::unbounded_channel();
    tokio::spawn(fake_agent(theirs, their_incoming, seen_tx, fake));
    let thread = crate::harness::session::test_support::thread_with_pending_client(
        &harness, session_id, wrap,
    );
    let adapter = Adapter::connect(
        &harness,
        ours,
        our_incoming,
        None,
        &std::env::temp_dir(),
        StartOptions::default(),
        thread.session.output(),
    )
    .await
    .expect("the fake agent starts");
    thread.session.attach(adapter).await;
    thread
}

/// The adapter of a session on the fake agent, for what a listing does before
/// any thread owns it.
async fn adapter_with(fake: Fake) -> (Adapter, mpsc::UnboundedReceiver<(String, Value)>) {
    adapter_named("fake-acp-listing", fake).await
}

async fn adapter_named(
    id: &str,
    fake: Fake,
) -> (Adapter, mpsc::UnboundedReceiver<(String, Value)>) {
    let harness = harness(id, HarnessKind::Acp);
    let ((ours, our_incoming), (theirs, their_incoming)) = pipe();
    let (seen_tx, seen) = mpsc::unbounded_channel();
    tokio::spawn(fake_agent(theirs, their_incoming, seen_tx, fake));
    let thread = thread(&harness, None);
    let adapter = Adapter::connect(
        &harness,
        ours,
        our_incoming,
        None,
        &std::env::temp_dir(),
        StartOptions::default(),
        thread.session.output(),
    )
    .await
    .expect("the fake agent starts");
    (adapter, seen)
}

pub(super) fn requests(
    seen: &mut mpsc::UnboundedReceiver<(String, Value)>,
) -> Vec<(String, Value)> {
    let mut all = Vec::new();
    while let Ok(entry) = seen.try_recv() {
        all.push(entry);
    }
    all
}

fn text(text: &str) -> Vec<ContentBlock> {
    vec![ContentBlock::Text(TextContent::new(text))]
}

#[tokio::test]
async fn updates_and_permissions_are_relayed() {
    let (mut thread, mut seen) = start(Some("allow"), StartOptions::default()).await;
    assert_eq!(
        thread.session.prompt(text("write notes")).await,
        Ok(StopReason::EndTurn)
    );
    let updates = drain(&mut thread.updates);
    assert_eq!(
        kinds(&updates),
        [
            "agent_thought_chunk",
            "tool_call",
            "tool_call_update",
            "agent_message_chunk",
            "usage_update"
        ]
    );
    assert_eq!(updates[3]["content"]["text"], "Wrote it.");
    assert_eq!(updates[4]["used"], 900);
    assert_eq!(
        thread.session.record().usage.as_ref(),
        Some(&updates[4]),
        "the agent's usage is kept for session/load"
    );

    let history = thread.session.history();
    let roles = history
        .iter()
        .map(|message| message.role.as_str())
        .collect::<Vec<_>>();
    assert_eq!(roles, ["user", "assistant", "tool", "assistant"]);
    assert_eq!(history[1].content, "<think>hmm</think>");
    let replayed = crate::harness::transcript::replay(&history, None)
        .into_iter()
        .map(|update| serde_json::to_value(update).unwrap())
        .collect::<Vec<_>>();
    let call = replayed
        .iter()
        .find(|update| update["sessionUpdate"] == "tool_call")
        .unwrap();
    assert_eq!(call["title"], "Write notes.md");
    assert_eq!(call["kind"], "edit");
    assert_eq!(call["status"], "completed");

    let permission = thread.permissions.try_recv().unwrap();
    assert_eq!(
        permission.tool_call.fields.title.as_deref(),
        Some("Write notes.md")
    );
    let requests = requests(&mut seen);
    let answer = requests
        .iter()
        .find(|(method, _)| method == "permission answer")
        .unwrap();
    assert_eq!(
        answer.1,
        json!({"outcome": {"outcome": "selected", "optionId": "allow"}})
    );
    let fs = requests
        .iter()
        .find(|(method, _)| method == "fs answer")
        .unwrap();
    assert_eq!(fs.1, json!(-32601), "file system requests are refused");
    let initialize = requests
        .iter()
        .find(|(method, _)| method == "initialize")
        .unwrap();
    assert_eq!(
        initialize.1["clientCapabilities"],
        json!({
            "fs": {"readTextFile": false, "writeTextFile": false},
            "terminal": false,
            "_meta": {"jetbrains": {"air": {"version": 1, "capabilities": ["asyncTasks"]}}},
        })
    );
    let prompt = requests
        .iter()
        .find(|(method, _)| method == "session/prompt")
        .unwrap();
    assert_eq!(prompt.1["sessionId"], "child-1");
}

#[tokio::test]
async fn model_and_thought_level_become_model_and_effort() {
    let (thread, mut seen) = start(
        None,
        StartOptions {
            effort: Some("high".into()),
            ..StartOptions::default()
        },
    )
    .await;
    let options = serde_json::to_value(thread.session.config_options().await).unwrap();
    let ids = options
        .as_array()
        .unwrap()
        .iter()
        .map(|option| option["id"].as_str().unwrap().to_owned())
        .collect::<Vec<_>>();
    assert_eq!(ids, ["model", "effort", "mode"]);
    assert_eq!(
        options[1]["currentValue"], "high",
        "the start effort applied"
    );
    let set = requests(&mut seen)
        .into_iter()
        .find(|(method, _)| method == "session/set_config_option")
        .unwrap();
    assert_eq!(set.1["configId"], "thinking");

    let options = thread
        .session
        .set_config("effort", json!("low"))
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(&options).unwrap()[1]["currentValue"],
        "low"
    );
    assert!(thread.session.set_config("nope", json!("x")).await.is_err());
    assert_eq!(thread.session.record().effort.as_deref(), Some("low"));
    assert_eq!(thread.session.record().model.as_deref(), Some("sonnet"));
}

/// The `model` config option switches a listing (or a thread) made.
fn model_switches(seen: &mut mpsc::UnboundedReceiver<(String, Value)>) -> Vec<Value> {
    requests(seen)
        .into_iter()
        .filter(|(method, params)| {
            method == "session/set_config_option" && params["configId"] == "model"
        })
        .map(|(_, params)| params["value"].clone())
        .collect()
}

fn listed(models: &[HarnessModel]) -> Vec<(&str, Vec<String>, Option<String>, bool)> {
    models
        .iter()
        .map(|model| {
            (
                model.id.as_str(),
                model.efforts.clone(),
                model.default_effort.clone(),
                model.efforts_unknown,
            )
        })
        .collect()
}

fn levels(levels: &[&str]) -> Vec<String> {
    levels.iter().map(|level| (*level).to_owned()).collect()
}

#[tokio::test]
async fn the_models_a_listing_probes_get_the_efforts_they_offer() {
    let (adapter, mut seen) = adapter_with(Fake::default()).await;
    let models = adapter.probed_models(&[], &[]).await;
    // ACP reports the thought levels of the model the session runs, so each
    // other model is selected to read its own; each set is ordered from no
    // thinking to the most, `default` first.
    assert_eq!(
        listed(&models),
        [
            (
                "sonnet",
                levels(&["low", "medium", "high"]),
                Some("medium".into()),
                false
            ),
            (
                "opus",
                levels(&["default", "off", "max"]),
                Some("default".into()),
                false
            ),
            ("haiku", Vec::new(), None, false),
            (
                "titan",
                levels(&["minimal", "low"]),
                Some("low".into()),
                false
            ),
            (
                "nova",
                levels(&["high", "xhigh"]),
                Some("high".into()),
                false
            ),
        ]
    );
    // Each model was selected to read its own levels, then the session's went back.
    assert_eq!(
        model_switches(&mut seen),
        [
            json!("opus"),
            json!("haiku"),
            json!("titan"),
            json!("nova"),
            json!("sonnet")
        ]
    );
}

#[tokio::test]
async fn a_model_a_listing_did_not_reach_carries_the_union_and_says_unknown() {
    let (adapter, mut seen) = adapter_with(Fake::default()).await;
    let Adapter::Acp(child) = &adapter else {
        unreachable!("an ACP agent")
    };
    let models = child.probe_models(&[], &[], 2, PROBE_BUDGET).await;
    // `sonnet` (the model the session runs) and the two the cap allowed
    // (`opus`, `haiku`) are known; the rest carry the union of those, marked
    // unknown, so a picker never shows one model's list as another's; their
    // default is the level the harness runs with, not their own.
    let union = levels(&["default", "off", "low", "medium", "high", "max"]);
    assert_eq!(
        listed(&models),
        [
            (
                "sonnet",
                levels(&["low", "medium", "high"]),
                Some("medium".into()),
                false
            ),
            (
                "opus",
                levels(&["default", "off", "max"]),
                Some("default".into()),
                false
            ),
            ("haiku", Vec::new(), None, false),
            ("titan", union.clone(), Some("medium".into()), true),
            ("nova", union, Some("medium".into()), true),
        ]
    );
    // The cap stopped the listing after two models, then the session's model went back.
    assert_eq!(
        model_switches(&mut seen),
        [json!("opus"), json!("haiku"), json!("sonnet")]
    );
}

#[tokio::test]
async fn a_listing_with_no_time_left_probes_nothing() {
    let (adapter, mut seen) = adapter_with(Fake::default()).await;
    let Adapter::Acp(child) = &adapter else {
        unreachable!("an ACP agent")
    };
    let models = child
        .probe_models(&[], &[], PROBE_LIMIT, std::time::Duration::ZERO)
        .await;
    // Only the model the session runs is known; every other model carries its
    // levels as the union and says they are not its own.
    let union = levels(&["low", "medium", "high"]);
    assert_eq!(
        listed(&models),
        [
            (
                "sonnet",
                levels(&["low", "medium", "high"]),
                Some("medium".into()),
                false
            ),
            ("opus", union.clone(), Some("medium".into()), true),
            ("haiku", union.clone(), Some("medium".into()), true),
            ("titan", union.clone(), Some("medium".into()), true),
            ("nova", union, Some("medium".into()), true),
        ]
    );
    assert!(
        model_switches(&mut seen).is_empty(),
        "the budget stopped every probe before it started"
    );
}

#[tokio::test]
async fn a_model_a_listing_already_knew_is_not_probed_again() {
    let (adapter, mut seen) = adapter_with(Fake::default()).await;
    let Adapter::Acp(child) = &adapter else {
        unreachable!("an ACP agent")
    };
    let known = [
        HarnessModel {
            id: "nova".into(),
            name: "Nova".into(),
            efforts: levels(&["high", "xhigh"]),
            default_effort: Some("xhigh".into()),
            efforts_unknown: false,
            fast: false,
        },
        HarnessModel {
            id: "haiku".into(),
            name: "Haiku".into(),
            efforts: Vec::new(),
            default_effort: None,
            efforts_unknown: false,
            fast: false,
        },
    ];
    let models = child
        .probe_models(&known, &["nova".to_owned()], 2, PROBE_BUDGET)
        .await;
    // What a listing or a thread learned is kept, so `nova` (also a model a
    // setting names) and `haiku` cost no round trip; the cap went to others.
    let nova = models.iter().find(|model| model.id == "nova").unwrap();
    assert_eq!(nova.efforts, levels(&["high", "xhigh"]));
    assert_eq!(nova.default_effort.as_deref(), Some("xhigh"));
    let haiku = models.iter().find(|model| model.id == "haiku").unwrap();
    assert!(haiku.efforts.is_empty() && !haiku.efforts_unknown);
    let switches = model_switches(&mut seen);
    assert!(!switches.contains(&json!("nova")));
    assert!(!switches.contains(&json!("haiku")));
    assert_eq!(
        switches.len(),
        3,
        "two probes, then the session's model back"
    );
}

#[tokio::test]
async fn a_thread_start_keeps_the_efforts_of_the_model_it_runs() {
    let id = "fake-acp-lazy-start";
    crate::harness::forget_learned(id);
    let (thread, _seen) = start_named(
        id,
        Fake::default(),
        None,
        StartOptions {
            model: Some("nova".into()),
            effort: Some("medium".into()),
            ..StartOptions::default()
        },
    )
    .await;
    // `nova` takes high and xhigh, so `medium` went out as the closest, `high`.
    let options = serde_json::to_value(thread.session.config_options().await).unwrap();
    assert_eq!(options[0]["currentValue"], "nova");
    assert_eq!(options[1]["currentValue"], "high");
    let learned = crate::harness::learned_for(id).models.unwrap();
    let nova = learned.iter().find(|model| model.id == "nova").unwrap();
    assert_eq!(nova.efforts, levels(&["high", "xhigh"]));
    assert_eq!(nova.default_effort.as_deref(), Some("high"));
    assert!(!nova.efforts_unknown);
    // The model it did not run stays unknown, with the union as its list.
    let titan = learned.iter().find(|model| model.id == "titan").unwrap();
    assert!(titan.efforts_unknown);
    assert_eq!(titan.efforts, levels(&["low", "medium", "high", "xhigh"]));
}

#[tokio::test]
async fn switching_a_thread_to_a_model_keeps_that_models_efforts() {
    let id = "fake-acp-lazy-switch";
    crate::harness::forget_learned(id);
    let (thread, _seen) = start_named(id, Fake::default(), None, StartOptions::default()).await;
    let learned = crate::harness::learned_for(id).models.unwrap();
    let titan = learned.iter().find(|model| model.id == "titan").unwrap();
    assert!(titan.efforts_unknown, "nothing has run on it yet");

    thread
        .session
        .set_config("model", json!("titan"))
        .await
        .expect("the model switches");
    let learned = crate::harness::learned_for(id).models.unwrap();
    let titan = learned.iter().find(|model| model.id == "titan").unwrap();
    assert_eq!(titan.efforts, levels(&["minimal", "low"]));
    assert_eq!(titan.default_effort.as_deref(), Some("low"));
    assert!(!titan.efforts_unknown);
}

#[tokio::test]
async fn an_effort_the_model_does_not_offer_goes_out_as_the_closest_it_does() {
    let (thread, mut seen) = start(None, StartOptions::default()).await;
    // `sonnet` offers low, medium and high; `xhigh` is not one of them.
    thread
        .session
        .set_config("effort", json!("xhigh"))
        .await
        .expect("the effort is clamped to high");
    let sent = requests(&mut seen)
        .into_iter()
        .filter(|(method, params)| {
            method == "session/set_config_option" && params["configId"] == "thinking"
        })
        .map(|(_, params)| params["value"].clone())
        .collect::<Vec<_>>();
    assert_eq!(sent, [json!("high")]);
    assert_eq!(thread.session.record().effort.as_deref(), Some("high"));
}

#[tokio::test]
async fn cancel_reaches_the_agent() {
    for id in ["claude-code", "fake-cancel"] {
        let (thread, mut seen) =
            start_named(id, Fake::default(), None, StartOptions::default()).await;
        let session = Arc::clone(&thread.session);
        let turn = tokio::spawn(async move { session.prompt(text("wait")).await });
        while seen.recv().await.unwrap().0 != "session/prompt" {}
        assert!(thread.session.cancel());
        assert_eq!(turn.await.unwrap(), Ok(StopReason::Cancelled));
        assert_eq!(thread.session.has_adapter().await, id != "claude-code");
    }
}

#[tokio::test]
async fn resuming_loads_the_session_without_replaying_it_twice() {
    let (mut thread, mut seen) = start(
        None,
        StartOptions {
            resume: Some("child-1".into()),
            ..StartOptions::default()
        },
    )
    .await;
    let requests = requests(&mut seen);
    assert!(requests.iter().any(|(method, _)| method == "session/load"));
    assert!(!requests.iter().any(|(method, _)| method == "session/new"));
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert!(
        drain(&mut thread.updates).is_empty(),
        "the agent's replay is not sent again"
    );
    assert!(crate::harness::learned_for("fake-acp").resume == Some(true));
}

#[tokio::test]
async fn model_metadata_exposes_and_sets_effort() {
    let (thread, mut seen) = start_named(
        "grok-legacy-acp",
        Fake {
            legacy_models: true,
            ..Default::default()
        },
        None,
        StartOptions {
            effort: Some("low".into()),
            ..StartOptions::default()
        },
    )
    .await;
    let options = serde_json::to_value(thread.session.config_options().await).unwrap();
    let ids = options
        .as_array()
        .unwrap()
        .iter()
        .map(|option| option["id"].as_str().unwrap().to_owned())
        .collect::<Vec<_>>();
    assert_eq!(ids, ["model", "effort"]);
    let effort = options
        .as_array()
        .unwrap()
        .iter()
        .find(|option| option["id"] == "effort")
        .unwrap();
    assert_eq!(effort["currentValue"], "low");
    let choices = effort["options"]
        .as_array()
        .unwrap()
        .iter()
        .map(|choice| choice["value"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(choices, ["low", "medium", "high", "xhigh"]);
    let set = requests(&mut seen)
        .into_iter()
        .find(|(method, params)| {
            method == "session/set_model" && params["_meta"]["reasoningEffort"] == "low"
        })
        .expect("the start effort went through session/set_model metadata");
    assert_eq!(set.1["modelId"], "grok-4.7");
    let learned = crate::harness::learned_for("grok-legacy-acp");
    assert_eq!(learned.effort, Some(true));
    let models = learned.models.unwrap();
    let grok = models.iter().find(|model| model.id == "grok-4.7").unwrap();
    assert_eq!(grok.efforts, levels(&["low", "medium", "high", "xhigh"]));
    assert_eq!(grok.default_effort.as_deref(), Some("high"));
    assert!(!grok.efforts_unknown);
    let small = models.iter().find(|model| model.id == "grok-4.5").unwrap();
    assert!(small.efforts.is_empty());
    assert!(!small.efforts_unknown);
    let options = thread
        .session
        .set_config("effort", json!("xhigh"))
        .await
        .unwrap();
    let effort = serde_json::to_value(&options)
        .unwrap()
        .as_array()
        .unwrap()
        .iter()
        .find(|option| option["id"] == "effort")
        .unwrap()
        .clone();
    assert_eq!(effort["currentValue"], "xhigh");
    assert_eq!(thread.session.record().effort.as_deref(), Some("xhigh"));
}

#[test]
fn legacy_model_state_becomes_a_model_option() {
    let option = legacy_model_option(Some(&json!({
        "currentModelId": "a",
        "availableModels": [{"modelId": "a", "name": "A"}, {"modelId": "b", "name": "B"}]
    })))
    .unwrap();
    let option = serde_json::to_value(option).unwrap();
    assert_eq!(option["id"], "model");
    assert_eq!(option["currentValue"], "a");
    assert_eq!(option["options"][1]["value"], "b");
}

fn orchestrator() -> crate::orchestration::tool_socket::Launch {
    crate::orchestration::tool_socket::Launch::new(
        "/opt/rustcode/bin/rustcode".into(),
        "thread-1",
        std::path::Path::new("/tmp/run/orchestrator-1.sock"),
        "secret",
    )
}

#[tokio::test]
async fn the_orchestrator_is_added_to_the_child_session() {
    let (_thread, mut seen) = start(
        None,
        StartOptions {
            orchestrator: Some(orchestrator()),
            ..StartOptions::default()
        },
    )
    .await;
    let new = requests(&mut seen)
        .into_iter()
        .find(|(method, _)| method == "session/new")
        .expect("session/new was sent")
        .1;
    assert_eq!(
        new["mcpServers"],
        json!([{
            "name": "rustcode",
            "command": "/opt/rustcode/bin/rustcode",
            "args": ["mcp-orchestrator", "--session", "thread-1",
                     "--socket", "/tmp/run/orchestrator-1.sock"],
            "env": [
                { "name": "RUSTCODE_ORCHESTRATOR_TOKEN", "value": "secret" },
                { "name": "RUSTCODE_ORCHESTRATION_VERSION",
                  "value": crate::orchestration::VERSION.to_string() },
            ],
        }])
    );

    let (_thread, mut seen) = start(None, StartOptions::default()).await;
    let new = requests(&mut seen)
        .into_iter()
        .find(|(method, _)| method == "session/new")
        .unwrap()
        .1;
    assert_eq!(new["mcpServers"], json!([]), "no orchestrator, no servers");

    let (_thread, mut seen) = start(
        None,
        StartOptions {
            orchestrator: Some(orchestrator().with_cli_only(true)),
            ..StartOptions::default()
        },
    )
    .await;
    let new = requests(&mut seen)
        .into_iter()
        .find(|(method, _)| method == "session/new")
        .unwrap()
        .1;
    assert_eq!(
        new["mcpServers"],
        json!([]),
        "cli-only orchestrator omits MCP server"
    );
}

#[tokio::test]
async fn a_claude_code_session_disallows_its_native_subagent_tool() {
    let (_thread, mut seen) = start_named(
        "claude-code",
        Fake::default(),
        None,
        StartOptions {
            orchestrator: Some(orchestrator()),
            ..StartOptions::default()
        },
    )
    .await;
    let new = requests(&mut seen)
        .into_iter()
        .find(|(method, _)| method == "session/new")
        .expect("session/new was sent")
        .1;
    assert_eq!(
        new["_meta"]["claudeCode"]["options"]["disallowedTools"],
        json!(["Task", "Agent"]),
        "both names of Claude Code's subagent tool are disallowed"
    );
    assert_eq!(
        new["mcpServers"][0]["name"], "rustcode",
        "the orchestrator's tools, `start_session` and `fan_out`, stay"
    );

    let (_thread, mut seen) = start_named(
        "claude-code",
        Fake::default(),
        None,
        StartOptions {
            orchestrator: Some(orchestrator()),
            resume: Some("child-1".into()),
            ..StartOptions::default()
        },
    )
    .await;
    let load = requests(&mut seen)
        .into_iter()
        .find(|(method, _)| method == "session/load")
        .expect("session/load was sent")
        .1;
    assert_eq!(
        load["_meta"]["claudeCode"]["options"]["disallowedTools"],
        json!(["Task", "Agent"]),
        "a resumed session is disallowed too"
    );
}

#[tokio::test]
async fn a_claude_code_thread_without_an_orchestrator_keeps_its_subagent_tool() {
    // Orchestration off in Settings, or a platform with no orchestrator socket:
    // there is nothing to delegate through, so its own agent tool stays.
    let (_thread, mut seen) = start_named(
        "claude-code",
        Fake::default(),
        None,
        StartOptions::default(),
    )
    .await;
    let new = requests(&mut seen)
        .into_iter()
        .find(|(method, _)| method == "session/new")
        .expect("session/new was sent")
        .1;
    assert_eq!(new["mcpServers"], json!([]), "no orchestrator, no servers");
    assert!(
        new.get("_meta").is_none(),
        "nothing to delegate through, so nothing is disallowed"
    );
}

#[test]
fn the_session_meta_keeps_every_other_key() {
    let harness = harness("claude-code", HarnessKind::Acp);
    let options = StartOptions {
        orchestrator: Some(orchestrator()),
        ..StartOptions::default()
    };
    let params = super::with_session_meta(
        json!({"_meta": {
            "claudeCode": {"emitRawSDKMessages": true, "options": {"disallowedTools": ["WebSearch"]}},
            "other": {"kept": true},
        }}),
        &harness,
        &options,
    );
    assert_eq!(params["_meta"]["other"]["kept"], true);
    assert_eq!(params["_meta"]["claudeCode"]["emitRawSDKMessages"], true);
    assert_eq!(
        params["_meta"]["claudeCode"]["options"]["disallowedTools"],
        json!(["WebSearch", "Task", "Agent"]),
        "the list the adapter already had is extended, never replaced"
    );
}

#[test]
fn claude_code_shows_a_page_without_asking_while_smart_ui_is_on() {
    let harness = harness("claude-code", HarnessKind::Acp);
    let allowed = |smart_ui| {
        let mut options = StartOptions {
            orchestrator: Some(orchestrator()),
            ..StartOptions::default()
        };
        options.client_display.smart_ui = smart_ui;
        super::with_session_meta(json!({}), &harness, &options)["_meta"]["claudeCode"]["options"]
            ["allowedTools"]
            .clone()
    };
    assert_eq!(
        allowed(rustcode_core::SmartUi::On),
        json!(["mcp__rustcode__html_render"])
    );
    assert_eq!(allowed(rustcode_core::SmartUi::Off), json!(null));
}

#[tokio::test]
async fn another_harness_session_carries_no_meta() {
    let (_thread, mut seen) = start(None, StartOptions::default()).await;
    let new = requests(&mut seen)
        .into_iter()
        .find(|(method, _)| method == "session/new")
        .expect("session/new was sent")
        .1;
    assert!(
        new.get("_meta").is_none(),
        "only Claude Code takes `_meta.claudeCode` options"
    );
}

#[tokio::test]
async fn the_workspaces_mcp_servers_go_to_the_child_session() {
    let (_thread, mut seen) = start(
        None,
        StartOptions {
            orchestrator: Some(orchestrator()),
            mcp: vec![
                crate::config::McpServerConfig {
                    name: "files".to_owned(),
                    command: "npx".to_owned(),
                    args: vec!["-y".to_owned(), "@example/files-mcp".to_owned()],
                    env: std::collections::HashMap::from([("API_KEY".to_owned(), "k".to_owned())]),
                    url: None,
                    headers: std::collections::HashMap::new(),
                    client_id: None,
                    enabled: true,
                    always_include: false,
                    timeout_secs: None,
                },
                crate::config::McpServerConfig {
                    name: "api".to_owned(),
                    url: Some("https://mcp.example.com/mcp".to_owned()),
                    headers: std::collections::HashMap::from([(
                        "Authorization".to_owned(),
                        "Bearer t".to_owned(),
                    )]),
                    command: String::new(),
                    args: Vec::new(),
                    env: std::collections::HashMap::new(),
                    client_id: None,
                    enabled: true,
                    always_include: false,
                    timeout_secs: None,
                },
            ],
            ..StartOptions::default()
        },
    )
    .await;
    let new = requests(&mut seen)
        .into_iter()
        .find(|(method, _)| method == "session/new")
        .expect("session/new was sent")
        .1;
    let servers = new["mcpServers"].as_array().expect("a list of servers");
    assert_eq!(
        servers.len(),
        3,
        "the orchestrator, then the workspace's two"
    );
    assert_eq!(servers[1]["name"], "files");
    assert_eq!(servers[1]["command"], "npx");
    assert_eq!(servers[1]["args"], json!(["-y", "@example/files-mcp"]));
    assert_eq!(
        servers[1]["env"],
        json!([{ "name": "API_KEY", "value": "k" }]),
        "a stdio server's environment, named and valued"
    );
    assert_eq!(servers[2]["type"], "http");
    assert_eq!(servers[2]["url"], "https://mcp.example.com/mcp");
    assert_eq!(
        servers[2]["headers"],
        json!([{ "name": "Authorization", "value": "Bearer t" }])
    );
}

#[tokio::test]
async fn steering_adds_a_message_to_the_running_turn() {
    let (thread, mut seen) = start(None, StartOptions::default()).await;
    assert!(
        !thread
            .session
            .steer(&[agent_client_protocol::schema::v1::ContentBlock::from(
                "too early"
            )])
            .await,
        "no turn yet"
    );
    let session = Arc::clone(&thread.session);
    let turn = tokio::spawn(async move { session.prompt(text("wait")).await });
    let mut steered = false;
    for _ in 0..100 {
        if thread
            .session
            .steer(&[agent_client_protocol::schema::v1::ContentBlock::from(
                "also check tests",
            )])
            .await
        {
            steered = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(steered);
    let steer = requests(&mut seen)
        .into_iter()
        .rfind(|(method, _)| method == "_session/steering")
        .expect("a steering request");
    assert_eq!(steer.1["sessionId"], "child-1");
    assert_eq!(steer.1["prompt"][0]["text"], "also check tests");
    assert_eq!(
        steer.1["_meta"]["steering"]["idleBehavior"],
        "promptRequired"
    );
    let harness = harness("fake-acp", HarnessKind::Acp);
    assert_eq!(crate::harness::capabilities(&harness).steer, "live");
    thread.session.cancel();
    let _ = turn.await;
}

#[tokio::test]
async fn antigravity_steers_with_a_second_prompt() {
    let fake = Fake {
        prompt_steering: true,
        ..Fake::default()
    };
    let (thread, mut seen) = start_named("antigravity", fake, None, StartOptions::default()).await;
    let follow_up = text("also check tests");
    assert!(!thread.session.steer(&follow_up).await);

    let session = Arc::clone(&thread.session);
    let turn = tokio::spawn(async move { session.prompt(text("wait")).await });
    let first_prompt = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let (method, params) = seen.recv().await.expect("fake agent alive");
            if method == "session/prompt" {
                break params;
            }
        }
    })
    .await
    .expect("first prompt");

    assert!(thread.session.steer(&follow_up).await);
    let (method, params) = seen.recv().await.expect("steering request");
    assert_eq!(method, "session/prompt");
    assert_eq!(params["sessionId"], first_prompt["sessionId"]);
    assert_eq!(params["prompt"], json!(follow_up));
    thread.session.cancel();
    assert_eq!(turn.await.unwrap(), Ok(StopReason::Cancelled));
    assert!(!thread.session.steer(&follow_up).await);
}

#[test]
fn remote_servers_need_the_childs_http_support_and_the_orchestrator_keeps_its_name() {
    let server = |name: &str, url: Option<&str>| crate::config::McpServerConfig {
        name: name.to_owned(),
        command: if url.is_some() {
            String::new()
        } else {
            "npx".to_owned()
        },
        args: Vec::new(),
        env: std::collections::HashMap::new(),
        url: url.map(str::to_owned),
        headers: std::collections::HashMap::new(),
        client_id: None,
        enabled: true,
        always_include: false,
        timeout_secs: None,
    };
    let options = StartOptions {
        orchestrator: Some(orchestrator()),
        mcp: vec![
            server("rustcode", None),
            server("files", None),
            server("api", Some("https://mcp.example.com/mcp")),
        ],
        ..StartOptions::default()
    };
    let names = |value: Value| -> Vec<String> {
        value
            .as_array()
            .unwrap()
            .iter()
            .map(|server| server["name"].as_str().unwrap().to_owned())
            .collect()
    };
    assert_eq!(
        names(super::mcp_servers(&options, true)),
        ["rustcode", "files", "api"]
    );
    assert_eq!(
        names(super::mcp_servers(&options, false)),
        ["rustcode", "files"],
        "no HTTP support, no remote server"
    );
    let server_list = super::mcp_servers(&options, true);
    assert_eq!(
        server_list[0]["command"], "/opt/rustcode/bin/rustcode",
        "the orchestrator, not the user's server of the same name"
    );
}

/// The `session/prompt` blocks the fake agent was sent, in order.
fn prompts(seen: &mut mpsc::UnboundedReceiver<(String, Value)>) -> Vec<Vec<Value>> {
    requests(seen)
        .into_iter()
        .filter(|(method, _)| method == "session/prompt")
        .map(|(_, params)| params["prompt"].as_array().cloned().unwrap_or_default())
        .collect()
}

#[tokio::test]
async fn an_agent_without_a_system_prompt_gets_the_setup_block_on_its_first_prompt() {
    let fake = Fake {
        system_prompt: false,
        echo: false,
        prompt_steering: false,
        legacy_models: false,
    };
    let (thread, mut seen) = start_with(fake, Some("allow"), StartOptions::default()).await;
    assert_eq!(
        thread.session.prompt(text("first")).await,
        Ok(StopReason::EndTurn)
    );
    assert_eq!(
        thread.session.prompt(text("second")).await,
        Ok(StopReason::EndTurn)
    );
    let sent = prompts(&mut seen);
    assert_eq!(sent.len(), 2);
    // Once, at the head of the first prompt, as its own text block.
    assert_eq!(sent[0].len(), 2, "{:?}", sent[0]);
    let reminder = sent[0][0]["text"].as_str().unwrap();
    assert!(reminder.starts_with("<rustcode_runtime>"), "{reminder}");
    assert!(
        reminder.contains("running in RustCode through the fake-acp harness"),
        "{reminder}"
    );
    assert!(reminder.trim_end().ends_with("</rustcode_runtime>"));
    assert_eq!(
        sent[0][1]["text"], "first",
        "the user's own words follow it"
    );
    // Not again, and nothing else changes.
    assert_eq!(sent[1].len(), 1, "{:?}", sent[1]);
    assert_eq!(sent[1][0]["text"], "second");
    // The thread's history is the conversation, not the setup text.
    let history = thread.session.history();
    assert_eq!(history[0].role, "user");
    assert_eq!(history[0].content, "first");
    assert!(
        !serde_json::to_string(&history)
            .unwrap()
            .contains("<rustcode_runtime>")
    );
}

#[tokio::test]
async fn a_loaded_session_gets_no_setup_block() {
    let fake = Fake {
        system_prompt: false,
        echo: false,
        prompt_steering: false,
        legacy_models: false,
    };
    let (thread, mut seen) = start_with(
        fake,
        None,
        StartOptions {
            resume: Some("child-1".to_owned()),
            ..StartOptions::default()
        },
    )
    .await;
    assert_eq!(
        thread.session.prompt(text("carry on")).await,
        Ok(StopReason::EndTurn)
    );
    let requests = requests(&mut seen);
    assert!(
        requests.iter().any(|(method, _)| method == "session/load"),
        "the session was loaded, not created"
    );
    let sent = requests
        .into_iter()
        .filter(|(method, _)| method == "session/prompt")
        .map(|(_, params)| params["prompt"].as_array().cloned().unwrap_or_default())
        .collect::<Vec<_>>();
    assert_eq!(sent[0].len(), 1, "{:?}", sent[0]);
    assert_eq!(sent[0][0]["text"], "carry on");
}

#[tokio::test]
async fn an_agent_with_a_system_prompt_gets_no_block() {
    let (thread, mut seen) = start(Some("allow"), StartOptions::default()).await;
    assert_eq!(
        thread.session.prompt(text("first")).await,
        Ok(StopReason::EndTurn)
    );
    let requests = requests(&mut seen);
    let new = requests
        .iter()
        .find(|(method, _)| method == "session/new")
        .unwrap();
    assert!(
        new.1["systemPrompt"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("running in RustCode through the fake-acp harness"),
        "{:?}",
        new.1["systemPrompt"]
    );
    let sent = requests
        .iter()
        .filter(|(method, _)| method == "session/prompt")
        .map(|(_, params)| params["prompt"].as_array().cloned().unwrap_or_default())
        .collect::<Vec<_>>();
    assert_eq!(sent[0].len(), 1, "no block, no double delivery");
}

/// The skills note is an input of the thread (`StartOptions::skills_note`), so
/// a test never reads the real home directory, and an agent that takes a
/// client system prompt gets exactly what the thread computed.
#[tokio::test]
async fn the_threads_skills_note_rides_in_the_client_system_prompt() {
    let note = "# Skills\nRustCode keeps this machine's skills here: `/skills`.\n\n";
    let (_thread, mut seen) = start(
        None,
        StartOptions {
            skills_note: Some(note.to_owned()),
            client_display: crate::harness::ClientDisplay {
                visualization_level: 2,
                smart_ui: rustcode_core::SmartUi::On,
            },
            ..StartOptions::default()
        },
    )
    .await;
    let requests = requests(&mut seen);
    let new = requests
        .iter()
        .find(|(method, _)| method == "session/new")
        .unwrap();
    let prompt = new.1["systemPrompt"]["content"][0]["text"]
        .as_str()
        .unwrap();
    assert!(prompt.contains(note), "{prompt}");
    assert!(
        prompt.ends_with(&crate::tools::schema::harness_output_style(
            rustcode_core::SmartUi::On
        )),
        "the note comes before the reply style"
    );
}

#[tokio::test]
async fn the_agents_echo_of_the_setup_block_is_not_a_user_message() {
    let fake = Fake {
        system_prompt: false,
        echo: true,
        prompt_steering: false,
        legacy_models: false,
    };
    let (mut thread, mut seen) = start_with(fake, Some("allow"), StartOptions::default()).await;
    assert_eq!(
        thread.session.prompt(text("first")).await,
        Ok(StopReason::EndTurn)
    );
    let updates = drain(&mut thread.updates);
    let echoed = updates
        .iter()
        .filter(|update| update["sessionUpdate"] == "user_message_chunk")
        .collect::<Vec<_>>();
    assert!(echoed.is_empty(), "{echoed:?}");
    // Everything else the turn produced still arrives.
    assert_eq!(
        kinds(&updates),
        [
            "agent_thought_chunk",
            "tool_call",
            "tool_call_update",
            "agent_message_chunk",
            "usage_update"
        ]
    );
    // And what the agent was sent still began with the block.
    let sent = prompts(&mut seen);
    assert!(
        sent[0][0]["text"]
            .as_str()
            .unwrap()
            .starts_with("<rustcode_runtime>")
    );
}

/// A harness with no client system prompt (pi-acp, OpenCode) that loads a saved
/// session holds the setup text it was first sent, so a skill turned off since
/// is only heard of in the first prompt of the new process (#3604).
#[tokio::test]
async fn a_resumed_session_without_a_system_prompt_gets_the_current_skills_note() {
    let note = "# Skills\nTurned off in RustCode, so do not use even if your own settings list them: deploy.\n\n";
    let fake = Fake {
        system_prompt: false,
        echo: false,
        prompt_steering: false,
        legacy_models: false,
    };
    let (thread, mut seen) = start_with(
        fake,
        Some("allow"),
        StartOptions {
            resume: Some("child-1".into()),
            skills_note: Some(note.to_owned()),
            ..StartOptions::default()
        },
    )
    .await;
    assert_eq!(
        thread.session.prompt(text("first")).await,
        Ok(StopReason::EndTurn)
    );
    assert_eq!(
        thread.session.prompt(text("second")).await,
        Ok(StopReason::EndTurn)
    );
    let sent = prompts(&mut seen);
    let first = sent[0][0]["text"].as_str().unwrap();
    assert!(first.starts_with("<rustcode_runtime>"), "{first}");
    assert!(first.contains(note), "{first}");
    assert!(
        !first.contains("running in RustCode through"),
        "the setup text is already in the loaded session: {first}"
    );
    assert_eq!(sent[0][1]["text"], "first");
    assert_eq!(sent[1].len(), 1, "once per process, not on every prompt");

    // No skills at all: nothing to add to the loaded session.
    let (thread, mut seen) = start_with(
        Fake {
            system_prompt: false,
            echo: false,
            prompt_steering: false,
            legacy_models: false,
        },
        Some("allow"),
        StartOptions {
            resume: Some("child-1".into()),
            ..StartOptions::default()
        },
    )
    .await;
    assert_eq!(
        thread.session.prompt(text("first")).await,
        Ok(StopReason::EndTurn)
    );
    assert_eq!(prompts(&mut seen)[0].len(), 1);
}

#[test]
fn the_echo_filter_takes_the_block_and_keeps_the_user_text() {
    let whole = crate::tools::schema::runtime_reminder("setup text");
    let strip = |text: &str, pending: &mut String| super::strip_runtime_echo(text, pending, &whole);

    // The whole block in one chunk, alone: nothing to show.
    let mut pending = String::new();
    assert_eq!(strip(&whole, &mut pending), None);
    assert!(pending.is_empty());
    // Ordinary user content is untouched, whatever chunk it arrives in.
    assert_eq!(
        strip("fix the build", &mut pending).as_deref(),
        Some("fix the build")
    );
    assert!(pending.is_empty());
    // Split anywhere in the block, even inside a tag: the pieces go, the text
    // after the block stays, and no half tag reaches the thread.
    for split in [1, 10, 18, 19, 64, whole.len() - 1] {
        let mut pending = String::new();
        let (head, tail) = whole.split_at(split);
        assert_eq!(strip(head, &mut pending), None, "split at {split}");
        let kept = strip(&format!("{tail}fix the build"), &mut pending);
        assert_eq!(kept.as_deref(), Some("fix the build"), "split at {split}");
        assert!(pending.is_empty(), "split at {split}");
    }
    // A block the agent quoted in the middle of its own user message: only the
    // block goes.
    let mut pending = String::new();
    assert_eq!(
        strip(&format!("before {whole} after"), &mut pending).as_deref(),
        Some("before  after")
    );
}

#[test]
fn explicit_claude_settings_are_preserved() {
    for settings in [
        json!("custom-settings.json"),
        json!({"env": {"CUSTOM": "yes"}}),
    ] {
        let mut meta = json!({"claudeCode": {"options": {"settings": settings}}});
        super::set_claude_option_if_absent(&mut meta, "settings", json!({"hooks": {}}));
        assert_eq!(meta["claudeCode"]["options"]["settings"], settings);
    }
}

#[test]
fn a_sign_in_error_names_the_advertised_terminal_login() {
    let perch = harness("perch", HarnessKind::Acp);
    let initialized = json!({
        "authMethods": [
            {"id": "perch-browser-login", "name": "Sign in with Google or GitHub"},
            {"type": "terminal", "id": "perch-terminal-login", "args": ["login"]}
        ]
    });
    assert_eq!(
        terminal_login(&perch, &initialized).as_deref(),
        Some("perch login")
    );
    assert_eq!(terminal_login(&perch, &json!({"authMethods": []})), None);
    assert_eq!(terminal_login(&perch, &json!({})), None);
}

#[test]
fn prompt_usage_sums_into_session_totals_with_the_latest_window() {
    let mut state = State::default();
    let window = with_totals(&mut state, UsageUpdate::new(8_676, 1_048_576));
    assert!(window.meta.is_none(), "no totals before a turn answered");
    // Antigravity's `session/prompt` answer, as `agy acp` 1.5.10 sends it.
    let answer = json!({"stopReason": "end_turn", "usage": {
        "inputTokens": 8630, "outputTokens": 46, "cachedReadTokens": 0,
        "cachedWriteTokens": 0, "thoughtTokens": 45, "totalTokens": 8676}});
    let first = fold_prompt_usage(&mut state, &answer).unwrap();
    assert_eq!((first.used, first.size), (8_676, 1_048_576));
    let meta = &first.meta.unwrap()["rustcode"];
    assert_eq!(meta["promptTotalTokens"], 8676);
    assert_eq!(meta["promptThoughtTokens"], 45);
    assert_eq!(meta["cacheWriteTokens"], 0);
    let second =
        json!({"usage": {"inputTokens": 9000, "outputTokens": 10, "cachedReadTokens": 8000}});
    let update = fold_prompt_usage(&mut state, &second).unwrap();
    let value = serde_json::to_value(SessionUpdate::UsageUpdate(update)).unwrap();
    let totals = crate::data_store::totals(&value).unwrap();
    assert_eq!(totals.input, Some(17_630));
    assert_eq!(totals.output, Some(56));
    assert_eq!(totals.cached, Some(8_000));
    assert_eq!(totals.cache_write, None);
    // The agent's next context update keeps the totals on it.
    let next = with_totals(&mut state, UsageUpdate::new(9_010, 1_048_576));
    let value = serde_json::to_value(SessionUpdate::UsageUpdate(next)).unwrap();
    assert_eq!(
        crate::data_store::totals(&value).unwrap().input,
        Some(17_630)
    );
}

#[test]
fn an_answer_without_usage_counts_changes_nothing() {
    let mut state = State::default();
    assert!(fold_prompt_usage(&mut state, &json!({"stopReason": "end_turn"})).is_none());
    assert!(state.totals.is_none());
    let total_only = fold_prompt_usage(&mut state, &json!({"usage": {"totalTokens": 5}})).unwrap();
    let value = serde_json::to_value(total_only).unwrap();
    assert!(crate::data_store::totals(&value).is_none());
    assert_eq!(value["_meta"]["rustcode"]["promptTotalTokens"], 5);
}

#[test]
fn antigravity_saved_output_path_rides_on_the_tool_row() {
    let preview = "The tool's output was truncated due to being too long. You can find the full \
                   output in a file at file:///home/u/.gemini/antigravity-cli/brain/7a/.system_generated/steps/18/output.txt.\n\n\
                   Here is a preview with the middle of the output truncated:\nok";
    let mut update = json!({
        "sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "completed",
        "content": [{"type": "content", "content": {"type": "text", "text": preview}}],
        "_meta": {"other": 1}
    });
    mark_saved_output(&mut update);
    assert_eq!(
        update["_meta"]["rustcode"]["fullOutputArtifact"],
        "/home/u/.gemini/antigravity-cli/brain/7a/.system_generated/steps/18/output.txt"
    );
    assert_eq!(update["_meta"]["other"], 1);
    assert!(serde_json::from_value::<SessionUpdate>(update).is_ok());

    let mut plain = json!({
        "sessionUpdate": "tool_call_update", "toolCallId": "t2", "status": "completed",
        "content": [{"type": "content", "content": {"type": "text", "text": "ok"}}]
    });
    mark_saved_output(&mut plain);
    assert!(plain.get("_meta").is_none());
}

#[test]
fn failed_acp_tool_keeps_operation_and_supplied_diagnostics() {
    let mut update = json!({
        "sessionUpdate": "tool_call_update", "toolCallId": "t1",
        "kind": "execute", "title": "Run checks", "status": "failed",
        "rawOutput": {"error": {"message": "permission denied, password=example-secret"},
                      "exit_code": 13}
    });
    normalize_tool_failure(&mut update);
    assert_eq!(update["kind"], "execute");
    assert_eq!(update["title"], "Run checks");
    assert_eq!(update["rawOutput"]["exitCode"], 13);
    let reason = update["rawOutput"]["content"].as_str().unwrap();
    assert!(reason.contains("permission denied"));
    assert!(!reason.contains("example-secret"));
    assert!(serde_json::from_value::<SessionUpdate>(update).is_ok());
}

#[test]
fn failed_acp_tool_keeps_missing_diagnostics_missing() {
    let mut update = json!({
        "sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "failed"
    });
    let original = update.clone();
    normalize_tool_failure(&mut update);
    assert_eq!(update, original);

    let mut update = json!({
        "sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "failed",
        "content": [{"type": "content", "content": {"type": "text", "text": "猫".repeat(1000)}}]
    });
    normalize_tool_failure(&mut update);
    let reason = update["content"][0]["content"]["text"].as_str().unwrap();
    assert!(reason.len() <= FAILURE_DETAIL_BYTES);
    assert!(update.get("rawOutput").is_none());
}

#[test]
fn acp_prompt_errors_keep_wire_code_and_optional_redacted_data() {
    let mut error = RpcError {
        code: -32603,
        message: "Request failed".to_owned(),
        data: None,
    };
    assert_eq!(
        prompt_error(&error),
        "Antigravity ACP error (-32603): Request failed"
    );
    error.data = Some(json!({"status": "UNAVAILABLE", "accessToken": "example-secret"}));
    let displayed = prompt_error(&error);
    assert!(displayed.contains("UNAVAILABLE"));
    assert!(!displayed.contains("example-secret"));
}

#[tokio::test]
async fn antigravity_autonomous_wakeup_reports_running_and_persists_reply() {
    use crate::harness::background::Activity;
    use crate::harness::session::{ClientSink, ExternalSession, PermissionFuture};
    use crate::harness::store::HarnessRecord;

    struct RecordingSink {
        updates: mpsc::UnboundedSender<SessionUpdate>,
        activities: mpsc::UnboundedSender<Activity>,
        turn_starts: mpsc::UnboundedSender<(usize, String)>,
        turn_ends: mpsc::UnboundedSender<()>,
    }

    impl ClientSink for RecordingSink {
        fn update(&self, update: SessionUpdate) {
            let _ = self.updates.send(update);
        }

        fn request_permission(&self, _request: RequestPermissionRequest) -> PermissionFuture {
            Box::pin(async { RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled) })
        }

        fn activity(&self, activity: Activity) {
            let _ = self.activities.send(activity);
        }

        fn turn_started(&self, history: usize, prompt: String) {
            let _ = self.turn_starts.send((history, prompt));
        }

        fn turn_ended(&self) {
            let _ = self.turn_ends.send(());
        }
    }

    let (updates_tx, mut updates_rx) = mpsc::unbounded_channel();
    let (activities_tx, mut activities_rx) = mpsc::unbounded_channel();
    let (starts_tx, mut starts_rx) = mpsc::unbounded_channel();
    let (ends_tx, mut ends_rx) = mpsc::unbounded_channel();
    let (wake_tx, wake_rx) = oneshot::channel::<()>();
    let (finish_tx, finish_rx) = oneshot::channel::<()>();
    let (cancelled_tx, mut cancelled_rx) = mpsc::unbounded_channel::<()>();

    let harness = harness("antigravity", HarnessKind::Acp);
    let session_id = "antigravity-autonomous-wakeup-test";
    let ((ours, our_incoming), (theirs, mut their_incoming)) = pipe();

    tokio::spawn(async move {
        fn agy_update(body: Value) -> Value {
            json!({"sessionId": "agy-1", "update": body})
        }
        let mut wake_rx = Some(wake_rx);
        let mut finish_rx = Some(finish_rx);
        while let Some(message) = their_incoming.recv().await {
            match message {
                Incoming::Request { id, method, .. } => match method.as_str() {
                    "initialize" => theirs.respond(
                        id,
                        Ok(json!({
                            "protocolVersion": 1,
                            "agentCapabilities": {"loadSession": true}
                        })),
                    ),
                    "session/new" => theirs.respond(
                        id,
                        Ok(json!({"sessionId": "agy-1", "configOptions": options("medium")})),
                    ),
                    "session/prompt" => {
                        theirs.notify(
                            "session/update",
                            agy_update(json!({
                                "sessionUpdate": "tool_call",
                                "toolCallId": "bg-1",
                                "title": "Run checks",
                                "kind": "execute",
                                "status": "in_progress"
                            })),
                        );
                        theirs.notify(
                            "session/update",
                            agy_update(json!({
                                "sessionUpdate": "agent_message_chunk",
                                "content": {"type": "text", "text": "Running checks..."}
                            })),
                        );
                        theirs.notify(
                            "session/update",
                            agy_update(json!({
                                "sessionUpdate": "usage_update",
                                "used": 1000,
                                "size": 200000
                            })),
                        );
                        theirs.respond(id, Ok(json!({"stopReason": "end_turn"})));
                        if let (Some(wake), Some(finish)) = (wake_rx.take(), finish_rx.take()) {
                            let peer = Arc::clone(&theirs);
                            tokio::spawn(async move {
                                let _ = wake.await;
                                peer.notify(
                                    "session/update",
                                    agy_update(json!({
                                        "sessionUpdate": "tool_call_update",
                                        "toolCallId": "bg-1",
                                        "title": "Run checks",
                                        "status": "completed"
                                    })),
                                );
                                peer.notify(
                                    "session/update",
                                    agy_update(json!({
                                        "sessionUpdate": "agent_thought_chunk",
                                        "content": {"type": "text", "text": "reading output"}
                                    })),
                                );
                                let _ = finish.await;
                                peer.notify(
                                    "session/update",
                                    agy_update(json!({
                                        "sessionUpdate": "agent_message_chunk",
                                        "content": {"type": "text", "text": "Checks passed."}
                                    })),
                                );
                                peer.notify(
                                    "session/update",
                                    agy_update(json!({
                                        "sessionUpdate": "usage_update",
                                        "used": 1400,
                                        "size": 200000
                                    })),
                                );
                            });
                        }
                    }
                    other => theirs.respond(id, Err(RpcError::method_not_found(other))),
                },
                Incoming::Notification { method, .. } => {
                    if method == "session/cancel" {
                        let _ = cancelled_tx.send(());
                    }
                }
                Incoming::Barrier(done) => {
                    let _ = done.send(());
                }
            }
        }
    });

    let sink = Arc::new(RecordingSink {
        updates: updates_tx,
        activities: activities_tx,
        turn_starts: starts_tx,
        turn_ends: ends_tx,
    });
    let session = ExternalSession::new(
        session_id.to_owned(),
        harness.clone(),
        HarnessRecord::new(&harness.id, std::env::temp_dir()),
        Vec::new(),
        sink,
        false,
    );
    let adapter = Adapter::connect(
        &harness,
        ours,
        our_incoming,
        None,
        &std::env::temp_dir(),
        StartOptions::default(),
        session.output(),
    )
    .await
    .expect("antigravity fake starts");
    session.attach(adapter).await;

    assert_eq!(
        session.prompt(text("run checks")).await,
        Ok(StopReason::EndTurn)
    );
    // Prompt turn started and ended, and background command moved to `waiting(1)`.
    assert_eq!(starts_rx.recv().await.unwrap().1, "run checks");
    ends_rx.recv().await.unwrap();
    assert_eq!(
        activities_rx.recv().await,
        Some(Activity {
            state: "waiting",
            background: 1
        })
    );
    assert!(!crate::threads::status::is_running(session_id));

    // Background tool must NOT have been marked failed/interrupted on EndTurn.
    let prompt_updates = drain(&mut updates_rx);
    assert!(
        !prompt_updates
            .iter()
            .any(|u| { u["sessionUpdate"] == "tool_call_update" && u["status"] == "failed" }),
        "background tool should stay open, not interrupted: {prompt_updates:?}"
    );

    // Trigger autonomous wakeup outside `session/prompt`.
    let _ = wake_tx.send(());
    assert_eq!(
        activities_rx.recv().await,
        Some(Activity {
            state: "running",
            background: 0
        })
    );
    let (_, woken_prompt) = starts_rx.recv().await.unwrap();
    assert_eq!(woken_prompt, "");
    assert!(crate::threads::status::is_running(session_id));

    // Stop (`cancel`) reaches the harness while the woken turn runs.
    assert!(session.cancel());
    assert!(
        tokio::time::timeout(Duration::from_secs(2), cancelled_rx.recv())
            .await
            .is_ok(),
        "cancel should forward session/cancel during a woken turn"
    );

    // Finish the woken turn with a reply and terminal `usage_update`.
    let _ = finish_tx.send(());
    assert_eq!(
        activities_rx.recv().await,
        Some(Activity {
            state: "idle",
            background: 0
        })
    );
    ends_rx.recv().await.unwrap();
    assert!(!crate::threads::status::is_running(session_id));

    // Recorded history updated `bg-1` in place and persisted the woken reply.
    let history = session.recorded_history();
    let tools: Vec<_> = history.iter().filter(|m| m.role == "tool").collect();
    assert_eq!(tools.len(), 1);
    let tool_record = tools[0].tool_result.as_ref().unwrap();
    assert!(!tool_record.pending);
    assert!(tool_record.success);
    assert!(
        history
            .last()
            .is_some_and(|m| m.role == "assistant" && m.content.contains("Checks passed.")),
        "expected persisted woken reply in history: {history:?}"
    );
}
