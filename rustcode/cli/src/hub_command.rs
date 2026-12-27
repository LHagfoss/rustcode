//! `rc machines hub`: the fleet's hub role (#3957, `docs/remote.md` ›
//! The hub).

use std::path::Path;

use anyhow::{Context, Result, bail};
use rustcode::remote_gateway::hub_link::{HubConfig, HubMember, Membership, Scope};
use rustcode::remote_gateway::lifecycle::RemoteLifecycle;
use rustcode::remote_relay::DEFAULT_PORT;
use rustcode::remote_relay::member::RelayLink;
use rustcode_client::{MachineRegistry, TokenStore};

use crate::cli::HubCommands;
use rustcode::remote_gateway::gateway::mobile;
use rustcode_client::machine::mesh;

pub async fn run(config_dir: &Path, command: &HubCommands) -> Result<()> {
    let mut config = HubConfig::load(config_dir);
    match command {
        HubCommands::Prefer { machine } => {
            let registry = MachineRegistry::load(config_dir)?;
            let id = if machine == "auto" {
                None
            } else {
                let peer = registry.select(machine)?;
                if peer.paused || !peer.signs || peer.tls_fingerprint.is_none() {
                    bail!("connect to the peer first to verify TLS and register the device key")
                }
                Some(peer.host_id.as_str())
            };
            mesh::prefer_peer(config_dir, id)?;
            println!(
                "Preferred entry on reconnect is {}",
                id.unwrap_or("automatic")
            );
        }
        HubCommands::Mobile {
            entry,
            member,
            link,
            phone,
            remove,
        } => {
            let identity: serde_json::Value = serde_json::from_slice(&std::fs::read(
                RemoteLifecycle::new(config_dir).identity_path(),
            )?)?;
            let local = identity["gateway_id"]
                .as_str()
                .context("start the gateway first")?;
            if !*remove && local != entry && local != member {
                bail!("run on the entry and member with their exact gateway IDs")
            }
            if !*remove && local == entry {
                use rustcode::remote_gateway::devices::DeviceKind;
                let devices = RemoteLifecycle::new(config_dir).devices()?;
                if !devices
                    .iter()
                    .any(|d| d.id == *phone && d.has_key() && d.kind == DeviceKind::Phone)
                    || !devices.iter().any(|d| {
                        d.id == *link
                            && d.has_key()
                            && d.host_id.as_ref() == Some(member)
                            && matches!(d.kind, DeviceKind::Cli | DeviceKind::Desktop)
                    })
                {
                    bail!("verify the signed phone and paired member with rc remote devices --json")
                }
            }
            if !*remove && local == member {
                let registry = MachineRegistry::load(config_dir)?;
                let peer = registry
                    .get(entry)
                    .context("pair this member to the entry first")?;
                if peer.device_id != *link
                    || !peer.signs
                    || peer.paused
                    || peer.tls_fingerprint.is_none()
                {
                    bail!("check the link device ID and connect to the entry over pinned TLS first")
                }
            }
            mobile::configure(
                config_dir,
                mobile::Grant {
                    hub: entry.clone(),
                    member: member.clone(),
                    link: link.clone(),
                    phone: phone.clone(),
                },
                *remove,
            )?;
            println!(
                "Mobile route {} here. Matching grants on both machines allow interactive threads, including approvals.",
                if *remove { "removed" } else { "saved" }
            );
        }
        HubCommands::On => {
            config.hub = true;
            config.save(config_dir)?;
            println!(
                "This machine is the fleet's hub. Machines join it with \
                 `rc machines hub join <this machine>` and keep a link to its remote \
                 gateway, so keep remote access on here (`rc remote start`, or \
                 `rc server` with remote access) and give them a route they reach from \
                 anywhere, such as its public wss:// address."
            );
        }
        HubCommands::Off => {
            let was = config.hub;
            config.hub = false;
            config.save(config_dir)?;
            println!(
                "{}",
                if was {
                    "This machine is no longer the hub. Linked machines are let go within a minute."
                } else {
                    "This machine was not the hub."
                }
            );
        }
        HubCommands::Join {
            machine,
            access,
            ask,
        } => {
            let access = Scope::parse(access).with_context(|| {
                format!("{access} is not an access level; use read-only, threads, manage or full")
            })?;
            let registry = MachineRegistry::load(config_dir)?;
            let hub = registry.select(machine)?;
            let tokens = TokenStore::open(config_dir)?;
            if tokens.get(&hub.host_id)?.is_none() {
                bail!(
                    "{} is saved but not paired; pair with it first (`rc machines add`)",
                    hub.name
                );
            }
            config.member = Some(Membership {
                machine: hub.host_id.clone(),
                name: hub.name.clone(),
                access,
                ask: *ask,
            });
            config.save(config_dir)?;
            println!(
                "Joined the hub {} at {} access{}. This machine's remote gateway keeps the \
                 link, so keep remote access on here (`rc remote start`). Outside agents \
                 on {} can now pass `machine` to act here, at most at that access.",
                hub.name,
                access.label(),
                if *ask {
                    ", asking in the app here before each change"
                } else {
                    ", without asking"
                },
                hub.name
            );
        }
        HubCommands::Leave => match config.member.take() {
            Some(membership) => {
                config.save(config_dir)?;
                RelayLink::forget_hub(config_dir)?;
                println!(
                    "Left the hub {}. The link closes within a minute.",
                    membership.name
                );
            }
            None => println!("This machine is in no hub."),
        },
        HubCommands::Relay { state, host } => {
            config.relay = state == "on";
            if let Some(host) = host {
                let host = host.trim();
                config.relay_host = (!host.is_empty()).then(|| host.to_owned());
            }
            config.save(config_dir)?;
            if !config.relay {
                println!(
                    "This hub no longer runs a relay. Members that registered with it let go within a minute."
                );
            } else {
                println!(
                    "This hub runs a relay on port {DEFAULT_PORT} while its remote gateway runs, \
                     and every member registers with it on its own. Paired devices then reach \
                     those machines from any network; the relay sees which device reaches which \
                     machine and how many bytes, never what they say. Let TCP port \
                     {DEFAULT_PORT} through to this machine."
                );
                if !config.hub {
                    println!("It starts once this machine is the hub (`rc machines hub on`).");
                }
            }
        }
        HubCommands::Status { json } => {
            let members = if config.hub {
                RemoteLifecycle::new(config_dir)
                    .hub_members()
                    .await
                    .ok()
                    .flatten()
            } else {
                None
            };
            let preference = mesh::preferred_peer(config_dir);
            let mobile_routes = mobile::peers(config_dir)?;
            if *json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "preferred_peer": preference,
                        "mobile_routes": mobile_routes,
                        "hub": config.hub,
                        "relay": config.relay,
                        "relay_host": config.relay_host,
                        "member": config.member,
                        "members": members,
                    }))?
                );
                return Ok(());
            }
            println!(
                "Preferred entry is {}. {} mobile peer grants (see --json).",
                preference.as_deref().unwrap_or("automatic"),
                mobile_routes.len()
            );
            print!("{}", format_status(&config, members.as_deref()));
        }
    }
    Ok(())
}

