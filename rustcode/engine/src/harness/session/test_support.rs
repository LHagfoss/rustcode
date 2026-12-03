//! In-process test fixtures for driving external harness sessions.

use super::{ClientSink, ExternalSession, PermissionFuture};
use crate::harness::rpc::{Incoming, RpcPeer};
use crate::harness::store::HarnessRecord;
use crate::harness::{HarnessKind, ResolvedHarness};
use agent_client_protocol::schema::v1::{
    RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse, SessionUpdate,
};
use std::sync::Arc;
use tokio::sync::mpsc;

/// Two connected peers: ours, and the fake harness's.
pub(crate) fn pipe() -> (
    (Arc<RpcPeer>, mpsc::UnboundedReceiver<Incoming>),
    (Arc<RpcPeer>, mpsc::UnboundedReceiver<Incoming>),
) {
    let (ours, theirs) = tokio::io::duplex(1 << 16);
    let (our_read, our_write) = tokio::io::split(ours);
    let (their_read, their_write) = tokio::io::split(theirs);
    (
        RpcPeer::start(our_read, our_write, None),
        RpcPeer::start(their_read, their_write, None),
    )
}

pub(crate) fn harness(id: &str, kind: HarnessKind) -> ResolvedHarness {
    ResolvedHarness {
        id: id.to_owned(),
        name: id.to_owned(),
        kind,
        command: vec![id.to_owned()],
        env: Vec::new(),
        enabled: true,
        known: None,
    }
}

pub(crate) struct Thread {
    pub session: Arc<ExternalSession>,
    pub updates: mpsc::UnboundedReceiver<SessionUpdate>,
    pub permissions: mpsc::UnboundedReceiver<RequestPermissionRequest>,
}

/// A thread on `harness` with no store, its permission requests answered
/// with `choice`.
pub(crate) fn thread(harness: &ResolvedHarness, choice: Option<&str>) -> Thread {
    with_record(
        harness,
        HarnessRecord::new(&harness.id, std::env::temp_dir()),
        choice,
    )
}

/// A thread on `harness` with its own record (an account, a model) and no store.
pub(crate) fn with_record(
    harness: &ResolvedHarness,
    record: HarnessRecord,
    choice: Option<&str>,
) -> Thread {
    with_record_named(harness, "test-thread", record, choice)
}

/// The same, under a session id of its own: a test that reads the thread's
/// status must not see a test running beside it on the shared id.
pub(crate) fn with_record_named(
    harness: &ResolvedHarness,
    session_id: &str,
    record: HarnessRecord,
    choice: Option<&str>,
) -> Thread {
    let (updates_tx, updates) = mpsc::unbounded_channel();
    let (permissions_tx, permissions) = mpsc::unbounded_channel();
    let sink = Arc::new(ChannelSink {
        updates: updates_tx,
        permissions: permissions_tx,
        choice: choice.map(str::to_owned),
    });
    let session = ExternalSession::new(
        session_id.to_owned(),
        harness.clone(),
        record,
        Vec::new(),
        sink,
        false,
    );
    Thread {
        session,
        updates,
        permissions,
    }
}

/// A thread whose client is `wrap`ped around a sink that never answers a
/// permission request by itself: only whoever the wrapper adds can. Used
/// where a test answers from somewhere other than the client, as a paired
/// device does.
pub(crate) fn thread_with_pending_client(
    harness: &ResolvedHarness,
    session_id: &str,
    wrap: impl FnOnce(Arc<dyn ClientSink>) -> Arc<dyn ClientSink>,
) -> Thread {
    let (updates_tx, updates) = mpsc::unbounded_channel();
    let (permissions_tx, permissions) = mpsc::unbounded_channel();
    let recording: Arc<dyn ClientSink> = Arc::new(PendingSink {
        updates: updates_tx,
        permissions: permissions_tx,
    });
    let sink = wrap(recording);
    let record = HarnessRecord::new(&harness.id, std::env::temp_dir());
    let session = ExternalSession::new(
        session_id.to_owned(),
        harness.clone(),
        record,
        Vec::new(),
        sink,
        false,
    );
    Thread {
        session,
        updates,
        permissions,
    }
}

/// A sink that records what it is sent and never answers a permission
/// request on its own.
pub(crate) struct PendingSink {
    pub updates: mpsc::UnboundedSender<SessionUpdate>,
    pub permissions: mpsc::UnboundedSender<RequestPermissionRequest>,
}

impl ClientSink for PendingSink {
    fn update(&self, update: SessionUpdate) {
        let _ = self.updates.send(update);
    }

    fn request_permission(&self, request: RequestPermissionRequest) -> PermissionFuture {
        let _ = self.permissions.send(request);
        Box::pin(std::future::pending())
    }
}

/// The `sessionUpdate` kinds received so far, with each update's JSON.
pub(crate) fn drain(
    updates: &mut mpsc::UnboundedReceiver<SessionUpdate>,
) -> Vec<serde_json::Value> {
    let mut seen = Vec::new();
    while let Ok(update) = updates.try_recv() {
        seen.push(serde_json::to_value(update).unwrap());
    }
    seen
}

pub(crate) fn kinds(updates: &[serde_json::Value]) -> Vec<String> {
    updates
        .iter()
        .map(|update| {
            update["sessionUpdate"]
                .as_str()
                .unwrap_or_default()
                .to_owned()
        })
        .collect()
}

/// A sink that records updates and answers every permission request
/// with the option `choice` names.
pub(crate) struct ChannelSink {
    pub updates: mpsc::UnboundedSender<SessionUpdate>,
    pub permissions: mpsc::UnboundedSender<RequestPermissionRequest>,
    pub choice: Option<String>,
}

impl ClientSink for ChannelSink {
    fn update(&self, update: SessionUpdate) {
        let _ = self.updates.send(update);
    }

    fn request_permission(&self, request: RequestPermissionRequest) -> PermissionFuture {
        let _ = self.permissions.send(request);
        let choice = self.choice.clone();
        Box::pin(async move {
            RequestPermissionResponse::new(match choice {
                Some(choice) => RequestPermissionOutcome::Selected(
                    agent_client_protocol::schema::v1::SelectedPermissionOutcome::new(choice),
                ),
                None => RequestPermissionOutcome::Cancelled,
            })
        })
    }
}
