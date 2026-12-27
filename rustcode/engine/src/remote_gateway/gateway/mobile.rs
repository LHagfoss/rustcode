use super::{
    ConnectionControl, DeviceContext, DeviceKind, FrameSink, Gateway, MAX_FRAME_BYTES, Shared,
};
use crate::daemon::private_files::{owner_only, read_private_json};
use crate::remote::protocol::{RemoteOperation, decode_request};
use crate::remote_gateway::hub_link::{HubConfig, MemberFrame, Scope};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::mpsc;

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(in crate::remote_gateway) struct Grant {
    pub(in crate::remote_gateway) hub: String,
    pub(in crate::remote_gateway) member: String,
    pub(in crate::remote_gateway) phone: String,
    pub(in crate::remote_gateway) link: String,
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

impl Shared {
    pub(in crate::remote_gateway) fn phone_grants(&self, phone: &str) -> Vec<Grant> {
        if !self.members.is_hub() {
            return vec![];
        }
        let mut allowed = grants(self);
        let state = self.state();
        if !state.devices.select(phone).is_ok_and(|d| {
            d.id == phone
                && d.kind == DeviceKind::Phone
                && d.has_key()
                && !d.is_expired(chrono::Utc::now())
        }) {
            return vec![];
        }
        allowed.retain(|g| {
            g.phone == phone
                && g.hub == self.gateway_id
                && state.devices.select(&g.link).is_ok_and(|d| {
                    d.id == g.link
                        && !d.is_expired(chrono::Utc::now())
                        && d.host_id.as_ref() == Some(&g.member)
                        && matches!(d.kind, DeviceKind::Desktop | DeviceKind::Cli)
                })
        });
        allowed
    }

    pub(in crate::remote_gateway) fn mobile_list(&self, phone: &str) -> String {
        let grants = self.phone_grants(phone);
        let members: Vec<_> = self.members.list().into_iter()
            .filter(|m| grants.iter().any(|g| g.member == m.host_id))
            .map(|m| json!({
                "id": m.host_id, "name": m.name, "online": m.online, "seen": m.last_seen_at.timestamp()
            })).collect();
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
    fn permits(&self, grant: &Grant) -> bool {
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
        if !self.permits(&grant) {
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
                _ = check.tick() => if !self.permits(&grant) { break },
                incoming = rx.recv() => {
                    let Some(payload) = incoming else { break };
                    let frame = payload.to_string();
                    if !self.permits(&grant) || !allowed(&frame) { break }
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
