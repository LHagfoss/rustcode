//! Per-thread remote share state, publisher adapter, and gateway owner loop.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::sync::{Mutex, mpsc};
use tokio_util::sync::CancellationToken;

use crate::controller::AgentUiEvent;
use crate::remote::SessionCloseReason;
use crate::remote::owner::{GatewayLinkStatus, OwnerCommand, OwnerLink, OwnerMessage};
use crate::remote::{
    OwnerFollowUp, ProjectionLimits, ReceiptState, RemoteOperation, RemoteResponse,
    SessionRegistration,
};
use crate::remote_gateway::control::DeviceSummary;
use crate::remote_gateway::lifecycle::RemoteLifecycle;
use crate::remote_gateway::service;

use super::harness::{HarnessShare, harness_mutation};
use super::host::{PairingOffer, advertise_host_threads, device_json, offer_json};
use super::manager::RemoteManager;
use super::session::RemoteSession;

pub(super) struct Share {
    pub(super) target: ShareTarget,
    pub(super) registration: SessionRegistration,
    pub(super) state: Mutex<ShareState>,
    pub(super) events: mpsc::UnboundedSender<AgentUiEvent>,
    pub(super) stop: CancellationToken,
    pub(super) pairing_in_flight: AtomicBool,
}

pub(super) struct ShareState {
    pub(super) publisher: Publisher,
    pub(super) link: OwnerLink,
    pub(super) events: mpsc::UnboundedReceiver<AgentUiEvent>,
    pub(super) gateway: Option<GatewayLinkStatus>,
    pub(super) lifecycle: Option<RemoteLifecycle>,
    pub(super) pairing_due: bool,
    pub(super) offer: Option<PairingOffer>,
    pub(super) pairing_error: Option<String>,
    pub(super) closed: Option<String>,
}

/// What a share publishes. The built-in harness publishes events projected
/// from its state; a thread on an external harness publishes a snapshot
/// whenever its mirror changed.
pub(super) enum Publisher {
    Acp(Box<dyn crate::acp::builtin::BuiltinPublisher>),
    Harness {
        sequence: u64,
        /// Asked for by the gateway, or owed after a lagging link.
        snapshot_due: bool,
        lagging: bool,
    },
}

impl Publisher {
    fn observe(&mut self, event: &AgentUiEvent) {
        if let Publisher::Acp(publisher) = self {
            publisher.observe(event);
        }
    }

    fn request_snapshot(&mut self) {
        match self {
            Publisher::Acp(publisher) => publisher.request_snapshot(),
            Publisher::Harness { snapshot_due, .. } => *snapshot_due = true,
        }
    }

    fn mark_lagging(&mut self) {
        match self {
            Publisher::Acp(publisher) => publisher.mark_lagging(),
            Publisher::Harness { lagging, .. } => *lagging = true,
        }
    }

    async fn publish(&mut self, room_for_resync: bool) -> Option<crate::acp::builtin::Published> {
        match self {
            Publisher::Acp(publisher) => publisher.publish(room_for_resync).await,
            Publisher::Harness { .. } => Some(crate::acp::builtin::Published {
                messages: Vec::new(),
                queued_while_idle: false,
            }),
        }
    }

    fn sequence(&self) -> u64 {
        match self {
            Publisher::Acp(publisher) => publisher.sequence(),
            Publisher::Harness { sequence, .. } => *sequence,
        }
    }

    /// For a harness share: the snapshot owed this pass, with the reason a
    /// subscriber must discard what it holds (`None` for a plain update).
    /// `dirty` says the mirror changed since the last one.
    fn harness_snapshot(
        &mut self,
        dirty: bool,
        room_for_resync: bool,
    ) -> Option<Option<crate::remote::ResyncReason>> {
        let Publisher::Harness {
            sequence,
            snapshot_due,
            lagging,
        } = self
        else {
            return None;
        };
        if *lagging {
            if !room_for_resync {
                return None;
            }
            *lagging = false;
            *snapshot_due = false;
            *sequence += 1;
            return Some(Some(crate::remote::ResyncReason::Lagged));
        }
        if !*snapshot_due && !dirty {
            return None;
        }
        *snapshot_due = false;
        Some(None)
    }

