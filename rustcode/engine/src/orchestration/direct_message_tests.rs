use std::sync::atomic::{AtomicUsize, Ordering};

use rustcode_client::{Machine, MachineRegistry, Route};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::direct_message::{handles, route_with};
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
    json!({"machine":PEER, "session_id":"remote-thread", "message":"Review the project"})
}

#[test]
fn only_remote_messages_use_the_paired_route() {
    assert!(handles(super::MESSAGE_SESSION, &args()));
    assert!(handles(
        super::MESSAGE_SESSION,
        &json!({"session_id":format!("{PEER}/remote-thread"), "message":"hi"})
    ));
    assert!(!handles(
        super::MESSAGE_SESSION,
        &json!({"machine":"local", "session_id":"thread", "message":"hi"})
    ));
    assert!(!handles(super::READ_SESSION, &args()));
    for selector in [json!(true), json!(" "), json!("x".repeat(201))] {
        let refusal = super::direct_read::preflight(
            super::MESSAGE_SESSION,
            &json!({"machine":selector, "session_id":"thread", "message":"hi"}),
        )
        .expect("invalid selectors must not fall through to a local message");
        assert!(refusal.content.contains("INVALID_MACHINE"));
    }
    let dir = tempfile::tempdir().unwrap();
    let mismatch = super::direct_read::local_preflight(
        dir.path(),
        &json!({"machine":"local", "session_id":format!("{PEER}/thread"), "message":"hi"}),
        &|name| name == "local",
    )
    .expect("a remote thread must never be treated as local");
    assert!(mismatch.content.contains("INVALID_MACHINE"));
}

#[tokio::test]
async fn one_way_message_reaches_only_the_selected_peer() {
    let dir = tempfile::tempdir().unwrap();
    let registry = registry(dir.path());
    for args in [
        args(),
        json!({"session_id":format!("{PEER}/remote-thread"), "message":"Review the project", "return_to":"none"}),
    ] {
        let answer = route_with(&registry, PEER, &args, true, |machine, params| async move {
            assert_eq!(machine.host_id, PEER);
            assert_eq!(params, json!({"session_id":"remote-thread", "message":"Review the project", "return_to":"none"}));
            Ok(json!({"session_id":"remote-thread", "preview":"Review the project", "return_to":"none"}))
        }).await;
        assert!(answer.success, "{}", answer.content);
        let body: Value = serde_json::from_str(&answer.content).unwrap();
        assert_eq!(body["session_id"], format!("{PEER}/remote-thread"));
        assert_eq!(body["machine_id"], PEER);
        assert_eq!(body["return_to"], "none");
    }
}

#[tokio::test]
async fn refused_messages_never_fall_back_or_silently_discard_options() {
    let dir = tempfile::tempdir().unwrap();
    let mut registry = registry(dir.path());
    let denied = route_with(&registry, PEER, &args(), false, |_, _| async {
        panic!("a source denial must not contact the peer")
    })
    .await;
    assert!(!denied.success);
    for invalid in [
        json!({"machine":PEER,"session_id":"remote-thread","message":"hi","return_to":"me"}),
        json!({"machine":PEER,"session_id":"remote-thread","message":"hi","client_request_id":"retry"}),
        json!({"machine":PEER,"session_id":"remote-thread","message":"hi","attachments":["/tmp/file"]}),
        json!({"machine":PEER,"session_id":"remote-thread","message":"hi","steer":true}),
        json!({"machine":PEER,"session_id":"another-host/thread","message":"hi"}),
        json!({"machine":"Laptop","session_id":"remote-thread","message":"hi"}),
        json!({"machine":PEER,"session_id":"../bad","message":"hi"}),
    ] {
        let selector = invalid["machine"].as_str().unwrap();
        let answer = route_with(&registry, selector, &invalid, true, |_, _| async {
            panic!("an invalid message must not contact the peer")
        })
        .await;
        assert!(!answer.success, "{invalid}");
    }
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
    let denied = route_with(&registry, PEER, &args(), true, |_, _| async {
        Ok(json!({"error":{"code":"not_allowed","message":"disabled"}}))
    })
    .await;
    assert!(!denied.success);
    for invalid in [
        json!({}),
        json!({"session_id":"other","return_to":"none","preview":"hi"}),
        json!({"session_id":"remote-thread","return_to":"me","preview":"hi"}),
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
                Ok(json!({"session_id":"remote-thread", "preview":"Review the project", "return_to":"none"}))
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
async fn caller_scope_approval_and_revocation_are_checked_before_sending() {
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
        tool: super::MESSAGE_SESSION.to_owned(),
        args: args(),
        outside: true,
    };
    let cancel = CancellationToken::new();
    assert!(
        !outside::answer_with(&settings, &runner, request(&readonly), &cancel)
            .await
            .success
    );
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    assert!(
        !outside::answer_with(&settings, &runner, request(&ask), &cancelled)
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
