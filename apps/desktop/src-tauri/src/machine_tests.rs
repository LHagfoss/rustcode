use super::*;
use rustcode_client::{ErrorCode, RouteKind, Unreachable};

fn machine() -> Machine {
    Machine::new(
        "gw-8e1f4b7a5c2d4e6f",
        "Lars's MacBook Pro",
        "macos",
        "device-2f1a",
        Route::new("192.168.1.20:17879"),
        chrono::Utc::now(),
    )
}

/// A saved machine as the page already has it: a LAN route, the NetBird
/// address its handshake reported, and the version it runs.
fn saved_view(id: &str) -> MachineView {
    let mut saved = machine();
    saved.host_id = id.to_owned();
    saved.version = Some("0.96.0".to_owned());
    let mut overlay = Route::with_kind(RouteKind::Vpn, "100.90.16.237:17879");
    overlay.provider = Some(OverlayProvider::Netbird);
    saved.routes.push(overlay);
    MachineView {
        hint: Some("Not reachable over NetBird (100.90.16.237:17879).".to_owned()),
        ..view(&saved, None)
    }
}

/// A refusal that pairing again fixes reads as "pairing expired"; a
/// timeout reads as offline, which the supervisor retries.
#[test]
fn only_a_refused_pairing_stops_the_retries() {
    let revoked = Error::new(Unreachable {
        machine: "Studio".into(),
        attempts: vec!["192.168.1.20:17879: unauthorized".into()],
        refused: Some(ErrorCode::Revoked),
        answered: Some("192.168.1.20:17879".into()),
    });
    assert!(needs_pairing(&revoked));
    let replaced = Error::new(rustcode_client::PairingLost {
        machine: "Studio".into(),
        reason: rustcode_client::PairingLostReason::DeviceReplaced,
    })
    .context("connecting to Studio");
    assert!(needs_pairing(&replaced));
    // The same words without the type are not a reason to stop.
    assert!(!needs_pairing(&Error::msg(
        "Studio replaced this computer's device record; pair with it again"
    )));
    // A stranger on a stale address never ends the retries.
    let stranger = Error::new(rustcode_client::NotThisMachine {
        address: "192.168.1.20:17879".into(),
        machine: "Studio".into(),
        answered: Some("Office PC".into()),
    });
    assert!(!needs_pairing(&stranger));
    let unreachable = Error::new(Unreachable {
        machine: "Studio".into(),
        attempts: vec!["192.168.1.20:17879: connection refused".into()],
        refused: None,
        answered: None,
    });
    assert!(!needs_pairing(&unreachable));
    assert!(!needs_pairing(&Error::msg(
        "no frame from the machine within 5s"
    )));
}

/// The page reads these names: camelCase fields, and a state per word it
/// switches on.
#[test]
fn a_machine_view_is_what_the_page_reads() {
    let mut saved = machine();
    saved.platform = "unknown".into();
    let live = Live {
        state: MachineState::Offline,
        detail: Some("Not connected. Retrying in 4 s.".into()),
        retry_in_secs: Some(4),
        ..Live::new()
    };
    let json = serde_json::to_value(view(&saved, Some(&live))).unwrap();
    assert_eq!(json["id"], "gw-8e1f4b7a5c2d4e6f");
    assert_eq!(json["name"], "Lars's MacBook Pro");
    assert_eq!(json["platform"], "unknown");
    assert_eq!(json["state"], "offline");
    assert_eq!(json["retryInSecs"], 4);
    assert_eq!(json["detail"], "Not connected. Retrying in 4 s.");
    assert!(json.get("main").is_none(), "every machine is a peer");
    assert_eq!(json["routes"][0]["kind"], "lan");
    assert_eq!(json["routes"][0]["address"], "192.168.1.20:17879");
    assert_eq!(json["routes"][0]["encrypted"], false);
    // Offline, the row still says which route it will try.
    assert_eq!(json["route"]["address"], "192.168.1.20:17879");
}

