use super::direct_read::{handles, route_with};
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

fn page(offset: u64, next: Option<u64>) -> Value {
    let mut page = json!({"session_id":"remote-thread", "title":"Remote", "status":"idle", "project":"/remote/work", "offset":offset, "text":"hello", "machine_id":"local"});
    if let Some(next) = next {
        page["next_offset"] = json!(next);
    } else {
        page["complete"] = json!(true);
    }
    page
}

#[test]
fn dispatch_is_limited_to_remote_thread_reads() {
    assert!(handles(
        super::READ_SESSION,
        &json!({"machine":"paired-read-test-host", "session_id":"thread"})
    ));
    assert!(handles(
        super::READ_SESSION,
        &json!({"session_id":format!("{PEER}/thread")})
    ));
    assert!(!handles(
        super::QUERY_DATA,
        &json!({"machine":"paired-read-test-host"})
    ));
    assert!(!handles(
        super::READ_SESSION,
        &json!({"machine":"local", "session_id":"thread"})
    ));
}

#[tokio::test]
async fn headless_reads_page_the_selected_thread_on_the_paired_machine() {
    let dir = tempfile::tempdir().unwrap();
    let registry = registry(dir.path());
    for (offset, next) in [(0, Some(5)), (5, None)] {
        let args = json!({"machine":"Laptop", "session_id":format!("{PEER}/remote-thread"), "last_turns":2, "offset":offset});
        let answer = route_with(
            &registry,
            "Laptop",
            &args,
            true,
            |machine, params| async move {
                assert_eq!(machine.host_id, PEER);
                assert_eq!(params["session_id"], "remote-thread");
                assert_eq!(params["last_turns"], 2);
                assert_eq!(params["offset"], offset);
                assert!(params.get("machine").is_none());
                Ok(page(offset, next))
            },
        )
        .await;
        assert!(answer.success, "{}", answer.content);
        let body: Value = serde_json::from_str(&answer.content).unwrap();
        assert_eq!(body["machine_id"], PEER);
        assert_eq!(body["session_id"], format!("{PEER}/remote-thread"));
        assert_eq!(body["text"], "hello");
        assert_eq!(
            body.get("next_offset"),
            next.map(|value| json!(value)).as_ref()
        );
    }
}

#[tokio::test]
async fn denied_revoked_offline_mismatched_and_invalid_reads_never_return_local_data() {
    let dir = tempfile::tempdir().unwrap();
    let mut registry = registry(dir.path());
    let args = json!({"session_id":"remote-thread"});
    let denied = route_with(&registry, "Laptop", &args, false, |_, _| async {
        panic!("a source denial must not contact the peer")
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
        assert!(
            serde_json::from_str::<Value>(&answer.content)
                .unwrap()
                .get("text")
                .is_none()
        );
    }
    for invalid in [
        json!({}),
        json!({"session_id":"wrong", "text":"hello", "offset":0, "complete":true}),
        json!({"session_id":"remote-thread", "text":"hello", "offset":0, "next_offset":0}),
    ] {
        let answer = route_with(&registry, "Laptop", &args, true, |_, _| async move {
            Ok(invalid)
        })
        .await;
        assert!(!answer.success);
    }
    let overflow = json!({"session_id":"remote-thread", "offset":u64::MAX});
    let answer = route_with(&registry, "Laptop", &overflow, true, |_, _| async {
        Ok(json!({"session_id":"remote-thread", "title":"Remote", "status":"idle", "project":"/remote/work", "offset":u64::MAX, "text":"hello", "next_offset":"invalid"}))
    }).await;
    assert!(!answer.success);
    let qualified = json!({"session_id":format!("{PEER}/remote-thread")});
    let answer = route_with(&registry, PEER, &qualified, true, |_, params| async move {
        assert_eq!(params["session_id"], "remote-thread");
        Ok(page(0, None))
    })
    .await;
    assert!(answer.success);
    let mismatched = json!({"session_id":"another-host/remote-thread"});
    let answer = route_with(&registry, "Laptop", &mismatched, true, |_, _| async {
        panic!("a mismatched host must not be contacted")
    })
    .await;
    assert!(!answer.success);
    let unknown = route_with(&registry, "missing-peer", &args, true, |_, _| async {
        panic!("an unknown machine must not be contacted")
    })
    .await;
    assert!(!unknown.success);
    assert!(unknown.content.contains("INVALID_MACHINE"));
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
                Ok(page(0, None))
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
async fn outside_scope_and_revocation_are_checked_before_the_paired_read() {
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
        args: json!({"machine":"Laptop", "session_id":"remote-thread"}),
        outside: true,
    };
    let cancel = CancellationToken::new();
    assert!(
        outside::answer_with(&settings, &runner, request(super::READ_SESSION), &cancel)
            .await
            .success
    );
    let mut invalid = request(super::READ_SESSION);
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
        !outside::answer_with(&settings, &runner, request(super::READ_SESSION), &cancel)
            .await
            .success
    );
    assert_eq!(runner.calls.load(Ordering::SeqCst), 1);
}

#[test]
fn a_name_shared_with_the_local_machine_never_falls_back_to_local_data() {
    let dir = tempfile::tempdir().unwrap();
    let _registry = registry(dir.path());
    let is_local =
        |name: &str| name.eq_ignore_ascii_case("Laptop") || name.eq_ignore_ascii_case("local");
    for args in [
        json!({"machine":"Laptop", "session_id":"remote-thread"}),
        json!({"machine":"Laptop", "project":"/remote/work", "prompt":"start"}),
        json!({"session_id":"Laptop/remote-thread"}),
        json!({"machine":"local", "session_id":format!("{PEER}/remote-thread")}),
    ] {
        let answer = super::direct_read::local_preflight(dir.path(), &args, &is_local)
            .expect("ambiguous or mismatched selectors must be refused");
        assert!(!answer.success);
    }
    assert!(
        super::direct_read::local_preflight(
            dir.path(),
            &json!({"machine":"local", "session_id":"local-thread"}),
            &is_local
        )
        .is_none()
    );
}

#[tokio::test]
async fn ask_mode_cannot_send_a_headless_remote_read_without_approval() {
    let dir = tempfile::tempdir().unwrap();
    let caller = super::local_threads::test_thread(dir.path());
    crate::sessions::save_session_access(&caller, "ask");
    let answer = super::local::answer_json(
        &caller,
        &CancellationToken::new(),
        super::READ_SESSION,
        &json!({"machine":"paired-read-unreachable", "session_id":"remote-thread"}),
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
