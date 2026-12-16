use std::path::PathBuf;

use agent_client_protocol::Error;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::data_store::{self, Receipt, ReceiptRow};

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
}

impl Delivery {
    pub(super) fn id(&self) -> &str {
        &self.row.client_request_id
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

    pub(super) fn claim(&mut self) -> Result<(), Error> {
        self.advance(Status::Claimed)
            .map_err(|_| Error::invalid_params().data("queued prompt receipt is not ready"))
    }

    pub(super) fn finish(mut self) {
        if let Err(error) = self.advance(Status::Finished) {
            crate::dbg_log!("could not finish a queued prompt receipt: {error}");
        }
    }
}

fn store() -> Result<PathBuf, Error> {
    data_store::data_path().ok_or_else(|| Error::internal_error().data("no config directory"))
}

pub(super) fn claim_follow_up(
    session_id: &str,
    delivery_id: &str,
) -> Result<Option<Delivery>, Error> {
    let mut delivery = Delivery::new(store()?, session_id, parse_id(delivery_id)?);
    let status = delivery
        .prepare()
        .map_err(|error| Error::internal_error().data(error))?;
    if status != Status::Ready || delivery.claim().is_err() {
        return Ok(None);
    }
    Ok(Some(delivery))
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

        assert!(open().claim().is_err());
        assert_eq!(open().prepare().unwrap(), Status::Ready);
        let mut winner = open();
        winner.claim().unwrap();
        assert_eq!(open().status().unwrap(), Status::Claimed);
        assert_eq!(open().prepare().unwrap(), Status::Claimed);
        assert!(open().claim().is_err());

        winner.finish();
        assert_eq!(open().status().unwrap(), Status::Finished);
        assert!(open().claim().is_err());
        let other_thread = Delivery::new(path, "thread-b", id);
        assert_eq!(other_thread.status().unwrap(), Status::Missing);
    }
}