/// A forwarded port whose `ssh -L` lost its link offers the SSH route
/// behind it while the machine is away, and nothing once it is back.
#[test]
fn a_stalled_forward_offers_its_ssh_host_until_connected() {
    let saved = machine();
    let stalled = Stalled {
        address: "127.0.0.1:17880".into(),
        advice: "Restart it.".into(),
        owner: Some(rustcode_client::SshRoute {
            destination: "LagosVPS".into(),
            port: Some(2222),
            identity: None,
            gateway_port: 17879,
        }),
        offer: true,
    };
    let away = Live {
        state: MachineState::Connecting,
        stalled: Some(stalled.clone()),
        ..Live::new()
    };
    let json = serde_json::to_value(view(&saved, Some(&away))).unwrap();
    assert_eq!(json["forward"]["address"], "127.0.0.1:17880");
    assert_eq!(json["forward"]["ssh"], "LagosVPS");
    assert_eq!(json["forward"]["sshPort"], 2222);
    assert_eq!(json["forward"]["gatewayPort"], 17879);
    // An SSH route of RustCode's own is already on: no offer.
    let owned = Live {
        state: MachineState::Offline,
        stalled: Some(Stalled {
            offer: false,
            ..stalled.clone()
        }),
        ..Live::new()
    };
    let json = serde_json::to_value(view(&saved, Some(&owned))).unwrap();
    assert!(json["forward"].is_null());
    let back = Live {
        state: MachineState::Connected,
        stalled: Some(stalled),
        ..Live::new()
    };
    let json = serde_json::to_value(view(&saved, Some(&back))).unwrap();
    assert!(json["forward"].is_null());
}

/// A machine whose gateway answered on NetBird but has no server behind
/// it is "unavailable" with the reason, on the route that answered, not
/// "offline" on the LAN address that timed out (Lagos, 2026-11-12).
#[test]
fn a_machine_that_answered_and_would_not_serve_says_why_and_where() {
    let mut saved = machine();
    let netbird = Route::with_kind(RouteKind::Vpn, "100.90.27.158:17879");
    saved.routes.push(netbird.clone());
    let refusal = Error::new(rustcode_client::Refusal {
        step: "acp_open".into(),
        code: ErrorCode::Internal,
        message: "the relay to this machine's engine could not be opened".into(),
        retry_after_secs: None,
    });
    assert!(!needs_pairing(&refusal), "a dead server is retried");
    let cause = attempt_cause(&refusal, true);
    assert_eq!(cause, Cause::ServerNotRunning);
    let live = Live {
        state: MachineState::Unavailable,
        answered: Some(netbird),
        cause: Some(cause),
        detail: Some(format!("{refusal:#}")),
        retry_in_secs: Some(8),
        ..Live::new()
    };
    let json = serde_json::to_value(view(&saved, Some(&live))).unwrap();
    assert_eq!(json["state"], "unavailable");
    assert_eq!(json["reason"], "server_not_running");
    assert_eq!(json["route"]["address"], "100.90.27.158:17879");
    assert!(json["detail"]
        .as_str()
        .unwrap()
        .contains("no RustCode engine is running there"));

    // Nothing answered this time: the route it last connected over is
    // shown, not the first saved one.
    saved.last_route = Some("100.90.27.158:17879".into());
    let away = Live {
        state: MachineState::Offline,
        cause: Some(Cause::Unreachable),
        ..Live::new()
    };
    let json = serde_json::to_value(view(&saved, Some(&away))).unwrap();
    assert_eq!(json["reason"], "unreachable");
    assert_eq!(json["route"]["address"], "100.90.27.158:17879");

    // A connection that came up and then ended without a refusal dropped.
    assert_eq!(
        attempt_cause(&Error::msg("the connection to the machine failed"), true),
        Cause::Dropped
    );
    assert_eq!(
        attempt_cause(&Error::msg("connection refused"), false),
        Cause::Unreachable
    );
}

