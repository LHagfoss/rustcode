//! One registration with the gateway: applies what devices send and publishes
//! what the session does.

use rustcode::app::AppState;
use rustcode::controller::spawn_observed_orchestrator;
use rustcode::network::{AgentUiEvent, AgentUiEventSender};
use rustcode::remote::owner::{
    GatewayLinkStatus, OwnerCommand, OwnerConnector, OwnerLink, OwnerMessage, OwnerReply,
    next_registration_epoch,
};
use rustcode::remote::{
    OwnerFollowUp, ProjectionLimits, ReceiptState, RemoteError, RemoteErrorCode, RemoteRequest,
    RemoteResponse, SessionCloseReason, SessionPublisher, SessionRegistration,
    apply_session_mutation, read_session,
};
use std::sync::Arc;
use tokio::sync::Mutex;
use tokio::sync::mpsc::error::{TryRecvError, TrySendError};
use tokio_util::sync::CancellationToken;

/// Remote commands applied in one pass, so a burst from a device cannot hold
/// back publication.
const COMMANDS_PER_TICK: usize = 8;

struct Share {
    publisher: SessionPublisher,
    link: OwnerLink,
    /// What the gateway last reported; `None` until it accepts the
    /// registration.
    gateway: Option<GatewayLinkStatus>,
}

/// What the loop lends the bridge for one pass.
pub(super) struct Pump<'a> {
    pub(super) app_state: &'a Arc<Mutex<AppState>>,
    pub(super) client: &'a reqwest::Client,
    pub(super) cancel_token: &'a mut CancellationToken,
    pub(super) agent_ui_event_sender: &'a AgentUiEventSender,
}

pub(super) struct Bridge {
    connector: Box<dyn OwnerConnector>,
    share: Option<Share>,
    /// A turn's start was applied and its end not yet. Tracked while nothing
    /// is shared too, so a registration made mid-turn publishes that end.
    turn_stream_open: bool,
    /// Why sharing last ended or could not start, until someone asks.
    stopped: Option<String>,
}

impl Bridge {
    pub(super) fn new(connector: Box<dyn OwnerConnector>) -> Self {
        Self {
            connector,
            share: None,
            turn_stream_open: false,
            stopped: None,
        }
    }

    /// Whether this session is registered or registering with a gateway.
    pub(super) fn is_shared(&self) -> bool {
        self.share.is_some()
    }

    /// The address of the gateway that accepted the registration, while it
    /// is reachable.
    pub(super) fn gateway_address(&self) -> Option<&str> {
        let gateway = self.share.as_ref()?.gateway.as_ref()?;
        gateway
            .connected
            .then_some(gateway.advertised_address.as_str())
    }

    /// Whether a device is attached to this session, as the gateway last
    /// said. False while the gateway cannot be reached.
    pub(super) fn has_attached_device(&self) -> bool {
        self.share
            .as_ref()
            .and_then(|share| share.gateway.as_ref())
            .is_some_and(|gateway| gateway.connected && !gateway.attached_devices.is_empty())
    }

    /// Why sharing is off, once per time it stopped.
    pub(super) fn take_stopped(&mut self) -> Option<String> {
        self.stopped.take()
    }

    #[cfg(test)]
    pub(super) fn registration(&self) -> Option<&SessionRegistration> {
        self.share
            .as_ref()
            .map(|share| share.publisher.registration())
    }

    /// Note an agent event the loop has applied this pass.
    pub(super) fn observe(&mut self, event: &AgentUiEvent) {
        match event {
            AgentUiEvent::PromptStarted { .. } => self.turn_stream_open = true,
            AgentUiEvent::TurnFinished { .. } | AgentUiEvent::Cancelled { .. } => {
                self.turn_stream_open = false;
            }
            _ => {}
        }
        if let Some(share) = self.share.as_mut() {
            share.publisher.observe(event);
        }
    }

    /// Register the session with the gateway. Repeating it changes nothing.
    pub(super) async fn register(&mut self, app_state: &Arc<Mutex<AppState>>) {
        if self.share.is_some() {
            return;
        }
        let registration = SessionRegistration {
            session_id: app_state.lock().await.active_session_id.clone(),
            registration_epoch: next_registration_epoch(),
        };
        let link = match self.connector.connect(&registration) {
            Ok(link) => link,
            Err(error) => {
                self.stopped = Some(format!("remote sharing could not start: {error}"));
                return;
            }
        };
        let (publisher, register) = {
            let state = app_state.lock().await;
            SessionPublisher::register(&state, registration, self.turn_stream_open)
        };
        if link.outbound.try_send(register).is_err() {
            self.stopped =
                Some("remote sharing could not start: the gateway link closed".to_owned());
            return;
        }
        self.share = Some(Share {
            publisher,
            link,
            gateway: None,
        });
    }

