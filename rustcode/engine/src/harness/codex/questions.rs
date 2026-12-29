//! Codex user-input prompts: both blocking `item/tool/requestUserInput`
//! requests and mid-turn `agentMessage` items carrying `delivery: "async"` or
//! `questions`, surfaced through RustCode's question card (`acp/questions.rs`).

use super::super::rpc::{RpcError, RpcPeer};
use super::super::session::{Output, OutputSender, PermissionCancellation};
use super::{STEER_TIMEOUT, State, is_agent_thread, lock, str_field};
use crate::controller::{QuestionPrompt, QuestionReply};
use agent_client_protocol::schema::v1::{ContentBlock, TextContent};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;

/// Mid-turn questions attached to a completed Codex `agentMessage` item.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct AsyncQuestionBatch {
    pub(super) item_id: String,
    pub(super) thread_id: String,
    pub(super) turn_id: String,
    pub(super) delivery_id: String,
    pub(super) prompts: Vec<QuestionPrompt>,
    pub(super) question_ids: Vec<String>,
    pub(super) answers: Vec<Option<String>>,
}

pub(super) fn stored_questions(
    batches: &[AsyncQuestionBatch],
) -> Vec<crate::harness::follow_up::Question> {
    let count = batches.iter().map(|batch| batch.prompts.len()).sum();
    let mut questions = Vec::new();
    for batch in batches {
        for (index, prompt) in batch.prompts.iter().enumerate() {
            let request = crate::acp::questions::numbered(
                crate::acp::questions::question_permission_request(
                    "",
                    &format!("{}:{index}", batch.item_id),
                    prompt,
                ),
                questions.len(),
                count,
            );
            questions.push(crate::harness::follow_up::Question {
                item_id: batch.item_id.clone(),
                id: batch
                    .question_ids
                    .get(index)
                    .cloned()
                    .unwrap_or_else(|| index.to_string()),
                request: serde_json::to_value(request).expect("question request is serializable"),
                answer: batch.answers.get(index).and_then(Clone::clone),
            });
        }
    }
    questions
}

pub(super) fn register_batch(
    state: &Mutex<State>,
    batch: &mut AsyncQuestionBatch,
) -> Option<tokio_util::sync::CancellationToken> {
    let (cancel, session_id) = {
        let mut state = lock(state);
        if !state.async_question_items.insert(batch.item_id.clone()) {
            return None;
        }
        if state.question_owner.is_none()
            && let Some(id) = &state.question_store_session
        {
            match crate::harness::follow_up::Store::for_session(id)
                .and_then(|store| store.claim_owner())
            {
                Ok(owner) => state.question_owner = Some(owner),
                Err(error) => crate::dbg_log!("could not claim Codex question: {error}"),
            }
        }
        (
            state.async_question_cancel.clone(),
            state
                .question_owner
                .as_ref()
                .and(state.question_store_session.clone()),
        )
    };
    if let Some(session_id) = session_id {
        let registered =
            crate::harness::follow_up::Store::for_session(&session_id).and_then(|store| {
                store.register(
                    &batch.turn_id,
                    &batch.delivery_id,
                    stored_questions(std::slice::from_ref(batch)),
                )
            });
        match registered {
            Ok(record) => batch.delivery_id = record.delivery_id,
            Err(error) => crate::dbg_log!("could not register Codex question: {error}"),
        }
    }
    lock(state).pending_async_questions.push(batch.clone());
    Some(cancel)
}

pub(super) fn complete_batches(
    state: &Mutex<State>,
    params: &Value,
) -> Option<agent_client_protocol::schema::v1::SessionUpdate> {
    let (batches, session_id, turn_id, had_questions, _owner) = {
        let mut state = lock(state);
        (
            std::mem::take(&mut state.pending_async_questions),
            state.question_store_session.clone(),
            state.turn_id.clone(),
            !state.async_question_items.is_empty(),
            state.question_owner.take(),
        )
    };
    let completed = params
        .pointer("/turn/status")
        .and_then(Value::as_str)
        .is_none_or(|status| status == "completed");
    let stored_update = match (session_id, turn_id, had_questions) {
        (Some(session_id), Some(turn_id), true) => {
            let result = crate::harness::follow_up::Store::for_session(&session_id)
                .and_then(|store| store.complete(&turn_id, &stored_questions(&batches), completed));
            match result {
                Ok(record) => record.update(),
                Err(error) => {
                    crate::dbg_log!("could not complete Codex question: {error}");
                    None
                }
            }
        }
        _ => None,
    };
    stored_update.or_else(|| completed.then(|| follow_up_updates(&batches)).flatten())
}

