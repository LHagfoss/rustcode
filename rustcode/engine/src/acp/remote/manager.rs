//! Registry and lifecycle manager for active remote shares on this engine.

use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::sync::{Mutex, mpsc};
use tokio_util::sync::CancellationToken;

use crate::acp::clients::SessionClients;
use crate::controller::AgentUiEvent;
use crate::harness::session::{ClientSink, ExternalSession};
use crate::remote::SessionCloseReason;
use crate::remote::harness::HarnessMirror;
use crate::remote::owner::{
    OwnerConnector, OwnerMessage, OwnerReply, default_connector, next_registration_epoch,
};
use crate::remote::{
    ProjectionLimits, ReceiptState, RemoteError, RemoteErrorCode, RemoteOperation, RemoteRequest,
    RemoteResponse, RemoteResult, RemoteSessionInfo, SessionRegistration,
};
use crate::remote_gateway::lifecycle::RemoteLifecycle;
use crate::remote_gateway::service;

use super::harness::HarnessShare;
use super::host::{
    advertise_host_threads, answer_connect_host, host_status, pair_host, remote_enabled,
    revoke_host,
};
use super::session::RemoteSession;
use super::share::{Publisher, Share, ShareState, ShareTarget, share_loop};
use super::sink::TeeSink;

/// Why a thread could not be shared. `Link` means the gateway could not be
/// reached at all (a machine-wide problem worth backing off from); `Refused`
/// is about this thread alone (it closed, or the app already shares as many
/// as it takes), so every other thread is still tried.
#[derive(Debug)]
pub(crate) enum StartError {
    Link(String),
    Refused(String),
}

impl StartError {
    pub(crate) fn into_acp(self) -> agent_client_protocol::Error {
        match self {
            StartError::Link(message) | StartError::Refused(message) => {
                agent_client_protocol::Error::internal_error().data(message)
            }
        }
    }
}

#[derive(Clone, Default)]
pub(crate) struct RemoteManager {
    inner: Arc<std::sync::Mutex<Inner>>,
}

/// How long a refused thread is left alone before it is tried again: the
/// reason may pass (another thread closed, the terminal that held it stopped).
const REFUSAL_TTL: Duration = Duration::from_secs(60);

struct Refusal {
    reason: String,
    until: Instant,
}

#[derive(Default)]
struct Inner {
    shares: std::collections::HashMap<String, Arc<Share>>,
    /// Threads the gateway would not take, and why, for as long as the reason
    /// may hold. Auto-share skips them and their status says so.
    refused: std::collections::HashMap<String, Refusal>,
    /// Starts a thread a device asked for. Set by an engine whose client shows
    /// threads (the desktop app); absent everywhere else, and then the shares
    /// do not advertise [`crate::remote::session_capability::HOST_THREADS`].
    thread_host: Option<ThreadHost>,
    /// The gateway link factory, replaced in tests that have no gateway: a
    /// share is otherwise opened against the machine's own gateway.
    #[cfg(test)]
    connector: Option<Arc<dyn Fn() -> Box<dyn OwnerConnector> + Send + Sync>>,
}

/// What a device asked for when it created a thread on this host.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ThreadStart {
    /// The folder the gateway resolved, inside the host's allowed roots.
    pub path: Option<String>,
    /// The harness to run it on; absent is this host's default.
    pub harness: Option<String>,
    /// The model on that harness; absent is the harness's own choice.
    pub model: Option<String>,
    pub effort: Option<String>,
}

type ThreadHost = Arc<
    dyn Fn(
            ThreadStart,
        ) -> Pin<
            Box<dyn std::future::Future<Output = Result<RemoteSessionInfo, RemoteError>> + Send>,
        > + Send
        + Sync,
>;

impl RemoteManager {
    fn connector(&self) -> Box<dyn OwnerConnector> {
        #[cfg(test)]
        if let Ok(inner) = self.inner.lock()
            && let Some(make) = &inner.connector
        {
            return make();
        }
        default_connector()
    }