    fn next_harness_event_sequence(&mut self) -> Option<u64> {
        let Publisher::Harness {
            sequence,
            snapshot_due,
            lagging,
        } = self
        else {
            return None;
        };
        if *lagging || *snapshot_due {
            return None;
        }
        *sequence += 1;
        Some(*sequence)
    }
}

/// One shared thread: on the built-in harness, or on an external one.
pub(super) enum ShareTarget {
    Acp(Arc<RemoteSession>),
    Harness(Arc<HarnessShare>),
}

impl ShareTarget {
    /// Which harness the shared thread runs on: `rustcode` for the built-in
    /// one, the harness id otherwise.
    fn kind(&self) -> &str {
        match self {
            ShareTarget::Acp(_) => crate::harness::BUILTIN_ID,
            ShareTarget::Harness(share) => share.mirror.harness_id(),
        }
    }

    pub(super) fn session_id(&self) -> &str {
        match self {
            ShareTarget::Acp(session) => &session.session_id,
            ShareTarget::Harness(share) => &share.session_id,
        }
    }

    pub(super) fn stop_sharing(&self) {
        match self {
            ShareTarget::Acp(session) => session.sharing.store(false, Ordering::Release),
            ShareTarget::Harness(share) => share.mirror.close(),
        }
    }
}

pub(super) async fn share_loop(manager: RemoteManager, share: Arc<Share>) {
    let mut interval = tokio::time::interval(Duration::from_millis(100));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = share.stop.cancelled() => break,
            _ = interval.tick() => {}
        }
        if !share.tick(&manager).await {
            break;
        }
    }
    // A share the gateway closed (the host already shares as many threads as
    // it takes, or another owner holds this one) is refused, not broken: the
    // reason is kept so the thread's status can say it.
    if !share.stop.is_cancelled()
        && let Some(reason) = share.state.lock().await.closed.clone()
    {
        manager.refuse(share.target.session_id(), reason);
    }
    manager.forget(&share);
}

impl Share {
    pub(super) fn directory(&self) -> Option<PathBuf> {
        self.state.try_lock().ok().and_then(|state| {
            state
                .lifecycle
                .as_ref()
                .map(RemoteLifecycle::config_directory)
        })
    }

    pub(super) async fn request_pair(&self) {
        let mut state = self.state.lock().await;
        state.pairing_due = true;
        state.pairing_error = None;
        state.offer = None;
    }

    pub(super) async fn pair_if_due(&self) {
        if self.pairing_in_flight.swap(true, Ordering::AcqRel) {
            return;
        }
        let lifecycle = {
            let mut state = self.state.lock().await;
            let connected = state
                .gateway
                .as_ref()
                .is_some_and(|gateway| gateway.connected);
            if !state.pairing_due || !connected {
                drop(state);
                self.pairing_in_flight.store(false, Ordering::Release);
                return;
            }
            // Clear the request before waiting so a `request_pair` that
            // arrives while the gateway is answering is not lost: it sets
            // this back to true and the loop issues another offer.
            state.pairing_due = false;
            state.offer = None;
            state.pairing_error = None;
            state.lifecycle.clone()
        };
        let Some(lifecycle) = lifecycle else {
            let mut state = self.state.lock().await;
            state.pairing_error = Some("remote access is unavailable on this host".to_owned());
            self.pairing_in_flight.store(false, Ordering::Release);
            return;
        };
        let result = tokio::time::timeout(Duration::from_secs(15), lifecycle.pair()).await;
        let mut state = self.state.lock().await;
        match result {
            Ok(Ok(offer)) => {
                state.offer = Some(PairingOffer::new(offer));
                state.pairing_error = None;
            }
            Ok(Err(error)) => {
                state.pairing_error = Some(error.to_string());
            }
            Err(_) => {
                state.pairing_error = Some("the remote gateway did not answer in time".to_owned());
            }
        }
        self.pairing_in_flight.store(false, Ordering::Release);
    }

