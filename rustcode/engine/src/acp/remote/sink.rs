//! Client sink tee that mirrors external-harness updates and bridges permission prompts.

use std::sync::Arc;

use agent_client_protocol::schema::v1::{
    RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse, SessionUpdate,
};

use crate::harness::session::{ClientSink, PermissionFuture};
use crate::remote::harness::{HarnessMirror, PendingKey};

use super::manager::RemoteManager;

struct PendingPermission {
    mirror: Arc<HarnessMirror>,
    key: PendingKey,
}

impl Drop for PendingPermission {
    fn drop(&mut self) {
        self.mirror.end_permission(&self.key);
    }
}

/// A thread's sink, with the mirror fed first: every update the harness sends
/// is what a device sees, and a permission request is offered to devices
/// while the app still gets it.
pub(super) struct TeeSink {
    pub(super) inner: Arc<dyn ClientSink>,
    pub(super) session_id: String,
    pub(super) remote: RemoteManager,
}

impl ClientSink for TeeSink {
    fn update(&self, update: SessionUpdate) {
        let follow_up = matches!(&update, SessionUpdate::AgentMessageChunk(chunk)
            if chunk.meta.as_ref().and_then(|meta| meta.get("rustcode"))
                .and_then(|meta| meta.get("followUpRevision")).is_some());
        if let Some(mirror) = self.remote.mirror(&self.session_id) {
            mirror.observe(&update);
        }
        self.inner.update(update);
        if follow_up {
            self.remote.start_stored_follow_up(&self.session_id);
        }
    }

    fn request_permission(&self, request: RequestPermissionRequest) -> PermissionFuture {
        bridge_permission(
            self.remote.mirror(&self.session_id),
            self.inner.clone(),
            request,
        )
    }

    fn turn_started(&self, history: usize, prompt: String) {
        self.inner.turn_started(history, prompt);
    }

    fn turn_ended(&self) {
        self.inner.turn_ended();
    }

    fn child_activity(&self, activity: crate::harness::child_activity::ChildActivity) {
        self.inner.child_activity(activity);
    }

    // The trait's default drops it: without this, a Claude Code thread's
    // `waiting` on a background command never reached any client (#3913).
    fn activity(&self, activity: crate::harness::background::Activity) {
        self.inner.activity(activity);
    }
}

/// Offer a harness's permission request to paired devices while the app is
/// still asked: whichever answers first ends it.
pub(super) fn bridge_permission(
    mirror: Option<Arc<HarnessMirror>>,
    inner: Arc<dyn ClientSink>,
    request: RequestPermissionRequest,
) -> PermissionFuture {
    let Some(mirror) = mirror else {
        return inner.request_permission(request);
    };
    // Registered before the future is polled: a device can see the request
    // even if whoever awaits this one is busy for a moment.
    let (key, mut from_device) = mirror.begin_permission(&request);
    // Only this request leaves the offer; another harness request
    // waiting beside it keeps its own card and its own answer.
    let pending = PendingPermission { mirror, key };
    Box::pin(async move {
        let _pending = pending;
        let mut from_app = inner.request_permission(request);
        tokio::select! {
            answer = &mut from_app => answer,
            // A device answered first. The app's card stays until the turn
            // ends, when the app drops its pending permissions.
            answer = &mut from_device => answer.unwrap_or_else(|_| {
                RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
            }),
        }
    })
}
