use super::{
    ConnectionControl, DeviceContext, DeviceKind, FrameSink, Gateway, MAX_FRAME_BYTES, Shared,
};
use crate::daemon::private_files::{owner_only, read_private_json};
use crate::remote::protocol::{RemoteOperation, decode_request};
use crate::remote_gateway::hub_link::{HubConfig, MemberFrame, Scope};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use tokio::sync::mpsc;

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Grant {
    pub hub: String,
    pub member: String,
    pub phone: String,
    pub link: String,
}

fn grants(shared: &Shared) -> Vec<Grant> {
    let path = shared
        .lifecycle
        .config_directory()
        .join("remote/mobile.json");
    if !path
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && owner_only(&m))
    {
        return Vec::new();
    }
    read_private_json(&path, 65536).unwrap_or_default()
}

const PEERS: &str = "remote/mobile-peers.json";

pub fn peers(dir: &Path) -> anyhow::Result<Vec<Grant>> {
    let path = dir.join(PEERS);
    match path.symlink_metadata() {
        Ok(meta) => anyhow::ensure!(
            meta.is_file() && owner_only(&meta),
            "mobile-peers.json must be a private regular file"
        ),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    }
    read_private_json(&path, 65536)
}

pub fn configure(dir: &Path, grant: Grant, remove: bool) -> anyhow::Result<()> {
    use crate::daemon::private_files::{lock_private_file, publish_private_json};
    let _lock = lock_private_file(&dir.join("remote"), "mobile-peers.lock", "mobile peers")?;
    let mut list = peers(dir)?;
    let valid = |v: &str, n| v.len() == n && v.bytes().all(|b| b.is_ascii_hexdigit());
    anyhow::ensure!(
        grant.member != grant.hub
            && valid(&grant.member, 32)
            && valid(&grant.hub, 32)
            && valid(&grant.phone, 16)
            && valid(&grant.link, 16)
            && grant.link != grant.phone,
        "use the exact gateway and device IDs"
    );
    if remove {
        list.retain(|g| g != &grant)
    } else if !list.contains(&grant) {
        anyhow::ensure!(list.len() < 64, "at most 64 mobile routes");
        list.push(grant);
    }
    publish_private_json(&dir.join(PEERS), &list)
}

impl Shared {
    fn routes(&self) -> Vec<Grant> {
        peers(&self.lifecycle.config_directory()).unwrap_or_default()
    }

    pub(super) fn mobile_entry(&self) -> bool {
        self.members.is_hub() || self.routes().iter().any(|g| g.hub == self.gateway_id)
    }

    pub(in crate::remote_gateway) fn mobile_link(&self, device: &str) -> Option<(String, String)> {
        let routes = self.routes();
        let state = self.state();
        let d = state.devices.select(device).ok()?;
        let host = d.host_id.as_ref()?;
        (d.id == device
            && d.has_key()
            && !d.is_expired(chrono::Utc::now())
            && matches!(d.kind, DeviceKind::Desktop | DeviceKind::Cli)
            && routes
                .iter()
                .any(|g| g.hub == self.gateway_id && &g.member == host && g.link == device))
        .then(|| (host.clone(), d.name.clone()))
    }

    pub(in crate::remote_gateway) fn phone_grants(
        &self,
        phone: &str,
    ) -> Vec<(Grant, &super::super::hub_link::Members)> {
        let mut allowed: Vec<_> = self
            .routes()
            .into_iter()
            .map(|g| (g, &self.phone_links))
            .collect();
        if self.members.is_hub() {
            allowed.extend(grants(self).into_iter().map(|g| (g, &self.members)))
        }
        let state = self.state();
        if !state.devices.select(phone).is_ok_and(|d| {
            d.id == phone
                && d.kind == DeviceKind::Phone
                && d.has_key()
                && !d.is_expired(chrono::Utc::now())
        }) {
            return vec![];
        }
        allowed.retain(|(g, path)| {
            g.phone == phone
                && g.hub == self.gateway_id
                && g.member != self.gateway_id
                && state.devices.select(&g.link).is_ok_and(|d| {
                    d.id == g.link
                        && (std::ptr::eq(*path, &self.members) || d.has_key())
                        && !d.is_expired(chrono::Utc::now())
                        && d.host_id.as_ref() == Some(&g.member)
                        && matches!(d.kind, DeviceKind::Desktop | DeviceKind::Cli)
                })
        });
        allowed
    }