    pub(super) async fn status_value(&self) -> Value {
        let state = self.state.lock().await;
        let now = Instant::now();
        let offer = state
            .offer
            .as_ref()
            .filter(|offer| offer.expires_at > now)
            .map(|offer| offer_json(offer, now));
        let expired = state
            .offer
            .as_ref()
            .is_some_and(|offer| offer.expires_at <= now);
        let gateway = state.gateway.as_ref().map(|gateway| {
            json!({
                "connected": gateway.connected,
                "advertisedAddress": gateway.advertised_address,
                "loopbackOnly": gateway.loopback_only,
                "attachedDevices": gateway.attached_devices,
                "connectedDevices": gateway.connected_devices,
            })
        });
        let directory = state
            .lifecycle
            .as_ref()
            .map(RemoteLifecycle::config_directory)
            .or_else(crate::config::get_config_dir);
        let devices = state
            .lifecycle
            .as_ref()
            .and_then(|lifecycle| lifecycle.devices().ok())
            .unwrap_or_default();
        let enabled = directory.as_deref().is_some_and(service::enabled);
        let pairing_pending = state.pairing_due
            || (self.pairing_in_flight.load(Ordering::Acquire) && state.offer.is_none());
        json!({
            "available": true,
            "enabled": enabled,
            "shared": true,
            "target": self.target.kind(),
            "sessionId": self.target.session_id(),
            "registrationEpoch": self.registration.registration_epoch,
            "gateway": gateway,
            "offer": offer,
            "pairingPending": pairing_pending,
            "pairingExpired": expired,
            "pairingError": state.pairing_error,
            "error": state.closed,
            "pairedDevices": devices.len(),
            "devices": devices
                .iter()
                .map(|device| device_json(&DeviceSummary::from(device), None))
                .collect::<Vec<_>>(),
        })
    }

    pub(super) async fn close(&self, reason: SessionCloseReason) {
        self.target.stop_sharing();
        self.stop.cancel();
        let state = self.state.lock().await;
        let _ = state
            .link
            .outbound
            .try_send(OwnerMessage::Unregister { reason });
    }

