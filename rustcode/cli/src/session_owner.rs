//! `rc remote session-owner`: the process the gateway starts to run a thread
//! a device opened while the RustCode app hosts none.

mod bridge;
#[cfg(test)]
mod tests;

use bridge::{Bridge, Pump};
use rustcode::app::AppState;
use rustcode::controller::{apply_background_task_event, spawn_observed_orchestrator};
use rustcode::network::{AgentUiEventReceiver, AgentUiEventSender};
use rustcode::remote::owner::OwnerConnector;
use rustcode::remote_gateway::lifecycle::RemoteLifecycle;
use rustcode::remote_gateway::orphan;
use rustcode::remote_gateway::owner_client::{ClientTiming, GatewayConnector};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

/// Registrations a gateway may end in a row before the owner gives up.
const REGISTRATION_ATTEMPTS: u32 = 5;
const REGISTRATION_RETRY: Duration = Duration::from_secs(2);
const PASS_INTERVAL: Duration = Duration::from_millis(25);

struct SessionOwner {
    app_state: Arc<Mutex<AppState>>,
    client: reqwest::Client,
    cancel_token: CancellationToken,
    events: AgentUiEventSender,
    incoming: AgentUiEventReceiver,
    bridge: Bridge,
}

impl SessionOwner {
    fn new(state: AppState, connector: Box<dyn OwnerConnector>) -> Self {
        let (events, incoming) = AgentUiEventSender::channel();
        Self {
            app_state: Arc::new(Mutex::new(state)),
            client: reqwest::Client::new(),
            cancel_token: CancellationToken::new(),
            events,
            incoming,
            bridge: Bridge::new(connector),
        }
    }

    async fn register(&mut self) {
        self.bridge.register(&self.app_state).await;
    }

    /// One pass: note what the turn did, serve the devices, and start the
    /// next queued prompt.
    async fn pass(&mut self) {
        while let Ok(event) = self.incoming.try_recv() {
            self.bridge.observe(&event);
        }
        self.bridge
            .pump(Pump {
                app_state: &self.app_state,
                client: &self.client,
                cancel_token: &mut self.cancel_token,
                agent_ui_event_sender: &self.events,
            })
            .await;
        spawn_observed_orchestrator(
            self.client.clone(),
            Arc::clone(&self.app_state),
            self.cancel_token.clone(),
            self.events.clone(),
        )
        .await;
    }
}

/// Own `session_id` for the gateway that started this process. Standard error
/// is the owner's log (`remote/owners/<session>.log`): every way out of here
/// leaves its reason there.
///
/// It only ever looks for that gateway: it never starts one, or replaces the
/// one it came from. An owner nobody can reach ends itself, and so does one
/// whose turn waits on an answer after every device has left.
pub(crate) async fn run(config: &Path, session_id: &str) -> Result<(), Box<dyn std::error::Error>> {
    let owners = config.join("remote").join("owners");
    eprintln!(
        "session owner {session_id}: starting (pid {}, directory {})",
        std::process::id(),
        std::env::current_dir().map_or_else(|error| error.to_string(), |d| d.display().to_string())
    );
    let (_lease, state) = rustcode::remote_gateway::workspace::owner_state(config, session_id)
        .inspect_err(|error| eprintln!("session owner {session_id}: {error:#}"))?;
    let mcp_servers = state.config.mcp_servers.clone();
    tokio::spawn(async move {
        let warnings = rustcode::mcp::start_enabled_servers(&mcp_servers, |name| async move {
            rustcode::mcp::start_server_by_name(&name).await
        })
        .await;
        for warning in warnings {
            eprintln!("{warning}");
        }
    });
    let connector =
        GatewayConnector::discover(RemoteLifecycle::new(config)).with_timing(ClientTiming {
            reconnect_window: Duration::from_secs(365 * 24 * 60 * 60),
            ..Default::default()
        });
    let mut owner = SessionOwner::new(state, Box::new(connector));
    owner.register().await;
    let subscription = rustcode::tools::background_task_manager().subscribe_session(session_id);
    let mut interval = tokio::time::interval(PASS_INTERVAL);
    let terminate = rustcode::remote_gateway::command::terminate_signal()?;
    tokio::pin!(terminate);
    let mut registered = false;
    let mut refusals = 0;
    let mut retry_at: Option<tokio::time::Instant> = None;
    let mut orphans = orphan::OrphanWatch::default();
    let failure = loop {
        tokio::select! {
            _ = interval.tick() => {}
            _ = tokio::signal::ctrl_c() => break None,
            _ = &mut terminate => break None,
        }
        let lease_withdrawn = !owners.exists();
        if lease_withdrawn {
            owner.cancel_token.cancel();
            return Ok(());
        }
        while let Ok(event) = subscription.try_recv() {
            apply_background_task_event(&owner.app_state, event).await;
        }
        if retry_at.is_some_and(|at| tokio::time::Instant::now() >= at) {
            retry_at = None;
            owner.register().await;
        }
        owner.pass().await;
        let awaiting = orphan::awaiting_user(&*owner.app_state.lock().await);
        if orphans.expired(
            awaiting,
            owner.bridge.has_attached_device(),
            std::time::Instant::now(),
        ) {
            eprintln!(
                "session owner {session_id}: no device attached for {} minutes while the \
                 turn waits on an approval or a question; stopping the turn and exiting",
                orphan::ORPHAN_GRACE.as_secs() / 60
            );
            rustcode::app::stop_turn_keeping_draft(&owner.app_state, &mut owner.cancel_token).await;
            break None;
        }
        if let Some(address) = owner.bridge.gateway_address() {
            if !registered || refusals > 0 {
                eprintln!("session owner {session_id}: registered with the gateway at {address}");
            }
            registered = true;
            refusals = 0;
        } else if !owner.bridge.is_shared() && retry_at.is_none() {
            let reason = owner
                .bridge
                .take_stopped()
                .unwrap_or_else(|| "remote sharing ended".to_owned())
                .replace('\n', " ");
            refusals += 1;
            eprintln!("session owner {session_id}: {reason}");
            if !registered || refusals >= REGISTRATION_ATTEMPTS {
                break Some(format!(
                    "session owner {session_id} is not registered with the gateway: {reason}"
                ));
            }
            retry_at = Some(tokio::time::Instant::now() + REGISTRATION_RETRY);
        }
    };
    owner.cancel_token.cancel();
    let state = owner.app_state.lock().await;
    rustcode::sessions::save_session_history(&state.active_session_id, &state.history);
    rustcode::sessions::flush_history();
    match failure {
        Some(failure) => {
            eprintln!("{failure}; exiting");
            Err(failure.into())
        }
        None => Ok(()),
    }
}