    /// The manager with a link factory of its own (tests).
    #[cfg(test)]
    pub(super) fn with_connector(
        make: impl Fn() -> Box<dyn OwnerConnector> + Send + Sync + 'static,
    ) -> Self {
        let manager = Self::default();
        if let Ok(mut inner) = manager.inner.lock() {
            inner.connector = Some(Arc::new(make));
        }
        manager
    }

    /// Give a manager that already serves threads a link factory of its own (tests of the
    /// engine's request path, which cannot reach a gateway).
    #[cfg(test)]
    pub(crate) fn use_connector(
        &self,
        make: impl Fn() -> Box<dyn OwnerConnector> + Send + Sync + 'static,
    ) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.connector = Some(Arc::new(make));
        }
    }

    fn get(&self, session_id: &str) -> Option<Arc<Share>> {
        self.inner
            .lock()
            .ok()
            .and_then(|inner| inner.shares.get(session_id).cloned())
    }

    pub(super) fn forget(&self, share: &Arc<Share>) {
        let session_id = share.target.session_id();
        if let Ok(mut inner) = self.inner.lock()
            && inner
                .shares
                .get(session_id)
                .is_some_and(|current| Arc::ptr_eq(current, share))
        {
            inner.shares.remove(session_id);
        }
        share.target.stop_sharing();
    }

    /// Whether `session_id` is shared right now.
    pub(crate) fn is_shared(&self, session_id: &str) -> bool {
        self.get(session_id).is_some()
    }

    /// Say how a thread a device asks for is started: the desktop app's engine
    /// sets this, and only then do its shares advertise
    /// [`crate::remote::session_capability::HOST_THREADS`] and the gateway
    /// route `create_session` here instead of starting a session owner.
    pub(crate) fn set_thread_host(
        &self,
        start: impl Fn(
            ThreadStart,
        ) -> Pin<
            Box<dyn std::future::Future<Output = Result<RemoteSessionInfo, RemoteError>> + Send>,
        > + Send
        + Sync
        + 'static,
    ) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.thread_host = Some(Arc::new(start));
        }
    }

    /// Stop advertising thread creation when no connected client can list the
    /// thread that would be started.
    pub(crate) fn clear_thread_host(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.thread_host = None;
        }
    }

    /// Whether this engine starts threads for devices.
    pub(crate) fn can_host_threads(&self) -> bool {
        self.inner
            .lock()
            .is_ok_and(|inner| inner.thread_host.is_some())
    }

    fn thread_host(&self) -> Option<ThreadHost> {
        self.inner
            .lock()
            .ok()
            .and_then(|inner| inner.thread_host.clone())
    }

    /// Answer a device's `create_session`: the client starts the thread, the
    /// share of it follows, and the row is what the device attaches to. The
    /// owner's own receipt store (`remote_gateway::owner_client`) records the
    /// request before it reaches this share, so a retry is answered from it
    /// and nothing is started twice.
    pub(super) async fn host_thread(&self, request: RemoteRequest, reply: OwnerReply) {
        let request_id = request.request_id.clone();
        let Some(host) = self.thread_host() else {
            reply.send(
                RemoteResponse::error(
                    request_id,
                    RemoteError::new(
                        RemoteErrorCode::UnsupportedOperation,
                        "this host does not start threads for devices",
                    ),
                )
                .with_receipt(ReceiptState::Rejected),
            );
            return;
        };
        let RemoteOperation::CreateSession {
            path,
            harness,
            model,
            effort,
        } = request.operation
        else {
            reply.send(
                RemoteResponse::error(
                    request_id,
                    RemoteError::new(
                        RemoteErrorCode::UnsupportedOperation,
                        "only `create_session` is answered here",
                    ),
                )
                .with_receipt(ReceiptState::Rejected),
            );
            return;
        };
        let started = host(ThreadStart {
            path,
            harness,
            model,
            effort,
        })
        .await;
        reply.send(match started {
            Ok(session) => {
                RemoteResponse::new(request_id, RemoteResult::SessionCreated { session })
                    .with_receipt(ReceiptState::Applied)
            }
            Err(error) => {
                RemoteResponse::error(request_id, error).with_receipt(ReceiptState::Rejected)
            }
        });
    }

    /// The row of a thread this engine just started, for the answer to
    /// `create_session`: the share's own view when it has one, else what the
    /// session is known to be at its first moment.
    pub(crate) fn thread_info(&self, session_id: &str) -> Option<RemoteSessionInfo> {
        let share = self.get(session_id)?;
        let epoch = share.registration.registration_epoch;
        if let Some(harness) = share.harness() {
            return Some(
                harness
                    .mirror
                    .snapshot(&share.registration, 0, &ProjectionLimits::default())
                    .session,
            );
        }
        let session = share.acp()?;
        let model = session.agent.selected_model().unwrap_or_default();
        Some(RemoteSessionInfo {
            session_id: session_id.to_owned(),
            registration_epoch: epoch,
            title: crate::sessions::load_session_title(session_id).unwrap_or_default(),
            workspace: Some(session.cwd.display().to_string()),
            model,
            harness: Some(crate::harness::BUILTIN_ID.to_owned()),
            turn_count: Some(0),
            last_active_at: None,
            parent: crate::remote::session_parent(session_id),
            activity: crate::remote::SessionActivity::Idle,
            attention: crate::remote::RemoteAttention {
                approval: false,
                question: false,
            },
            health: crate::remote::OwnerHealth::Live,
        })
    }

    /// Note that this thread could not be shared, and why, so the next pass
    /// does not retry it at once and the thread's status can say why.
    pub(crate) fn refuse(&self, session_id: &str, reason: String) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.refused.insert(
                session_id.to_owned(),
                Refusal {
                    reason,
                    until: Instant::now() + REFUSAL_TTL,
                },
            );
        }
    }

    /// What the machine's status adds from this manager: how many open
    /// threads it holds back, and why (Settings shows the count).
    fn host_extras(&self, mut status: Value) -> Value {
        if let Some(object) = status.as_object_mut() {
            object.insert("notShared".to_owned(), json!(self.refused_count()));
        }
        status
    }

    /// Why this thread is not shared, while the reason still stands.
    pub(crate) fn refusal(&self, session_id: &str) -> Option<String> {
        let Ok(mut inner) = self.inner.lock() else {
            return None;
        };
        match inner.refused.get(session_id) {
            Some(refusal) if refusal.until > Instant::now() => Some(refusal.reason.clone()),
            Some(_) => {
                inner.refused.remove(session_id);
                None
            }
            None => None,
        }
    }

    /// How many threads are held back with a reason (the machine's status).
    pub(crate) fn refused_count(&self) -> usize {
        self.inner
            .lock()
            .map(|inner| {
                let now = Instant::now();
                inner
                    .refused
                    .values()
                    .filter(|refusal| refusal.until > now)
                    .count()
            })
            .unwrap_or(0)
    }

    /// The mirror of a shared thread on an external harness, for the sink that
    /// feeds it and for the ACP handlers that note what the app sends.
    pub(crate) fn mirror(&self, session_id: &str) -> Option<Arc<HarnessMirror>> {
        match &self.get(session_id)?.target {
            ShareTarget::Harness(share) => Some(Arc::clone(&share.mirror)),
            ShareTarget::Acp(_) => None,
        }
    }

    pub(super) fn start_stored_follow_up(&self, session_id: &str) {
        if let Some(share) = self.get(session_id)
            && let ShareTarget::Harness(harness) = &share.target
        {
            harness.start_stored_follow_up();
        }
    }

    /// Note a prompt the app sent to a shared thread, so a device reading the
    /// transcript sees it (a harness does not echo the prompt back).
    pub(crate) fn note_prompt(
        &self,
        session_id: &str,
        text: &str,
        origin: Option<serde_json::Value>,
    ) {
        if let Some(mirror) = self.mirror(session_id) {
            mirror.note_prompt_with_origin(text, origin);
        }
    }

    /// Note that a prompt was handed to a harness and its turn has not
    /// returned yet, so the mirror does not close the turn early.
    pub(crate) fn note_prompt_applied(&self, session_id: &str) {
        if let Some(mirror) = self.mirror(session_id) {
            mirror.note_prompt_applied();
        }
    }

    pub(crate) fn note_turn_returned(&self, session_id: &str) {
        if let Some(mirror) = self.mirror(session_id) {
            mirror.note_turn_returned();
        }
        if let Some(share) = self.get(session_id)
            && let ShareTarget::Harness(harness) = &share.target
        {
            if !harness.start_stored_follow_up() {
                harness.start_queued();
            }
        }
    }

    /// Whether any thread is shared. Used to know whether switching remote
    /// access off has anything to end.
    pub(crate) fn shared_count(&self) -> usize {
        self.inner
            .lock()
            .map(|inner| inner.shares.len())
            .unwrap_or(0)
    }

    /// The sink a thread on an external harness sends its updates through:
    /// the client's own sink, with every update fed to the mirror first and
    /// permission requests offered to paired devices.
    pub(crate) fn wrap_sink(
        &self,
        inner: Arc<dyn ClientSink>,
        session_id: &str,
    ) -> Arc<dyn ClientSink> {
        Arc::new(TeeSink {
            inner,
            session_id: session_id.to_owned(),
            remote: self.clone(),
        })
    }

    /// Note an agent event for the share that owns `session_id`. Called from
    /// the prompt loop for local and remote turns alike.
    pub(crate) fn observe(&self, session_id: &str, event: &AgentUiEvent) {
        if let Some(share) = self.get(session_id) {
            let _ = share.events.send(event.clone());
        }
    }

    pub(crate) async fn start(
        &self,
        session: Arc<RemoteSession>,
        pair: bool,
    ) -> Result<Value, StartError> {
        if let Some(share) = self.get(&session.session_id) {
            session.sharing.store(true, Ordering::Release);
            if pair {
                share.request_pair().await;
            }
            return Ok(self.status(&session.session_id).await);
        }

        let registration = SessionRegistration {
            session_id: session.session_id.clone(),
            registration_epoch: next_registration_epoch(),
        };
        let mut connector = self.connector();
        let directory = connector.gateway_directory();
        let link = connector
            .connect(&registration)
            .map_err(|error| StartError::Link(error.to_string()))?;
        let lifecycle = directory.map(RemoteLifecycle::new);

        let (events, receiver) = mpsc::unbounded_channel();
        let share_state = {
            let Some((publisher, register)) = session
                .agent
                .share(&session.session_id, registration.clone())
                .await
            else {
                return Err(StartError::Refused(
                    "the ACP session is no longer active".to_owned(),
                ));
            };
            let publisher = Publisher::Acp(publisher);
            if let Err(error) = link.outbound.try_send(register) {
                return Err(StartError::Link(format!(
                    "could not register the remote session: {error}"
                )));
            }
            ShareState {
                publisher,
                link,
                events: receiver,
                gateway: None,
                lifecycle,
                pairing_due: pair,
                offer: None,
                pairing_error: None,
                closed: None,
            }
        };

        let share = Arc::new(Share {
            target: ShareTarget::Acp(Arc::clone(&session)),
            registration,
            state: Mutex::new(share_state),
            events,
            stop: CancellationToken::new(),
            pairing_in_flight: AtomicBool::new(false),
        });
        session.sharing.store(true, Ordering::Release);
        if self.inner.lock().is_err() {
            return Err(StartError::Link("remote manager is unavailable".to_owned()));
        }
        if let Ok(mut inner) = self.inner.lock() {
            inner
                .shares
                .insert(session.session_id.clone(), Arc::clone(&share));
            inner.refused.remove(&session.session_id);
        }
        tokio::spawn(share_loop(self.clone(), share));
        Ok(self.status(&session.session_id).await)
    }

    /// Share a thread that runs on an external harness (`docs/harnesses.md`).
    /// Its updates are mirrored; a prompt, cancel or answer from a device is
    /// applied through the same [`ExternalSession`] the app's own prompt uses.
    pub(crate) async fn start_harness(
        &self,
        session_id: String,
        external: Arc<ExternalSession>,
        clients: Option<SessionClients>,
        pair: bool,
    ) -> Result<Value, StartError> {
        if let Some(share) = self.get(&session_id) {
            if pair {
                share.request_pair().await;
            }
            return Ok(self.status(&session_id).await);
        }
        // A thread the app closed while this pass was connecting has nothing
        // to share: sharing it now would leave a registration no one removes.
        if external.is_closed() {
            return Err(StartError::Refused(
                "the thread was closed before it could be shared".to_owned(),
            ));
        }

        let record = external.record();
        let title = record
            .title
            .clone()
            .filter(|title| !title.trim().is_empty())
            .or_else(|| crate::sessions::load_session_title(&session_id))
            .unwrap_or_default();
        // What the device shows as the thread's model: the harness's own id
        // for the model, absent when the record has none (a thread that has
        // not prompted yet).
        let model = record.model.clone().unwrap_or_default();
        let capabilities = crate::harness::capabilities(&external.harness);
        let mirror = Arc::new(HarnessMirror::new(
            session_id.clone(),
            external.harness.id.clone(),
            external.cwd.clone(),
            model,
            title,
            external.recorded_history(),
            // What the harness advertises: a steer it does not take is refused
            // rather than offered in the snapshot.
            capabilities.steering.live,
        ));
        mirror.enable_images(capabilities.images);
        mirror.set_options(&external.config_options().await);
        let registration = SessionRegistration {
            session_id: session_id.clone(),
            registration_epoch: next_registration_epoch(),
        };
        let mut connector = self.connector();
        let directory = connector.gateway_directory();
        let link = connector
            .connect(&registration)
            .map_err(|error| StartError::Link(error.to_string()))?;
        let lifecycle = directory.map(RemoteLifecycle::new);
        let mut snapshot = mirror.snapshot(&registration, 0, &ProjectionLimits::default());
        if self.can_host_threads() {
            advertise_host_threads(&mut snapshot);
        }
        let register = OwnerMessage::Register {
            registration: registration.clone(),
            snapshot: Box::new(snapshot),
        };
        if let Err(error) = link.outbound.try_send(register) {
            return Err(StartError::Link(format!(
                "could not register the remote session: {error}"
            )));
        }
        let (events, receiver) = mpsc::unbounded_channel();
        let share = Arc::new(Share {
            target: ShareTarget::Harness(Arc::new(HarnessShare {
                session_id: session_id.clone(),
                external,
                mirror,
                clients,
            })),
            registration,
            state: Mutex::new(ShareState {
                publisher: Publisher::Harness {
                    sequence: 0,
                    snapshot_due: false,
                    lagging: false,
                },
                link,
                events: receiver,
                gateway: None,
                lifecycle,
                pairing_due: pair,
                offer: None,
                pairing_error: None,
                closed: None,
            }),
            events,
            stop: CancellationToken::new(),
            pairing_in_flight: AtomicBool::new(false),
        });
        if self.inner.lock().is_err() {
            return Err(StartError::Link("remote manager is unavailable".to_owned()));
        }
        if let Ok(mut inner) = self.inner.lock() {
            inner.shares.insert(session_id.clone(), Arc::clone(&share));
            inner.refused.remove(&session_id);
        }
        self.start_stored_follow_up(&session_id);
        tokio::spawn(share_loop(self.clone(), share));
        Ok(self.status(&session_id).await)
    }

    pub(crate) async fn status(&self, session_id: &str) -> Value {
        let Some(share) = self.get(session_id) else {
            let mut status = self.host_extras(host_status().await);
            if let Some(object) = status.as_object_mut() {
                object.insert("sessionId".to_owned(), json!(session_id));
                object.insert("shared".to_owned(), json!(false));
                object.insert("notShared".to_owned(), json!(self.refusal(session_id)));
            }
            return status;
        };
        share.pair_if_due().await;
        share.status_value().await
    }

    /// Ask for a pairing challenge. With no thread named (Settings › Remote
    /// access) the machine's gateway is switched on first, so a device can
    /// pair before any thread is shared.
    pub(crate) async fn pair(&self, session_id: &str) -> Value {
        let Some(share) = self.get(session_id) else {
            return self.host_extras(pair_host().await);
        };
        share.request_pair().await;
        share.pair_if_due().await;
        share.status_value().await
    }

    /// Switch remote access on for the machine with no thread to share yet:
    /// the gateway starts, and every open thread shares itself from the next
    /// pass of the ACP frontend's auto-share loop.
    pub(crate) async fn enable(&self) -> Value {
        match service::enable_for_host().await {
            Ok(()) => self.host_extras(host_status().await),
            Err(error) => json!({
                "available": true,
                "enabled": remote_enabled(),
                "error": format!("{error:#}"),
            }),
        }
    }

    /// Accept or deny a device that asked to connect.
    pub(crate) async fn answer_connect(&self, id: &str, accept: bool) -> Value {
        self.host_extras(answer_connect_host(id, accept).await)
    }

    /// Forget a paired device.
    pub(crate) async fn revoke(&self, device_id: &str) -> Value {
        self.host_extras(revoke_host(device_id).await)
    }

    /// End every share, because remote access was switched off.
    pub(crate) async fn unshare_all(&self, reason: SessionCloseReason) {
        let shares = self
            .inner
            .lock()
            .map(|mut inner| {
                inner.refused.clear();
                inner
                    .shares
                    .drain()
                    .map(|(_, share)| share)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        for share in shares {
            share.close(reason).await;
        }
    }

    /// Turn remote access off for this machine, ending every share. It is
    /// authoritative: the gateway is stopped and the machine-wide switch is
    /// written off even when this app had nothing shared, so the next pass
    /// cannot share a thread again two seconds later.
    pub(crate) async fn stop(
        &self,
        session_id: &str,
    ) -> Result<Value, agent_client_protocol::Error> {
        // Threads first (their registrations leave the gateway's list), then
        // the gateway itself.
        let shares = {
            let mut inner = self.inner.lock().map_err(|_| {
                agent_client_protocol::Error::internal_error().data("remote manager is unavailable")
            })?;
            inner.refused.clear();
            inner
                .shares
                .drain()
                .map(|(_, share)| share)
                .collect::<Vec<_>>()
        };
        let directory = crate::config::get_config_dir()
            .or_else(|| shares.first().and_then(|share| share.directory()));
        for share in &shares {
            share.close(SessionCloseReason::SharingDisabled).await;
        }
        let Some(directory) = directory else {
            return Err(agent_client_protocol::Error::internal_error()
                .data("no configuration directory: remote access could not be switched off"));
        };
        service::disable(&directory).await.map_err(|error| {
            agent_client_protocol::Error::internal_error().data(error.to_string())
        })?;
        Ok(self.status(session_id).await)
    }

    /// Stop sharing one session without changing the machine-wide setting.
    pub(crate) async fn stop_session(&self, session_id: &str, reason: SessionCloseReason) {
        let share = self
            .inner
            .lock()
            .ok()
            .and_then(|mut inner| inner.shares.remove(session_id));
        if let Some(share) = share {
            share.close(reason).await;
        }
    }

    /// End all shares because the ACP connection is gone.
    pub(crate) async fn shutdown(&self) {
        let shares = self
            .inner
            .lock()
            .map(|mut inner| {
                inner
                    .shares
                    .drain()
                    .map(|(_, share)| share)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        for share in shares {
            share.close(SessionCloseReason::OwnerExited).await;
        }
    }
}
