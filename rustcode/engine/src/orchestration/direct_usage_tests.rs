use super::direct_usage::{handles, route_with};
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

fn report() -> Value {
    json!({"group_by":"model", "since":"2026-11", "project":"/remote/work", "rows":[{"model":"codex", "turns":3}], "totals":{"turns":3}, "truncated":false, "version":1})
}

#[test]
fn dispatch_only_handles_usage_on_another_machine() {
    let remote = json!({"machine":"paired-usage-test-host"});
    assert!(handles(super::THREAD_USAGE, &remote));
    assert!(!handles(super::QUERY_DATA, &remote));
    assert!(!handles(super::LIST_SESSIONS, &remote));
    assert!(!handles(super::THREAD_USAGE, &json!({"machine":"local"})));
    assert!(!handles(super::THREAD_USAGE, &json!({})));
}

#[tokio::test]
async fn headless_usage_preserves_filters_and_identifies_the_actual_peer() {
    let dir = tempfile::tempdir().unwrap();
    let registry = registry(dir.path());
    let args = json!({"machine":"Laptop", "since":"2026-11", "group_by":"model", "project":"/remote/work", "sections":["timing"]});
    let answer = route_with(&registry, "Laptop", &args, true, |machine, params| async move {
        assert_eq!(machine.host_id, PEER);
        assert_eq!(params, json!({"since":"2026-11", "group_by":"model", "project":"/remote/work", "sections":["timing"]}));
        let mut data = report();
        data["timing"] = json!({"rows":[]});
        Ok(data)
    }).await;
    assert!(answer.success, "{}", answer.content);
    let body: Value = serde_json::from_str(&answer.content).unwrap();
    assert_eq!(body["machine_id"], PEER);
    assert_eq!(body["machine"], "Laptop");
    assert_eq!(body["scope"], "this project");
    assert_eq!(body["freshness"], "live");
    assert_eq!(body["totals"]["turns"], 3);
    assert!(body["not_recorded"].is_string());
    assert!(body["timing"].is_object());
}

#[tokio::test]
async fn remote_usage_must_confirm_the_thread_filter() {
    let dir = tempfile::tempdir().unwrap();
    let registry = registry(dir.path());
    let args = json!({"thread_id":"thread-a", "group_by":"model", "since":"2026-11", "project":"/remote/work"});
    let refused = route_with(&registry, "Laptop", &args, true, |_, _| async {
        Ok(report())
    })
    .await;
    assert!(!refused.success);
    let accepted = route_with(&registry, "Laptop", &args, true, |_, params| async move {
        assert_eq!(params["thread_id"], "thread-a");
        let mut answer = report();
        answer["thread_id"] = json!("thread-a");
        Ok(answer)
    })
    .await;
    assert!(accepted.success, "{}", accepted.content);
}

#[tokio::test]
async fn default_report_is_scoped_to_the_remote_machine() {
    let dir = tempfile::tempdir().unwrap();
    let registry = registry(dir.path());
    let answer = route_with(&registry, "Laptop", &json!({"machine":"Laptop"}), true, |_, params| async move {
        assert_eq!(params, json!({}));
        Ok(json!({"group_by":"harness", "since":null, "project":null, "rows":[], "totals":{"turns":0}, "truncated":false}))
    }).await;
    assert!(answer.success, "{}", answer.content);
    let body: Value = serde_json::from_str(&answer.content).unwrap();
    assert_eq!(body["machine_id"], PEER);
    assert_eq!(body["scope"], "every project");
    assert_eq!(body["totals"]["turns"], 0);
}

#[tokio::test]
async fn grouping_uses_the_existing_case_insensitive_usage_rules() {
    let dir = tempfile::tempdir().unwrap();
    let registry = registry(dir.path());
    let args = json!({"group_by":"MODEL", "since":"2026-11", "project":"/remote/work"});
    let answer = route_with(&registry, "Laptop", &args, true, |_, _| async {
        Ok(report())
    })
    .await;
    assert!(answer.success, "{}", answer.content);
}