    /// End the registration, if there is one: reject what is still queued on
    /// it, tell the gateway why, and drop the link. Dropping the link is what
    /// ends the registration; the reason is a courtesy that a full queue may
    /// lose.
    pub(super) fn close(&mut self, reason: SessionCloseReason) {
        let Some(mut share) = self.share.take() else {
            return;
        };
        while let Ok(command) = share.link.commands.try_recv() {
            if let OwnerCommand::Request { request, reply } = command {
                reject_stale(request, reply);
            }
        }
        let _ = share
            .link
            .outbound
            .try_send(OwnerMessage::Unregister { reason });
    }

    /// One pass: apply waiting remote commands, then publish what changed. A
    /// lagging link resyncs once half of its queue has drained, so a slow
    /// gateway is not handed a snapshot for every freed slot.
    pub(super) async fn pump(&mut self, pump: Pump<'_>) {
        let Pump {
            app_state,
            client,
            cancel_token,
            agent_ui_event_sender,
        } = pump;
        let Some(share) = self.share.as_mut() else {
            return;
        };

        let mut closed = None;
        for _ in 0..COMMANDS_PER_TICK {
            match share.link.commands.try_recv() {
                Ok(OwnerCommand::Request { request, reply }) => {
                    let registration = share.publisher.registration();
                    let response = if request.operation.is_mutation() {
                        apply_mutation(
                            registration,
                            &request,
                            app_state,
                            client,
                            cancel_token,
                            agent_ui_event_sender,
                        )
                        .await
                    } else {
                        let state = app_state.lock().await;
                        let limits = ProjectionLimits::default();
                        match read_session(&state, registration, &request, &limits) {
                            Ok(result) => RemoteResponse::new(request.request_id, result),
                            Err(error) => RemoteResponse::error(request.request_id, error),
                        }
                    };
                    reply.send(response);
                }
                Ok(OwnerCommand::SnapshotRequested) => share.publisher.request_snapshot(),
                Ok(OwnerCommand::Status(status)) => share.gateway = Some(status),
                Ok(OwnerCommand::Closed { reason }) => {
                    closed = Some((
                        SessionCloseReason::OwnerExited,
                        format!("remote sharing stopped: {reason}"),
                    ));
                    break;
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    closed = Some((SessionCloseReason::OwnerExited, LINK_CLOSED.to_owned()));
                    break;
                }
            }
        }

        if closed.is_none() {
            let room_for_resync =
                share.link.outbound.capacity() * 2 >= share.link.outbound.max_capacity();
            let messages = {
                let state = app_state.lock().await;
                share
                    .publisher
                    .owns(&state)
                    .then(|| share.publisher.publish(&state, room_for_resync))
            };
            match messages {
                None => {
                    closed = Some((
                        SessionCloseReason::SessionChanged,
                        "remote sharing stopped: the thread changed".to_owned(),
                    ));
                }
                Some(messages) => {
                    for message in messages {
                        match share.link.outbound.try_send(message) {
                            Ok(()) => {}
                            Err(TrySendError::Full(_)) => {
                                share.publisher.mark_lagging();
                                break;
                            }
                            Err(TrySendError::Closed(_)) => {
                                closed =
                                    Some((SessionCloseReason::OwnerExited, LINK_CLOSED.to_owned()));
                                break;
                            }
                        }
                    }
                }
            }
        }

        if let Some((reason, notice)) = closed {
            self.close(reason);
            self.stopped = Some(notice);
        }
    }
}

const LINK_CLOSED: &str = "remote sharing stopped: the gateway link closed";

/// Apply one remote mutation on the loop's task, with the loop's own cancel
/// token. The queue lease keeps a started turn the only worker.
async fn apply_mutation(
    registration: &SessionRegistration,
    request: &RemoteRequest,
    app_state: &Arc<Mutex<AppState>>,
    client: &reqwest::Client,
    cancel_token: &mut CancellationToken,
    agent_ui_event_sender: &AgentUiEventSender,
) -> RemoteResponse {
    match apply_session_mutation(app_state, cancel_token, registration, request).await {
        Ok(mutation) => {
            match mutation.follow_up {
                OwnerFollowUp::None => {}
                OwnerFollowUp::StartTurn => {
                    spawn_observed_orchestrator(
                        client.clone(),
                        Arc::clone(app_state),
                        cancel_token.clone(),
                        agent_ui_event_sender.clone(),
                    )
                    .await;
                }
                OwnerFollowUp::FinishCancel => {
                    rustcode::app::stop_turn_keeping_draft(app_state, cancel_token).await;
                }
            }
            RemoteResponse::new(request.request_id.clone(), mutation.result)
                .with_receipt(ReceiptState::Applied)
        }
        Err(error) => RemoteResponse::error(request.request_id.clone(), error)
            .with_receipt(ReceiptState::Rejected),
    }
}

fn reject_stale(request: RemoteRequest, reply: OwnerReply) {
    let response = RemoteResponse::error(
        request.request_id,
        RemoteError::new(
            RemoteErrorCode::StaleSession,
            "the thread is no longer shared under this registration",
        ),
    );
    reply.send(if request.operation.is_mutation() {
        response.with_receipt(ReceiptState::Rejected)
    } else {
        response
    });
}
