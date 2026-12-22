use super::{LOCAL_MACHINE_ID, MachineRegistry};
use crate::orchestration::tool_socket::CallAnswer;
use crate::remote_gateway::hub_link::{HubConfig, Members};
use serde_json::{Value, json};
use std::path::Path;

mod probe;
#[cfg(test)]
mod probe_tests;

pub(super) fn saved(dir: &Path) -> MachineRegistry {
    std::fs::read_to_string(dir.join("machines.json"))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

pub(crate) fn failure(code: &str, message: &str) -> CallAnswer {
    CallAnswer::failure(json!({"error":{"code":code,"message":message}}).to_string())
}

pub(crate) fn structured_error(tool: &str, answer: &CallAnswer) -> Option<Value> {
    if !matches!(
        crate::orchestration::mcp_names::internal_tool(tool),
        crate::orchestration::LIST_SESSIONS | crate::orchestration::READ_SESSION
    ) || answer.success
    {
        return None;
    }
    let body = serde_json::from_str::<Value>(&answer.content).ok()?;
    body["error"]["code"].is_string().then_some(body)
}

pub(crate) fn invalid() -> CallAnswer {
    failure(
        "INVALID_MACHINE",
        "Unknown or invalid machine. Pass a selector from list_machines.",
    )
}

pub(crate) fn no_route() -> CallAnswer {
    failure(
        "NO_ROUTE",
        "No hub route for this machine. Connect MCP to the hub (`rc machines hub on` and `rc remote start`), pair the target with the hub, and run `rc machines hub join <hub> --access read-only` (or pick the hub in Settings › Machines › Hub) on the target.",
    )
}

pub(crate) fn denied() -> CallAnswer {
    failure(
        "PERMISSION_DENIED",
        "Cross-project inventory is disabled. Ask the owner to review “Let agents read threads in other projects” in Settings › Harnesses on the target.",
    )
}

pub(crate) fn describe(answer: &mut Value) {
    for row in answer["machines"].as_array_mut().into_iter().flatten() {
        row["selector"] = row["id"].clone();
        row["inventory"] = json!(if row["current"] == true {
            "local"
        } else if row["hub"]["linked"] == true {
            "hub_permission_unverified"
        } else if row["hub"]["linked"] == false {
            "offline"
        } else if row.get("hub").is_some() {
            "hub_unavailable"
        } else if row["registration"]["state"] == "paired" {
            "paired_permission_unverified"
        } else {
            "no_route"
        });
    }
    answer["inventory_note"] = json!(
        "Pass selector as machine to list_threads. Unique names and display names also work. Capacity is sampled activity only. Hub and paired routes require permission to read inventory."
    );
}

pub(super) async fn describe_headless(
    answer: &mut Value,
    caller: &str,
    cancel: &tokio_util::sync::CancellationToken,
    args: &Value,
) {
    describe(answer);
    if args.get("probe").and_then(Value::as_bool) == Some(true) {
        probe::collect(answer, caller, cancel).await;
    }
}

pub(crate) fn supports_listing(page: &Value, args: &Value) -> bool {
    ["view", "sort", "harness", "summary_only"]
        .iter()
        .all(|&key| {
            let requested = &args[key];
            requested.is_null() || page["scope"][key] == *requested
        })
}

pub(crate) async fn route(
    dir: &Path,
    selector: &str,
    args: &Value,
    local: bool,
    send: impl AsyncFnOnce(String, Value) -> Option<CallAnswer>,
) -> Option<CallAnswer> {
    let selector = selector.trim();
    let own = crate::fleet::own_id(dir);
    if selector.eq_ignore_ascii_case(LOCAL_MACHINE_ID) || selector == own && !own.is_empty() {
        return None;
    }
    let hub_enabled = HubConfig::load(dir).hub;
    let members = Members::new(dir).list();
    let mut names = std::collections::BTreeSet::new();
    let mut exact = false;
    let mut consider = |id: &str, name: &str| {
        if id.is_empty() || id == own {
            return;
        }
        exact |= id == selector;
        if name.trim().eq_ignore_ascii_case(selector) {
            names.insert(id.to_owned());
        }
    };
    for peer in crate::fleet::Fleet::load(dir).entries {
        consider(&peer.host_id, &peer.name);
    }
    let paired = saved(dir);
    for machine in &paired.machines {
        consider(&machine.host_id, &machine.name);
        if let Some(display) = &machine.display_name {
            consider(&machine.host_id, display);
        }
    }
    for member in &members {
        consider(&member.host_id, &member.name);
    }
    let id = if exact {
        selector.to_owned()
    } else if names.len() + usize::from(local) > 1 {
        return Some(failure(
            "AMBIGUOUS_MACHINE",
            "Multiple machines match this name. Pass the exact selector from list_machines.",
        ));
    } else if local {
        return None;
    } else if let Some(id) = names.pop_first() {
        id
    } else {
        return Some(invalid());
    };
    if !members.iter().any(|member| member.host_id == id) {
        return if paired.machines.iter().any(|machine| machine.host_id == id) {
            None
        } else {
            Some(no_route())
        };
    }
    if !hub_enabled {
        return Some(failure(
            "HUB_UNAVAILABLE",
            "This machine is a remembered hub member, but the hub is disabled. Enable the hub and its gateway before retrying.",
        ));
    }
    let mut arguments = args.clone();
    let Some(fields) = arguments.as_object_mut() else {
        return Some(invalid());
    };
    fields.remove("machine");
    let Some(mut answer) = send(id.clone(), arguments).await else {
        return Some(no_route());
    };
    if answer.success {
        let Ok(mut page) = serde_json::from_str::<Value>(&answer.content) else {
            return Some(failure(
                "INVALID_INVENTORY",
                "Incomplete member response. Retry with a smaller limit.",
            ));
        };
        if !page["sessions"].is_array() || !supports_listing(&page, args) {
            return Some(failure(
                "INVALID_INVENTORY",
                "Missing inventory. Check the member version and retry.",
            ));
        }
        page["machine_id"] = json!(id);
        if let Some(scope) = page.get_mut("scope").and_then(Value::as_object_mut) {
            scope.insert("machine_id".to_owned(), json!(id));
        }
        if let Some(rows) = page.get_mut("sessions").and_then(Value::as_array_mut) {
            for row in rows {
                if let Some(object) = row.as_object_mut() {
                    object.insert("machine_id".to_owned(), json!(id));
                }
            }
        }
        answer.content = page.to_string();
    } else if serde_json::from_str::<Value>(&answer.content).is_err() {
        return Some(failure("REMOTE_ERROR", &answer.content));
    }
    Some(answer)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn older_peers_must_confirm_requested_listing_options() {
        let page = json!({"scope":{"view":"open"}});
        assert!(super::supports_listing(&page, &json!({})));
        assert!(super::supports_listing(&page, &json!({"view":"open"})));
        assert!(!super::supports_listing(&page, &json!({"view":"done"})));
        assert!(!super::supports_listing(
            &page,
            &json!({"summary_only":true})
        ));
    }

    #[test]
    fn structured_error_parses_list_sessions_and_list_threads_failures() {
        let err = no_route();
        assert_eq!(
            structured_error("list_sessions", &err).unwrap()["error"]["code"],
            "NO_ROUTE"
        );
        assert_eq!(
            structured_error("list_threads", &err).unwrap()["error"]["code"],
            "NO_ROUTE"
        );
        assert_eq!(
            structured_error("read_thread", &err).unwrap()["error"]["code"],
            "NO_ROUTE"
        );
        assert_eq!(
            structured_error("read_session", &err).unwrap()["error"]["code"],
            "NO_ROUTE"
        );
        assert!(structured_error("list_machines", &err).is_none());
        assert!(
            structured_error(
                "list_sessions",
                &CallAnswer {
                    success: true,
                    content: err.content
                }
            )
            .is_none()
        );
    }

    #[test]
    fn discovery_describes_paired_inventory_without_claiming_permission() {
        let mut answer = json!({"machines":[
            {"id":"local", "current":true},
            {"id":"paired", "registration":{"state":"paired"}},
            {"id":"hub", "registration":{"state":"paired"}, "hub":{"linked":false}},
            {"id":"fleet", "registration":{"state":"listed_elsewhere"}}
        ]});
        describe(&mut answer);
        assert_eq!(answer["machines"][0]["inventory"], "local");
        assert_eq!(
            answer["machines"][1]["inventory"],
            "paired_permission_unverified"
        );
        assert_eq!(answer["machines"][2]["inventory"], "offline");
        assert_eq!(answer["machines"][3]["inventory"], "no_route");
    }

    #[tokio::test]
    async fn paired_route_is_available_only_for_nonmembers() {
        let dir = tempfile::tempdir().unwrap();
        let mut registry = rustcode_client::MachineRegistry::load(dir.path()).unwrap();
        registry
            .insert(rustcode_client::Machine::new(
                "peer-id",
                "Laptop",
                "macos",
                "device-id",
                rustcode_client::Route::new("127.0.0.1:17879"),
                chrono::Utc::now(),
            ))
            .unwrap();
        let args = json!({"machine":"Laptop"});
        let direct = route(dir.path(), "Laptop", &args, false, async |_, _| {
            panic!("a nonmember must use the paired route")
        })
        .await;
        assert!(direct.is_none());

        HubConfig {
            hub: true,
            ..Default::default()
        }
        .save(dir.path())
        .unwrap();
        crate::daemon::private_files::publish_private_json(
            &dir.path().join("remote/hub-members.json"),
            &json!([{"host_id":"peer-id", "name":"Laptop", "access":"read_only", "last_seen_at":chrono::Utc::now()}]),
        ).unwrap();
        HubConfig::default().save(dir.path()).unwrap();
        let disabled = route(dir.path(), "Laptop", &args, false, async |_, _| {
            panic!("a remembered member must not bypass a disabled hub")
        })
        .await
        .expect("remembered hub members never use the paired route");
        assert!(disabled.content.contains("HUB_UNAVAILABLE"));
        HubConfig {
            hub: true,
            ..Default::default()
        }
        .save(dir.path())
        .unwrap();
        for code in ["PERMISSION_DENIED", "MACHINE_OFFLINE"] {
            let answer = route(dir.path(), "Laptop", &args, false, async |id, _| {
                assert_eq!(id, "peer-id");
                Some(failure(code, "hub refused"))
            })
            .await
            .expect("remembered hub members never fall through to direct access");
            assert!(!answer.success);
            assert!(answer.content.contains(code));
        }
    }
}
