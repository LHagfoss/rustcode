use std::sync::atomic::{AtomicUsize, Ordering};

use rustcode_client::{Machine, MachineRegistry, Route};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::direct_interrupt::{handles, route_with};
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

#[test]
fn only_a_remote_interrupt_uses_this_route() {
    assert!(handles(
        super::INTERRUPT_SESSION,
        &json!({"machine":"paired-test-peer", "session_id":"thread"})
    ));
    assert!(handles(
        super::INTERRUPT_SESSION,
        &json!({"session_id":format!("{PEER}/thread")})
    ));
    assert!(!handles(
        super::INTERRUPT_SESSION,
        &json!({"machine":"local", "session_id":"thread"})
    ));
    assert!(!handles(
        super::UPDATE_SESSION,
        &json!({"machine":"paired-test-peer", "session_id":"thread"})
    ));
    assert!(super::direct_interrupt::outside_caller("outside:external"));
    assert!(!super::direct_interrupt::outside_caller(
        "outside:hub:hub-id"
    ));
    assert!(!super::direct_interrupt::outside_caller("a-thread"));
    for selector in [json!(true), json!(" "), json!("x".repeat(201))] {
        let refusal = super::direct_read::preflight(
            super::INTERRUPT_SESSION,
            &json!({"machine":selector, "session_id":"thread"}),
        )
        .expect("invalid selectors must be refused before routing");
        assert!(refusal.content.contains("INVALID_MACHINE"));
    }
    assert!(
        super::direct_read::preflight(
            super::INTERRUPT_SESSION,
            &json!({"machine":null, "session_id":"thread"}),
        )
        .is_none()
    );
}

#[tokio::test]
async fn interrupt_targets_only_the_selected_machine_and_qualifies_the_answer() {
    let dir = tempfile::tempdir().unwrap();
    let registry = registry(dir.path());
    for args in [
        json!({"machine":"Laptop", "session_id":"thread"}),
        json!({"session_id":format!("{PEER}/thread")}),
    ] {
        let answer = route_with(
            &registry,
            "Laptop",
            &args,
            true,
            |machine, params| async move {
                assert_eq!(machine.host_id, PEER);
                assert_eq!(params, json!({"session_id":"thread"}));
                Ok(json!({"session_id":"thread", "interrupted":true, "status":"running"}))
            },
        )
        .await;
        assert!(answer.success, "{}", answer.content);
        let body: Value = serde_json::from_str(&answer.content).unwrap();
        assert_eq!(body["session_id"], format!("{PEER}/thread"));
        assert_eq!(body["machine_id"], PEER);
        assert_eq!(body["interrupted"], true);
    }
}

#[tokio::test]
async fn denied_revoked_offline_or_mismatched_interrupts_never_fall_back() {
    let dir = tempfile::tempdir().unwrap();
    let mut registry = registry(dir.path());
    let args = json!({"machine":"Laptop", "session_id":"thread"});
    let denied = route_with(&registry, "Laptop", &args, false, |_, _| async {
        panic!("a source denial must not contact a peer")
    })
    .await;
    assert!(!denied.success);
    assert!(denied.content.contains("PERMISSION_DENIED"));
    let denied = route_with(&registry, "Laptop", &args, true, |_, _| async {
        Ok(json!({"error":{"code":"not_allowed","message":"disabled"}}))
    })
    .await;
    assert!(!denied.success);
    assert!(denied.content.contains("PERMISSION_DENIED"));
    for reason in ["permission denied", "pairing revoked", "unreachable"] {
        let answer = route_with(&registry, "Laptop", &args, true, |_, _| async move {
            Err(reason.to_owned())
        })
        .await;
        assert!(!answer.success);
        assert!(answer.content.contains(reason));
        assert!(answer.content.contains("may have"));
    }
    for invalid in [
        json!({}),
        json!({"session_id":"other", "interrupted":true}),
        json!({"session_id":"thread", "interrupted":"yes"}),
    ] {
        let answer = route_with(&registry, "Laptop", &args, true, |_, _| async move {
            Ok(invalid)
        })
        .await;
        assert!(!answer.success);
    }
    let mismatch = json!({"machine":"Laptop", "session_id":"another-host/thread"});
    let answer = route_with(&registry, "Laptop", &mismatch, true, |_, _| async {
        panic!("a mismatched host must not be contacted")
    })
    .await;
    assert!(!answer.success);
    registry.set_paused(PEER, true).unwrap();
    let answer = route_with(&registry, "Laptop", &args, true, |_, _| async {
        panic!("a paused machine must not be contacted")
    })
    .await;
    assert!(!answer.success);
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
            route_with(&self.registry, "Laptop", args, true, |_, _| async {
                Ok(json!({"session_id":"thread", "interrupted":true, "status":"running"}))
            })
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
async fn source_scope_approval_and_revocation_are_checked_before_sending() {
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
    let (readonly, readonly_token) = outside::create_at(
        &settings.grants,
        "read",
        "other",
        Scope::ReadOnly,
        Some(false),
    )
    .unwrap();
    let (ask, ask_token) = outside::create_at(
        &settings.grants,
        "ask",
        "other",
        Scope::Delegate,
        Some(true),
    )
    .unwrap();
    let (allowed, token) = outside::create_at(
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
        tool: super::INTERRUPT_SESSION.to_owned(),
        args: json!({"machine":"Laptop", "session_id":"thread"}),
        outside: true,
    };
    let cancel = CancellationToken::new();
    assert!(
        !outside::answer_with(&settings, &runner, request(&readonly_token), &cancel)
            .await
            .success
    );
    let denied_approval = CancellationToken::new();
    denied_approval.cancel();
    let refused =
        outside::answer_with(&settings, &runner, request(&ask_token), &denied_approval).await;
    assert!(!refused.success);
    assert!(refused.content.contains("cancel"));
    assert!(
        outside::answer_with(&settings, &runner, request(&token), &cancel)
            .await
            .success
    );
    outside::revoke_at(&settings.grants, &allowed.id).unwrap();
    assert!(
        !outside::answer_with(&settings, &runner, request(&token), &cancel)
            .await
            .success
    );
    assert_eq!(runner.calls.load(Ordering::SeqCst), 1);
    drop((readonly, ask));
}
