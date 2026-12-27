use super::*;
use futures_util::{StreamExt, stream};

impl Connector {
    /// The same connection, with what the race learned: the routes that did
    /// not answer and the addresses the machine reports it answers on now.
    ///
    /// The race ([`crate::routes`]) starts every LAN route at once, starts
    /// the overlay routes after a second if none answered, and takes the
    /// first that authenticates as this machine.
    pub async fn connect_raced(&self, machine: &Machine, tokens: &TokenStore) -> Result<Connected> {
        let preference = preferred_peer(&self.config_dir);
        let eligible = || {
            !machine.paused
                && machine.tls_fingerprint.is_some()
                && machine.routes.iter().any(Route::is_dialable)
                && (machine.signs || tokens.signs(&machine.host_id).unwrap_or(false))
        };
        if let Some(id) = preference.as_deref()
            && eligible()
            && let Some(result) = self.via_peers(machine, tokens, Some(id), None).await
        {
            return result;
        }
        let direct = self.direct(machine, tokens).await;
        if direct.as_ref().is_err_and(|e| {
            e.downcast_ref::<Unreachable>()
                .is_some_and(|lost| lost.refused.is_none())
        }) && eligible()
            && let Some(result) = self
                .via_peers(machine, tokens, None, preference.as_deref())
                .await
        {
            return result;
        }
        direct
    }

    async fn via_peers(
        &self,
        target: &Machine,
        tokens: &TokenStore,
        only: Option<&str>,
        skip: Option<&str>,
    ) -> Option<Result<Connected>> {
        let registry = MachineRegistry::load(&self.config_dir).ok()?;
        let mut peers = registry
            .machines()
            .iter()
            .filter(|p| {
                p.host_id != target.host_id
                    && p.host_id != self.identity.host_id
                    && only.is_none_or(|id| id == p.host_id)
                    && skip != Some(p.host_id.as_str())
                    && !p.paused
                    && p.signs
                    && p.tls_fingerprint.is_some()
            })
            .cloned()
            .collect::<Vec<_>>();
        peers.sort_by_key(|p| std::cmp::Reverse(p.last_connected_at));
        let mut seen = std::collections::HashSet::new();
        peers.retain(|peer| seen.insert(peer.host_id.clone()));
        let attempts = stream::iter(peers.into_iter().take(6))
            .map(|mut peer| async move {
                peer.routes.retain(|route| {
                    !crate::transport::is_tls(&route.address) && route.ssh.is_none()
                });
                let entry = self.direct(&peer, tokens).await?.session;
                ensure!(
                    entry.connection.pinned() == peer.tls_fingerprint.as_deref(),
                    "unverified entry"
                );
                let mut socket = entry
                    .connection
                    .mesh(
                        &target.host_id,
                        target
                            .tls_fingerprint
                            .as_deref()
                            .context("missing target pin")?,
                    )
                    .await?;
                socket.send_handshake(&describe()).await?;
                let HandshakeResponse::Described {
                    gateway_id,
                    challenge: Some(challenge),
                    ..
                } = socket.next_handshake(self.timeout).await?
                else {
                    bail!("peer route did not identify its destination");
                };
                ensure!(gateway_id == target.host_id, "wrong destination");
                socket.set_challenge(Some(challenge));
                Ok::<_, anyhow::Error>((peer, socket))
            })
            .buffer_unordered(3);
        tokio::pin!(attempts);
        let deadline = tokio::time::Instant::now() + self.route_timeout.min(Duration::from_secs(8));
        while let Ok(Some(outcome)) = tokio::time::timeout_at(deadline, attempts.next()).await {
            let Ok((peer, socket)) = outcome else {
                continue;
            };
            let signed = self.sign_in(Some((socket, Proof::Described)), "mesh", target, tokens);
            match tokio::time::timeout_at(deadline, signed).await {
                Ok(Ok(session)) => {
                    if let Err(error) = session.check(target) {
                        return Some(Err(error));
                    }
                    return Some(Ok(Connected {
                        learned: session.welcome.routes.clone(),
                        session,
                        route: Route::with_kind(
                            RouteKind::Relay,
                            format!("via {} ({})", peer.display(), peer.host_id),
                        ),
                        failed: vec![],
                    }));
                }
                Ok(Err(error)) if error.is::<Refusal>() || error.is::<PairingLost>() => {
                    return Some(Err(error));
                }
                _ => continue,
            }
        }
        None
    }
}

pub fn preferred_peer(config: &Path) -> Option<String> {
    serde_json::from_slice(&std::fs::read(config.join("machines/preferred-peer.json")).ok()?)
        .ok()?
}

pub fn prefer_peer(config: &Path, id: Option<&str>) -> Result<()> {
    write_private_json(&config.join("machines/preferred-peer.json"), &id)
}

impl Session {
    pub async fn mobile_join(self) -> Result<AcpChannel> {
        ensure!(
            self.connection.pinned().is_some(),
            "phone links require pinned TLS"
        );
        self.connection
            .join_link(serde_json::json!({"type":"mobile_join"}))
            .await
    }
}
