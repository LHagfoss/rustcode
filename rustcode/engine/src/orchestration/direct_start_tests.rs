use std::sync::atomic::{AtomicUsize, Ordering};

use rustcode_client::{Machine, MachineRegistry, Route};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::direct_start::{handles, route_with};
use super::outside::{self, BoxFuture, Runner, Scope, Settings};
use super::tool_socket::{CallAnswer, CallRequest};

const PEER: &str = "0123456789abcdef0123456789abcdef";

fn registry(dir: &std::path::Path) -> MachineRegistry {
    let mut registry = MachineRegistry::load(dir).unwrap();
    registry
        .insert(Machine::new(
            PEER,
            "Laptop",
            "macos",
            "0123456789abcdef",
            Route::new("127.0.0.1:17879"),
            chrono::Utc::now(),
        ))
        .unwrap();
    registry
}

fn args() -> Value {
    json!({"machine":PEER, "project":"/remote/work", "prompt":"Review the project", "access":"ask"})
}

#[test]
fn only_outside_remote_starts_are_routed() {
    assert!(handles(
        super::START_SESSION,
        &json!({"machine":"paired-start-test-peer", "prompt":"hi"})
    ));
    assert!(!handles(
        super::START_SESSION,
        &json!({"machine":"local", "prompt":"hi"})
    ));
    assert!(!handles(super::MESSAGE_SESSION, &args()));
    assert!(super::direct_interrupt::outside_caller("outside:external"));
    assert!(!super::direct_interrupt::outside_caller(
        "outside:hub:hub-id"
    ));
    for selector in [json!(true), json!(" "), json!("x".repeat(201))] {
        let refusal = super::direct_read::preflight(
            super::START_SESSION,
            &json!({"machine":selector, "project":"/remote/work", "prompt":"hi"}),
        )
        .expect("invalid selectors must not fall through to a local start");
        assert!(refusal.content.contains("INVALID_MACHINE"));
    }
}

#[tokio::test]
async fn headless_start_uses_the_named_peer_and_qualifies_the_thread() {
    let dir = tempfile::tempdir().unwrap();
    let registry = registry(dir.path());
    let answer = route_with(&registry, PEER, &args(), true, |machine, params| async move {
        assert_eq!(machine.host_id, PEER);
        assert_eq!(params, json!({"project":"/remote/work", "prompt":"Review the project", "access":"ask", "standalone":true}));
        Ok(json!({"session_id":"remote-thread", "receipt":"started", "standalone":true, "access":"ask"}))
    }).await;
    assert!(answer.success, "{}", answer.content);
    let body: Value = serde_json::from_str(&answer.content).unwrap();
    assert_eq!(body["session_id"], format!("{PEER}/remote-thread"));
    assert_eq!(body["machine_id"], PEER);
    assert_eq!(body["access"], "ask");
}