    /// One pass of the owner loop: apply device commands, publish state, and
    /// start a turn when a device queued a prompt.
    async fn tick(&self, manager: &RemoteManager) -> bool {
        if let Some(share) = self.harness() {
            let share = Arc::clone(share);
            return self.tick_harness(&share, manager).await;
        }
        let Some(session) = self.acp().cloned() else {
            return false;
        };
        let mut should_pair = false;
        let mut start_runner = false;
        let alive = {
            let mut state = self.state.lock().await;
            if let Some(reason) = state.closed.take() {
                state.closed = Some(reason);
                return false;
            }

            while let Ok(event) = state.events.try_recv() {
                state.publisher.observe(&event);
            }

            for _ in 0..8 {
                let command = match state.link.commands.try_recv() {
                    Ok(command) => command,
                    Err(tokio::sync::mpsc::error::TryRecvError::Empty) => break,
                    Err(tokio::sync::mpsc::error::TryRecvError::Disconnected) => {
                        state.closed = Some("the remote gateway closed the link".to_owned());
                        return false;
                    }
                };
                match command {
                    OwnerCommand::Request { request, reply } => {
                        // A thread the device asked for is started by the
                        // client, not by this share: it answers on its own
                        // once the thread exists.
                        if matches!(request.operation, RemoteOperation::CreateSession { .. }) {
                            let manager = manager.clone();
                            tokio::spawn(async move { manager.host_thread(request, reply).await });
                            continue;
                        }
                        let request_id = request.request_id.clone();
                        let mut cancel_token = session
                            .turns
                            .active_token()
                            .unwrap_or_else(CancellationToken::new);
                        if request.operation.is_mutation() {
                            match session
                                .agent
                                .remote_mutation(&mut cancel_token, &self.registration, &request)
                                .await
                            {
                                Ok(mutation) => {
                                    let follow_up = mutation.follow_up;
                                    reply.send(
                                        RemoteResponse::new(request_id, mutation.result)
                                            .with_receipt(ReceiptState::Applied),
                                    );
                                    if follow_up == OwnerFollowUp::StartTurn {
                                        start_runner = true;
                                    }
                                }
                                Err(error) => {
                                    reply.send(
                                        RemoteResponse::error(request_id, error)
                                            .with_receipt(ReceiptState::Rejected),
                                    );
                                }
                            }
                        } else if matches!(
                            request.operation,
                            crate::remote::protocol::RemoteOperation::GetChanges
                        ) {
                            // Git may take a moment: read it off the owner's
                            // loop, with no lock held.
                            let workspace = session
                                .agent
                                .remote_changes_workspace(&self.registration, &request)
                                .await;
                            match workspace {
                                Ok(root) => {
                                    tokio::spawn(async move {
                                        let changes = crate::remote::changes::read(
                                            &root,
                                            chrono::Utc::now().to_rfc3339(),
                                        )
                                        .await;
                                        reply.send(RemoteResponse::new(
                                            request_id,
                                            crate::remote::protocol::RemoteResult::Changes(changes),
                                        ));
                                    });
                                }
                                Err(error) => reply.send(RemoteResponse::error(request_id, error)),
                            }
                        } else {
                            let result = session
                                .agent
                                .remote_read(&self.registration, &request)
                                .await;
                            match result {
                                Ok(result) => reply.send(RemoteResponse::new(request_id, result)),
                                Err(error) => reply.send(RemoteResponse::error(request_id, error)),
                            }
                        }
                    }
                    OwnerCommand::SnapshotRequested => state.publisher.request_snapshot(),
                    OwnerCommand::Status(status) => {
                        should_pair |= status.connected && state.pairing_due;
                        state.gateway = Some(status);
                    }
                    OwnerCommand::Closed { reason } => {
                        state.closed = Some(reason);
                        return false;
                    }
                }
            }

            let room_for_resync = state.link.outbound.capacity() > 1;
            let Some(published) = state.publisher.publish(room_for_resync).await else {
                return false;
            };
            let mut messages = published.messages;
            if manager.can_host_threads() {
                for message in &mut messages {
                    if let OwnerMessage::Snapshot { snapshot, .. } = message {
                        advertise_host_threads(snapshot);
                    }
                }
            }
            start_runner |= !session.runner.load(Ordering::Acquire) && published.queued_while_idle;

            for message in messages {
                match state.link.outbound.try_send(message) {
                    Ok(()) => {}
                    Err(tokio::sync::mpsc::error::TrySendError::Full(_)) => {
                        state.publisher.mark_lagging();
                        break;
                    }
                    Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => {
                        state.closed = Some("the remote gateway closed the link".to_owned());
                        return false;
                    }
                }
            }
            should_pair |= state.pairing_due
                && state
                    .gateway
                    .as_ref()
                    .is_some_and(|gateway| gateway.connected);
            true
        };

        if !alive {
            return false;
        }
        if should_pair {
            self.pair_if_due().await;
        }
        if start_runner {
            session.ensure_runner();
        }
        true
    }

    pub(super) fn acp(&self) -> Option<&Arc<RemoteSession>> {
        match &self.target {
            ShareTarget::Acp(session) => Some(session),
            ShareTarget::Harness(_) => None,
        }
    }

    pub(super) fn harness(&self) -> Option<&Arc<HarnessShare>> {
        match &self.target {
            ShareTarget::Harness(share) => Some(share),
            ShareTarget::Acp(_) => None,
        }
    }