/// A wake reaches only a supervisor that is waiting out its backoff, and
/// ends that wait.
#[tokio::test]
async fn a_retry_wakes_only_the_machines_that_wait() {
    let machines = Machines::default();
    let parked = |state| Live {
        state,
        task: Some(tauri::async_runtime::spawn(std::future::pending::<()>())),
        ..Live::new()
    };
    {
        let mut live = machines.live.lock().unwrap();
        live.insert("away".into(), parked(MachineState::Offline));
        live.insert("refused".into(), parked(MachineState::Unavailable));
        live.insert("up".into(), parked(MachineState::Connected));
        live.insert("unpaired".into(), parked(MachineState::NeedsPairing));
        // Never started: there is no supervisor to wake.
        live.insert(
            "stopped".into(),
            Live {
                state: MachineState::Offline,
                ..Live::new()
            },
        );
    }
    let mut woken = machines.retry(None);
    woken.sort();
    assert_eq!(woken, ["away", "refused"]);
    assert_eq!(machines.retry(Some("up")), Vec::<String>::new());
    assert_eq!(machines.retry(Some("away")), ["away"]);
    // The permit is there for the waiting supervisor to take.
    let wake = Arc::clone(&machines.live.lock().unwrap()["away"].wake);
    tokio::time::timeout(Duration::from_secs(1), wake.notified())
        .await
        .expect("the wake reaches the wait");
    for entry in machines.live.lock().unwrap().values_mut() {
        if let Some(task) = entry.task.take() {
            task.abort();
        }
    }
}

/// A route carries what its last test found, and none before a test.
#[test]
fn a_machine_view_shows_each_routes_last_test() {
    let mut saved = machine();
    saved
        .routes
        .push(Route::with_kind(RouteKind::Vpn, "100.90.16.237"));
    saved.probes.push(rustcode_client::RouteProbe {
        address: "192.168.1.20:17879".to_owned(),
        outcome: rustcode_client::ProbeOutcome::Reachable,
        latency_ms: Some(4),
        detail: None,
        at: chrono::Utc::now(),
    });
    let json = serde_json::to_value(view(&saved, None)).unwrap();
    assert_eq!(json["routes"][0]["probe"]["outcome"], "reachable");
    assert_eq!(json["routes"][0]["probe"]["latencyMs"], 4);
    assert!(json["routes"][1]["probe"].is_null());
    // The route it will try carries the same result.
    assert_eq!(json["route"]["probe"]["outcome"], "reachable");
}

/// A machine that is connected over an overlay says so, and the page
/// labels that route encrypted.
#[test]
fn a_connected_machine_names_the_route_in_use() {
    let mut saved = machine();
    saved.routes.push(Route::with_kind(
        RouteKind::Tailscale,
        "mac.tail1234.ts.net:17879",
    ));
    let live = Live {
        state: MachineState::Connected,
        route: Some(Route::with_kind(
            RouteKind::Tailscale,
            "mac.tail1234.ts.net:17879",
        )),
        ..Live::new()
    };
    let view = view(&saved, Some(&live));
    let json = serde_json::to_value(&view).unwrap();
    assert_eq!(json["state"], "connected");
    assert_eq!(json["route"]["kind"], "tailscale");
    assert_eq!(json["route"]["encrypted"], true);
    assert_eq!(json["routes"].as_array().unwrap().len(), 2);
    // Every state word the page switches on.
    for (state, word) in [
        (MachineState::Connecting, "connecting"),
        (MachineState::Connected, "connected"),
        (MachineState::Offline, "offline"),
        (MachineState::Unavailable, "unavailable"),
        (MachineState::NeedsPairing, "needsPairing"),
        (MachineState::Stopped, "stopped"),
    ] {
        assert_eq!(
            serde_json::to_value(state).unwrap(),
            serde_json::Value::from(word),
            "{state:?}"
        );
    }
}

