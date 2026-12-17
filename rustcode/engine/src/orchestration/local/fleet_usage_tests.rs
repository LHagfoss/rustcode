use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use super::fleet_usage::collect_with;
use crate::orchestration::tool_socket::CallAnswer;
use rustcode_client::{Machine, MachineRegistry, Route};

fn report(turns: u64, cost: Option<f64>) -> CallAnswer {
    CallAnswer {
        success: true,
        content: json!({
            "group_by": "harness", "since": null, "project": null,
            "rows": [{"turns": turns, "cost_usd": cost}], "truncated": false,
            "totals": {"turns": turns, "cost_usd": cost}
        })
        .to_string(),
    }
}

fn machines() -> Value {
    json!({"machines": [
        {"id":"local", "current":true, "stats":{"coverage":"included"}},
        {"id":"online", "registration":{"state":"paired"}, "stats":{"coverage":"unauthenticated"}},
        {"id":"offline", "registration":{"state":"paired"}, "stats":{"coverage":"unreachable"}},
        {"id":"denied", "registration":{"state":"paired"}, "stats":{"coverage":"unauthenticated"}},
        {"id":"hub", "registration":{"state":"paired"}, "hub":{"linked":true}, "stats":{"coverage":"unauthorized"}},
        {"id":"elsewhere", "registration":{"state":"listed_elsewhere"}, "stats":{"coverage":"unauthorized"}}
    ]})
}

#[tokio::test]
async fn fleet_usage_includes_only_successful_reads_and_keeps_other_counts_unknown() {
    let mut answer = machines();
    let called = Arc::new(Mutex::new(Vec::new()));
    collect_with(&mut answer, true, false, {
        let called = called.clone();
        move |id| {
            called.lock().unwrap().push(id.clone());
            async move {
                match id.as_str() {
                    "local" => report(4, Some(1.0)),
                    "online" => report(3, None),
                    "offline" => CallAnswer::failure(
                        json!({"error":{"code":"REMOTE_ERROR","message":"unreachable"}})
                            .to_string(),
                    ),
                    "denied" => CallAnswer::failure(
                        json!({"error":{"code":"PERMISSION_DENIED","message":"revoked"}})
                            .to_string(),
                    ),
                    _ => panic!("a hub member or unpaired peer must not be contacted"),
                }
            }
        }
    })
    .await;
    assert_eq!(called.lock().unwrap().len(), 4);
    let rows = answer["machines"].as_array().unwrap();
    assert_eq!(rows[1]["usage"]["coverage"], "included");
    assert_eq!(rows[1]["usage"]["turns"], 3);
    assert!(rows[1]["usage"]["cost_usd"].is_null());
    assert_eq!(rows[1]["stats"]["coverage"], "partial");
    assert_eq!(rows[1]["stats"]["threads"], "unknown");
    assert_eq!(rows[1]["stats"]["projects"], "unknown");
    for row in &rows[2..] {
        assert_ne!(row["usage"]["coverage"], "included");
        assert!(row["usage"]["turns"].is_null());
    }
    assert_eq!(answer["fleet_usage"]["machines"], 6);
    assert_eq!(answer["fleet_usage"]["included"], 2);
    assert_eq!(answer["fleet_usage"]["unavailable"], 4);
    assert_eq!(answer["fleet_usage"]["turns"].as_f64(), Some(7.0));
    assert_eq!(answer["fleet_usage"]["reported_cost_usd"], 1.0);
    assert_eq!(answer["fleet_usage"]["cost_unreported_machines"], 1);
}

#[tokio::test]
async fn denied_scope_and_missing_approval_do_not_contact_peers() {
    let mut disabled = machines();
    collect_with(&mut disabled, false, false, |_| async {
        panic!("cross-project denial must not read any store")
    })
    .await;
    assert_eq!(disabled["fleet_usage"]["included"], 0);
    assert!(disabled["fleet_usage"]["turns"].is_null());

    let mut ask = machines();
    collect_with(&mut ask, true, true, |id| async move {
        assert_eq!(id, "local", "an unapproved read must not contact a peer");
        report(4, Some(1.0))
    })
    .await;
    assert_eq!(ask["machines"][1]["usage"]["coverage"], "approval_required");
    assert_eq!(ask["fleet_usage"]["included"], 1);
}

