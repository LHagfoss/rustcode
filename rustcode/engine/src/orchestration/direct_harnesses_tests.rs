use super::direct_harnesses::{handles, route_with};
use super::outside::{self, BoxFuture, Runner, Scope, Settings};
use super::tool_socket::{CallAnswer, CallRequest};
use rustcode_client::{Machine, MachineRegistry, Route};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio_util::sync::CancellationToken;

fn registry(dir: &std::path::Path) -> MachineRegistry {
    let mut registry = MachineRegistry::load(dir).unwrap();
    registry
        .insert(Machine::new(
            "0123456789abcdef0123456789abcdef",
            "Laptop",
            "macos",
            "0123456789abcdef",
            Route::new("127.0.0.1:17879"),
            chrono::Utc::now(),
        ))
        .unwrap();
    registry
}

fn snapshot() -> Value {
    json!({
        "default": {"harness": "codex"},
        "harnesses": [
            {"id":"codex", "name":"Codex", "installed":true, "enabled":true,
             "command":"private-command", "billing":{"plan":"private-plan"},
             "models":[{"id":"gpt-5", "name":"GPT 5", "efforts":["high"], "secret":"private-model"},
                       {"id":"gpt-6", "name":"GPT 6", "efforts":[]}],
             "accounts":[{"id":"work", "name":"Work", "auth":"ok", "config_dir":"private-path", "billing":"private-billing"}]},
            {"id":"claude-code", "name":"Claude Code", "installed":false, "enabled":true,
             "models":[], "accounts":[]}
        ]
    })
}

#[test]
fn direct_dispatch_only_handles_a_remote_harness_inventory() {
    let remote = json!({"machine":"paired-inventory-test-host"});
    assert!(handles(super::LIST_HARNESSES, &remote));
    assert!(!handles(super::QUERY_DATA, &remote));
    assert!(!handles(super::LIST_HARNESSES, &json!({"machine":"local"})));
    assert!(!handles(super::LIST_HARNESSES, &json!({})));
}

#[tokio::test]
async fn headless_harness_inventory_uses_only_the_named_peer_and_safe_fields() {
    let dir = tempfile::tempdir().unwrap();
    let registry = registry(dir.path());
    let answer = route_with(
        &registry,
        "Laptop",
        &json!({"harness":"CODEX", "model":"GPT 6"}),
        |machine| async move {
            assert_eq!(machine.name, "Laptop");
            Ok(snapshot())
        },
    )
    .await;
    assert!(answer.success, "{}", answer.content);
    let body: Value = serde_json::from_str(&answer.content).unwrap();
    assert_eq!(body["machine_id"], "0123456789abcdef0123456789abcdef");
    assert_eq!(body["source"], "paired_harness_snapshot");
    assert_eq!(body["freshness"], "live_snapshot");
    assert_eq!(body["harnesses"].as_array().unwrap().len(), 1);
    assert_eq!(
        body["harnesses"][0]["models"],
        json!([{"id":"gpt-6", "name":"GPT 6"}])
    );
    assert_eq!(
        body["harnesses"][0]["accounts"],
        json!([{"id":"work", "name":"Work", "auth":"ok"}])
    );
    assert!(!answer.content.contains("private-"));
}

#[tokio::test]
async fn remote_inventory_reports_availability_and_caps_model_lists() {
    let dir = tempfile::tempdir().unwrap();
    let registry = registry(dir.path());
    let mut large = snapshot();
    large["harnesses"][0]["models"] = Value::Array(
        (0..55)
            .map(|i| {
                json!({
                    "id":format!("model-{i}"), "name":format!("Model {i}"), "efforts":["high"]
                })
            })
            .collect(),
    );
    let answer = route_with(&registry, "Laptop", &json!({}), |_| {
        let large = large.clone();
        async move { Ok(large) }
    })
    .await;
    let body: Value = serde_json::from_str(&answer.content).unwrap();
    assert!(answer.success, "{}", answer.content);
    assert_eq!(body["harnesses"][0]["models"].as_array().unwrap().len(), 12);
    assert_eq!(body["harnesses"][0]["omitted_models"], 43);
    assert_eq!(body["harnesses"][1]["available"], false);
    let filtered = route_with(&registry, "Laptop", &json!({"model":"model"}), |_| {
        let large = large.clone();
        async move { Ok(large) }
    })
    .await;
    let body: Value = serde_json::from_str(&filtered.content).unwrap();
    assert_eq!(body["harnesses"][0]["models"].as_array().unwrap().len(), 50);
    assert_eq!(body["harnesses"][0]["omitted_models"], 5);
    let missing = route_with(&registry, "Laptop", &json!({"model":"missing"}), |_| {
        let large = large.clone();
        async move { Ok(large) }
    })
    .await;
    let body: Value = serde_json::from_str(&missing.content).unwrap();
    assert_eq!(
        body["harnesses"][0]["filter"],
        "no model matches; pass a shorter substring"
    );
    let unavailable = route_with(
        &registry,
        "Laptop",
        &json!({"harness":"claude-code"}),
        |_| {
            let large = large.clone();
            async move { Ok(large) }
        },
    )
    .await;
    assert!(!unavailable.success);
    assert!(unavailable.content.contains("Not installed"));
}

