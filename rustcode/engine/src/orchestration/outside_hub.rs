//! Outside agents and the fleet's hub (#3957, `remote_gateway/hub_link.rs`).
//!
//! On the hub, a call whose `machine` names a member is sent to that member
//! once the hub's own gate has allowed it ([`forward`]), and `list_machines`
//! lists the members ([`with_members_value`]). On a member, a call the hub sent is
//! answered through the same gate as a local outside agent's, with the
//! membership in place of a grant ([`answer_for_hub`]): its access is the
//! ceiling the owner set when joining, and `ask` asks in the app here.

use super::outside::{self, EngineRunner, Grant, Runner, Scope, Settings};
use super::tool_socket::CallAnswer;
use crate::remote_gateway::hub_link::{HubCallAnswer, HubConfig, Membership};
use crate::remote_gateway::lifecycle::RemoteLifecycle;
use serde_json::{Value, json};
use std::path::Path;
use tokio_util::sync::CancellationToken;

/// The grant id of calls a hub forwarded, followed by the hub's `host_id`.
pub const HUB_GRANT_PREFIX: &str = "hub:";

/// The membership behind the grant id `hub:<host id>`, while this machine is
/// still a member of that hub.
pub fn membership_of(grant_id: &str) -> Option<Membership> {
    let hub = grant_id.strip_prefix(HUB_GRANT_PREFIX)?;
    HubConfig::current()
        .member
        .filter(|member| member.machine == hub)
}

/// The grant a forwarded call is checked against: the membership's access
/// and `ask`, named after who asked on the hub.
fn hub_grant(membership: &Membership, caller: &str) -> Grant {
    let caller = caller.trim();
    let name = if caller.is_empty() {
        format!("the hub {}", membership.name)
    } else {
        format!("{caller} via the hub {}", membership.name)
    };
    Grant {
        expires_at: None,
        id: format!("{HUB_GRANT_PREFIX}{}", membership.machine),
        name,
        platform: "hub".to_owned(),
        scope: membership.access,
        ask: membership.ask,
        token_hash: String::new(),
        created_at: String::new(),
        last_used_at: None,
        last_tool: None,
        refresh_hash: None,
        refresh_until: None,
        oauth_client: None,
    }
}

/// Answer one call the hub sent this machine.
pub async fn answer_for_hub(
    tool: &str,
    arguments: &Value,
    caller: &str,
    cancel: &CancellationToken,
) -> CallAnswer {
    let (Some(settings), Some(config_dir)) = (Settings::machine(), crate::config::get_config_dir())
    else {
        return CallAnswer::failure(
            "error: RustCode has no configuration directory on that machine. Nothing was sent.",
        );
    };
    answer_for_hub_with(
        &settings,
        &EngineRunner,
        &config_dir,
        tool,
        arguments,
        caller,
        cancel,
    )
    .await
}

pub async fn answer_for_hub_with(
    settings: &Settings,
    runner: &dyn Runner,
    config_dir: &Path,
    tool: &str,
    arguments: &Value,
    caller: &str,
    cancel: &CancellationToken,
) -> CallAnswer {
    let Some(membership) = HubConfig::load(config_dir).member else {
        if tool == super::LIST_SESSIONS {
            return super::local::inventory_route::failure(
                "PERMISSION_DENIED",
                "This machine has left the hub. Ask its owner to review hub membership before retrying.",
            );
        }
        return CallAnswer::failure(
            "error: this machine has left the hub, so the hub cannot act on it. Nothing was sent.",
        );
    };
    let grant = hub_grant(&membership, caller);
    let hub = membership.machine.clone();
    let still_allowed = move |needed: Scope| {
        HubConfig::load(config_dir)
            .member
            .is_some_and(|member| member.machine == hub && member.access >= needed)
    };
    outside::answer_granted(
        settings,
        runner,
        &grant,
        tool,
        arguments,
        cancel,
        &still_allowed,
    )
    .await
}

/// The machine `args` names when it is not this computer: either an explicit
/// `machine` argument, or the `<host_id>/<session_id>` prefix of `session_id`.
fn named_machine(args: &Value) -> Option<(String, bool)> {
    if let Some(machine) = args
        .get("machine")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|machine| !machine.is_empty())
    {
        return super::local::local_machine(args)
            .is_err()
            .then(|| (machine.to_owned(), false));
    }
    let session = args.get("session_id").and_then(Value::as_str)?.trim();
    let (host, _) = session.split_once('/')?;
    let host = host.trim();
    if host.is_empty() || super::local::is_local_machine_name(host) {
        return None;
    }
    Some((host.to_owned(), true))
}