#[tokio::test]
async fn incomplete_malformed_and_cancelled_reads_never_become_zeroes_or_totals() {
    for response in [
        CallAnswer { success: true, content: json!({"group_by":"harness", "since":null, "project":null, "rows":[], "totals":{"turns":3,"cost_usd":null}, "truncated":true}).to_string() },
        CallAnswer { success: true, content: json!({"totals":{}}).to_string() },
        CallAnswer { success: true, content: json!({"group_by":"harness", "since":null, "project":null, "rows":[], "totals":{"turns":3,"cost_usd":null}, "truncated":false}).to_string() },
        CallAnswer { success: true, content: json!({"group_by":"harness", "since":null, "project":null, "rows":[{"turns":3,"cost_usd":1.0}], "totals":{"turns":3,"cost_usd":2.0}, "truncated":false}).to_string() },
        CallAnswer::failure(json!({"error":{"code":"REMOTE_ERROR","message":"cancelled"}}).to_string()),
    ] {
        let mut answer = json!({"machines":[{"id":"peer", "registration":{"state":"paired"}, "stats":{"coverage":"unauthenticated"}}]});
        collect_with(&mut answer, true, false, |_| {
            let response = response.clone();
            async move { response }
        }).await;
        assert_ne!(answer["machines"][0]["usage"]["coverage"], "included");
        assert!(answer["fleet_usage"]["turns"].is_null());
    }
}

#[tokio::test]
async fn reaching_the_group_limit_is_incomplete_even_when_the_peer_says_untruncated() {
    let mut answer = json!({"machines":[{"id":"peer", "registration":{"state":"paired"}, "stats":{"coverage":"unauthenticated"}}]});
    collect_with(&mut answer, true, false, |_| async {
        CallAnswer {
            success: true,
            content: json!({"group_by":"harness", "since":null, "project":null, "rows":vec![json!({}); crate::data_store::MAX_ROWS], "totals":{"turns":3,"cost_usd":null}, "truncated":false}).to_string(),
        }
    }).await;
    assert_eq!(answer["machines"][0]["usage"]["coverage"], "incomplete");
    assert_eq!(answer["fleet_usage"]["incomplete"], 1);
    assert!(answer["fleet_usage"]["turns"].is_null());
}

#[tokio::test]
async fn fleet_accepts_the_actual_store_report_with_missing_costs() {
    use crate::data_store::{GroupBy, open, usage_at};

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("usage.db");
    let connection = open(&path).unwrap();
    connection
        .execute_batch(
            "INSERT INTO turns (thread_id, started_at, harness, status, cost_usd) VALUES
        ('thread-a', '2026-11-20T10:00:00Z', 'codex', 'completed', 0.25),
        ('thread-a', '2026-11-20T11:00:00Z', 'codex', 'completed', NULL),
        ('thread-a', '2026-11-20T12:00:00Z', 'pi', 'completed', 0.5);",
        )
        .unwrap();
    connection
        .execute_batch("UPDATE turns SET input_tokens=12, output_tokens=0 WHERE harness='codex'")
        .unwrap();
    let report = usage_at(&path, None, GroupBy::Harness, None).unwrap();
    let mut answer =
        json!({"machines":[{"id":"local", "current":true, "stats":{"coverage":"included"}}]});
    collect_with(&mut answer, true, false, |_| {
        let report = report.clone();
        async move {
            CallAnswer {
                success: true,
                content: report.to_string(),
            }
        }
    })
    .await;
    assert_eq!(answer["fleet_usage"]["included"], 1);
    let fleet = &answer["fleet_usage"];
    assert_eq!(fleet["input_tokens"], 24);
    assert_eq!(fleet["output_tokens"], 0);
    assert!(fleet["cached_tokens"].is_null());
    assert_eq!(fleet["counter_machines"]["cached_tokens"], 0);
    assert_eq!(fleet["counter_machines"]["input_tokens"], 1);
    assert_eq!(fleet["turns_without_input_tokens"], 1);
    assert_eq!(fleet["turns_without_cost"], 1);
    assert_eq!(answer["fleet_usage"]["turns"].as_f64(), Some(3.0));
    assert_eq!(
        answer["fleet_usage"]["reported_cost_usd"].as_f64(),
        Some(0.75)
    );
}