#[tokio::test]
async fn remote_harness_inventory_refuses_denied_revoked_offline_or_invalid_results() {
    let dir = tempfile::tempdir().unwrap();
    let mut registry = registry(dir.path());
    for reason in ["permission denied", "pairing revoked", "unreachable"] {
        let answer = route_with(&registry, "Laptop", &json!({}), |_| async move {
            Err(reason.to_owned())
        })
        .await;
        assert!(!answer.success, "{}", answer.content);
        assert!(answer.content.contains(reason), "{}", answer.content);
        let body: Value = serde_json::from_str(&answer.content).unwrap();
        assert!(body.get("harnesses").is_none());
    }
    let unknown = route_with(&registry, "missing", &json!({}), |_| async {
        panic!("an unknown machine must not be contacted")
    })
    .await;
    assert!(!unknown.success);
    let invalid = route_with(&registry, "Laptop", &json!({}), |_| async {
        Ok(json!({"harnesses":null}))
    })
    .await;
    assert!(!invalid.success);
    registry
        .set_paused("0123456789abcdef0123456789abcdef", true)
        .unwrap();
    let paused = route_with(&registry, "Laptop", &json!({}), |_| async {
        panic!("a paused machine must not be contacted")
    })
    .await;
    assert!(!paused.success);
    assert!(paused.content.contains("paused"));
}

struct PairedRunner {
    registry: MachineRegistry,
    calls: AtomicUsize,
}

impl Runner for PairedRunner {
    fn run<'a>(
        &'a self,
        _caller: &'a str,
        _cancel: &'a CancellationToken,
        _tool: &'a str,
        args: &'a Value,
    ) -> BoxFuture<'a, CallAnswer> {
        Box::pin(async move {
            self.calls.fetch_add(1, Ordering::SeqCst);
            route_with(
                &self.registry,
                args["machine"].as_str().unwrap(),
                args,
                |_| async { Ok(snapshot()) },
            )
            .await
        })
    }

    fn context<'a>(
        &'a self,
        _caller: &'a str,
        _cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, Value> {
        Box::pin(async { json!({}) })
    }
}

#[tokio::test]
async fn outside_caller_scope_and_revocation_are_checked_before_the_peer_is_contacted() {
    let dir = tempfile::tempdir().unwrap();
    let runner = PairedRunner {
        registry: registry(dir.path()),
        calls: AtomicUsize::new(0),
    };
    let settings = Settings {
        grants: dir.path().join("outside-agents.json"),
        data: None,
        approval_wait: std::time::Duration::from_secs(1),
        needs_approver: true,
    };
    let (grant, token) = outside::create_at(
        &settings.grants,
        "test",
        "other",
        Scope::ReadOnly,
        Some(false),
    )
    .unwrap();
    let request = |tool: &str| CallRequest {
        session_id: String::new(),
        token: token.clone(),
        tool: tool.to_owned(),
        args: json!({"machine":"Laptop"}),
        outside: true,
    };
    let cancel = CancellationToken::new();
    let answer =
        outside::answer_with(&settings, &runner, request(super::LIST_HARNESSES), &cancel).await;
    assert!(answer.success, "{}", answer.content);
    let body: Value = serde_json::from_str(&answer.content).unwrap();
    assert_eq!(body["harnesses"][0]["id"], "codex");
    let mut invalid_token = request(super::LIST_HARNESSES);
    invalid_token.token = "invalid token".to_owned();
    let unauthenticated = outside::answer_with(&settings, &runner, invalid_token, &cancel).await;
    assert!(!unauthenticated.success);
    assert_eq!(runner.calls.load(Ordering::SeqCst), 1);
    let denied =
        outside::answer_with(&settings, &runner, request(super::START_SESSION), &cancel).await;
    assert!(!denied.success);
    assert_eq!(runner.calls.load(Ordering::SeqCst), 1);
    outside::revoke_at(&settings.grants, &grant.id).unwrap();
    let revoked =
        outside::answer_with(&settings, &runner, request(super::LIST_HARNESSES), &cancel).await;
    assert!(!revoked.success);
    assert_eq!(runner.calls.load(Ordering::SeqCst), 1);
}
