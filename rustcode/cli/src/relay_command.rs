//! `rc machines relay`: register this machine with a relay
//! ([ADR 0013](../../../docs/adr/0013-machine-relay-and-nat-traversal.md),
//! `docs/remote.md` › Relay).

use std::path::Path;

use anyhow::Result;
use rustcode::remote_relay::member::RelayLink;
use rustcode::remote_relay::protocol::JoinLink;

use crate::cli::RelayCommands;

pub fn run(config_dir: &Path, command: &RelayCommands) -> Result<()> {
    match command {
        RelayCommands::Connect => {
            let saved = RelayLink::enable_connect(config_dir)?;
            show_connect(config_dir, &saved, false)?;
        }
        RelayCommands::Join { link } => {
            let link = JoinLink::parse(link)?;
            RelayLink::join(config_dir, &link)?;
            println!(
                "This machine registers with the relay at {} within a minute, while remote \
                 access is on (`rc remote start`, or the app). Devices paired with it then \
                 reach it through the relay from any network; the relay sees which device \
                 reaches this machine and how many bytes, never what they say.",
                link.address()
            );
        }
        RelayCommands::Leave => {
            if RelayLink::leave(config_dir)? {
                println!("This machine no longer registers with a relay.");
            } else {
                println!("This machine was not registered with a relay.");
            }
        }
        RelayCommands::Status { json } => {
            let saved = RelayLink::load(config_dir)?;
            if let Some(link) = saved.as_ref().filter(|link| link.is_connect()) {
                return show_connect(config_dir, link, *json);
            }
            let from_hub = saved.as_ref().and_then(|saved| saved.hub.clone());
            let link = saved.map(|saved| saved.join_link()).transpose()?;
            if *json {
                let status = serde_json::json!({
                    "relay": link.as_ref().map(|link| serde_json::json!({
                        "address": link.address(),
                        "fingerprint": link.fingerprint,
                        "from_hub": from_hub,
                    })),
                });
                println!("{}", serde_json::to_string_pretty(&status)?);
            } else {
                match link {
                    Some(link) => println!(
                        "Registers with the relay at {} (certificate {}){}.",
                        link.address(),
                        link.fingerprint,
                        if from_hub.is_some() {
                            ", which the hub runs"
                        } else {
                            ""
                        }
                    ),
                    None => println!(
                        "Not registered with a relay. Run `rc remote relay` on a VPS and \
                         `rc machines relay join <link>` here."
                    ),
                }
            }
        }
    }
    Ok(())
}

fn show_connect(config_dir: &Path, saved: &RelayLink, json: bool) -> Result<()> {
    use rustcode::remote_gateway::lifecycle::RemoteLifecycle;
    let gateway = RemoteLifecycle::new(config_dir)
        .running_registration()
        .map(|r| r.gateway_id);
    let key = saved.public_key()?;
    if json {
        println!(
            "{}",
            serde_json::json!({"relay": {
                "address": rustcode_client::connect::ROUTE, "gateway_id": gateway, "public_key": key
            }})
        );
    } else {
        println!("RustCode Connect is configured. The private pilot requires host approval.");
        if let Some(id) = gateway {
            println!("Gateway ID: {id}\nRelay public key: {key}");
        } else {
            println!("Run rc remote start, then rc machines relay status to see the gateway ID.");
        }
    }
    Ok(())
}
