use std::path::PathBuf;

use agent_client_protocol::Error;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::data_store::{self, Receipt, ReceiptRow};
use crate::harness::follow_up::ClaimError;

const ACTION: &str = "queued_prompt";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ReceiptRequest {
    pub(super) session_id: String,
    delivery_id: String,
    #[serde(default)]
    pub(super) prepare: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Missing,
    Ready,
    Claimed,
    Finished,
}

pub(super) struct Delivery {
    path: PathBuf,
    row: ReceiptRow,
    session_id: String,
    follow_up: Option<crate::harness::follow_up::ClaimedDelivery>,
}

impl Delivery {
    pub(super) fn id(&self) -> &str {
        &self.row.client_request_id
    }

    pub(super) fn is_follow_up(&self) -> bool {
        self.follow_up.is_some()
    }

    pub(super) fn answer_blocks(
        &self,
        prompt: Vec<agent_client_protocol::schema::v1::ContentBlock>,
    ) -> Vec<agent_client_protocol::schema::v1::ContentBlock> {
        match &self.follow_up {
            Some(delivery) => crate::harness::follow_up::answer_blocks(prompt, &delivery.images),
            None => prompt,
        }
    }

    fn new(path: PathBuf, session_id: &str, delivery_id: &str) -> Self {
        Self {
            path,
            row: ReceiptRow {
                caller: format!("acp:{session_id}"),
                client_request_id: delivery_id.to_owned(),
                action: ACTION.to_owned(),
                args_hash: String::new(),
                result_json: json!(Status::Ready).to_string(),
            },
            session_id: session_id.to_owned(),
            follow_up: None,
        }
    }

    fn status(&self) -> Result<Status, String> {
        match data_store::check_receipt_at(
            &self.path,
            &self.row.caller,
            &self.row.client_request_id,
            ACTION,
            "",
        )? {
            Receipt::None => Ok(Status::Missing),
            Receipt::Replay { result, .. } => {
                serde_json::from_value(result).map_err(|error| error.to_string())
            }
            Receipt::Conflict => Err("delivery id already in use".to_owned()),
        }
    }

    fn prepare(&self) -> Result<Status, String> {
        data_store::record_receipt_at(&self.path, &self.row)?;
        self.status()
    }

    fn advance(&mut self, status: Status) -> Result<(), String> {
        data_store::advance_receipt_at(&self.path, &mut self.row, &json!(status))
    }

    pub(super) fn claim(
        &mut self,
        on_unconfirmed: impl FnOnce(agent_client_protocol::schema::v1::SessionUpdate),
    ) -> Result<Option<agent_client_protocol::schema::v1::SessionUpdate>, Error> {
        let claimed = crate::harness::follow_up::claim_delivery(&self.session_id, self.id())
            .map_err(|error| claim_error(error, self.id()))?;
        self.claim_registered(claimed, on_unconfirmed)
    }

    fn claim_registered(
        &mut self,
        claimed: Option<(
            agent_client_protocol::schema::v1::SessionUpdate,
            crate::harness::follow_up::ClaimedDelivery,
        )>,
        on_unconfirmed: impl FnOnce(agent_client_protocol::schema::v1::SessionUpdate),
    ) -> Result<Option<agent_client_protocol::schema::v1::SessionUpdate>, Error> {
        if self.advance(Status::Claimed).is_err() {
            if let Some((_, owner)) = claimed {
                match owner.unconfirm() {
                    Ok(Some(update)) => on_unconfirmed(update),
                    Ok(None) => {}
                    Err(error) => crate::dbg_log!("could not recover a question delivery: {error}"),
                }
            }
            return Err(Error::invalid_params().data("queued prompt receipt is not ready"));
        }
        if let Some((update, owner)) = claimed {
            self.follow_up = Some(owner);
            Ok(Some(update))
        } else {
            Ok(None)
        }
    }

    pub(super) fn finish(mut self) -> Option<agent_client_protocol::schema::v1::SessionUpdate> {
        if let Err(error) = self.advance(Status::Finished) {
            crate::dbg_log!("could not finish a queued prompt receipt: {error}");
            return self.unconfirm();
        }
        match self.follow_up.take()?.finish() {
            Ok(update) => update,
            Err(error) => {
                crate::dbg_log!("could not recover a question delivery: {error}");
                None
            }
        }
    }

    pub(super) fn finish_failed(
        mut self,
    ) -> Option<agent_client_protocol::schema::v1::SessionUpdate> {
        if self.follow_up.is_some() {
            self.unconfirm()
        } else {
            self.finish()
        }
    }

    fn unconfirm(&mut self) -> Option<agent_client_protocol::schema::v1::SessionUpdate> {
        if let Some(claim) = self.follow_up.take() {
            match claim.unconfirm() {
                Ok(update) => update,
                Err(error) => {
                    crate::dbg_log!("could not recover a question delivery: {error}");
                    None
                }
            }
        } else {
            None
        }
    }
}

fn claim_error(error: ClaimError, delivery_id: &str) -> Error {
    match error {
        ClaimError::AlreadyClaimed => Error::invalid_params().data(json!({
            "code": "follow_up_already_claimed",
            "deliveryId": delivery_id,
        })),
        ClaimError::Storage(error) => Error::invalid_params().data(error.to_string()),
    }
}

fn store() -> Result<PathBuf, Error> {
    data_store::data_path().ok_or_else(|| Error::internal_error().data("no config directory"))
}

pub(super) fn claim_follow_up(
    session_id: &str,
    delivery_id: &str,
    on_unconfirmed: impl FnOnce(agent_client_protocol::schema::v1::SessionUpdate),
) -> Result<
    Option<(
        Delivery,
        Option<agent_client_protocol::schema::v1::SessionUpdate>,
    )>,
    Error,