/// A machine that reconnects over the LAN after a tunnel is reported as a
/// change to a plain network, once; the page never sees it as encrypted.
#[test]
fn a_machine_that_moves_from_a_tunnel_to_the_lan_reports_the_change() {
    let tunnel = Route::with_kind(RouteKind::Tailscale, "mac.tail1234.ts.net:17879");
    let lan = Route::new("192.168.1.20:17879");
    let saved = machine();
    let mut live = Live::new();

    // The first connection has nothing to change from.
    record_route(&mut live, &tunnel);
    assert!(view(&saved, Some(&live)).route_change.is_none());

    // The same kind of network again is not a change.
    record_route(
        &mut live,
        &Route::with_kind(RouteKind::Tailscale, "other.ts.net"),
    );
    assert!(live.shift.is_none());

    record_route(&mut live, &lan);
    let json = serde_json::to_value(view(&saved, Some(&live))).unwrap();
    assert_eq!(json["routeChange"]["seq"], 1);
    assert_eq!(json["routeChange"]["downgrade"], true);
    assert_eq!(json["routeChange"]["from"]["encrypted"], true);
    assert_eq!(json["routeChange"]["to"]["kind"], "lan");
    assert_eq!(json["routeChange"]["to"]["encrypted"], false);
    assert_eq!(live.route, Some(lan.clone()));

    // Back on the tunnel is the next change, and not a downgrade.
    record_route(&mut live, &tunnel);
    let json = serde_json::to_value(view(&saved, Some(&live))).unwrap();
    assert_eq!(json["routeChange"]["seq"], 2);
    assert_eq!(json["routeChange"]["downgrade"], false);
}

/// A machine reachable over the LAN whose overlay route does not answer
/// carries the words to act on: the same hint `rc machines list`
/// prints (#3202).
#[test]
fn a_machine_reachable_one_way_says_why_the_other_route_is_not_used() {
    use rustcode_client::{OverlayProvider, RouteFailure, RouteReport};
    let mut saved = machine();
    let mut overlay = Route::with_kind(RouteKind::Vpn, "100.90.16.237:17879");
    overlay.provider = Some(OverlayProvider::Netbird);
    saved.routes.push(overlay.clone());
    let in_use = Route::new("192.168.1.20:17879");
    // This computer is on NetBird, so its route to the machine can answer.
    let local: Vec<std::net::IpAddr> = ["192.168.1.20", "100.92.13.44"]
        .iter()
        .map(|address| address.parse().unwrap())
        .collect();
    let hint = RouteReport {
        routes: &saved.routes,
        in_use: &in_use,
        failures: &[RouteFailure {
            route: overlay,
            reason: "connection timed out".into(),
            refusal: None,
        }],
        local: &local,
    }
    .hint()
    .expect("a hint");
    let live = Live {
        state: MachineState::Connected,
        route: Some(in_use),
        hint: Some(hint.clone()),
        ..Live::new()
    };
    let json = serde_json::to_value(view(&saved, Some(&live))).unwrap();
    assert_eq!(json["state"], "connected");
    assert_eq!(json["hint"], hint);
    assert_eq!(json["routes"][1]["kind"], "vpn");
}

/// The Add sheet lists a saved machine's overlay address, which no browse
/// on the LAN can hear: its own handshake is where the address came from.
#[test]
fn the_add_sheet_lists_the_overlay_address_a_handshake_reported() {
    let peers = overlay_peers(&[saved_view("gw-8e1f4b7a5c2d4e6f")], &[]);
    assert_eq!(peers.len(), 1, "one row per machine");
    let json = serde_json::to_value(&peers[0]).unwrap();
    assert_eq!(json["source"], "overlay");
    assert_eq!(json["name"], "Lars's MacBook Pro");
    assert_eq!(json["address"], "100.90.16.237:17879");
    assert_eq!(
        json["routeKind"], "netbird",
        "the product the machine named, not the generic VPN"
    );
    assert_eq!(json["platform"], "macos");
    assert_eq!(json["version"], "0.96.0");
    assert_eq!(json["saved"], true);
    assert_eq!(
        json["hint"],
        "Not reachable over NetBird (100.90.16.237:17879)."
    );
    // Bonjour found it too: the LAN row is the one, not a second opinion.
    let record = DiscoveredMachine {
        name: "Lars's MacBook Pro".into(),
        port: 17879,
        addresses: vec!["192.168.1.20".parse().unwrap()],
        gateway_id: Some("gw-8e1f4b7a5c2d4e6f".into()),
        protocol: Some("1".into()),
        caps: vec!["desktops".into()],
    };
    let known = [saved_view("gw-8e1f4b7a5c2d4e6f")];
    assert!(
        overlay_peers(&known, &[discovered(&record, &known)]).is_empty(),
        "the page merges both sources by host id"
    );
    let bonjour = serde_json::to_value(discovered(&record, &known)).unwrap();
    assert_eq!(bonjour["source"], "bonjour");
    assert_eq!(bonjour["address"], "192.168.1.20:17879");
    assert_eq!(bonjour["routeKind"], "lan");
    // What the saved record knows travels with the Bonjour row.
    assert_eq!(bonjour["version"], "0.96.0");
    assert_eq!(bonjour["platform"], "macos");
    assert_eq!(bonjour["saved"], true);
}