fn prepare_forwarded_args(args: &Value, strip_session_host: bool) -> Option<Value> {
    let mut arguments = args.clone();
    let object = arguments.as_object_mut()?;
    object.remove("machine");
    if strip_session_host
        && let Some(session) = object
            .get("session_id")
            .and_then(Value::as_str)
            .and_then(|value| value.split_once('/').map(|(_, id)| id.to_owned()))
    {
        object.insert("session_id".to_owned(), json!(session));
    }
    Some(arguments)
}

async fn forward_to_member(
    who: &str,
    machine: &str,
    tool: &str,
    arguments: Value,
) -> Option<CallAnswer> {
    let config_dir = crate::config::get_config_dir()?;
    if !HubConfig::load(&config_dir).hub {
        return None;
    }
    // A Loop for a member is kept here, where the clock runs while the
    // member sleeps; each run is then sent to it ([`hub_loop_machine`]).
    if tool == super::CREATE_LOOP {
        return None;
    }
    let lifecycle = RemoteLifecycle::new(&config_dir);
    match lifecycle.hub_call(machine, tool, arguments, who).await {
        Ok(Some(HubCallAnswer::Answered { success, content })) => {
            Some(CallAnswer { success, content })
        }
        Ok(Some(HubCallAnswer::NotMember)) => None,
        // No gateway, no members: a machine that is not one is refused as
        // before, and one that is says why it cannot be reached.
        Ok(None) | Err(_) if tool == super::LIST_SESSIONS => Some(super::local::inventory_route::failure(
            "HUB_UNAVAILABLE", "Cannot reach the hub gateway. Check the hub and start its gateway with `rc remote start` before retrying."
        )),
        Ok(None) => crate::remote_gateway::hub_link::Members::new(&config_dir)
            .knows(machine)
            .then(|| {
                CallAnswer::failure(format!(
                    "error: {machine} is reached through this hub, and the hub's remote gateway is not running. Start it with `rc remote start` on the hub. Nothing was sent."
                ))
            }),
        Err(error) => Some(CallAnswer::failure(format!(
            "error: the hub could not reach its remote gateway to forward {tool} to {machine}: {error:#}. Nothing was sent."
        ))),
    }
}

/// On the hub: send a call that names a member to it. `None` when the call
/// does not name a member of this hub, which then runs (or is refused) here
/// as it would without one.
pub(super) async fn forward(caller: &str, tool: &str, args: &Value) -> Option<CallAnswer> {
    if tool == super::QUERY_DATA {
        return None;
    }
    if tool == super::LIST_SESSIONS
        && let Some(selector) = args.get("machine").and_then(Value::as_str)
    {
        use super::local::inventory_route;
        let Some(dir) = crate::config::get_config_dir() else {
            return Some(inventory_route::no_route());
        };
        let who = outside::name_of_caller(caller).unwrap_or_else(|| "an outside agent".to_owned());
        return inventory_route::route(
            &dir,
            selector,
            args,
            super::local::is_local_machine_name(selector),
            async |id: String, arguments| forward_to_member(&who, &id, tool, arguments).await,
        )
        .await;
    }
    let (machine, strip_session_host) = named_machine(args)?;
    let arguments = prepare_forwarded_args(args, strip_session_host)?;
    let who = outside::name_of_caller(caller).unwrap_or_else(|| "an outside agent".to_owned());
    forward_to_member(&who, &machine, tool, arguments).await
}