    pub(in crate::remote_gateway) fn mobile_list(&self, phone: &str) -> String {
        let mut members = std::collections::BTreeMap::new();
        let known = if self.members.is_hub() {
            self.members.list()
        } else {
            Vec::new()
        };
        for (g, path) in self.phone_grants(phone) {
            let online = path.linked(&g.member, &g.link);
            let state = self.state();
            let Ok(device) = state.devices.select(&g.link) else {
                continue;
            };
            let seen = known
                .iter()
                .find(|m| m.host_id == g.member)
                .map(|m| m.last_seen_at.timestamp())
                .unwrap_or(0);
            if online || !members.contains_key(&g.member) {
                members.insert(
                    g.member.clone(),
                    json!({"id":g.member,"name":device.name,"online":online,"seen":seen}),
                );
            }
        }
        let members: Vec<_> = members.into_values().take(64).collect();
        json!({"type":"mobile_fleet","members": members}).to_string()
    }
}

#[derive(Clone)]
pub struct MobileRouter(pub(super) Arc<Shared>);

impl Gateway {
    pub fn mobile_router(&self) -> MobileRouter {
        MobileRouter(self.shared.clone())
    }
}

struct Registration(Arc<Shared>, DeviceContext);
impl Drop for Registration {
    fn drop(&mut self) {
        self.0.router.disconnected(&self.1);
    }
}

fn allowed(frame: &str) -> bool {
    use RemoteOperation::*;
    decode_request(frame).is_ok_and(|r| {
        matches!(
            r.operation,
            ListSessions
                | SubscribeSessions
                | SubscribeSavedSessions
                | ListProjects
                | ListDirectories { .. }
                | ListSavedSessions { .. }
                | CreateSession { .. }
                | ResumeSession { .. }
                | AttachSession { .. }
                | DetachSession
                | GetHistory { .. }
                | GetContent { .. }
                | GetRequestStatus { .. }
                | UploadImage { .. }
                | SubmitPrompt { .. }
                | Steer { .. }
                | Queue { .. }
                | CancelQuestion { .. }
                | ExecuteCommand { .. }
                | CancelTurn { .. }
                | AnswerQuestion { .. }
                | ResolveApproval { .. }
                | SetSessionSettings { .. }
                | GetChanges
                | PinThread { .. }
                | UnpinThread { .. }
                | SettleThread { .. }
                | UnsettleThread { .. }
        )
    })
}

impl MobileRouter {
    pub fn entries(&self) -> Vec<String> {
        let mut ids = self
            .0
            .routes()
            .into_iter()
            .filter(|g| g.member == self.0.gateway_id && g.hub != g.member)
            .map(|g| g.hub)
            .collect::<Vec<_>>();
        ids.sort();
        ids.dedup();
        ids.truncate(64);
        ids
    }

    fn permits(&self, grant: &Grant, peer: bool) -> bool {
        if peer {
            return self.0.routes().contains(grant);
        }

        HubConfig::load(&self.0.lifecycle.config_directory())
            .member
            .is_some_and(|m| m.machine == grant.hub && m.access != Scope::ReadOnly)
            && grants(&self.0).contains(grant)
    }

