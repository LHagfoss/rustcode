use agent_client_protocol::schema::v1::{RequestPermissionOutcome, RequestPermissionResponse};
use serde::Deserialize;
use serde_json::Value;

use crate::controller::{QuestionPrompt, QuestionReply};
use crate::harness::follow_up::{AnswerResult, Phase, Record, Store};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AnswerRequest {
    pub(super) session_id: String,
    pub(super) delivery_id: String,
    pub(super) tool_call_id: String,
    pub(super) response: RequestPermissionResponse,
}

pub(super) fn answer(
    store: &Store,
    request: &AnswerRequest,
) -> Result<(AnswerResult, Record), agent_client_protocol::Error> {
    let invalid = |message: String| agent_client_protocol::Error::invalid_params().data(message);
    let record = store
        .load()
        .map_err(|error| agent_client_protocol::Error::internal_error().data(error.to_string()))?
        .ok_or_else(|| invalid("question batch was not registered".to_owned()))?;
    if record.delivery_id != request.delivery_id
        || !matches!(record.phase, Phase::Active | Phase::FollowUp)
    {
        return Ok((AnswerResult::Conflict, record));
    }
    let question = record
        .questions
        .iter()
        .find(|question| {
            question
                .request
                .pointer("/toolCall/toolCallId")
                .and_then(Value::as_str)
                == Some(request.tool_call_id.as_str())
        })
        .ok_or_else(|| invalid("question was not registered".to_owned()))?;
    let dismissed = match &request.response.outcome {
        RequestPermissionOutcome::Cancelled => true,
        RequestPermissionOutcome::Selected(selected) => {
            selected.option_id.0.as_ref() == "question_cancel"
        }
        _ => false,
    };
    if dismissed {
        return store
            .dismiss(&request.delivery_id, &request.tool_call_id)
            .map_err(|error| {
                agent_client_protocol::Error::internal_error().data(error.to_string())
            });
    }
    let input = question
        .request
        .pointer("/toolCall/rawInput")
        .ok_or_else(|| invalid("question has no input".to_owned()))?;
    let strings = |name| {
        input
            .get(name)
            .and_then(Value::as_array)
            .map(|values| {
                values
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default()
    };
    let prompt = QuestionPrompt {
        header: input
            .get("header")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        text: input
            .get("question")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        options: strings("options"),
        descriptions: strings("descriptions"),
        multiple: input
            .get("multiple")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    };
    let reply = super::questions::question_reply(&request.response, &prompt)
        .ok_or_else(|| invalid("invalid question answer".to_owned()))?;
    let text = match reply {
        QuestionReply::Options(options)
            if !options.is_empty()
                && (prompt.multiple || options.len() == 1)
                && options.iter().all(|option| prompt.options.contains(option)) =>
        {
            options.join(", ")
        }
        QuestionReply::Custom(text) if !text.trim().is_empty() => text,
        _ => return Err(invalid("invalid question answer".to_owned())),
    };
    store
        .answer(&request.delivery_id, &request.tool_call_id, &text)
        .map_err(|error| agent_client_protocol::Error::internal_error().data(error.to_string()))
}