/// On the hub: send a call from a local RustCode thread (`local.rs`) to a hub
/// member when `args` targets one. Returns the JSON result shape `local.rs`
/// uses (`{ ... }` or `{ "error": { ... } }`), or `None` when the target is
/// not a member of this hub.
pub(super) async fn forward_from_thread(
    session_id: &str,
    tool: &str,
    args: &Value,
) -> Option<Value> {
    if tool == super::QUERY_DATA {
        return None;
    }
    let who = crate::sessions::load_session_title(session_id)
        .filter(|title| !title.trim().is_empty())
        .map(|title| format!("thread “{title}”"))
        .unwrap_or_else(|| format!("thread {session_id}"));
    let answer = if tool == super::LIST_SESSIONS
        && let Some(selector) = args.get("machine").and_then(Value::as_str)
    {
        use super::local::inventory_route;
        let dir = crate::config::get_config_dir()?;
        inventory_route::route(
            &dir,
            selector,
            args,
            super::local::is_local_machine_name(selector),
            async |id: String, arguments| forward_to_member(&who, &id, tool, arguments).await,
        )
        .await?
    } else {
        let (machine, strip_session_host) = named_machine(args)?;
        let arguments = prepare_forwarded_args(args, strip_session_host)?;
        forward_to_member(&who, &machine, tool, arguments).await?
    };
    if answer.success {
        if let Ok(value) = serde_json::from_str::<Value>(&answer.content) {
            return Some(value);
        }
        return Some(json!({ "output": answer.content }));
    }
    if let Some(structured) = super::local::inventory_route::structured_error(tool, &answer) {
        return Some(structured);
    }
    let message = answer
        .content
        .strip_prefix("error: ")
        .unwrap_or(&answer.content)
        .to_owned();
    Some(json!({ "error": { "code": "failed", "message": message } }))
}

/// On the hub: the member a call's `machine` names, when it names one. A
/// Loop saved for it runs on this hub's schedule and is sent there.
pub(super) fn hub_loop_machine(args: &Value) -> Option<String> {
    let (machine, _) = named_machine(args)?;
    let config_dir = crate::config::get_config_dir()?;
    (HubConfig::load(&config_dir).hub
        && crate::remote_gateway::hub_link::Members::new(&config_dir).knows(&machine))
    .then_some(machine)
}

/// On the hub: add linked and remembered members to a `list_machines` JSON
/// value in place.
pub(super) async fn with_members_value(listed: &mut Value) {
    let Some(config_dir) = crate::config::get_config_dir() else {
        return;
    };
    if !HubConfig::load(&config_dir).hub {
        return;
    }
    if let Ok(Some(members)) = RemoteLifecycle::new(&config_dir).hub_members().await {
        add_members(listed, &members);
    } else {
        let members = crate::remote_gateway::hub_link::Members::new(&config_dir).list();
        add_members(listed, &members);
        for row in listed["machines"].as_array_mut().into_iter().flatten() {
            if row.get("hub").is_some() {
                row["hub"]["linked"] = Value::Null;
                row["state"] = json!("known");
                row["reachability"] = json!({
                    "state": "unknown",
                    "reason": "The hub gateway is not running, so hub link status is unknown.",
                    "probed": row["reachability"]["probed"].as_bool().unwrap_or(false),
                    "routes": row["reachability"]["routes"].as_array().cloned().unwrap_or_default(),
                });
                if row.get("stats").is_some() {
                    row["stats"]["coverage"] = json!("unreachable");
                    row["stats"]["reason"] =
                        json!("The hub gateway is not running, so its store could not be read.");
                }
            }
        }
    }
}