    pub async fn serve(
        self,
        hub: String,
        link: String,
        phone: String,
        stream_id: u64,
        peer: bool,
        mut rx: mpsc::Receiver<Value>,
        tx: mpsc::Sender<MemberFrame>,
    ) {
        let shared = &self.0;
        let grant = Grant {
            hub,
            link,
            phone,
            member: shared.gateway_id.clone(),
        };
        let denied = MemberFrame::AcpClosed {
            stream_id,
            reason: Some("mobile permission denied".into()),
        };
        if !self.permits(&grant, peer) {
            let _ = tx.send(denied).await;
            return;
        }
        let connection_id = {
            let mut state = shared.state();
            let id = state.next_connection;
            state.next_connection += 1;
            id
        };
        let device = DeviceContext {
            connection_id,
            device_id: format!("mobile:{}:{}", grant.hub, grant.phone),
            device_name: "Phone via hub".into(),
        };
        let control = Arc::new(ConnectionControl::new(shared.shutdown.child_token()));
        let (sink, mut queue) = FrameSink::new(shared.limits.outbound_queue, control.clone());
        shared.router.connected(&device, &sink);
        let registration = Registration(shared.clone(), device);
        if tx.send(MemberFrame::AcpOpened { stream_id }).await.is_err() {
            return;
        }
        let ready = json!({
            "type": "mobile_opened", "machine": shared.gateway_id, "instance": shared.instance_id
        });
        if tx
            .send(MemberFrame::AcpFrame {
                stream_id,
                payload: ready,
            })
            .await
            .is_err()
        {
            return;
        }
        let mut check = tokio::time::interval(std::time::Duration::from_secs(10));
        loop {
            tokio::select! {
                _ = control.cancel.cancelled() => break,
                _ = check.tick() => if !self.permits(&grant,peer) { break },
                incoming = rx.recv() => {
                    let Some(payload) = incoming else { break };
                    let frame = payload.to_string();
                    if !self.permits(&grant,peer) || !allowed(&frame) { break }
                    shared.router.frame(&registration.1, &frame, &sink);
                }
                next = queue.recv() => {
                    let Some(frame) = next else { break };
                    if frame.len() > MAX_FRAME_BYTES - 1024 { break }
                    let Ok(payload) = serde_json::from_str(&frame) else { break };
                    if tx.try_send(MemberFrame::AcpFrame { stream_id, payload }).is_err() { break }
                }
            }
        }
        let _ = tx
            .send(MemberFrame::AcpClosed {
                stream_id,
                reason: None,
            })
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn editing_phone_routes_preserves_legacy_grants_and_refuses_corrupt_input() {
        let config = tempfile::tempdir().unwrap();
        let dir = config.path();
        let legacy = dir.join("remote/mobile.json");
        let grant = Grant {
            hub: "a".repeat(32),
            member: "b".repeat(32),
            link: "c".repeat(16),
            phone: "d".repeat(16),
        };
        crate::daemon::private_files::publish_private_json(&legacy, &vec![grant.clone()]).unwrap();
        let before = std::fs::read(&legacy).unwrap();
        for _ in 0..2 {
            configure(dir, grant.clone(), false).unwrap();
            assert_eq!(peers(dir).unwrap().len(), 1);
            configure(dir, grant.clone(), true).unwrap();
            configure(dir, grant.clone(), true).unwrap();
            assert!(peers(dir).unwrap().is_empty());
        }
        let path = dir.join(PEERS);
        std::fs::write(&path, b"[").unwrap();
        assert!(configure(dir, grant, false).is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"[");
        assert_eq!(std::fs::read(legacy).unwrap(), before);
    }

    #[test]
    fn only_phone_thread_operations_cross_a_mobile_stream() {
        for (operation, accepted) in [
            ("list_sessions", true),
            ("list_projects", true),
            ("create_session", true),
            ("get_settings", false),
            ("acp_open", false),
            ("hub_join", false),
        ] {
            let frame =
                json!({"protocol_version":1,"request_id":"r","operation":{"type":operation}})
                    .to_string();
            assert_eq!(allowed(&frame), accepted, "{operation}");
        }
    }
}