pub(super) fn follow_up_updates(
    batches: &[AsyncQuestionBatch],
) -> Option<agent_client_protocol::schema::v1::SessionUpdate> {
    let delivery_id = &batches.first()?.delivery_id;
    let count = batches.iter().map(|batch| batch.prompts.len()).sum();
    let mut questions = Vec::new();
    for batch in batches {
        for (index, prompt) in batch.prompts.iter().enumerate() {
            let request = crate::acp::questions::numbered(
                crate::acp::questions::question_permission_request(
                    "",
                    &format!("{}:{index}", batch.item_id),
                    prompt,
                ),
                questions.len(),
                count,
            );
            questions.push(json!({
                "id": batch.question_ids.get(index).cloned().unwrap_or_else(|| index.to_string()),
                "request": request,
                "answer": batch.answers.get(index).and_then(Option::as_ref),
            }));
        }
    }
    let request = questions.first()?.get("request")?.clone();
    let mut meta = serde_json::Map::new();
    meta.insert(
        "rustcode".to_owned(),
        json!({"followUpQuestion": request, "followUpQuestions": questions, "followUpDeliveryId": delivery_id}),
    );
    Some(
        agent_client_protocol::schema::v1::SessionUpdate::AgentMessageChunk(
            super::text_chunk("").meta(meta),
        ),
    )
}

#[cfg(test)]
pub(super) fn follow_up_update(
    batch: &AsyncQuestionBatch,
) -> Option<agent_client_protocol::schema::v1::SessionUpdate> {
    follow_up_updates(std::slice::from_ref(batch))
}