#[tokio::test]
async fn denied_revoked_offline_or_invalid_starts_do_not_start_locally() {
    let dir = tempfile::tempdir().unwrap();
    let mut registry = registry(dir.path());
    let denied = route_with(&registry, PEER, &args(), false, |_, _| async {
        panic!("a source denial must not contact the peer")
    })
    .await;
    assert!(!denied.success);
    assert!(denied.content.contains("PERMISSION_DENIED"));
    let denied = route_with(&registry, PEER, &args(), true, |_, _| async {
        Ok(json!({"error":{"code":"not_allowed","message":"disabled"}}))
    })
    .await;
    assert!(!denied.success);
    assert!(denied.content.contains("disabled"));
    let name = json!({"machine":"Laptop", "project":"/remote/work", "prompt":"hi"});
    let ambiguous = route_with(&registry, "Laptop", &name, true, |_, _| async {
        panic!("a machine name must not select a paired start")
    })
    .await;
    assert!(!ambiguous.success);
    assert!(ambiguous.content.contains("exact selector"));
    for reason in ["permission denied", "pairing revoked", "unreachable"] {
        let answer = route_with(&registry, PEER, &args(), true, |_, _| async move {
            Err(reason.to_owned())
        })
        .await;
        assert!(!answer.success);
        assert!(answer.content.contains(reason));
        assert!(answer.content.contains("before retrying"));
        assert!(answer.content.contains("locally"));
    }
    for invalid in [
        json!({}),
        json!({"session_id":"../bad", "receipt":"started", "standalone":true, "access":"edits"}),
        json!({"session_id":"remote-thread", "receipt":"started", "standalone":true, "access":"edits"}),
        json!({"session_id":"remote-thread", "receipt":"started", "standalone":true, "access":"full"}),
    ] {
        let answer = route_with(
            &registry,
            PEER,
            &args(),
            true,
            |_, _| async move { Ok(invalid) },
        )
        .await;
        assert!(!answer.success);
    }
    for invalid in [
        json!({"machine":PEER, "prompt":"hi"}),
        json!({"machine":PEER, "project":"/remote/work", "prompt":"hi", "client_request_id":"retry"}),
        json!({"machine":PEER, "project":"/remote/work", "prompt":"hi", "preset":"saved"}),
        json!({"machine":PEER, "project":"/remote/work", "prompt":"hi", "access":"full"}),
        json!({"machine":PEER, "project":"/remote/work", "prompt":"hi", "extra":true}),
    ] {
        let answer = route_with(&registry, PEER, &invalid, true, |_, _| async {
            panic!("an invalid start must not contact the peer")
        })
        .await;
        assert!(!answer.success, "{invalid}");
    }
    registry.set_paused(PEER, true).unwrap();
    let paused = route_with(&registry, PEER, &args(), true, |_, _| async {
        panic!("a paused machine must not be contacted")
    })
    .await;
    assert!(!paused.success);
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
            route_with(&self.registry, PEER, args, true, |_, _| async {
                Ok(json!({"session_id":"remote-thread", "receipt":"started", "standalone":true, "access":"ask"}))
            }).await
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
async fn source_scope_approval_and_revocation_precede_start() {
    let dir = tempfile::tempdir().unwrap();
    let runner = PairedRunner {
        registry: registry(dir.path()),
        calls: AtomicUsize::new(0),
    };
    let settings = Settings {
        grants: dir.path().join("outside.json"),
        data: None,
        approval_wait: std::time::Duration::from_secs(1),
        needs_approver: false,
    };
    let (_, readonly) = outside::create_at(
        &settings.grants,
        "read",
        "other",
        Scope::ReadOnly,
        Some(false),
    )
    .unwrap();
    let (_, ask) = outside::create_at(
        &settings.grants,
        "ask",
        "other",
        Scope::Delegate,
        Some(true),
    )
    .unwrap();
    let (grant, token) = outside::create_at(
        &settings.grants,
        "threads",
        "other",
        Scope::Delegate,
        Some(false),
    )
    .unwrap();
    let request = |token: &str| CallRequest {
        session_id: String::new(),
        token: token.to_owned(),
        tool: super::START_SESSION.to_owned(),
        args: args(),
        outside: true,
    };
    let cancel = CancellationToken::new();
    assert!(
        !outside::answer_with(&settings, &runner, request(&readonly), &cancel)
            .await
            .success
    );
    let denied = CancellationToken::new();
    denied.cancel();
    assert!(
        !outside::answer_with(&settings, &runner, request(&ask), &denied)
            .await
            .success
    );
    assert!(
        outside::answer_with(&settings, &runner, request(&token), &cancel)
            .await
            .success
    );
    outside::revoke_at(&settings.grants, &grant.id).unwrap();
    assert!(
        !outside::answer_with(&settings, &runner, request(&token), &cancel)
            .await
            .success
    );
    assert_eq!(runner.calls.load(Ordering::SeqCst), 1);
}