#[tokio::test]
async fn fleet_reads_use_the_scoped_paired_route_for_allowed_denied_and_revoked_peers() {
    let dir = tempfile::tempdir().unwrap();
    let mut registry = MachineRegistry::load(dir.path()).unwrap();
    let ids = [
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "cccccccccccccccccccccccccccccccc",
    ];
    for id in ids {
        registry
            .insert(Machine::new(
                id,
                id,
                "macos",
                "0123456789abcdef",
                Route::new("127.0.0.1:17879"),
                chrono::Utc::now(),
            ))
            .unwrap();
    }
    let registry = Arc::new(registry);
    let mut answer = json!({"machines":ids.iter().map(|id| json!({"id":id,"registration":{"state":"paired"},"stats":{"coverage":"unauthenticated"}})).collect::<Vec<_>>()});
    collect_with(&mut answer, true, false, move |id| {
        let registry = registry.clone();
        async move {
            let args = json!({"machine":id.clone(), "group_by":"harness"});
            crate::orchestration::direct_usage::route_with(
                &registry,
                &id,
                &args,
                true,
                |machine, params| async move {
                    assert_eq!(params, json!({"group_by":"harness"}));
                    match machine.host_id.as_str() {
                        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" => {
                            Ok(serde_json::from_str(&report(3, Some(1.0)).content).unwrap())
                        }
                        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" => {
                            Ok(json!({"error":{"code":"not_allowed","message":"disabled"}}))
                        }
                        _ => Err("pairing revoked".to_owned()),
                    }
                },
            )
            .await
        }
    })
    .await;
    assert_eq!(answer["machines"][0]["usage"]["coverage"], "included");
    assert_eq!(answer["machines"][1]["usage"]["coverage"], "unauthorized");
    assert_eq!(answer["machines"][2]["usage"]["coverage"], "unavailable");
    assert_eq!(answer["fleet_usage"]["included"], 1);
    assert_eq!(answer["fleet_usage"]["turns"].as_f64(), Some(3.0));
}

#[tokio::test]
async fn fleet_counters_exclude_missing_or_inconsistent_fields_independently() {
    let mut answer = machines();
    collect_with(&mut answer, true, false, |id| async move {
        let mut response = report(2, None);
        if id == "offline" {
            return response;
        }
        let mut body: Value = serde_json::from_str(&response.content).unwrap();
        let input = if id == "local" { 5 } else { 8 };
        body["rows"][0]["input_tokens"] = json!(input);
        body["totals"]["input_tokens"] = if id == "denied" {
            json!(99)
        } else {
            json!(input)
        };
        for key in ["turns_without_input_tokens", "output_tokens"] {
            body["rows"][0][key] = json!(3);
            body["totals"][key] = json!(3);
        }
        response.content = body.to_string();
        response
    })
    .await;
    let fleet = &answer["fleet_usage"];
    assert_eq!(fleet["included"], 4);
    assert_eq!(fleet["input_tokens"], 13);
    assert_eq!(fleet["counter_machines"]["input_tokens"], 2);
    assert_eq!(fleet["output_tokens"], 9);
    assert!(fleet["turns_without_input_tokens"].is_null());
    assert!(answer["machines"][3]["usage"]["input_tokens"].is_null());
}