/// Ask the user Codex's `request_user_input` questions, one at a time, as
/// RustCode questions (`acp/questions.rs`), and answer with every reply.
/// Dismissing any question fails the request, so Codex hears the user did
/// not answer.
pub(super) async fn ask_user(peer: Arc<RpcPeer>, out: OutputSender, id: Value, params: Value) {
    let item = str_field(&params, "itemId").unwrap_or("input").to_owned();
    let questions = params
        .get("questions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut answers = serde_json::Map::new();
    for (index, question) in questions.iter().enumerate() {
        let question_id = str_field(question, "id").unwrap_or_default().to_owned();
        let options = question
            .get("options")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let prompt = QuestionPrompt {
            header: str_field(question, "header").unwrap_or_default().to_owned(),
            text: str_field(question, "question")
                .unwrap_or_default()
                .to_owned(),
            options: options
                .iter()
                .filter_map(|option| str_field(option, "label"))
                .map(str::to_owned)
                .collect(),
            descriptions: options
                .iter()
                .map(|option| {
                    str_field(option, "description")
                        .unwrap_or_default()
                        .to_owned()
                })
                .collect(),
            multiple: false,
        };
        let request = crate::acp::questions::numbered(
            crate::acp::questions::question_permission_request(
                "",
                &format!("{item}:{question_id}"),
                &prompt,
            ),
            index,
            questions.len(),
        );
        let (reply, answer) = oneshot::channel();
        let reply = if out
            .send(Output::Permission {
                request,
                reply,
                cancellation: None,
            })
            .is_ok()
        {
            answer
                .await
                .ok()
                .and_then(|response| crate::acp::questions::question_reply(&response, &prompt))
        } else {
            None
        };
        let Some(reply) = reply else {
            peer.respond(
                id,
                Err(RpcError {
                    code: -32000,
                    message: "the user dismissed the question".to_owned(),
                    data: None,
                }),
            );
            return;
        };
        let given = match reply {
            QuestionReply::Options(labels) => labels,
            QuestionReply::Custom(text) => vec![text],
        };
        answers.insert(question_id, json!({"answers": given}));
    }
    peer.respond(id, Ok(json!({"answers": answers})));
}

/// Extract mid-turn user-input prompts from a completed root `agentMessage`
/// carrying `questions` or `delivery: "async"`.
pub(super) fn async_question_batch(
    state: &Mutex<State>,
    method: &str,
    params: &Value,
) -> Option<AsyncQuestionBatch> {
    if method != "item/completed" || is_agent_thread(state, params) {
        return None;
    }
    let item = params.get("item")?;
    if str_field(item, "type") != Some("agentMessage") {
        return None;
    }
    let fallback_text = str_field(item, "text").map(str::trim).unwrap_or_default();
    let mut prompts = Vec::new();
    let mut question_ids = Vec::new();
    if let Some(questions) = item.get("questions").and_then(Value::as_array) {
        for (index, question) in questions.iter().enumerate() {
            let text = str_field(question, "title")
                .map(str::trim)
                .filter(|title| !title.is_empty())
                .or_else(|| {
                    str_field(question, "question")
                        .map(str::trim)
                        .filter(|text| !text.is_empty())
                })
                .unwrap_or(fallback_text);
            if text.is_empty() {
                continue;
            }
            let options: Vec<(String, String)> = question
                .get("options")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(|option| {
                            let label = option
                                .as_str()
                                .or_else(|| str_field(option, "label"))?
                                .trim();
                            (!label.is_empty()).then(|| {
                                (
                                    label.to_owned(),
                                    str_field(option, "description")
                                        .unwrap_or_default()
                                        .to_owned(),
                                )
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            let (options, descriptions) = options.into_iter().unzip();
            prompts.push(QuestionPrompt {
                header: String::new(),
                text: text.to_owned(),
                options,
                descriptions,
                multiple: false,
            });
            question_ids.push(
                str_field(question, "id")
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| index.to_string()),
            );
        }
    }
    if prompts.is_empty()
        && str_field(item, "delivery") == Some("async")
        && !fallback_text.is_empty()
    {
        prompts.push(QuestionPrompt {
            header: String::new(),
            text: fallback_text.to_owned(),
            options: Vec::new(),
            descriptions: Vec::new(),
            multiple: false,
        });
        question_ids.push("0".to_owned());
    }
    if prompts.is_empty() {
        return None;
    }
    let guard = lock(state);
    let thread_id = str_field(params, "threadId")
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .or_else(|| guard.codex_thread_id.clone())?;
    let turn_id = str_field(params, "turnId")
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .or_else(|| guard.turn_id.clone())?;
    let item_id = str_field(item, "id")
        .filter(|id| !id.is_empty())
        .unwrap_or("async-question")
        .to_owned();
    let answers = vec![None; prompts.len()];
    Some(AsyncQuestionBatch {
        item_id,
        thread_id,
        turn_id,
        delivery_id: format!("question-{}", uuid::Uuid::new_v4()),
        prompts,
        question_ids,
        answers,
    })
}

/// Ask the user each mid-turn async question via RustCode's question card,
/// then deliver the collected reply back to the active Codex turn via
/// `turn/steer`.
pub(super) async fn ask_async_user(
    peer: Arc<RpcPeer>,
    state: Arc<Mutex<State>>,
    out: OutputSender,
    batch: AsyncQuestionBatch,
    cancel: tokio_util::sync::CancellationToken,
) {
    let mut direct_images = Vec::new();
    let mut answers = Vec::with_capacity(batch.prompts.len());
    for (index, prompt) in batch.prompts.iter().enumerate() {
        let mut request = crate::acp::questions::numbered(
            crate::acp::questions::question_permission_request(
                "",
                &format!("{}:{index}", batch.item_id),
                prompt,
            ),
            index,
            batch.prompts.len(),
        );
        if let Some(meta) = request
            .meta
            .as_mut()
            .and_then(|meta| meta.get_mut("rustcode"))
            .and_then(Value::as_object_mut)
        {
            meta.insert("asyncFollowUp".to_owned(), Value::Bool(true));
            let session_id = lock(&state).question_store_session.clone();
            let stored = session_id
                .as_deref()
                .and_then(|id| crate::harness::follow_up::Store::for_session(id).ok())
                .and_then(|store| store.delivery(&batch.delivery_id).ok().flatten())
                .is_some_and(|record| record.delivery_id == batch.delivery_id);
            if stored {
                meta.insert("followUpDeliveryId".to_owned(), json!(batch.delivery_id));
            }
        }
        let (reply, mut answer) = oneshot::channel();
        let (registered, mut registration) = oneshot::channel();
        let session_id = lock(&state).question_store_session.clone();
        let store = session_id
            .as_deref()
            .and_then(|id| crate::harness::follow_up::Store::for_session(id).ok());
        let tool_call_id = format!("question:{}:{index}", batch.item_id);
        let sent = {
            let guard = lock(&state);
            let active = !cancel.is_cancelled()
                && guard.waiter.is_some()
                && !guard.cancel_requested
                && guard
                    .turn_id
                    .as_deref()
                    .is_none_or(|id| id == batch.turn_id.as_str());
            active
                && out
                    .send(Output::Permission {
                        request,
                        reply,
                        cancellation: Some(PermissionCancellation {
                            cancel: cancel.clone(),
                            registered,
                        }),
                    })
                    .is_ok()
        };
        let mut images = Vec::new();
        let reply = if sent {
            tokio::select! {
                biased;
                response = &mut answer => response
                    .ok()
                    .map(|response| crate::acp::questions::reply_with_images(&response, prompt, &mut images)),
                stored = async {
                    match &store {
                        Some(store) => store.wait_for_answer(&batch.delivery_id, &tool_call_id).await,
                        None => std::future::pending().await,
                    }
                } => stored.map(|answer| answer.map(QuestionReply::Custom)),
                () = cancel.cancelled() => {
                    registration.close();
                    if registration.try_recv().is_ok() {
                        answer.await.ok().map(|response| crate::acp::questions::reply_with_images(&response, prompt, &mut images))
                    } else {
                        None
                    }
                },
            }
        } else {
            None
        };
        if let Some(store) = store.as_ref() {
            match &reply {
                Some(Some(QuestionReply::Options(labels))) => {
                    let _ = store.answer(&batch.delivery_id, &tool_call_id, &labels.join(", "));
                }
                Some(Some(QuestionReply::Custom(text))) if !text.trim().is_empty() => {
                    let _ = store.answer_with(&batch.delivery_id, &tool_call_id, None, |saved| {
                        saved.extend_from_slice(&images);
                        Ok(text.clone())
                    });
                }
                Some(None) => {
                    let _ = store.dismiss(&batch.delivery_id, &tool_call_id);
                }
                _ => {}
            }
        }
        direct_images.extend(images);
        let stored = store
            .as_ref()
            .and_then(|store| store.delivery(&batch.delivery_id).ok().flatten())
            .filter(|record| record.delivery_id == batch.delivery_id);
        let reply = match stored {
            Some(record) if record.phase == crate::harness::follow_up::Phase::Dismissed => {
                Some(None)
            }
            Some(record) => record
                .questions
                .iter()
                .find(|question| {
                    question
                        .request
                        .pointer("/toolCall/toolCallId")
                        .and_then(Value::as_str)
                        == Some(tool_call_id.as_str())
                })
                .and_then(|question| question.answer.clone())
                .map(|answer| Some(Some(QuestionReply::Custom(answer))))
                .unwrap_or(reply),
            None => reply,
        };
        if matches!(&reply, Some(None)) {
            let mut guard = lock(&state);
            guard
                .pending_async_questions
                .retain(|pending| pending.item_id != batch.item_id);
        }
        let Some(Some(reply)) = reply else {
            return;
        };
        let given = match reply {
            QuestionReply::Options(labels) => labels.join(", "),
            QuestionReply::Custom(text) => text,
        };
        if given.trim().is_empty() {
            return;
        }
        if let Some(pending) = lock(&state)
            .pending_async_questions
            .iter_mut()
            .find(|pending| pending.item_id == batch.item_id)
            && let Some(answer) = pending.answers.get_mut(index)
        {
            *answer = Some(given.clone());
        }
        answers.push((
            batch
                .question_ids
                .get(index)
                .cloned()
                .unwrap_or_else(|| index.to_string()),
            prompt.text.clone(),
            given,
        ));
    }
    if cancel.is_cancelled() {
        return;
    }
    let still_active = {
        let guard = lock(&state);
        guard.waiter.is_some()
            && !guard.cancel_requested
            && guard
                .turn_id
                .as_deref()
                .is_none_or(|id| id == batch.turn_id.as_str())
    };
    if !still_active {
        return;
    }
    let mut steering_store = None;
    if let Some(session_id) = lock(&state).question_store_session.clone()
        && let Ok(store) = crate::harness::follow_up::Store::for_session(&session_id)
    {
        match store.delivery(&batch.delivery_id) {
            Ok(Some(record)) => {
                direct_images.extend(record.images);
                if let Err(error) = store.mark_steering(&batch.delivery_id, &batch.item_id) {
                    crate::dbg_log!("could not record Codex question delivery: {error}");
                    return;
                }
                steering_store = Some(store);
            }
            Ok(None) => {}
            Err(error) => {
                crate::dbg_log!("could not read Codex question delivery: {error}");
                return;
            }
        }
    }
    let text = format_async_answers(&answers);
    let input = crate::harness::follow_up::answer_blocks(
        vec![ContentBlock::Text(TextContent::new(text))],
        &direct_images,
    );
    match peer
        .request_within(
            "turn/steer",
            json!({
                "threadId": batch.thread_id,
                "input": super::input_items(&input),
                "expectedTurnId": batch.turn_id,
            }),
            STEER_TIMEOUT,
        )
        .await
    {
        Ok(_) => {
            if let Some(store) = steering_store
                && let Err(error) = store.confirm_steer(&batch.delivery_id, &batch.item_id)
            {
                crate::dbg_log!("could not confirm Codex answer: {error}");
            }
            lock(&state)
                .pending_async_questions
                .retain(|pending| pending.item_id != batch.item_id);
        }
        Err(error) => crate::dbg_log!("Codex async question steer failed: {}", error.describe()),
    }
}

fn format_async_answers(answers: &[(String, String, String)]) -> String {
    if answers.len() == 1 {
        return answers[0].2.clone();
    }
    answers
        .iter()
        .map(|(id, question, answer)| format!("{question} [{id}]: {answer}"))
        .collect::<Vec<_>>()
        .join("\n")
}
