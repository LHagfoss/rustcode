use std::future::Future;
use std::path::Path;

use futures_util::{StreamExt, stream};
use rustcode_client::{Cause, ClientKind, Connector, Machine, MachineRegistry};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::orchestration::{direct_connections, direct_threads, outside};

pub(super) enum Probe {
    Ready,
    Denied,
    PeerDenied,
    Rejected,
    AuthenticatedUnknown(String),
    Unknown(String),
}

pub(super) fn classify_page(page: &Value) -> Probe {
    if page["error"]["code"] == "not_allowed" {
        Probe::Denied
    } else if page.get("error").is_none()
        && direct_threads::valid_page(page)
        && page["scope"]["projects"] == "all"
        && page["sessions"].as_array().is_some_and(|rows| {
            rows.len() <= 1 && page["returned"].as_u64() == Some(rows.len() as u64)
        })
    {
        Probe::Ready
    } else {
        Probe::AuthenticatedUnknown("The paired inventory did not return a complete page.".into())
    }
}

pub(super) fn classify_frame(frame: &Value) -> Probe {
    if frame["error"]["data"]["code"] == "unauthorized_access" {
        Probe::PeerDenied
    } else if frame.get("error").is_some() {
        Probe::AuthenticatedUnknown("The peer did not accept the thread inventory request.".into())
    } else if let Some(page) = frame.get("result") {
        classify_page(page)
    } else {
        Probe::AuthenticatedUnknown("The peer sent no thread inventory result.".into())
    }
}

fn authenticated(row: &mut Value, tested_at: &str) {
    row["authentication"] = json!({
        "state": "authenticated",
        "reason": "The paired credential was accepted for this probe; permissions can change.",
        "tested_at": tested_at,
    });
    row["state"] = json!("reachable");
    row["reason"] = json!("An authenticated paired connection succeeded.");
    if row["reachability"].is_object() {
        row["reachability"]["state"] = json!("reachable");
        row["reachability"]["reason"] = json!("An authenticated paired connection succeeded.");
    }
}

fn denied(row: &mut Value, tested_at: &str, reason: &str) {
    authenticated(row, tested_at);
    row["inventory"] = json!("paired_read_denied");
    row["actionable"] = json!({
        "state": false,
        "scope": "thread_inventory",
        "reason": reason,
        "tested_at": tested_at,
    });
}

fn apply(row: &mut Value, probe: Probe) {
    let tested_at = chrono::Utc::now().to_rfc3339();
    match probe {
        Probe::Ready => {
            authenticated(row, &tested_at);
            row["inventory"] = json!("paired_read_verified");
            row["actionable"] = json!({
                "state": true,
                "scope": "thread_inventory",
                "reason": "A bounded thread inventory succeeded; other calls require their own permissions.",
                "tested_at": tested_at,
            });
        }
        Probe::Denied => {
            denied(
                row,
                &tested_at,
                "The target denied the thread inventory. Review its cross-project setting.",
            );
        }
        Probe::PeerDenied => {
            denied(
                row,
                &tested_at,
                "The paired device is not permitted to read thread inventory on the target.",
            );
        }
        Probe::Rejected => {
            row["authentication"] = json!({
                "state": "not_authenticated",
                "cause": "rejected_token",
                "reason": "The pairing has no usable credential or the peer rejected it; pair again.",
                "tested_at": tested_at,
            });
            row["inventory"] = json!("paired_authentication_failed");
            row["actionable"] = json!({
                "state": false,
                "scope": "thread_inventory",
                "reason": "The paired credential is unavailable or rejected.",
                "tested_at": tested_at,
            });
        }
        Probe::AuthenticatedUnknown(reason) => {
            authenticated(row, &tested_at);
            row["actionable"] = json!({
                "state": null,
                "scope": "thread_inventory",
                "reason": reason,
                "tested_at": tested_at,
            });
        }
        Probe::Unknown(reason) => {
            row["authentication"] = json!({
                "state": "unknown",
                "reason": reason,
                "tested_at": tested_at,
            });
            row["actionable"] = json!({
                "state": null,
                "scope": "thread_inventory",
                "reason": "The paired inventory was not verified.",
                "tested_at": tested_at,
            });
        }
    }
}

pub(super) async fn collect_with<F, Fut>(
    answer: &mut Value,
    requested: bool,
    allow_across_projects: bool,
    approval_required: bool,
    fetch: F,
) where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Probe>,
{
    if !requested {
        return;
    }
    let Some(rows) = answer["machines"].as_array_mut() else {
        return;
    };
    let mut jobs = Vec::new();
    for (index, row) in rows.iter_mut().enumerate() {
        if row["current"] == true
            || row.get("hub").is_some()
            || row["registration"]["state"] != "paired"
        {
            continue;
        }
        let reason = if row["paused"] == true {
            Some("The paired machine is paused; the inventory was not tested.")
        } else if !allow_across_projects {
            Some("Cross-project reads are disabled here; the inventory was not tested.")
        } else if approval_required {
            Some("A remote read needs approval; the inventory was not tested.")
        } else {
            None
        };
        if let Some(reason) = reason {
            row["actionable"] =
                json!({"state": null, "scope": "thread_inventory", "reason": reason});
        } else if let Some(id) = row["id"].as_str().filter(|id| !id.is_empty()) {
            jobs.push((index, id.to_owned()));
        }
    }
    let results: Vec<_> = stream::iter(jobs.into_iter().map(|(index, id)| {
        let request = fetch(id);
        async move { (index, request.await) }
    }))
    .buffer_unordered(8)
    .collect()
    .await;
    for (index, result) in results {
        apply(&mut rows[index], result);
    }
}