fn format_status(config: &HubConfig, members: Option<&[HubMember]>) -> String {
    let mut out = String::new();
    match &config.member {
        Some(member) => out.push_str(&format!(
            "Member of the hub {} at {} access, {}.\n",
            member.name,
            member.access.label(),
            if member.ask {
                "asking before each change"
            } else {
                "without asking"
            }
        )),
        None => out.push_str("Member of no hub.\n"),
    }
    if !config.hub {
        out.push_str("Not the hub.\n");
        return out;
    }
    out.push_str("This machine is the fleet's hub.\n");
    if config.relay {
        out.push_str(&format!(
            "It runs a relay on port {DEFAULT_PORT}{}, and members register with it.\n",
            config
                .relay_host
                .as_deref()
                .map(|host| format!(" at {host}"))
                .unwrap_or_default()
        ));
    }
    match members {
        None => out.push_str(
            "Its remote gateway is not running, so no machine can link to it. Start it with `rc remote start`.\n",
        ),
        Some([]) => out.push_str(
            "No machine has joined yet. On each one: `rc machines hub join <this machine>`.\n",
        ),
        Some(members) => {
            for member in members {
                let state = if member.online {
                    "linked".to_owned()
                } else {
                    format!(
                        "offline, last seen {}",
                        member.last_seen_at.format("%Y-%m-%d %H:%M UTC")
                    )
                };
                let queued = if member.queued > 0 {
                    format!(", {} waiting", member.queued)
                } else {
                    String::new()
                };
                out.push_str(&format!(
                    "  {}  {state}  {}{}{queued}\n",
                    member.name,
                    member.access.label(),
                    if member.ask { ", asks" } else { "" }
                ));
                for delivery in member.deliveries.iter().take(3) {
                    out.push_str(&format!(
                        "    delivered {} {}: {}\n",
                        delivery.tool,
                        delivery.at.format("%Y-%m-%d %H:%M UTC"),
                        if delivery.success {
                            "ran".to_owned()
                        } else {
                            format!("refused ({})", delivery.outcome)
                        }
                    ));
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_status_says_the_role_and_each_members_state() {
        let config = HubConfig {
            hub: true,
            member: None,
            ..Default::default()
        };
        assert!(format_status(&config, None).contains("gateway is not running"));
        let seen = chrono::DateTime::parse_from_rfc3339("2026-11-18T21:04:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let members = [
            HubMember {
                host_id: "a".into(),
                name: "laptop".into(),
                access: Scope::Delegate,
                ask: true,
                online: true,
                last_seen_at: seen,
                queued: 0,
                deliveries: Vec::new(),
            },
            HubMember {
                host_id: "b".into(),
                name: "desk".into(),
                access: Scope::ReadOnly,
                ask: false,
                online: false,
                last_seen_at: seen,
                queued: 2,
                deliveries: vec![rustcode::remote_gateway::hub_link::Delivery {
                    tool: "message_session".into(),
                    at: seen,
                    success: false,
                    outcome: "approval needed and no app is open".into(),
                }],
            },
        ];
        let text = format_status(&config, Some(&members));
        assert!(text.contains("laptop  linked  Threads, asks"), "{text}");
        assert!(
            text.contains("desk  offline, last seen 2026-11-18 21:04 UTC  Read-only, 2 waiting"),
            "{text}"
        );
        assert!(
            text.contains(
                "delivered message_session 2026-11-18 21:04 UTC: refused (approval needed and no app is open)"
            ),
            "{text}"
        );
        let member = HubConfig {
            hub: false,
            member: Some(Membership {
                machine: "vps-id".into(),
                name: "vps".into(),
                access: Scope::Delegate,
                ask: false,
            }),
            ..Default::default()
        };
        let text = format_status(&member, None);
        assert!(text.contains("Member of the hub vps at Threads access, without asking"));
        assert!(text.contains("Not the hub."));
    }
}
