use super::direct_query::{handles, route_with};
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

fn result() -> Value {
    json!({"columns":["count"], "rows":[{"count":3}], "truncated":false})
}

#[test]
fn dispatch_handles_only_remote_queries() {
    assert!(handles(super::QUERY_DATA, &json!({"machine":"Laptop"})));
    assert!(!handles(super::THREAD_USAGE, &json!({"machine":"Laptop"})));
    assert!(!handles(super::QUERY_DATA, &json!({"machine":"local"})));
    assert!(!handles(super::QUERY_DATA, &json!({})));
}

#[tokio::test]
async fn query_reaches_only_the_selected_peer_and_identifies_its_result() {
    let dir = tempfile::tempdir().unwrap();
    let answer = route_with(
        &registry(dir.path()),
        "Laptop",
        &json!({
            "machine":"Laptop", "sql":"SELECT count(*) AS count FROM turns", "limit":5
        }),
        true,
        |machine, params| async move {
            assert_eq!(machine.host_id, PEER);
            assert_eq!(
                params,
                json!({"sql":"SELECT count(*) AS count FROM turns", "limit":5})
            );
            Ok(result())
        },
    )
    .await;
    assert!(answer.success, "{}", answer.content);
    let body: Value = serde_json::from_str(&answer.content).unwrap();
    assert_eq!(body["machine_id"], PEER);
    assert_eq!(body["machine"], "Laptop");
    assert_eq!(body["freshness"], "live");
    assert_eq!(body["rows"][0]["count"], 3);
    assert!(body["not_recorded"].is_string());
}

#[tokio::test]
async fn denied_revoked_offline_or_invalid_queries_never_return_local_results() {
    let dir = tempfile::tempdir().unwrap();
    let mut registry = registry(dir.path());
    let args = json!({"machine":"Laptop", "sql":"SELECT 1"});
    let denied = route_with(&registry, "Laptop", &args, false, |_, _| async {
        panic!("a source denial must not contact the peer")
    })
    .await;
    assert!(denied.content.contains("PERMISSION_DENIED"));
    let denied = route_with(&registry, "Laptop", &args, true, |_, _| async {
        Ok(json!({"error":{"code":"not_allowed","message":"disabled"}}))
    })
    .await;
    assert!(denied.content.contains("PERMISSION_DENIED"));
    for reason in ["permission denied", "pairing revoked", "unreachable"] {
        let answer = route_with(&registry, "Laptop", &args, true, |_, _| async move {
            Err(reason.to_owned())
        })
        .await;
        assert!(!answer.success);
        assert!(answer.content.contains(reason));
        assert!(
            serde_json::from_str::<Value>(&answer.content)
                .unwrap()
                .get("rows")
                .is_none()
        );
    }
    for bad in [
        json!({}),
        json!({"columns":[], "rows":[]}),
        json!({"columns":[1], "rows":[], "truncated":false}),
        json!({"columns":["one"], "rows":[1], "truncated":false}),
    ] {
        let answer = route_with(
            &registry,
            "Laptop",
            &args,
            true,
            |_, _| async move { Ok(bad) },
        )
        .await;
        assert!(!answer.success, "{}", answer.content);
    }
    for bad in [
        json!({"sql":""}),
        json!({"sql":"SELECT 1", "limit":"1"}),
        json!({"sql":"SELECT 1", "extra":true}),
    ] {
        let answer = route_with(&registry, "Laptop", &bad, true, |_, _| async {
            panic!("invalid arguments must not be sent")
        })
        .await;
        assert!(!answer.success);
    }
    let unknown = route_with(&registry, "missing", &args, true, |_, _| async {
        panic!("an unknown peer must not be contacted")
    })
    .await;
    assert!(!unknown.success);
    registry.set_paused(PEER, true).unwrap();
    let paused = route_with(&registry, "Laptop", &args, true, |_, _| async {
        panic!("a paused peer must not be contacted")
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
                Ok(result())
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
async fn outside_authentication_scope_and_revocation_gate_the_query() {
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
        args: json!({"machine":"Laptop", "sql":"SELECT 1"}),
        outside: true,
    };
    let cancel = CancellationToken::new();
    assert!(
        outside::answer_with(&settings, &runner, request(super::QUERY_DATA), &cancel)
            .await
            .success
    );
    let mut invalid = request(super::QUERY_DATA);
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
        !outside::answer_with(&settings, &runner, request(super::QUERY_DATA), &cancel)
            .await
            .success
    );
    assert_eq!(runner.calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn query_is_not_forwarded_via_hub_membership() {
    let args = json!({"machine":"Laptop", "sql":"SELECT 1"});
    assert!(
        super::outside_hub::forward("outside:test", super::QUERY_DATA, &args)
            .await
            .is_none()
    );
    assert!(
        super::outside_hub::forward_from_thread("test", super::QUERY_DATA, &args)
            .await
            .is_none()
    );
}

#[tokio::test]
async fn ask_mode_cannot_send_remote_query_without_approval() {
    let dir = tempfile::tempdir().unwrap();
    let caller = super::local_threads::test_thread(dir.path());
    crate::sessions::save_session_access(&caller, "ask");
    let answer = super::local::answer_json(
        &caller,
        &CancellationToken::new(),
        super::QUERY_DATA,
        &json!({"machine":"paired-query-unreachable", "sql":"SELECT 1"}),
    )
    .await;
    assert_eq!(answer["error"]["code"], "unavailable");
    assert!(
        answer["error"]["message"]
            .as_str()
            .unwrap_or_default()
            .contains("approve the read")
    );
    let _ =
        crate::sessions::get_active_session_dir(&caller).map(|path| std::fs::remove_dir_all(path));
}