> {
    let mut delivery = Delivery::new(store()?, session_id, parse_id(delivery_id)?);
    let status = delivery
        .prepare()
        .map_err(|error| Error::internal_error().data(error))?;
    if status != Status::Ready {
        return Ok(None);
    }
    let update = match delivery.claim(on_unconfirmed) {
        Ok(update) => update,
        Err(_) => return Ok(None),
    };
    Ok(Some((delivery, update)))
}

pub(super) fn receipt(request: ReceiptRequest) -> Result<Value, Error> {
    let delivery = Delivery::new(
        store()?,
        &request.session_id,
        parse_id(&request.delivery_id)?,
    );
    let status = if request.prepare {
        delivery.prepare()
    } else {
        delivery.status()
    }
    .map_err(|error| Error::internal_error().data(error))?;
    Ok(json!({ "status": status }))
}

pub(super) fn from_meta(
    session_id: &str,
    meta: Option<&serde_json::Map<String, Value>>,
) -> Result<Option<Delivery>, Error> {
    let Some(value) = meta
        .and_then(|meta| meta.get("rustcode"))
        .and_then(|rustcode| rustcode.get("queuedPromptDeliveryId"))
    else {
        return Ok(None);
    };
    let delivery_id = parse_id(value.as_str().unwrap_or_default())?;
    Ok(Some(Delivery::new(store()?, session_id, delivery_id)))
}

fn parse_id(value: &str) -> Result<&str, Error> {
    if super::valid_acp_session_id(value) {
        Ok(value)
    } else {
        Err(Error::invalid_params().data("invalid queued prompt delivery id"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_queued_prompt_has_one_claim_and_its_receipt_survives_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.sqlite");
        let id = "queued-1";
        let open = || Delivery::new(path.clone(), "thread-a", id);

        assert!(open().claim(|_| {}).is_err());
        assert_eq!(open().prepare().unwrap(), Status::Ready);
        let mut winner = open();
        let _ = winner.claim(|_| {}).unwrap();
        assert_eq!(open().status().unwrap(), Status::Claimed);
        assert_eq!(open().prepare().unwrap(), Status::Claimed);
        assert!(open().claim(|_| {}).is_err());

        let _ = winner.finish();
        assert_eq!(open().status().unwrap(), Status::Finished);
        assert!(open().claim(|_| {}).is_err());
        let other_thread = Delivery::new(path, "thread-b", id);
        assert_eq!(other_thread.status().unwrap(), Status::Missing);
    }

    #[test]
    fn concurrent_and_finished_follow_ups_report_the_same_delivery() {
        use crate::harness::follow_up::{Question, Store};
        let dir = tempfile::tempdir().unwrap();
        let open = || Store::in_directory(dir.path());
        let question = Question {
            item_id: "message".into(),
            id: "database".into(),
            request: json!({"toolCall": {"toolCallId": "question:message:database"}}),
            answer: None,
        };
        open()
            .register("turn", "delivery", vec![question.clone()])
            .unwrap();
        open().complete("turn", &[question], true).unwrap();
        open()
            .answer("delivery", "question:message:database", "SQLite")
            .unwrap();
        let (_, owner) = open().claim_delivery("delivery").unwrap().unwrap();
        let check = || {
            let error = open().claim_delivery("delivery").err().unwrap();
            assert_eq!(
                claim_error(error, "delivery").data,
                Some(json!({"code": "follow_up_already_claimed", "deliveryId": "delivery"}))
            );
        };
        check();
        assert!(owner.finish().unwrap().is_some());
        check();
    }

    #[test]
    fn receipt_failures_publish_the_saved_answer_for_recovery() {
        use crate::harness::follow_up::{Phase, Question, Store};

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
        store.complete("turn", &[question], true).unwrap();
        let claimed = Store::in_directory(dir.path())
            .claim_delivery("delivery")
            .unwrap();
        let mut delivery = Delivery::new(dir.path().join("data.sqlite"), "thread", "delivery");
        let mut published = None;
        assert!(
            delivery
                .claim_registered(claimed, |update| published = Some(update))
                .is_err()
        );
        let saved = store.delivery("delivery").unwrap().unwrap();
        assert_eq!(saved.phase, Phase::Unconfirmed);
        assert_eq!(saved.questions[0].answer.as_deref(), Some("SQLite"));
        let update = serde_json::to_value(published.expect("recovery is published")).unwrap();
        assert!(update["_meta"]["rustcode"]["followUpQuestions"].is_array());

        let (_, retry) = store
            .decide_recovery("delivery", "question:recover:delivery", true)
            .unwrap();
        let mut delivery =
            Delivery::new(dir.path().join("data.sqlite"), "thread", &retry.delivery_id);
        assert_eq!(delivery.prepare().unwrap(), Status::Ready);
        let claimed = Store::in_directory(dir.path())
            .claim_delivery(&retry.delivery_id)
            .unwrap();
        let _ = delivery.claim_registered(claimed, |_| {}).unwrap();
        delivery.path = dir.path().to_owned();
        let update =
            serde_json::to_value(delivery.finish().expect("recovery is published")).unwrap();
        assert!(update["_meta"]["rustcode"]["followUpQuestions"].is_array());
        let saved = store.delivery(&retry.delivery_id).unwrap().unwrap();
        assert_eq!(saved.phase, Phase::Unconfirmed);
        assert_eq!(saved.questions[0].answer.as_deref(), Some("SQLite"));
    }
}