fn record(gateway_id: Option<&str>, address: &str, port: u16) -> DiscoveredMachine {
    DiscoveredMachine {
        name: "This Mac".into(),
        port,
        addresses: vec![address.parse().unwrap()],
        gateway_id: gateway_id.map(Into::into),
        protocol: Some("1".into()),
        caps: vec!["desktops".into()],
    }
}

/// Bonjour hears this computer's own gateway too: it is not a machine to
/// ask to connect (#3432).
#[test]
fn this_computer_is_left_out_of_the_machines_found() {
    let this = ThisComputer {
        gateway_id: Some("gw-own".into()),
        port: 17879,
        owns: |address| address == "192.168.1.5".parse::<IpAddr>().unwrap(),
    };
    // By gateway id, whatever address it announced.
    assert!(this.is(&record(Some("gw-own"), "192.168.1.99", 17879)));
    // By address: one of this computer's own, on its gateway port.
    assert!(this.is(&record(None, "192.168.1.5", 17879)));
    assert!(this.is(&record(Some("gw-other"), "192.168.1.5", 17879)));
    // Another computer, and another gateway on this one's address.
    assert!(!this.is(&record(Some("gw-other"), "192.168.1.20", 17879)));
    assert!(!this.is(&record(Some("gw-other"), "192.168.1.5", 18000)));
}

/// A machine with nothing but a LAN route is not offered as an overlay
/// peer: the browse is what finds it.
#[test]
fn a_lan_only_machine_is_not_an_overlay_peer() {
    assert!(overlay_peers(&[view(&machine(), None)], &[]).is_empty());
}

/// What the page receives while a machine is asked: a tagged event the
/// webview can switch on, with `camelCase` fields.
#[test]
fn pairing_events_are_tagged_for_the_page() {
    assert_eq!(
        serde_json::to_string(&PairingEvent::Waiting {
            ask_id: "ask-8f1c2d3e".into(),
            host: "Lars's MacBook Pro".into()
        })
        .unwrap(),
        r#"{"type":"waiting","askId":"ask-8f1c2d3e","host":"Lars's MacBook Pro"}"#
    );
    assert_eq!(
        serde_json::to_string(&PairingEvent::Approved {
            ask_id: "ask-8f1c2d3e".into(),
            code_length: 8,
            expires_in_secs: 120,
        })
        .unwrap(),
        r#"{"type":"approved","askId":"ask-8f1c2d3e","codeLength":8,"expiresInSecs":120}"#
    );
    assert_eq!(
        serde_json::to_string(&PairingEvent::Refused {
            message: "denied".into()
        })
        .unwrap(),
        r#"{"type":"refused","message":"denied"}"#
    );
    assert_eq!(
        serde_json::to_string(&AskView {
            ask_id: "ask-8f1c".into(),
            code_length: 8,
            expires_in_secs: 120,
        })
        .unwrap(),
        r#"{"askId":"ask-8f1c","codeLength":8,"expiresInSecs":120}"#
    );
}

