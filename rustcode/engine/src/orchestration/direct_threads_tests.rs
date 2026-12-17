use super::direct_threads::{guard_direct, handles, route_with};
use super::outside::{self, BoxFuture, Runner, Scope, Settings};
use super::tool_socket::{CallAnswer, CallRequest};
use rustcode_client::{Machine, MachineRegistry, Route};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio_util::sync::CancellationToken;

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

fn page(next: Option<&str>) -> Value {
    json!({"machine":"remote", "machine_id":"local", "scope":{"machine_id":"local"}, "sessions":[{"session_id":"remote-thread", "machine_id":"local"}], "has_more":next.is_some(), "next":next})
}

#[test]
fn dispatch_is_limited_to_remote_thread_inventory() {
    let remote = json!({"machine":"paired-inventory-test-host"});
    assert!(handles(super::LIST_SESSIONS, &remote));
    assert!(!handles(super::QUERY_DATA, &remote));
    assert!(!handles(super::READ_SESSION, &remote));
    assert!(!handles(super::LIST_SESSIONS, &json!({"machine":"local"})));
}

#[test]
fn a_member_discovered_after_routing_is_not_contacted_directly() {
    let dir = tempfile::tempdir().unwrap();
    assert!(guard_direct(dir.path(), PEER).is_ok());
    crate::daemon::private_files::publish_private_json(
        &dir.path().join("remote/hub-members.json"),
        &json!([{"host_id":PEER, "name":"Laptop", "access":"read_only", "last_seen_at":chrono::Utc::now()}]),
    ).unwrap();
    assert!(guard_direct(dir.path(), PEER).is_err());
}

#[tokio::test]
async fn headless_inventory_reads_and_pages_only_the_selected_machine() {
    let dir = tempfile::tempdir().unwrap();
    let registry = registry(dir.path());
    for (after, next) in [(None, Some("remote-thread")), (Some("remote-thread"), None)] {
        let args = json!({"machine":"Laptop", "after":after, "project":"/remote/work", "limit":1});
        let answer = route_with(
            &registry,
            "Laptop",
            &args,
            true,
            |machine, params| async move {
                assert_eq!(machine.host_id, PEER);
                assert_eq!(params["project"], "/remote/work");
                assert_eq!(params["after"], json!(after));
                assert!(params.get("machine").is_none());
                Ok(page(next))
            },
        )
        .await;
        assert!(answer.success, "{}", answer.content);
        let body: Value = serde_json::from_str(&answer.content).unwrap();
        assert_eq!(body["machine_id"], PEER);
        assert_eq!(body["scope"]["machine_id"], PEER);
        assert_eq!(body["sessions"][0]["machine_id"], PEER);
        assert_eq!(body["sessions"][0]["session_id"], "remote-thread");
        assert_eq!(body["next"], json!(next));
    }
}

#[tokio::test]
async fn denied_revoked_offline_and_invalid_inventory_never_return_local_threads() {
    let dir = tempfile::tempdir().unwrap();
    let mut registry = registry(dir.path());
    let denied_here = route_with(&registry, "Laptop", &json!({}), false, |_, _| async {
        panic!("a local cross-project denial must not contact the peer")
    })
    .await;
    assert!(!denied_here.success);
    assert!(denied_here.content.contains("PERMISSION_DENIED"));
    let denied_there = route_with(&registry, "Laptop", &json!({}), true, |_, _| async {
        Ok(json!({"error":{"code":"not_allowed","message":"disabled"}}))
    })
    .await;
    assert!(!denied_there.success);
    assert!(denied_there.content.contains("PERMISSION_DENIED"));
    for reason in ["permission denied", "pairing revoked", "unreachable"] {
        let answer = route_with(&registry, "Laptop", &json!({}), true, |_, _| async move {
            Err(reason.to_owned())
        })
        .await;
        assert!(!answer.success);
        assert!(answer.content.contains(reason));
        assert!(
            serde_json::from_str::<Value>(&answer.content)
                .unwrap()
                .get("sessions")
                .is_none()
        );
    }
    let invalid = route_with(&registry, "Laptop", &json!({}), true, |_, _| async {
        Ok(json!({"sessions":[{}]}))
    })
    .await;
    assert!(!invalid.success);
    let unknown = route_with(&registry, "missing", &json!({}), true, |_, _| async {
        panic!("an unknown machine must not be contacted")
    })
    .await;
    assert!(!unknown.success);
    registry.set_paused(PEER, true).unwrap();
    let paused = route_with(&registry, "Laptop", &json!({}), true, |_, _| async {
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
            route_with(&self.registry, "Laptop", args, true, |_, _| async {
                Ok(page(None))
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
async fn outside_scope_and_revocation_are_checked_before_contacting_the_peer() {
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
    assert!(
        outside::answer_with(&settings, &runner, request(super::LIST_SESSIONS), &cancel)
            .await
            .success
    );
    let mut invalid = request(super::LIST_SESSIONS);
    invalid.token = "invalid token".to_owned();
    assert!(
        !outside::answer_with(&settings, &runner, invalid, &cancel)
            .await
            .success
    );
    assert!(
        !outside::answer_with(&settings, &runner, request(super::START_SESSION), &cancel)
            .await
            .success
    );
    outside::revoke_at(&settings.grants, &grant.id).unwrap();
    assert!(
        !outside::answer_with(&settings, &runner, request(super::LIST_SESSIONS), &cancel)
            .await
            .success
    );
    assert_eq!(runner.calls.load(Ordering::SeqCst), 1);
}
