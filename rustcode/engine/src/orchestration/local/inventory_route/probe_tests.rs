use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use super::probe::{Probe, collect_with};

fn machines() -> Value {
    let paired = |id: &str| {
        json!({
            "id": id,
            "state": "offline",
            "reason": "no saved route answered a TCP connect",
            "registration": {"state": "paired"},
            "authentication": {"state": "unknown"},
            "actionable": {"state": null},
            "inventory": "paired_permission_unverified"
        })
    };
    json!({"machines": [
        {"id":"local", "current":true},
        paired("ready"),
        paired("denied"),
        paired("revoked"),
        paired("offline"),
        paired("old"),
        paired("peer-denied"),
        {"id":"paused", "paused":true, "registration":{"state":"paired"}},
        {"id":"hub", "hub":{"linked":true}, "registration":{"state":"paired"}},
        {"id":"discovered", "registration":{"state":"listed_elsewhere"}}
    ]})
}

#[tokio::test]
async fn authenticated_probe_reports_only_what_the_paired_inventory_proved() {
    let mut answer = machines();
    let called = Arc::new(Mutex::new(Vec::new()));
    collect_with(&mut answer, true, true, false, {
        let called = called.clone();
        move |id| {
            called.lock().unwrap().push(id.clone());
            async move {
                match id.as_str() {
                    "ready" => Probe::Ready,
                    "denied" => Probe::Denied,
                    "revoked" => Probe::Rejected,
                    "offline" => Probe::Unknown("unreachable".into()),
                    "old" => Probe::AuthenticatedUnknown("unsupported endpoint".into()),
                    "peer-denied" => Probe::PeerDenied,
                    _ => panic!("a local, paused, hub or unpaired machine was contacted"),
                }
            }
        }
    })
    .await;
    assert_eq!(called.lock().unwrap().len(), 6);
    let rows = answer["machines"].as_array().unwrap();
    assert_eq!(rows[1]["authentication"]["state"], "authenticated");
    assert_eq!(rows[1]["state"], "reachable");
    assert_eq!(
        rows[1]["reason"],
        "An authenticated paired connection succeeded."
    );
    assert_eq!(rows[1]["actionable"]["state"], true);
    assert_eq!(rows[1]["actionable"]["scope"], "thread_inventory");
    assert_eq!(rows[1]["inventory"], "paired_read_verified");
    assert!(rows[1]["authentication"]["tested_at"].is_string());
    assert_eq!(rows[2]["authentication"]["state"], "authenticated");
    assert_eq!(rows[2]["actionable"]["state"], false);
    assert_eq!(rows[2]["inventory"], "paired_read_denied");
    assert_eq!(rows[3]["authentication"]["state"], "not_authenticated");
    assert_eq!(rows[3]["authentication"]["cause"], "rejected_token");
    assert_eq!(rows[3]["actionable"]["state"], false);
    assert_eq!(rows[4]["authentication"]["state"], "unknown");
    assert!(rows[4]["actionable"]["state"].is_null());
    assert_eq!(rows[5]["authentication"]["state"], "authenticated");
    assert!(rows[5]["actionable"]["state"].is_null());
    assert_eq!(rows[5]["inventory"], "paired_permission_unverified");
    assert_eq!(rows[6]["authentication"]["state"], "authenticated");
    assert_eq!(rows[6]["actionable"]["state"], false);
    assert_eq!(rows[6]["inventory"], "paired_read_denied");
}

#[tokio::test]
async fn a_probe_without_request_source_access_or_approval_never_contacts_a_peer() {
    for (requested, allowed, approval_required) in [
        (false, true, false),
        (true, false, false),
        (true, true, true),
    ] {
        let mut answer = machines();
        collect_with(
            &mut answer,
            requested,
            allowed,
            approval_required,
            |_| async { panic!("an unrequested or unapproved inventory must not contact a peer") },
        )
        .await;
        let row = &answer["machines"][1];
        assert_eq!(row["authentication"]["state"], "unknown");
        assert!(row["actionable"]["state"].is_null());
        assert_eq!(row["inventory"], "paired_permission_unverified");
    }
}

#[test]
fn only_a_complete_scoped_page_proves_inventory_access() {
    use super::probe::{classify_frame, classify_page};
    let page =
        json!({"scope":{"projects":"all"},"sessions":[],"returned":0,"has_more":false,"next":null});
    assert!(matches!(classify_page(&page), Probe::Ready));
    assert!(matches!(
        classify_page(&json!({"error":{"code":"not_allowed"}})),
        Probe::Denied
    ));
    assert!(matches!(
        classify_frame(&json!({"error":{"data":{"code":"unauthorized_access"}}})),
        Probe::PeerDenied
    ));
    assert!(matches!(
        classify_frame(&json!({"error":{"data":{"code":"unknown"}}})),
        Probe::AuthenticatedUnknown(_)
    ));
    assert!(matches!(
        classify_frame(&json!({"result":page})),
        Probe::Ready
    ));
    for incomplete in [
        json!({}),
        json!({"scope":{"projects":"all"},"sessions":[],"returned":0,"has_more":true,"next":null}),
        json!({"scope":{"projects":"all"},"sessions":[{}],"returned":1,"has_more":false,"next":null}),
        json!({"scope":{"projects":"current"},"sessions":[],"returned":0,"has_more":false,"next":null}),
        json!({"scope":{"projects":"all"},"sessions":[{"session_id":"a"},{"session_id":"b"}],"returned":2,"has_more":false,"next":null}),
        json!({"error":{"code":"failed"}}),
    ] {
        assert!(
            matches!(classify_page(&incomplete), Probe::AuthenticatedUnknown(_)),
            "{incomplete}"
        );
    }
}