fn add_members(listed: &mut Value, members: &[crate::remote_gateway::hub_link::HubMember]) {
    let Some(rows) = listed.get_mut("machines").and_then(Value::as_array_mut) else {
        return;
    };
    let with_stats = rows.iter().any(|row| row.get("stats").is_some());
    for member in members {
        let hub = json!({
            "linked": member.online,
            "last_seen": member.last_seen_at,
            "access": member.access.as_str(),
            "asks": member.ask,
            "queued": member.queued,
        });
        let registration = json!({
            "state": "hub_member",
            "source": "hub",
            "reason": "The hub remembers this member.",
        });
        let authentication = json!({
            "state": if member.online { "authenticated" } else { "unknown" },
            "reason": "Hub link status is separate from direct route probes.",
        });
        let actionable = json!({
            "state": null,
            "reason": "The hub link and the member’s access settings govern remote calls.",
        });
        let hub_stats = |online: bool| {
            if online {
                super::local::machines::stats(
                    "unauthorized",
                    "The hub did not read this member’s store.",
                )
            } else {
                super::local::machines::stats(
                    "unreachable",
                    "This member is offline, so its numbers are unknown.",
                )
            }
        };
        match rows
            .iter_mut()
            .find(|row| row.get("id").and_then(Value::as_str) == Some(member.host_id.as_str()))
        {
            Some(row) => {
                row["hub"] = hub;
                if row["registration"]["state"] == "listed_elsewhere" {
                    row["registration"] = registration;
                }
                if member.online {
                    let routes = row["reachability"]["routes"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default();
                    let probed = row["reachability"]["probed"].as_bool().unwrap_or(false);
                    row["reachability"] = json!({
                        "state": "reachable",
                        "reason": "Its hub link to this machine is open.",
                        "probed": probed,
                        "routes": routes,
                    });
                }
                row["actionable"] = actionable;
                row["authentication"] = authentication;
                if row.get("stats").is_some() {
                    row["stats"] = hub_stats(member.online);
                }
                if member.online {
                    row["state"] = json!("connected");
                }
            }
            None => {
                let mut row = json!({
                    "id": member.host_id,
                    "name": member.name,
                    "state": if member.online { "connected" } else { "offline" },
                    "hub": hub,
                    "registration": registration,
                    "reachability": {
                        "state": if member.online { "reachable" } else { "unreachable" },
                        "reason": if member.online {
                            "Its hub link to this machine is open."
                        } else {
                            "Its hub link is offline."
                        },
                        "probed": false,
                        "routes": [],
                    },
                    "authentication": authentication,
                    "actionable": actionable,
                    "analytics": {
                        "state": "unknown",
                        "as_of": member.last_seen_at,
                        "reason": "it has published no capacity report, so its numbers are unknown rather than zero",
                    },
                });
                if with_stats {
                    row["stats"] = hub_stats(member.online);
                }
                rows.push(row);
            }
        }
    }
    listed["hub_note"] = json!(
        "This machine is the fleet's hub. Pass a machine's id or name as `machine` to act there: it runs at most at the access it grants the hub, and starting or messaging a thread on an offline machine waits on the hub until it connects."
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::orchestration::outside::BoxFuture;
    use std::sync::Mutex;
    use std::time::Duration;

    #[derive(Default)]
    struct Recorder {
        calls: Mutex<Vec<(String, String)>>,
    }

    impl Runner for Recorder {
        fn run<'a>(
            &'a self,
            caller: &'a str,
            _cancel: &'a CancellationToken,
            tool: &'a str,
            _args: &'a Value,
        ) -> BoxFuture<'a, CallAnswer> {
            Box::pin(async move {
                self.calls
                    .lock()
                    .unwrap()
                    .push((caller.to_owned(), tool.to_owned()));
                CallAnswer {
                    success: true,
                    content: "ran".into(),
                }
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

    fn member(dir: &Path, access: Scope, ask: bool) {
        HubConfig {
            hub: false,
            member: Some(Membership {
                machine: "vps-id".into(),
                name: "vps".into(),
                access,
                ask,
            }),
            ..Default::default()
        }
        .save(dir)
        .unwrap();
    }

    fn settings(dir: &Path) -> Settings {
        Settings {
            grants: dir.join("outside-agents.json"),
            data: None,
            approval_wait: Duration::from_millis(50),
            needs_approver: true,
        }
    }

    async fn call(dir: &Path, runner: &Recorder, tool: &str, args: Value) -> CallAnswer {
        answer_for_hub_with(
            &settings(dir),
            runner,
            dir,
            tool,
            &args,
            "ChatGPT",
            &CancellationToken::new(),
        )
        .await
    }

    #[tokio::test]
    async fn the_hub_reaches_a_member_only_up_to_the_access_it_granted() {
        let dir = tempfile::tempdir().unwrap();
        member(dir.path(), Scope::ReadOnly, false);
        let runner = Recorder::default();
        let read = call(
            dir.path(),
            &runner,
            crate::orchestration::LIST_SESSIONS,
            json!({}),
        )
        .await;
        assert!(read.success, "{}", read.content);
        let start = call(
            dir.path(),
            &runner,
            crate::orchestration::START_SESSION,
            json!({"prompt": "go", "project": "/tmp"}),
        )
        .await;
        assert!(!start.success);
        assert!(
            start.content.contains("needs Threads access")
                && start.content.contains("ChatGPT via the hub vps"),
            "{}",
            start.content
        );
        let calls = runner.calls.lock().unwrap().clone();
        assert_eq!(
            calls,
            vec![(
                "outside:hub:vps-id".to_owned(),
                crate::orchestration::LIST_SESSIONS.to_owned()
            )]
        );
    }

    #[tokio::test]
    async fn a_member_that_asks_refuses_a_change_when_no_app_can_ask() {
        let dir = tempfile::tempdir().unwrap();
        member(dir.path(), Scope::Delegate, true);
        outside::set_approvers(|| false);
        let runner = Recorder::default();
        let start = call(
            dir.path(),
            &runner,
            crate::orchestration::START_SESSION,
            json!({"prompt": "go", "project": "/tmp"}),
        )
        .await;
        assert!(!start.success);
        assert!(start.content.contains("approval"), "{}", start.content);
        assert!(runner.calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_machine_that_left_the_hub_refuses_what_the_hub_sends() {
        let dir = tempfile::tempdir().unwrap();
        let runner = Recorder::default();
        let read = call(
            dir.path(),
            &runner,
            crate::orchestration::LIST_SESSIONS,
            json!({}),
        )
        .await;
        assert!(!read.success && read.content.contains("left the hub"));
        assert!(runner.calls.lock().unwrap().is_empty());
    }

    #[test]
    fn list_machines_on_the_hub_adds_members_and_marks_saved_ones() {
        let now = chrono::Utc::now();
        let mut listed = json!({
            "current": "local",
            "machines": [
                {"id": "local", "name": "vps", "state": "connected"},
                {"id": "desk-id", "name": "desk", "state": "offline"},
            ],
        });
        let members = vec![
            crate::remote_gateway::hub_link::HubMember {
                host_id: "desk-id".into(),
                name: "desk".into(),
                access: Scope::Delegate,
                ask: true,
                online: true,
                last_seen_at: now,
                queued: 0,
                deliveries: Vec::new(),
            },
            crate::remote_gateway::hub_link::HubMember {
                host_id: "laptop-id".into(),
                name: "laptop".into(),
                access: Scope::ReadOnly,
                ask: false,
                online: false,
                last_seen_at: now,
                queued: 2,
                deliveries: Vec::new(),
            },
        ];
        add_members(&mut listed, &members);
        let rows = listed["machines"].as_array().unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[1]["state"], "connected");
        assert_eq!(rows[1]["hub"]["access"], "delegate");
        assert_eq!(rows[1]["reachability"]["state"], "reachable");
        assert_eq!(rows[1]["authentication"]["state"], "authenticated");
        assert_eq!(rows[2]["id"], "laptop-id");
        assert_eq!(rows[2]["state"], "offline");
        assert_eq!(rows[2]["hub"]["queued"], 2);
        assert_eq!(rows[2]["registration"]["state"], "hub_member");
        assert_eq!(rows[2]["reachability"]["state"], "unreachable");
        assert_eq!(rows[2]["analytics"]["state"], "unknown");
        assert!(listed["hub_note"].is_string());
    }

    #[test]
    fn hub_members_keep_fleet_stats_coverage_complete() {
        let now = chrono::Utc::now();
        let mut listed = json!({
            "current": "local",
            "machines": [
                {"id": "local", "name": "vps", "state": "connected", "stats": {"coverage": "included"}},
                {"id": "desk-id", "name": "desk", "state": "offline", "stats": {"coverage": "unreachable"}},
            ],
        });
        let members = vec![
            crate::remote_gateway::hub_link::HubMember {
                host_id: "desk-id".into(),
                name: "desk".into(),
                access: Scope::ReadOnly,
                ask: false,
                online: true,
                last_seen_at: now,
                queued: 0,
                deliveries: Vec::new(),
            },
            crate::remote_gateway::hub_link::HubMember {
                host_id: "laptop-id".into(),
                name: "laptop".into(),
                access: Scope::ReadOnly,
                ask: false,
                online: false,
                last_seen_at: now,
                queued: 0,
                deliveries: Vec::new(),
            },
        ];
        add_members(&mut listed, &members);
        let rows = listed["machines"].as_array().unwrap();
        let fleet = super::super::local::machines::fleet(rows);
        assert_eq!(fleet["machines"], 3);
        assert_eq!(fleet["included"], 1);
        assert_eq!(fleet["unauthorized"], 1);
        assert_eq!(fleet["unreachable"], 1);
        assert_eq!(rows[1]["stats"]["coverage"], "unauthorized");
        assert_eq!(rows[2]["stats"]["coverage"], "unreachable");
    }
}
