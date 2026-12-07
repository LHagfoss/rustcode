//! Built-in ACP remote session runtime and queued remote turn runner.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use agent_client_protocol::schema::v1::{ContentBlock, ContentChunk, SessionUpdate, TextContent};
use rustcode_tasks::TaskEvent;

use crate::acp::AcpSession;
use crate::acp::clients::SessionClients;
use crate::acp::session::{KnownTaskIds, SessionTurnState};

use super::manager::RemoteManager;

/// The runtime a remote turn needs. It is built from the ACP session when
/// `/remote` starts and stays valid while the share exists.
pub(crate) struct RemoteSession {
    pub session_id: String,
    pub agent: Arc<dyn crate::acp::builtin::BuiltinAgent>,
    pub cwd: PathBuf,
    pub turns: Arc<SessionTurnState>,
    pub task_events: Arc<std::sync::Mutex<std::sync::mpsc::Receiver<TaskEvent>>>,
    pub known_task_ids: Arc<std::sync::Mutex<KnownTaskIds>>,
    pub terminal_backlog: Arc<std::sync::Mutex<VecDeque<TaskEvent>>>,
    pub terminal_overflow: Arc<AtomicBool>,
    /// The clients that have the thread: a device's turn streams to them too.
    pub clients: SessionClients,
    pub client: Arc<reqwest::Client>,
    pub auto_approve: bool,
    pub presence: crate::acp::presence::Presence,
    pub remote: RemoteManager,
    pub(super) runner: AtomicBool,
    pub(super) sharing: AtomicBool,
}

impl RemoteSession {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn from_acp(
        session_id: String,
        session: &AcpSession,
        clients: SessionClients,
        client: Arc<reqwest::Client>,
        auto_approve: bool,
        presence: crate::acp::presence::Presence,
        remote: RemoteManager,
    ) -> Arc<Self> {
        Arc::new(Self {
            session_id,
            agent: Arc::clone(&session.agent),
            cwd: session.cwd.clone(),
            turns: Arc::clone(&session.turns),
            task_events: Arc::clone(&session.task_events),
            known_task_ids: Arc::clone(&session.known_task_ids),
            terminal_backlog: Arc::clone(&session.terminal_backlog),
            terminal_overflow: Arc::clone(&session.terminal_overflow),
            clients,
            client,
            auto_approve,
            presence,
            remote,
            runner: AtomicBool::new(false),
            sharing: AtomicBool::new(false),
        })
    }

    /// Start the turn loop if a queued prompt is waiting and no other turn is
    /// running. Safe to call from several places: only one runner exists.
    pub(super) fn ensure_runner(self: &Arc<Self>) {
        if !self.sharing.load(Ordering::Acquire) {
            return;
        }
        if self
            .runner
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let session = Arc::clone(self);
        tokio::spawn(async move {
            run_remote_turns(session).await;
        });
    }
}

async fn run_remote_turns(session: Arc<RemoteSession>) {
    loop {
        if !session.sharing.load(Ordering::Acquire) {
            break;
        }
        let Some(prompt) = session.agent.take_queued(&session.session_id).await else {
            break;
        };
        if prompt.starts_with("__task_wakeup__:") {
            // Background wakeups are internal markers, not user prompts.
            continue;
        }
        if !prompt.trim_start().starts_with('/') {
            let update = SessionUpdate::UserMessageChunk(crate::message_origin::user_chunk(
                prompt.clone(),
                None,
            ));
            let _ = session.clients.update(update);
        }
        let scheduled_turn = session.turns.schedule();
        session
            .presence
            .turn_started(&session.session_id, &session.cwd);
        let result = session
            .agent
            .prompt(crate::acp::builtin::BuiltinTurn {
                session_id: session.session_id.clone(),
                cwd: session.cwd.clone(),
                text: prompt,
                origin: None,
                scheduled: scheduled_turn,
                turns: Arc::downgrade(&session.turns),
                task_events: Arc::clone(&session.task_events),
                known_task_ids: Arc::clone(&session.known_task_ids),
                terminal_backlog: Arc::clone(&session.terminal_backlog),
                terminal_overflow: Arc::clone(&session.terminal_overflow),
                clients: session.clients.clone(),
                client: Arc::clone(&session.client),
                auto_approve: session.auto_approve,
                remote: Some(session.remote.clone()),
            })
            .await;
        session
            .presence
            .turn_finished(&session.session_id, &session.cwd);
        if let Err(error) = result {
            let update = SessionUpdate::AgentMessageChunk(ContentChunk::new(ContentBlock::Text(
                TextContent::new(format!("**Remote turn failed**\n\n{error}")),
            )));
            let _ = session.clients.update(update);
        }
        session.agent.promote_steers(&session.session_id).await;
    }
    session.runner.store(false, Ordering::Release);
    // A prompt queued between the last check and the flag clear would
    // otherwise sit until the next status poll.
    if session.sharing.load(Ordering::Acquire) {
        if session.agent.has_queued_work().await {
            session.ensure_runner();
        }
    }
}