/// The ask id is the page's name for a request, used as a map key and a
/// command argument: anything a map or a log should not hold is refused.
#[test]
fn frames_that_were_ready_together_reach_the_page_as_one_message() {
    let one = serde_json::to_value(Batch::new("{}".into()).into_event()).unwrap();
    assert_eq!(one, serde_json::json!({"type": "line", "line": "{}"}));

    let mut batch = Batch::new("{\"a\":1}".into());
    batch.push("{\"b\":2}".into());
    assert!(batch.has_room());
    let both = serde_json::to_value(batch.into_event()).unwrap();
    assert_eq!(
        both,
        serde_json::json!({"type": "lines", "lines": ["{\"a\":1}", "{\"b\":2}"]})
    );
}

#[test]
fn a_batch_stops_at_the_line_and_byte_limits() {
    let mut batch = Batch::new(String::new());
    for _ in 1..crate::engine::BATCH_LINES {
        assert!(batch.has_room());
        batch.push(String::new());
    }
    assert!(!batch.has_room());

    let large = Batch::new("x".repeat(crate::engine::BATCH_BYTES));
    assert!(!large.has_room());
}

#[tokio::test(start_paused = true)]
async fn a_write_the_machine_never_takes_ends_the_connection() {
    let error = within_send_timeout(std::future::pending())
        .await
        .unwrap_err();
    assert!(error.to_string().contains("took no data for 30 s"));
    assert!(within_send_timeout(async { Ok(()) }).await.is_ok());
}

#[test]
fn an_ask_id_is_short_and_printable() {
    for usable in ["ask-1", "8f1c2d3e4a5b6c7d", "ask-mg3kq1-1_2"] {
        assert!(ensure_ask_id(usable).is_ok(), "{usable}");
    }
    for refused in ["", "ask 1", "ask\n1", "jänk", &"a".repeat(65)] {
        let error = ensure_ask_id(refused).unwrap_err();
        assert!(error.contains("ask id"), "{refused:?} gave {error}");
    }
}

/// A cancelled ask is refused, whether the page cancels while the owner is
/// deciding (which wakes the wait) or right after the answer arrives.
#[tokio::test]
async fn a_cancelled_ask_never_keeps_a_socket() {
    let machines = Arc::new(Machines::default());
    let cancel = Arc::new(Notify::new());
    machines
        .asks
        .lock()
        .unwrap()
        .insert("ask-1".to_owned(), Arc::clone(&cancel));
    // The page cancels: the signal is taken and the waiter woken.
    assert!(machines.asks.lock().unwrap().remove("ask-1").is_some());
    cancel.notify_one();
    // `notified()` completes on the stored permit, so a select already
    // registered or not yet reached both see it.
    tokio::time::timeout(Duration::from_secs(1), cancel.notified())
        .await
        .expect("the cancel wakes a waiter");
    // Nothing was stored for a code nobody will type.
    assert!(machines.approved.lock().unwrap().get("ask-1").is_none());
    assert!(machines.asks.lock().unwrap().is_empty());
}

/// A discovered machine offers its LAN address and says whether it is
/// already saved, so the page does not offer it twice.
#[test]
fn a_discovered_machine_says_whether_it_is_saved() {
    let found = DiscoveredMachine {
        name: "Studio".into(),
        port: 17879,
        addresses: vec!["192.168.1.20".parse().unwrap()],
        gateway_id: Some("gw-8e1f4b7a".into()),
        protocol: Some("1".into()),
        caps: vec!["desktops".into()],
    };
    let view = discovered(&found, &[saved_view("gw-8e1f4b7a")]);
    let json = serde_json::to_value(&view).unwrap();
    assert_eq!(json["name"], "Studio");
    assert_eq!(json["address"], "192.168.1.20:17879");
    assert_eq!(json["source"], "bonjour");
    assert_eq!(json["routeKind"], "lan");
    assert_eq!(json["saved"], true);
    assert_eq!(
        serde_json::to_value(discovered(&found, &[])).unwrap()["saved"],
        false
    );
}
