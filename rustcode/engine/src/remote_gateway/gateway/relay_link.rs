//! The gateway's relay registration ([ADR 0013](../../../../../docs/adr/0013-machine-relay-and-nat-traversal.md)):
//! the member loop of [`crate::remote_relay::member`] with this gateway's
//! paired device keys, its connection handling for each pipe, and the relay
//! route a handshake reports while it is registered.

use super::super::address::{HostRoute, HostRouteKind, MAX_ROUTES};
use super::super::transport;
use super::{Arrival, PairingState, Shared};
use crate::remote_relay::member::{self, Host};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tokio::net::TcpStream;

/// The `rustcode-relay://host:port` this machine is reachable at now.
#[derive(Default)]
pub(in super::super) struct RelayRoute(Mutex<Option<String>>);

impl RelayRoute {
    fn lock(&self) -> std::sync::MutexGuard<'_, Option<String>> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The route, or an empty string while not registered.
    pub(in super::super) fn address(&self) -> String {
        self.lock().clone().unwrap_or_default()
    }

    /// `payload`, a pairing QR code's JSON, with the relay route as `relay`
    /// while registered, so a phone that scanned it can reach this machine
    /// through the relay.
    pub(in super::super) fn qr_with_route(
        &self,
        payload: String,
        pairing: &mut PairingState,
    ) -> String {
        let Some(route) = self.lock().clone() else {
            return payload;
        };
        match serde_json::from_str::<serde_json::Value>(&payload) {
            Ok(serde_json::Value::Object(mut fields)) => {
                if route == rustcode_client::connect::ROUTE
                    && let Some(seed) = pairing.connect_invite()
                {
                    fields.insert("connect_invite".to_owned(), seed.into());
                }
                fields.insert("relay".to_owned(), serde_json::Value::String(route));
                serde_json::Value::Object(fields).to_string()
            }
            _ => payload,
        }
    }

    /// `routes` with the relay route last, while registered.
    pub(super) fn append(&self, mut routes: Vec<HostRoute>) -> Vec<HostRoute> {
        if let Some(address) = self.lock().clone()
            && routes.len() < MAX_ROUTES
        {
            routes.push(HostRoute {
                address,
                kind: HostRouteKind::Relay,
                provider: None,
            });
        }
        routes
    }
}

pub(super) struct GatewayHost(pub(super) Arc<Shared>);

impl Host for GatewayHost {
    fn allowed_keys(&self) -> Vec<String> {
        let state = self.0.state();
        let mut keys: Vec<String> = state
            .devices
            .list()
            .iter()
            .filter_map(|record| record.public_key.clone())
            .collect();
        if keys.len() < 64
            && let Some(invite) = state.pairing.connect_key(Instant::now())
        {
            keys.push(invite.to_owned());
        }
        keys.sort();
        keys.dedup();
        keys
    }

    fn deliver(&self, pipe: TcpStream) {
        let Ok(peer) = pipe.peer_addr() else { return };
        if let Some(slot) = self.0.admit_socket(peer.ip(), Arrival::Relay) {
            tokio::spawn(transport::serve_connection(
                Arc::clone(&self.0),
                pipe,
                slot,
                Arrival::Relay,
            ));
        }
    }

    fn set_route(&self, route: Option<String>) {
        *self.0.relay.lock() = route;
    }

    fn keys_changed(&self) -> Option<Arc<tokio::sync::Notify>> {
        Some(Arc::clone(&self.0.devices_changed))
    }
}

/// Keep this gateway registered with its relay, if it has one, and run the
/// relay a hub offers its members, until the gateway shuts down.
pub(super) async fn run(shared: Arc<Shared>) {
    let config_dir = shared.lifecycle.config_directory();
    let machine_id = shared.gateway_id.clone();
    let stop = shared.shutdown.clone();
    let hub_relay = super::hub_relay::run(Arc::clone(&shared));
    let member = member::run(config_dir, machine_id, Arc::new(GatewayHost(shared)), stop);
    tokio::join!(hub_relay, member);
}

#[cfg(test)]
mod tests {
    use super::{Instant, PairingState, RelayRoute};
    use crate::remote_gateway::{handshake::PairingMethod, pairing::CHALLENGE_LIFETIME};
    use aws_lc_rs::signature::{Ed25519KeyPair, KeyPair as _};
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};

    #[test]
    fn connect_invite_only_grants_a_pipe_for_the_current_unredeemed_qr() {
        let now = Instant::now();
        let mut pairing = PairingState::default();
        let route = RelayRoute::default();
        *route.lock() = Some(rustcode_client::connect::ROUTE.to_owned());
        let offer = pairing.issue(now);
        let payload = route.qr_with_route("{}".into(), &mut pairing);
        let qr: serde_json::Value = serde_json::from_str(&payload).unwrap();
        let seed = URL_SAFE_NO_PAD
            .decode(qr["connect_invite"].as_str().unwrap())
            .unwrap();
        let key = Ed25519KeyPair::from_seed_unchecked(&seed).unwrap();
        let public = URL_SAFE_NO_PAD.encode(key.public_key().as_ref());
        assert_eq!(pairing.connect_key(now), Some(public.as_str()));
        assert_eq!(pairing.connect_key(now + CHALLENGE_LIFETIME), None);
        assert!(
            pairing
                .redeem(now, PairingMethod::Credential, &public)
                .is_err()
        );
        pairing
            .redeem(now, PairingMethod::Credential, offer.credential.expose())
            .unwrap();
        assert_eq!(pairing.connect_key(now), None);
        pairing.issue(now);
        pairing.connect_invite().unwrap();
        pairing.issue(now);
        assert_eq!(pairing.connect_key(now), None);
    }

    #[test]
    fn the_qr_code_names_the_relay_only_while_registered() {
        let payload = r#"{"protocol_version":1,"address":"a:1","gateway_id":"g","credential":"c"}"#;
        let route = RelayRoute::default();
        let mut pairing = PairingState::default();
        pairing.issue(Instant::now());
        assert_eq!(
            route.qr_with_route(payload.to_owned(), &mut pairing),
            payload
        );
        *route.lock() = Some("rustcode-relay://relay.example.com:17880".to_owned());
        let qr: serde_json::Value =
            serde_json::from_str(&route.qr_with_route(payload.to_owned(), &mut pairing)).unwrap();
        assert_eq!(qr["relay"], "rustcode-relay://relay.example.com:17880");
        assert!(qr.get("connect_invite").is_none());
        assert_eq!(qr["gateway_id"], "g");
    }
}