    /// One pass for a thread on an external harness: apply device commands,
    /// keep the mirror's turn in step with the harness, publish a snapshot
    /// when it changed, and start a queued prompt the harness is free for.
    async fn tick_harness(&self, share: &Arc<HarnessShare>, manager: &RemoteManager) -> bool {
        // The app closed the thread: its share ends, even if the close raced
        // the pass that started it.
        if share.external.is_closed() {
            return false;
        }
        let mut should_pair = false;
        let mut requests = Vec::new();
        {
            let mut state = self.state.lock().await;
            if let Some(reason) = state.closed.take() {
                state.closed = Some(reason);
                return false;
            }
            for _ in 0..8 {
                let command = match state.link.commands.try_recv() {
                    Ok(command) => command,
                    Err(tokio::sync::mpsc::error::TryRecvError::Empty) => break,
                    Err(tokio::sync::mpsc::error::TryRecvError::Disconnected) => {
                        state.closed = Some("the remote gateway closed the link".to_owned());
                        return false;
                    }
                };
                match command {
                    OwnerCommand::Request { request, reply } => {
                        if matches!(request.operation, RemoteOperation::CreateSession { .. }) {
                            let manager = manager.clone();
                            tokio::spawn(async move { manager.host_thread(request, reply).await });
                            continue;
                        }
                        requests.push((request, reply))
                    }
                    OwnerCommand::SnapshotRequested => state.publisher.request_snapshot(),
                    OwnerCommand::Status(status) => {
                        should_pair |= status.connected && state.pairing_due;
                        state.gateway = Some(status);
                    }
                    OwnerCommand::Closed { reason } => {
                        state.closed = Some(reason);
                        return false;
                    }
                }
            }
        }

        // Requests are applied without the share's lock: a steer and a queued
        // prompt reach the harness without stalling a status read or pairing.
        for (request, reply) in requests {
            let request_id = request.request_id.clone();
            // A steer is handed to the harness like a prompt: the answer may
            // take a moment, and this loop publishes the thread's turn.
            if matches!(request.operation, RemoteOperation::Steer { .. }) {
                let share = Arc::clone(share);
                let registration = self.registration.clone();
                tokio::spawn(async move {
                    let response = match harness_mutation(&share, &registration, &request).await {
                        Ok(result) => RemoteResponse::new(request.request_id.clone(), result)
                            .with_receipt(ReceiptState::Applied),
                        Err(error) => RemoteResponse::error(request.request_id.clone(), error)
                            .with_receipt(ReceiptState::Rejected),
                    };
                    reply.send(response);
                });
                continue;
            }
            if request.operation.is_mutation() {
                match harness_mutation(share, &self.registration, &request).await {
                    Ok(result) => {
                        reply.send(
                            RemoteResponse::new(request_id, result)
                                .with_receipt(ReceiptState::Applied),
                        );
                    }
                    Err(error) => {
                        reply.send(
                            RemoteResponse::error(request_id, error)
                                .with_receipt(ReceiptState::Rejected),
                        );
                    }
                }
            } else if matches!(
                request.operation,
                crate::remote::protocol::RemoteOperation::GetChanges
            ) {
                match share.mirror.check(&self.registration, &request) {
                    Ok(()) => {
                        let root = share.external.cwd.clone();
                        tokio::spawn(async move {
                            let changes = crate::remote::changes::read(
                                &root,
                                chrono::Utc::now().to_rfc3339(),
                            )
                            .await;
                            reply.send(RemoteResponse::new(
                                request_id,
                                crate::remote::protocol::RemoteResult::Changes(changes),
                            ));
                        });
                    }
                    Err(error) => reply.send(RemoteResponse::error(request_id, error)),
                }
            } else {
                match share
                    .mirror
                    .read(&self.registration, &request, &ProjectionLimits::default())
                {
                    Ok(result) => reply.send(RemoteResponse::new(request_id, result)),
                    Err(error) => reply.send(RemoteResponse::error(request_id, error)),
                }
            }
        }

        let start_next = {
            let mut state = self.state.lock().await;
            if let Some(reason) = state.closed.take() {
                state.closed = Some(reason);
                return false;
            }
            // A turn the app or a device started is picked up here, and one
            // that ended is closed, so the transcript keeps both prompts and
            // the reply the device saw streaming.
            share
                .mirror
                .sync_turn(crate::threads::status::is_active(&share.session_id));
            let room_for_resync = state.link.outbound.capacity() > 1;
            let limits = ProjectionLimits::default();
            let publish = share.mirror.take_publish(&limits);
            match publish {
                crate::remote::harness::delta::HarnessPublish::TextDelta(text) => {
                    if let Some(sequence) = state.publisher.next_harness_event_sequence() {
                        let frame = crate::remote::RemoteEventFrame {
                            protocol_version: crate::remote::REMOTE_PROTOCOL_VERSION,
                            session_id: self.registration.session_id.clone(),
                            registration_epoch: self.registration.registration_epoch,
                            sequence,
                            generation: 0,
                            event: crate::remote::RemoteEvent::TextDelta {
                                text,
                                timing: None,
                                thought_time_ms: None,
                                thought_tokens: None,
                                thought_tokens_estimated: None,
                            },
                        };
                        match state.link.outbound.try_send(OwnerMessage::Event(frame)) {
                            Ok(()) => {}
                            Err(tokio::sync::mpsc::error::TrySendError::Full(_)) => {
                                state.publisher.mark_lagging();
                            }
                            Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => {
                                state.closed =
                                    Some("the remote gateway closed the link".to_owned());
                                return false;
                            }
                        }
                    } else if let Some(resync) =
                        state.publisher.harness_snapshot(true, room_for_resync)
                    {
                        let sequence = state.publisher.sequence();
                        let mut snapshot =
                            share.mirror.snapshot(&self.registration, sequence, &limits);
                        if manager.can_host_threads() {
                            advertise_host_threads(&mut snapshot);
                        }
                        let message = OwnerMessage::Snapshot {
                            snapshot: Box::new(snapshot),
                            resync,
                        };
                        match state.link.outbound.try_send(message) {
                            Ok(()) => {}
                            Err(tokio::sync::mpsc::error::TrySendError::Full(_)) => {
                                state.publisher.mark_lagging();
                            }
                            Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => {
                                state.closed =
                                    Some("the remote gateway closed the link".to_owned());
                                return false;
                            }
                        }
                    } else {
                        share.mirror.restore_live_cursor(0);
                    }
                }
                other => {
                    let dirty = matches!(
                        other,
                        crate::remote::harness::delta::HarnessPublish::Snapshot
                    );
                    if let Some(resync) = state.publisher.harness_snapshot(dirty, room_for_resync) {
                        let sequence = state.publisher.sequence();
                        let mut snapshot =
                            share.mirror.snapshot(&self.registration, sequence, &limits);
                        if manager.can_host_threads() {
                            advertise_host_threads(&mut snapshot);
                        }
                        let message = OwnerMessage::Snapshot {
                            snapshot: Box::new(snapshot),
                            resync,
                        };
                        match state.link.outbound.try_send(message) {
                            Ok(()) => {}
                            Err(tokio::sync::mpsc::error::TrySendError::Full(_)) => {
                                state.publisher.mark_lagging();
                            }
                            Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => {
                                state.closed =
                                    Some("the remote gateway closed the link".to_owned());
                                return false;
                            }
                        }
                    }
                }
            }
            should_pair |= state.pairing_due
                && state
                    .gateway
                    .as_ref()
                    .is_some_and(|gateway| gateway.connected);
            share.mirror.wants_prompt()
        };

        if should_pair {
            self.pair_if_due().await;
        }
        if start_next {
            share.start_queued();
        }
        true
    }
}
