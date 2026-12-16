use super::direct_projects::{handles, route_with};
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

#[test]
fn direct_dispatch_only_handles_a_remote_project_inventory() {
    let remote = json!({"machine":"paired-inventory-test-host"});
    assert!(handles(super::LIST_PROJECTS, &remote));
    assert!(!handles(super::QUERY_DATA, &remote));
    assert!(!handles(super::LIST_PROJECTS, &json!({"machine":"local"})));
    assert!(!handles(super::LIST_PROJECTS, &json!({})));
}

#[tokio::test]
async fn headless_project_inventory_uses_the_named_peer_and_pages_projects() {
    let dir = tempfile::tempdir().unwrap();
    let registry = registry(dir.path());
    let answer = route_with(
        &registry,
        "Laptop",
        &json!({"limit": 1}),
        |machine| async move {
            assert_eq!(machine.name, "Laptop");
            Ok(vec![
                json!({"sessionId":"one", "cwd":"/work/one", "updatedAt":"2026-01-02T00:00:00Z"}),
                json!({"sessionId":"two", "cwd":"/work/two", "updatedAt":"2026-01-01T00:00:00Z"}),
            ])
        },
    )
    .await;
    assert!(answer.success, "{}", answer.content);
    let page: Value = serde_json::from_str(&answer.content).unwrap();
    assert_eq!(page["machine_id"], "0123456789abcdef0123456789abcdef");
    assert_eq!(page["projects"][0]["path"], "/work/one");
    assert_eq!(page["projects"][0]["threads"], 1);
    assert_eq!(page["total"], 2);
    assert_eq!(page["next"], "/work/one");
    assert_eq!(page["has_more"], true);
}

#[tokio::test]
async fn project_inventory_groups_worktrees_and_keeps_unknown_folders_unassigned() {
    let dir = tempfile::tempdir().unwrap();
    let registry = registry(dir.path());
    let answer = route_with(&registry, "Laptop", &json!({}), |_| async {
        Ok(vec![
            json!({"sessionId":"one", "cwd":"/work/repo", "_meta":{"rustcode":{"repo":"/work/repo"}}}),
            json!({"sessionId":"two", "cwd":"/work/branch", "_meta":{"rustcode":{"worktree":{"repo":"/work/repo"},"status":"running"}}}),
            json!({"sessionId":"three", "cwd":"/home/person", "_meta":{"workspaceUnknown":true}}),
            json!({"sessionId":"four", "cwd":"C:/"}),
            json!({"sessionId":"five", "cwd":"/"}),
        ])
    })
    .await;
    assert!(answer.success, "{}", answer.content);
    let page: Value = serde_json::from_str(&answer.content).unwrap();
    assert_eq!(page["total"], 1);
    assert_eq!(page["projects"][0]["path"], "/work/repo");
    assert_eq!(page["projects"][0]["threads"], 2);
    assert_eq!(page["projects"][0]["working"], true);
    assert_eq!(page["counts"]["unassigned_threads"], 3);
    assert_eq!(page["counts"]["worktree_threads"], 1);
}

#[tokio::test]
async fn duplicate_threads_refuse_an_inconsistent_inventory() {
    let dir = tempfile::tempdir().unwrap();
    let registry = registry(dir.path());
    let answer = route_with(&registry, "Laptop", &json!({}), |_| async {
        Ok(vec![
            json!({"sessionId":"one", "cwd":"/work/one"}),
            json!({"sessionId":"one", "cwd":"/work/one"}),
        ])
    })
    .await;
    assert!(!answer.success, "{}", answer.content);
    assert!(answer.content.contains("retry the inventory"));
}

#[tokio::test]
async fn denied_revoked_or_unreachable_peer_never_returns_local_projects() {
    let dir = tempfile::tempdir().unwrap();
    let registry = registry(dir.path());
    for reason in ["permission denied", "pairing revoked", "unreachable"] {
        let answer = route_with(&registry, "Laptop", &json!({}), |_| async move {
            Err(reason.to_owned())
        })
        .await;
        assert!(!answer.success, "{}", answer.content);
        assert!(answer.content.contains(reason), "{}", answer.content);
        let body: Value = serde_json::from_str(&answer.content).unwrap();
        assert!(body.get("projects").is_none(), "{}", answer.content);
    }
    let answer = route_with(&registry, "missing", &json!({}), |_| async {
        panic!("an unknown machine must not be contacted")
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
            route_with(
                &self.registry,
                args["machine"].as_str().unwrap(),
                args,
                |_| async { Ok(vec![json!({"sessionId":"remote", "cwd":"/remote/project"})]) },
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
async fn outside_read_only_grant_can_read_remote_projects_but_a_revoked_grant_cannot() {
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
    let result =
        outside::answer_with(&settings, &runner, request(super::LIST_PROJECTS), &cancel).await;
    assert!(result.success, "{}", result.content);
    let page: Value = serde_json::from_str(&result.content).unwrap();
    assert_eq!(page["projects"][0]["path"], "/remote/project");
    let denied =
        outside::answer_with(&settings, &runner, request(super::START_SESSION), &cancel).await;
    assert!(!denied.success);
    assert_eq!(runner.calls.load(Ordering::SeqCst), 1);
    outside::revoke_at(&settings.grants, &grant.id).unwrap();
    let revoked =
        outside::answer_with(&settings, &runner, request(super::LIST_PROJECTS), &cancel).await;
    assert!(!revoked.success);
    assert_eq!(runner.calls.load(Ordering::SeqCst), 1);
}