#[tokio::test]
async fn an_omitted_requested_section_is_not_a_complete_report() {
    let dir = tempfile::tempdir().unwrap();
    let registry = registry(dir.path());
    let args = json!({"group_by":"model", "since":"2026-11", "project":"/remote/work", "sections":["timing"]});
    let answer = route_with(&registry, "Laptop", &args, true, |_, _| async {
        Ok(report())
    })
    .await;
    assert!(!answer.success);
    assert!(answer.content.contains("INVALID_USAGE"));
}

#[tokio::test]
async fn denials_revocation_offline_and_invalid_results_never_fall_back_locally() {
    let dir = tempfile::tempdir().unwrap();
    let mut registry = registry(dir.path());
    let args = json!({"since":"2026-11", "group_by":"model", "project":"/remote/work"});
    let source_denied = route_with(&registry, "Laptop", &args, false, |_, _| async {
        panic!("a source denial must not contact the peer")
    })
    .await;
    assert!(!source_denied.success);
    assert!(source_denied.content.contains("PERMISSION_DENIED"));
    let target_denied = route_with(&registry, "Laptop", &args, true, |_, _| async {
        Ok(json!({"error":{"code":"not_allowed","message":"disabled"}}))
    })
    .await;
    assert!(!target_denied.success);
    assert!(target_denied.content.contains("PERMISSION_DENIED"));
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
                .get("totals")
                .is_none()
        );
    }
    for bad in [
        json!({}),
        json!({"rows":[], "totals":{}}),
        json!({"group_by":"harness", "since":"2026-11", "project":"/remote/work", "rows":[], "totals":{}, "truncated":false}),
        json!({"group_by":"model", "since":"2026-11", "project":null, "rows":[], "totals":{}, "truncated":false}),
        json!({"group_by":"model", "since":"2026-11", "rows":[], "totals":{}, "truncated":false}),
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
    let invalid = route_with(
        &registry,
        "Laptop",
        &json!({"since":42}),
        true,
        |_, _| async { panic!("invalid filters must not be sent") },
    )
    .await;
    assert!(!invalid.success);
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
                Ok(report())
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
async fn outside_grant_scope_and_revocation_gate_the_paired_usage_read() {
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
        args: json!({"machine":"Laptop", "since":"2026-11", "group_by":"model", "project":"/remote/work"}),
        outside: true,
    };
    let cancel = CancellationToken::new();
    assert!(
        outside::answer_with(&settings, &runner, request(super::THREAD_USAGE), &cancel)
            .await
            .success
    );
    let mut invalid = request(super::THREAD_USAGE);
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
        !outside::answer_with(&settings, &runner, request(super::THREAD_USAGE), &cancel)
            .await
            .success
    );
    assert_eq!(runner.calls.load(Ordering::SeqCst), 1);
}

#[test]
fn a_name_shared_with_the_local_machine_is_not_treated_as_local_usage() {
    let dir = tempfile::tempdir().unwrap();
    let _registry = registry(dir.path());
    let is_local =
        |name: &str| name.eq_ignore_ascii_case("Laptop") || name.eq_ignore_ascii_case("local");
    let refusal =
        super::direct_read::local_preflight(dir.path(), &json!({"machine":"Laptop"}), &is_local)
            .expect("a name shared with a paired machine is ambiguous");
    assert!(!refusal.success);
    assert!(refusal.content.contains("AMBIGUOUS_MACHINE"));
}

#[tokio::test]
async fn ask_mode_cannot_send_remote_usage_without_approval() {
    let dir = tempfile::tempdir().unwrap();
    let caller = super::local_threads::test_thread(dir.path());
    crate::sessions::save_session_access(&caller, "ask");
    let answer = super::local::answer_json(
        &caller,
        &CancellationToken::new(),
        super::THREAD_USAGE,
        &json!({"machine":"paired-usage-unreachable"}),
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