async fn paired(
    dir: &Path,
    machine: Machine,
    connector: &Connector,
    tokens: &rustcode_client::tokens::TokenStore,
) -> Probe {
    if let Err(reason) = direct_threads::guard_direct(dir, &machine.host_id) {
        return Probe::Unknown(reason);
    }
    let connected = match connector.connect_raced(&machine, tokens).await {
        Ok(connected) => connected,
        Err(error) if direct_connections::missing_credential(&error) => {
            return Probe::Unknown(error.to_string());
        }
        Err(error) if Cause::of(&error) == Cause::RejectedToken => return Probe::Rejected,
        Err(error) => {
            return Probe::Unknown(format!(
                "The paired connection could not be verified: {error:#}"
            ));
        }
    };
    let mut channel = match tokio::time::timeout(
        rustcode_client::transport::CONNECT_TIMEOUT * 2,
        connected.session.acp(),
    )
    .await
    {
        Ok(Ok(channel)) => channel,
        Ok(Err(error)) if Cause::of(&error) == Cause::NotAllowed => return Probe::PeerDenied,
        Ok(Err(error)) => {
            return Probe::AuthenticatedUnknown(format!(
                "The peer authenticated but its ACP channel was unavailable: {error:#}"
            ));
        }
        Err(_) => return Probe::AuthenticatedUnknown("The paired ACP channel timed out.".into()),
    };
    match tokio::time::timeout(
        rustcode_client::transport::CONNECT_TIMEOUT * 2,
        inventory(&mut channel),
    )
    .await
    {
        Ok(probe) => probe,
        Err(_) => Probe::AuthenticatedUnknown("The paired inventory probe timed out.".into()),
    }
}

async fn inventory(channel: &mut rustcode_client::AcpChannel) -> Probe {
    if let Err(error) = channel
        .request(1, "initialize", json!({"protocolVersion":1}))
        .await
    {
        return Probe::AuthenticatedUnknown(format!(
            "The peer authenticated but its ACP handshake failed: {error:#}"
        ));
    }
    if let Err(error) = channel.send(json!({"jsonrpc":"2.0", "id":2, "method":"_rustcode/paired/thread_inventory", "params":{"all_projects":true,"limit":1}})).await {
        return Probe::AuthenticatedUnknown(format!("The peer authenticated but its inventory could not be requested: {error:#}"));
    }
    let deadline = tokio::time::Instant::now() + rustcode_client::transport::CONNECT_TIMEOUT;
    loop {
        let frame = match tokio::time::timeout_at(deadline, channel.next()).await {
            Ok(Ok(Some(frame))) => frame,
            _ => {
                return Probe::AuthenticatedUnknown(
                    "The peer authenticated but its thread inventory did not answer.".into(),
                );
            }
        };
        if frame.get("id") == Some(&json!(2)) && frame.get("method").is_none() {
            return classify_frame(&frame);
        }
    }
}

pub(super) async fn collect(answer: &mut Value, caller: &str, cancel: &CancellationToken) {
    let Some(dir) = crate::config::get_config_dir() else {
        return;
    };
    let registry = MachineRegistry::load(&dir).ok();
    let connection = tokio::sync::OnceCell::new();
    collect_with(
        answer,
        true,
        super::super::read_across_projects(),
        !outside::is_caller(caller) && super::super::read_needs_approval(caller),
        |id| {
            let machine = registry.as_ref().and_then(|registry| registry.get(&id)).cloned();
            let dir = &dir;
            let connection = &connection;
            async move {
                let Some(machine) = machine else {
                    return Probe::Unknown("The saved pairing could not be read.".into());
                };
                tokio::select! {
                    _ = cancel.cancelled() => Probe::Unknown("The paired probe was cancelled.".into()),
                    result = async {
                        let connection = connection.get_or_init(|| async {
                            let tokens = direct_connections::open_store(dir)
                                .await.map_err(|error| format!("{error:#}"))?;
                            let connector = Connector::new(dir, ClientKind::Desktop)
                                .map_err(|error| format!("The paired connector could not start: {error:#}"))?;
                            Ok::<_, String>((connector, tokens))
                        }).await;
                        match connection {
                            Ok((connector, tokens)) => paired(dir, machine, connector, tokens).await,
                            Err(reason) => Probe::Unknown(reason.clone()),
                        }
                    } => result,
                }
            }
        },
    ).await;
}
