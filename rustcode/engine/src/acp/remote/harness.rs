//! External-harness remote sharing: prompt mirroring, queueing, and mutations.

use std::sync::Arc;

use agent_client_protocol::schema::v1::{ContentBlock, SessionUpdate, TextContent};

use crate::acp::clients::SessionClients;
use crate::harness::session::ExternalSession;
use crate::remote::harness::HarnessMirror;
use crate::remote::{
    PromptDisposition, RemoteError, RemoteErrorCode, RemoteOperation, RemoteRequest, RemoteResult,
    SessionRegistration,
};

/// A thread on an external harness (`docs/harnesses.md`), shared from the
/// mirror of the updates it sends. Prompts, cancels, steers, approvals and
/// question answers are applied to the harness itself, through the same
/// [`ExternalSession`] the desktop app's own prompt goes through.
pub(super) struct HarnessShare {
    pub(super) session_id: String,
    pub(super) external: Arc<ExternalSession>,
    pub(super) mirror: Arc<HarnessMirror>,
    /// The app's clients that have the thread: a prompt a device sends is
    /// echoed to them as a `user_message_chunk`, so the chat shows what the
    /// phone did. `None` in a test that has no ACP connection.
    pub(super) clients: Option<SessionClients>,
}

impl HarnessShare {
    /// Show the app a prompt a device sent, as if it had been typed in the
    /// chat: ACP has no other way to tell a client about a message it did not
    /// send.
    fn echo_prompt(&self, text: &str) {
        let Some(clients) = &self.clients else {
            return;
        };
        let _ = clients.update(SessionUpdate::UserMessageChunk(
            crate::message_origin::user_chunk(text.to_owned(), None),
        ));
    }

    /// Run one prompt on the harness, as the app's own prompt does, and then
    /// the next one a device queued while it ran.
    fn start_prompt(self: &Arc<Self>, text: String) {
        if self.mirror.is_closed() {
            // Remote access ended while this prompt waited.
            return;
        }
        self.echo_prompt(&text);
        self.mirror.note_prompt(&text);
        // The turn guard is taken inside `prompt`; until it is, the mirror
        // must not believe the thread went idle.
        self.mirror.note_prompt_applied();
        let share = Arc::clone(self);
        tokio::spawn(async move {
            let blocks = vec![ContentBlock::Text(TextContent::new(text))];
            let result = share.external.prompt(blocks).await;
            share.mirror.note_turn_returned();
            if let Err(error) = result {
                share.mirror.note_error(&format!(
                    "**{} turn failed**\n\n{error}",
                    share.external.harness.name
                ));
            }
            share.start_queued();
        });
    }

    /// Start a prompt a device queued, if the harness is idle.
    pub(super) fn start_queued(self: &Arc<Self>) {
        if crate::threads::status::is_active(&self.session_id) {
            return;
        }
        let Some(text) = self.mirror.take_queue() else {
            return;
        };
        self.start_prompt(text);
    }
}

/// Apply one mutating request to a thread on an external harness, or say why
/// not. Everything a request names is checked under the lock that applies it.
pub(super) async fn harness_mutation(
    share: &Arc<HarnessShare>,
    registration: &SessionRegistration,
    request: &RemoteRequest,
) -> Result<RemoteResult, RemoteError> {
    share.mirror.check(registration, request)?;
    match &request.operation {
        RemoteOperation::SubmitPrompt { prompt } => {
            if crate::threads::status::is_active(&share.session_id) {
                return Err(RemoteError::new(
                    RemoteErrorCode::Busy,
                    "a turn is already running on this session",
                ));
            }
            share.start_prompt(prompt.clone());
            Ok(RemoteResult::PromptAccepted {
                disposition: PromptDisposition::Started,
            })
        }
        RemoteOperation::Queue { prompt } => {
            if !crate::threads::status::is_active(&share.session_id) {
                return Err(RemoteError::new(
                    RemoteErrorCode::NotRunning,
                    "no turn is running on this session",
                ));
            }
            if !share.mirror.queue(prompt.clone()) {
                return Err(RemoteError::new(
                    RemoteErrorCode::RateLimited,
                    "too many prompts are already queued on this thread",
                ));
            }
            Ok(RemoteResult::PromptAccepted {
                disposition: PromptDisposition::Queued,
            })
        }
        RemoteOperation::Steer { prompt } => {
            if !share.mirror.can_steer() {
                return Err(RemoteError::new(
                    RemoteErrorCode::UnsupportedOperation,
                    "this harness does not accept steering a running turn",
                ));
            }
            let blocks = vec![ContentBlock::Text(TextContent::new(prompt.clone()))];
            if share.external.steer(&blocks).await {
                share.echo_prompt(prompt);
                share.mirror.note_prompt(prompt);
                Ok(RemoteResult::PromptAccepted {
                    disposition: PromptDisposition::Steered,
                })
            } else {
                Err(RemoteError::new(
                    RemoteErrorCode::UnsupportedOperation,
                    "this harness does not accept steering a running turn",
                ))
            }
        }
        RemoteOperation::CancelTurn { turn_id } => {
            if share.mirror.turn_id().as_deref() != Some(turn_id.as_str()) {
                return Err(RemoteError::new(
                    RemoteErrorCode::StaleTurn,
                    "the named turn is no longer running",
                ));
            }
            share.external.cancel();
            Ok(RemoteResult::TurnCancelled {
                turn_id: turn_id.clone(),
            })
        }
        RemoteOperation::ResolveApproval { batch_id, choice } => {
            share.mirror.resolve_approval(batch_id, *choice)?;
            Ok(RemoteResult::ApprovalResolved {
                batch_id: batch_id.clone(),
                choice: *choice,
            })
        }
        RemoteOperation::AnswerQuestion {
            question_id,
            answer,
        } => {
            share.mirror.answer_question(question_id, answer)?;
            Ok(RemoteResult::QuestionAnswered {
                question_id: question_id.clone(),
            })
        }
        RemoteOperation::CancelQuestion { question_id } => {
            share.mirror.cancel_question(question_id)?;
            Ok(RemoteResult::QuestionCancelled {
                question_id: question_id.clone(),
            })
        }
        other => Err(RemoteError::new(
            RemoteErrorCode::UnsupportedOperation,
            format!(
                "a thread on an external harness does not support `{}` from a device",
                other.name()
            ),
        )),
    }
}
