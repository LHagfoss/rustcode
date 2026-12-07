//! Machine-level remote gateway status, pairing offers, connect codes, and device management.

use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::remote::RemoteSnapshot;
use crate::remote_gateway::address::ConnectionPath;
use crate::remote_gateway::control::{
    ConnectionSummary, DeviceSummary, MachineOfferDetails, MachineOfferStatus, OfferDetails,
};
use crate::remote_gateway::lifecycle::RemoteLifecycle;
use crate::remote_gateway::service;

pub(super) struct PairingOffer {
    pub(super) qr_payload: String,
    pub(super) code: String,
    pub(super) address: String,
    /// Other addresses the listener answers on, also in the QR payload.
    pub(super) alternates: Vec<String>,
    pub(super) loopback_only: bool,
    pub(super) gateway_id: String,
    pub(super) instance_id: Option<String>,
    pub(super) challenge: Option<u64>,
    pub(super) locked_for_secs: Option<u64>,
    pub(super) expires_at: Instant,
}

impl PairingOffer {
    pub(super) fn new(offer: OfferDetails) -> Self {
        let lifetime = Duration::from_secs(offer.expires_in_secs);
        Self {
            qr_payload: offer.qr_payload.expose().to_owned(),
            code: offer.code.expose().to_owned(),
            address: offer.advertised_address,
            alternates: offer.alternates,
            loopback_only: offer.loopback_only,
            gateway_id: offer.gateway_id,
            instance_id: offer.instance_id,
            challenge: offer.challenge,
            locked_for_secs: offer.locked_for_secs,
            expires_at: Instant::now() + lifetime,
        }
    }
}

/// Whether remote access is switched on for this machine. While it is, every
/// open ACP thread shares itself, like a terminal does.
pub(crate) fn enabled() -> bool {
    remote_enabled()
}

pub(super) fn remote_enabled() -> bool {
    crate::config::get_config_dir()
        .as_deref()
        .is_some_and(service::enabled)
}

