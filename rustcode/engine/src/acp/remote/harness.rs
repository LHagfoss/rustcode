//! External-harness remote sharing: prompt mirroring, queueing, and mutations.

use std::{path::PathBuf, sync::Arc};

use agent_client_protocol::schema::v1::{
    ContentBlock, RequestPermissionOutcome, RequestPermissionResponse, SessionUpdate, TextContent,
};

use crate::acp::clients::SessionClients;
use crate::harness::session::ExternalSession;
use crate::remote::harness::HarnessMirror;
use crate::remote::{
    PromptDisposition, RemoteAnswer, RemoteError, RemoteErrorCode, RemoteOperation, RemoteRequest,
    RemoteResult, SessionRegistration,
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
    async fn change_option(
        &self,
        id: &str,
        value: serde_json::Value,
    ) -> Result<Vec<agent_client_protocol::schema::v1::SessionConfigOption>, RemoteError> {
        if !self.mirror.accepts_settings() || crate::threads::status::is_active(&self.session_id) {
            return Err(RemoteError::new(
                RemoteErrorCode::Busy,
                "Wait for the current turn to finish.",
            ));
        }
        let options = self.external.set_config(id, value).await.map_err(|_| {
            RemoteError::new(
                RemoteErrorCode::InvalidRequest,
                "The harness rejected this setting.",
            )
        })?;
        self.mirror.set_options(&options);
        if let Some(clients) = &self.clients {
            let _ = clients.update(SessionUpdate::ConfigOptionUpdate(
                agent_client_protocol::schema::v1::ConfigOptionUpdate::new(options.clone()),
            ));
        }
        Ok(options)
    }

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
    fn start_prompt(self: &Arc<Self>, text: String, images: Vec<PathBuf>) {
        self.start_prompt_with_receipt(text, images, None);
    }

    fn start_prompt_with_receipt(
        self: &Arc<Self>,
        text: String,
        images: Vec<PathBuf>,
        delivery: Option<crate::acp::queued_prompt::Delivery>,
    ) {
        let busy = if delivery
            .as_ref()
            .is_some_and(crate::acp::queued_prompt::Delivery::is_follow_up)
        {
            crate::threads::status::has_turn(&self.session_id)
        } else {
            crate::threads::status::is_active(&self.session_id)
        };
        if self.mirror.is_closed() || busy {
            if let Some(delivery) = delivery
                && let Some(update) = delivery.finish_failed()
            {
                self.mirror.observe(&update);
                if let Some(clients) = &self.clients {
                    let _ = clients.update(update);
                }
            }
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
            let blocks = crate::harness::follow_up::answer_blocks(
                vec![ContentBlock::Text(TextContent::new(text))],
                &images,
            );
            let result =
                if let Some(receipt) = delivery.as_ref().filter(|receipt| receipt.is_follow_up()) {
                    share
                        .external
                        .prompt_follow_up(receipt.answer_blocks(blocks))
                        .await
                } else {
                    share.external.prompt(blocks).await
                };
            if let Some(delivery) = delivery {
                let update = if result.is_err() {
                    delivery.finish_failed()
                } else {
                    delivery.finish()
                };
                if let Some(update) = update {
                    share.mirror.observe(&update);
                    if let Some(clients) = &share.clients {
                        let _ = clients.update(update);
                    }
                }
            }
            share.mirror.note_turn_returned();
            if let Err(error) = result {
                share.mirror.note_error(&format!(
                    "**{} turn failed**\n\n{error}",
                    share.external.harness.name
                ));
            }
            if !share.start_stored_follow_up() {
                share.start_queued();
            }
        });
    }

    /// Start a prompt a device queued, if the harness is idle.
    pub(super) fn start_queued(self: &Arc<Self>) {
        if crate::threads::status::is_active(&self.session_id) {
            return;
        }
        if crate::harness::follow_up::Store::for_session(&self.session_id)
            .ok()
            .and_then(|store| store.recovered().ok())
            .is_some_and(|records| {
                records.iter().any(|record| {
                    matches!(
                        record.phase,
                        crate::harness::follow_up::Phase::FollowUp
                            | crate::harness::follow_up::Phase::Unconfirmed
                    )
                })
            })
        {
            self.start_stored_follow_up();
            return;
        }
        let Some((text, images)) = self.mirror.take_queue() else {
            return;
        };
        self.start_prompt(text, images);
    }

    pub(super) fn start_stored_follow_up(self: &Arc<Self>) -> bool {
        if self.mirror.is_closed() {
            return false;
        }
        let Some(records) = crate::harness::follow_up::Store::for_session(&self.session_id)
            .ok()
            .and_then(|store| store.recovered().ok())
        else {
            return false;
        };
        let mut waiting = records.iter().filter(|record| {
            matches!(
                record.phase,
                crate::harness::follow_up::Phase::FollowUp
                    | crate::harness::follow_up::Phase::Unconfirmed
            )
        });
        if waiting.clone().next().is_none() {
            return false;
        }
        if crate::threads::status::has_turn(&self.session_id) {
            return true;
        }
        if waiting.clone().any(|record| {
            record.phase == crate::harness::follow_up::Phase::Unconfirmed
                || record
                    .questions
                    .iter()
                    .any(|question| question.answer.is_none())
        }) {
            return true;
        }
        let Some(record) = waiting.find(|record| !record.questions.is_empty()) else {
            return true;
        };
        let text = if record.questions.len() == 1 {
            record.questions[0].answer.clone().unwrap_or_default()
        } else {
            record
                .questions
                .iter()
                .map(|question| {
                    format!(
                        "{} [{}]: {}",
                        question
                            .request
                            .pointer("/toolCall/rawInput/question")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or_default(),
                        question.id,
                        question.answer.as_deref().unwrap_or_default(),
                    )
                })
                .collect::<Vec<_>>()
                .join("\n")
        };
        let Ok(Some((delivery, update))) = crate::acp::queued_prompt::claim_follow_up(
            &self.session_id,
            &record.delivery_id,
            |update| {
                self.mirror.observe(&update);
                if let Some(clients) = &self.clients {
                    let _ = clients.update(update);
                }
            },
        ) else {
            return true;
        };
        if let Some(update) = update {
            self.mirror.observe(&update);
            if let Some(clients) = &self.clients {
                let _ = clients.update(update);
            }
        }
        self.start_prompt_with_receipt(text, vec![], Some(delivery));
        true
    }

    fn answer_stored(
        &self,
        question_id: &str,
        response: RequestPermissionResponse,
    ) -> Result<Option<crate::harness::follow_up::Record>, RemoteError> {
        let Some(tool_call_id) = question_id.strip_prefix("harness-question-") else {
            return Ok(None);
        };
        let store = crate::harness::follow_up::Store::for_session(&self.session_id)
            .map_err(|error| RemoteError::new(RemoteErrorCode::Internal, error.to_string()))?;
        store
            .recover()
            .map_err(|error| RemoteError::new(RemoteErrorCode::Internal, error.to_string()))?;
        let recovery_id = tool_call_id.strip_prefix("question:recover:");
        let lookup = match recovery_id {
            Some(id) => store.delivery(id),
            None => store.question(tool_call_id),
        };
        let Some(current) = lookup
            .map_err(|error| RemoteError::new(RemoteErrorCode::Internal, error.to_string()))?
        else {
            return Ok(None);
        };
        let request = crate::acp::follow_up::AnswerRequest {
            session_id: self.session_id.clone(),
            delivery_id: recovery_id.unwrap_or(&current.delivery_id).to_owned(),
            tool_call_id: tool_call_id.to_owned(),
            response,
        };
        let (result, record) = crate::acp::follow_up::answer(&store, &request)
            .map_err(|error| RemoteError::new(RemoteErrorCode::InvalidAnswer, error.to_string()))?;
        if result == crate::harness::follow_up::AnswerResult::Conflict {
            return Err(RemoteError::new(
                RemoteErrorCode::StaleQuestion,
                "the question was already answered",
            ));
        }
        if result == crate::harness::follow_up::AnswerResult::Accepted
            && let Some(update) = record.update()
        {
            self.mirror.observe(&update);
            if let Some(clients) = &self.clients {
                let _ = clients.update(update);
            }
        }
        Ok(Some(record))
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
    let images = |prompt: &str, steer: bool| {
        let capabilities = crate::harness::capabilities(&share.external.harness);
        crate::remote::ops::harness_images(
            &share.session_id,
            request,
            prompt,
            capabilities.images && (!steer || capabilities.steering.attachments),
        )
    };
    match &request.operation {
        RemoteOperation::UploadImage { .. } => {
            if !crate::harness::capabilities(&share.external.harness).images {
                return Err(RemoteError::new(
                    RemoteErrorCode::UnsupportedOperation,
                    "This harness does not accept images.",
                ));
            }
            crate::remote::ops::upload_image(&share.session_id, request).await
        }
        RemoteOperation::SetSessionSettings {
            model,
            reasoning_effort,
        } => {
            use crate::remote::harness::settings::settings;
            let options = share.external.config_options().await;
            let invalid = || {
                RemoteError::new(
                    RemoteErrorCode::InvalidRequest,
                    "Choose an available model or effort.",
                )
            };
            let current = settings(&options).ok_or_else(invalid)?;
            let updated = if model != &current.selected_model {
                if reasoning_effort != "default"
                    || !options.iter().any(|o| {
                        o.id.0.as_ref() == "model"
                            && crate::harness::acp_child::select_values(o)
                                .1
                                .iter()
                                .any(|(id, _)| id == model)
                    })
                {
                    return Err(invalid());
                }
                share
                    .change_option("model", serde_json::json!(model))
                    .await?
            } else {
                if !current.models[0]
                    .reasoning_efforts
                    .contains(reasoning_effort)
                {
                    return Err(invalid());
                }
                share
                    .change_option("effort", serde_json::json!(reasoning_effort))
                    .await?
            };
            Ok(RemoteResult::SessionSettingsUpdated {
                settings: settings(&updated).ok_or_else(invalid)?,
            })
        }
        RemoteOperation::ExecuteCommand { command }
            if share.external.harness.id == "codex"
                && matches!(command.as_str(), "/fast on" | "/fast off") =>
        {
            if crate::remote::harness::settings::fast(&share.external.config_options().await)
                .is_none()
            {
                return Err(RemoteError::new(
                    RemoteErrorCode::UnsupportedOperation,
                    "Fast mode unavailable.",
                ));
            }
            share
                .change_option("fast", serde_json::json!(command == "/fast on"))
                .await?;
            Ok(RemoteResult::CommandExecuted {
                command: command.clone(),
                title: "Fast mode".into(),
                output: if command == "/fast on" { "on" } else { "off" }.to_owned(),
            })
        }
        RemoteOperation::SubmitPrompt { prompt } => {
            if crate::threads::status::is_active(&share.session_id) {
                return Err(RemoteError::new(
                    RemoteErrorCode::Busy,
                    "a turn is already running on this session",
                ));
            }
            share.start_prompt(prompt.clone(), images(prompt, false)?);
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
            if !share.mirror.queue(prompt.clone(), images(prompt, false)?) {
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
            let blocks = crate::harness::follow_up::answer_blocks(
                vec![ContentBlock::Text(TextContent::new(prompt.clone()))],
                &images(prompt, true)?,
            );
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
            let body = match answer {
                RemoteAnswer::Selected { options } => serde_json::json!({"options": options}),
                RemoteAnswer::Custom { text } => serde_json::json!({"text": text}),
            };
            let response = serde_json::from_value(serde_json::json!({
                "outcome": {"outcome": "selected", "optionId": "question_custom"},
                "_meta": {"rustcode": {"answer": body}},
            }))
            .map_err(|error: serde_json::Error| {
                RemoteError::new(RemoteErrorCode::Internal, error.to_string())
            })?;
            match share.answer_stored(question_id, response)? {
                Some(record) => {
                    if record.phase == crate::harness::follow_up::Phase::Active {
                        let _ = share.mirror.answer_question(question_id, answer);
                    } else {
                        share.start_stored_follow_up();
                    }
                }
                None => share.mirror.answer_question(question_id, answer)?,
            }
            Ok(RemoteResult::QuestionAnswered {
                question_id: question_id.clone(),
            })
        }
        RemoteOperation::CancelQuestion { question_id } => {
            let response = RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled);
            match share.answer_stored(question_id, response)? {
                Some(_) => {
                    let _ = share.mirror.cancel_question(question_id);
                    share.start_queued();
                }
                None => share.mirror.cancel_question(question_id)?,
            }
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
