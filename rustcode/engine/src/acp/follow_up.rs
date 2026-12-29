use agent_client_protocol::schema::v1::{RequestPermissionOutcome, RequestPermissionResponse};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::controller::{QuestionPrompt, QuestionReply};
use crate::harness::follow_up::{AnswerResult, Record, Store};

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
        .delivery(&request.delivery_id)
        .map_err(|error| agent_client_protocol::Error::internal_error().data(error.to_string()))?
        .ok_or_else(|| invalid("question batch was not registered".to_owned()))?;
    if request.tool_call_id == format!("question:recover:{}", request.delivery_id) {
        let selected_answer = request
            .response
            .meta
            .as_ref()
            .and_then(|meta| meta.get("rustcode"))
            .and_then(|meta| meta.get("answer"));
        let resume = match &request.response.outcome {
            RequestPermissionOutcome::Cancelled => false,
            RequestPermissionOutcome::Selected(selected)
                if selected.option_id.0.as_ref() == "question_cancel" =>
            {
                false
            }
            RequestPermissionOutcome::Selected(selected)
                if matches!(
                    selected.option_id.0.as_ref(),
                    "question_option_0" | "question_custom"
                ) && selected_answer.is_none_or(|answer| {
                    answer.as_object().is_some_and(|object| object.len() == 1)
                        && answer.get("options")
                            == Some(&serde_json::json!(["Continue with saved answers"]))
                }) && (selected.option_id.0.as_ref() != "question_custom"
                    || selected_answer.is_some()) =>
            {
                true
            }
            _ => {
                return Err(invalid(
                    "choose whether to continue with the saved answers".to_owned(),
                ));
            }
        };
        return store
            .decide_recovery(&request.delivery_id, &request.tool_call_id, resume)
            .map_err(|error| {
                agent_client_protocol::Error::internal_error().data(error.to_string())
            });
    }
    if record.delivery_id != request.delivery_id {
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
    let response = serde_json::to_vec(&request.response)
        .map_err(|error| agent_client_protocol::Error::internal_error().data(error.to_string()))?;
    let fingerprint = format!("{:x}", Sha256::digest(response));
    store
        .answer_with(
            &request.delivery_id,
            &request.tool_call_id,
            Some(&fingerprint),
            |images| {
                let reply = super::questions::reply_with_images(&request.response, &prompt, images)
                    .ok_or_else(|| {
                        std::io::Error::new(
                            std::io::ErrorKind::InvalidInput,
                            "invalid question answer",
                        )
                    })?;
                match reply {
                    QuestionReply::Options(options)
                        if !options.is_empty()
                            && (prompt.multiple || options.len() == 1)
                            && options.iter().all(|option| prompt.options.contains(option)) =>
                    {
                        Ok(options.join(", "))
                    }
                    QuestionReply::Custom(text) if !text.trim().is_empty() => Ok(text),
                    _ => Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        "invalid question answer",
                    )),
                }
            },
        )
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::InvalidInput {
                invalid(error.to_string())
            } else {
                agent_client_protocol::Error::internal_error().data(error.to_string())
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::harness::follow_up::{Phase, Question};
    use serde_json::json;

    #[test]
    fn repeated_answer_replays_after_delivery_without_reopening_it() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::in_directory(dir.path());
        let question = Question {
            item_id: "message".into(),
            id: "database".into(),
            request: json!({"toolCall": {"toolCallId": "question:message:database",
                "rawInput": {"question": "Database?", "options": ["SQLite", "Postgres"]}}}),
            answer: None,
        };
        store
            .register("turn", "delivery", vec![question.clone()])
            .unwrap();
        store.complete("turn", &[question], true).unwrap();
        let request = |option| AnswerRequest {
            session_id: "session".into(),
            delivery_id: "delivery".into(),
            tool_call_id: "question:message:database".into(),
            response: serde_json::from_value(json!({"outcome": {
                "outcome": "selected", "optionId": option
            }}))
            .unwrap(),
        };
        assert_eq!(
            answer(&store, &request("question_option_0")).unwrap().0,
            AnswerResult::Accepted
        );
        store.finish_answered("delivery").unwrap().unwrap();
        let (replayed, record) = answer(&store, &request("question_option_0")).unwrap();
        assert_eq!(replayed, AnswerResult::Replayed);
        assert_eq!(record.phase, Phase::Finished);
        assert_eq!(record.questions[0].answer.as_deref(), Some("SQLite"));
        assert_eq!(
            answer(&store, &request("question_option_1")).unwrap().0,
            AnswerResult::Conflict
        );
    }

    #[test]
    fn recovery_accepts_the_same_explicit_choice_from_desktop_and_phone() {
        for phone in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let store = Store::in_directory(dir.path());
            let question = Question {
                item_id: "message".into(),
                id: "database".into(),
                request: json!({"toolCall": {"toolCallId": "question:message:database",
                    "rawInput": {"question": "Database?", "options": ["SQLite"]}}}),
                answer: None,
            };
            store
                .register("turn", "delivery", vec![question.clone()])
                .unwrap();
            store
                .answer("delivery", "question:message:database", "SQLite")
                .unwrap();
            store.mark_steering("delivery", "message").unwrap();
            let record = store.complete("turn", &[question], true).unwrap();
            let tool_call_id = record.visible_questions()[0].request["toolCall"]["toolCallId"]
                .as_str()
                .unwrap()
                .to_owned();
            let response = if phone {
                json!({"outcome": {"outcome": "selected", "optionId": "question_custom"},
                    "_meta": {"rustcode": {"answer": {"options": ["Continue with saved answers"]}}}})
            } else {
                json!({"outcome": {"outcome": "selected", "optionId": "question_option_0"}})
            };
            let request = AnswerRequest {
                session_id: "session".into(),
                delivery_id: "delivery".into(),
                tool_call_id,
                response: serde_json::from_value(response).unwrap(),
            };
            let (result, resumed) = answer(&store, &request).unwrap();
            assert_eq!(result, AnswerResult::Accepted);
            assert_eq!(resumed.phase, Phase::FollowUp);
            assert_eq!(resumed.questions[0].answer.as_deref(), Some("SQLite"));
            assert_eq!(answer(&store, &request).unwrap().0, AnswerResult::Replayed);
        }
    }
}