/// What Settings › Remote access shows without naming a thread: whether
/// remote access is on, the gateway's address and state, the paired devices
/// and where pairing stands. Reads the gateway's own status, so it is the
/// same answer `rc remote status` gives.
pub(super) async fn host_status() -> Value {
    let Some(directory) = crate::config::get_config_dir() else {
        return json!({
            "available": true,
            "enabled": false,
            "shared": false,
            "pairedDevices": 0,
            "devices": [],
            "error": "no configuration directory",
        });
    };
    let lifecycle = RemoteLifecycle::new(&directory);
    let enabled = service::enabled(&directory);
    let status = lifecycle.status().await.ok().flatten();
    let devices = status
        .as_ref()
        .map(|status| status.devices.clone())
        .unwrap_or_else(|| {
            lifecycle
                .devices()
                .unwrap_or_default()
                .iter()
                .map(DeviceSummary::from)
                .collect()
        });
    let gateway = status.as_ref().map(|status| {
        json!({
            "connected": true,
            "instanceId": status.instance_id,
            "advertisedAddress": status.advertised_address,
            "listenAddress": status.listen_address,
            // Every address the gateway answers on, with its interface: an
            // `auto` bind opens the LAN and any overlay, and a machine that
            // cannot reach one of them needs to see the other.
            "listenAddresses": status.listening,
            "loopbackOnly": status.loopback_only,
            "routes": status.routes,
            "connectedDevices": status.connections.iter().map(|connection| connection.device_name.clone()).collect::<Vec<_>>(),
            "attachedDevices": Vec::<String>::new(),
            "pairedDevices": status.paired_devices,
            "pairingOpen": status.pairing_open,
            // The gateway's own status is snake_case; this answer is
            // camelCase like every other field the apps read.
            "pairing": status.pairing.as_ref().map(|pairing| json!({
                "expiresInSecs": pairing.expires_in_secs,
                "attemptsLeft": pairing.attempts_left,
                "lockedForSecs": pairing.locked_for_secs,
                "challenge": pairing.challenge,
                "lastChallenge": pairing.last_challenge,
                "lastChallengeReached": pairing.last_challenge_reached,
            })),
            "sessions": status.sessions.as_ref().map(|sessions| sessions.len()).unwrap_or(0),
            // The connect code for another computer, apart from the
            // challenge: open, and how the last one ended.
            "machineOffer": status.machine_offer.as_ref().map(machine_offer_status_json),
        })
    });
    let connect_requests = status
        .as_ref()
        .map(|status| {
            status
                .connect_requests
                .iter()
                .map(|request| {
                    json!({
                        "id": request.id,
                        "deviceName": request.device_name,
                        "deviceKind": request.device_kind,
                        "platform": request.platform,
                        "remoteAddr": request.remote_addr,
                        "ageSecs": request.age_secs,
                        "expiresInSecs": request.expires_in_secs,
                        "state": request.state,
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let ended_connect_requests = status
        .as_ref()
        .map(|status| {
            status
                .ended_connect_requests
                .iter()
                .map(|ended| {
                    json!({
                        "id": ended.id,
                        "deviceName": ended.device_name,
                        "end": ended.end,
                        "deviceId": ended.device_id,
                        "endedSecsAgo": ended.ended_secs_ago,
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    // Why a device did not get in, newest first. This is what lets the page
    // say "a phone tried to connect with an older app version" instead of
    // showing nothing while the phone only says it cannot connect.
    let refused_connections = status
        .as_ref()
        .map(|status| {
            status
                .refused_connections
                .iter()
                .map(|refused| {
                    json!({
                        "reason": refused.reason,
                        "attempts": refused.attempts,
                        "deviceName": refused.device_name,
                        "deviceKind": refused.device_kind,
                        "platform": refused.platform,
                        "protocolVersion": refused.protocol_version,
                        "supportedVersions": refused.supported_versions,
                        "remoteAddr": refused.remote_addr,
                        "refusedSecsAgo": refused.refused_secs_ago,
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    json!({
        "available": true,
        "enabled": enabled,
        "shared": false,
        "gateway": gateway,
        "connectRequests": connect_requests,
        "endedConnectRequests": ended_connect_requests,
        "refusedConnections": refused_connections,
        "pairedDevices": devices.len(),
        "devices": devices_json(
            &devices,
            status.as_ref().map(|status| status.connections.as_slice()),
        ),
    })
}

/// The paired devices as the apps read them, each with whether it is
/// connected right now and the network its connections arrived over.
///
/// Only a paired device is listed: a connection whose device was revoked
/// (or never paired) is not a device, so it is neither shown nor counted as
/// connected. Without a gateway answer no device is connected.
pub(super) fn devices_json(
    devices: &[DeviceSummary],
    connections: Option<&[ConnectionSummary]>,
) -> Vec<Value> {
    let connections = connections.unwrap_or_default();
    devices
        .iter()
        .map(|device| {
            let connected = connections
                .iter()
                .any(|connection| connection.device_id == device.id);
            let mut value = device_json(device, Some(connected));
            let routes = connection_routes_json(connections, &device.id);
            if !routes.is_empty() {
                value["routes"] = Value::Array(routes);
            }
            value
        })
        .collect()
}

/// The networks a device's open connections arrived over, one entry each:
/// `path` (`loopback`, `lan`, `overlay`, `tunnel` or `other`), the overlay's
/// `provider` when the interface names it, the `localAddress` it dialled and
/// whether the network or the gateway's own TLS (`tls`) `encrypted` the
/// traffic. A gateway that does not
/// classify connections yields none.
pub(super) fn connection_routes_json(
    connections: &[ConnectionSummary],
    device_id: &str,
) -> Vec<Value> {
    connections
        .iter()
        .filter(|connection| connection.device_id == device_id)
        .filter_map(|connection| connection.route.as_ref())
        .map(|route| {
            json!({
                "path": route.path,
                "provider": route.provider,
                "localAddress": route.local_address,
                "tls": route.tls,
                // Only a tunnel or the gateway's TLS encrypts: whatever else a
                // frame says, a plain network (or one nothing is known about)
                // never reads as so.
                "encrypted": route.encrypted
                    && (route.tls
                        || matches!(route.path, ConnectionPath::Overlay | ConnectionPath::Tunnel)),
            })
        })
        .collect()
}

/// A paired device as the apps read it: what it is, where it runs and when
/// it was last connected, and whether it signs in with its key. Never a token,
/// a key or a digest. `connected` is
/// `None` where the answer cannot tell.
pub(super) fn device_json(device: &DeviceSummary, connected: Option<bool>) -> Value {
    let mut value = json!({
        "id": device.id,
        "name": device.name,
        "kind": device.kind,
        "platform": device.platform,
        "hostId": device.host_id,
        "lastSeenAt": device.last_seen_at,
        "connected": connected,
        "signsInWithKey": device.signs_with_key,
    });
    if let Some(access) = device.access {
        value["access"] = json!(access.name());
    }
    if device.idle_expired {
        value["idleExpired"] = json!(true);
    }
    value
}

/// A pairing challenge for the machine, with no thread named: Settings ›
/// Remote access › Pair a device. Switches remote access on when it is off,
/// exactly as `/remote` does in a terminal.
pub(super) async fn pair_host() -> Value {
    if let Err(error) = service::enable_for_host().await {
        return json!({
            "available": true,
            "enabled": remote_enabled(),
            "shared": false,
            "pairingError": format!("{error:#}"),
        });
    }
    let Some(directory) = crate::config::get_config_dir() else {
        return json!({
            "available": true,
            "enabled": false,
            "shared": false,
            "pairingError": "no configuration directory",
        });
    };
    let lifecycle = RemoteLifecycle::new(&directory);
    let result = tokio::time::timeout(Duration::from_secs(15), lifecycle.pair()).await;
    let mut status = host_status().await;
    let Some(object) = status.as_object_mut() else {
        return status;
    };
    object.insert("shared".to_owned(), json!(false));
    object.insert("pairingPending".to_owned(), json!(false));
    object.insert("offer".to_owned(), Value::Null);
    match result {
        Ok(Ok(offer)) => {
            let offer = PairingOffer::new(offer);
            object.insert("offer".to_owned(), offer_json(&offer, Instant::now()));
            object.insert("pairingError".to_owned(), Value::Null);
        }
        Ok(Err(error)) => {
            object.insert("pairingError".to_owned(), json!(error.to_string()));
        }
        Err(_) => {
            object.insert(
                "pairingError".to_owned(),
                json!("the remote gateway did not answer in time"),
            );
        }
    }
    status
}

fn machine_offer_status_json(offer: &MachineOfferStatus) -> Value {
    json!({
        "open": offer.open.map(|open| json!({
            "serial": open.serial,
            "expiresInSecs": open.expires_in_secs,
            "attemptsLeft": open.attempts_left,
        })),
        "lastEnded": offer.last_ended.as_ref().map(|ended| json!({
            "serial": ended.serial,
            "end": ended.end,
            "deviceId": ended.device_id,
            "deviceName": ended.device_name,
        })),
    })
}

/// A connect code for another computer, or the open one withdrawn. Creating
/// one switches remote access on when it is off, as pairing a phone does: the
/// other computer reaches this one through the gateway.
pub(crate) async fn connect_code(cancel: bool) -> Value {
    let Some(directory) = crate::config::get_config_dir() else {
        return json!({
            "available": true,
            "enabled": false,
            "connectCodeError": "no configuration directory",
        });
    };
    let lifecycle = RemoteLifecycle::new(&directory);
    if cancel {
        let cancelled = lifecycle.cancel_machine_offer().await;
        let mut status = host_status().await;
        if let Some(object) = status.as_object_mut() {
            match cancelled {
                Ok(was_open) => object.insert("connectCodeCancelled".to_owned(), json!(was_open)),
                Err(error) => {
                    object.insert("connectCodeError".to_owned(), json!(format!("{error:#}")))
                }
            };
        }
        return status;
    }
    if let Err(error) = service::enable_for_host().await {
        let mut status = host_status().await;
        if let Some(object) = status.as_object_mut() {
            object.insert("connectCodeError".to_owned(), json!(format!("{error:#}")));
        }
        return status;
    }
    let result = tokio::time::timeout(Duration::from_secs(15), lifecycle.machine_offer()).await;
    let mut status = host_status().await;
    let Some(object) = status.as_object_mut() else {
        return status;
    };
    match result {
        Ok(Ok(offer)) => {
            object.insert("connectCode".to_owned(), connect_code_json(&offer));
        }
        Ok(Err(error)) => {
            object.insert("connectCodeError".to_owned(), json!(format!("{error:#}")));
        }
        Err(_) => {
            object.insert(
                "connectCodeError".to_owned(),
                json!("the remote gateway did not answer in time"),
            );
        }
    }
    status
}

fn connect_code_json(offer: &MachineOfferDetails) -> Value {
    json!({
        "code": offer.code.expose(),
        "link": offer.link.expose(),
        "address": offer.address,
        "addressInCode": offer.address_in_code,
        "gatewayId": offer.gateway_id,
        "instanceId": offer.instance_id,
        "hostName": offer.host_name,
        "routes": offer.routes,
        "loopbackOnly": offer.loopback_only,
        "expiresInSecs": offer.expires_in_secs,
        "serial": offer.serial,
        "lockedForSecs": offer.locked_for_secs,
    })
}

/// Settings › Remote access, or the prompt anywhere in the app: the owner's
/// answer to a device asking to connect, with the machine's status.
pub(super) async fn answer_connect_host(id: &str, accept: bool) -> Value {
    let result = match crate::config::get_config_dir() {
        Some(directory) => RemoteLifecycle::new(&directory)
            .answer_connect_request(id, accept)
            .await
            .map_err(|error| format!("{error:#}")),
        None => Err("no configuration directory".to_owned()),
    };
    let mut status = host_status().await;
    if let Some(object) = status.as_object_mut() {
        match result {
            Ok(answer) => {
                object.insert(
                    "connectAnswer".to_owned(),
                    json!({
                        "id": answer.id,
                        "deviceName": answer.device_name,
                        "instanceId": answer.instance_id,
                        "accepted": answer.accepted,
                        "code": answer.code.as_ref().map(|code| code.expose()),
                        "expiresInSecs": answer.expires_in_secs,
                        "lockedForSecs": answer.locked_for_secs,
                    }),
                );
            }
            Err(error) => {
                object.insert("connectError".to_owned(), json!(error));
            }
        }
    }
    status
}

/// Settings › Remote access › Revoke: forget a device, as `rc remote
/// revoke` does, and answer with the machine's status.
pub(super) async fn revoke_host(device_id: &str) -> Value {
    let result = match crate::config::get_config_dir() {
        Some(directory) => RemoteLifecycle::new(&directory)
            .revoke(device_id)
            .await
            .map_err(|error| format!("{error:#}")),
        None => Err("no configuration directory".to_owned()),
    };
    let mut status = host_status().await;
    if let Some(object) = status.as_object_mut() {
        match result {
            Ok(revocation) => {
                object.insert(
                    "revoked".to_owned(),
                    json!({
                        "deviceId": revocation.device_id,
                        "deviceName": revocation.device_name,
                    }),
                );
            }
            Err(error) => {
                object.insert("revokeError".to_owned(), json!(error));
            }
        }
    }
    status
}

/// One pairing offer as the apps render it. `qrRows` is the code itself, one
/// string per row of `0` (light) and `1` (dark) modules with the four-module
/// quiet zone included, so a client draws it without a QR encoder.
pub(super) fn offer_json(offer: &PairingOffer, now: Instant) -> Value {
    json!({
        "qrPayload": offer.qr_payload,
        "qrRows": crate::remote_gateway::qr::bitmap(&offer.qr_payload),
        "code": offer.code,
        "address": offer.address,
        "alternates": offer.alternates,
        "expiresInSecs": offer.expires_at.saturating_duration_since(now).as_secs(),
        "loopbackOnly": offer.loopback_only,
        "gatewayId": offer.gateway_id,
        "instanceId": offer.instance_id,
        "challenge": offer.challenge,
        "lockedForSecs": offer.locked_for_secs,
    })
}

/// Say on a share's snapshot that its owner starts threads a device asks for
/// (`create_session`): what makes the gateway offer `thread_create_options`
/// and route new threads here instead of starting a session owner.
pub(super) fn advertise_host_threads(snapshot: &mut RemoteSnapshot) {
    let capability = crate::remote::session_capability::HOST_THREADS;
    if !snapshot
        .capabilities
        .iter()
        .any(|known| known == capability)
    {
        snapshot.capabilities.push(capability.to_owned());
    }
}
