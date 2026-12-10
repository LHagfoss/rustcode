//! Which computers list a thread (`docs/acp.md`, `_rustcode/session/show`).
//!
//! A thread is listed on the computer it runs on and on no other, unless it
//! says otherwise for one by fleet id. The marks live with the thread, so any
//! paired computer can show or hide it on any other, and are carried as
//! `_meta.rustcode.shownOn` on `session/list` and `session_info_update`.

use agent_client_protocol::schema::v1::{SessionInfoUpdate, SessionUpdate};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const MAX_MACHINE_ID_BYTES: usize = 128;

/// `_rustcode/session/show`.
#[derive(
    Debug, Clone, serde::Serialize, serde::Deserialize, agent_client_protocol::JsonRpcRequest,
)]
#[request(method = "_rustcode/session/show", response = serde_json::Value)]
pub(crate) struct ShowRequest {
    #[serde(alias = "sessionId")]
    pub session_id: String,
    /// The fleet id of the computer whose list this is about.
    pub machine: String,
    pub shown: bool,
}

/// `session/list`'s `_meta.rustcode.shownOn`: an empty map says this engine
/// keeps marks and the thread has none.
pub(crate) fn list_meta(metadata: Option<&rustcode_session::SessionMetadata>) -> Value {
    json!(
        metadata
            .map(|metadata| &metadata.shown_on)
            .cloned()
            .unwrap_or_default()
    )
}

pub(crate) fn show(
    params: Result<ShowRequest, agent_client_protocol::Error>,
) -> Result<Value, agent_client_protocol::Error> {
    let request = params?;
    let shown_on = set(&request.session_id, &request.machine, request.shown)
        .map_err(|message| agent_client_protocol::Error::invalid_params().data(message))?;
    Ok(json!({ "shownOn": shown_on }))
}

/// Show or hide a thread on one computer and tell every client.
fn set(session_id: &str, machine: &str, shown: bool) -> Result<BTreeMap<String, bool>, String> {
    if !rustcode_session::valid_session_id(session_id)
        || crate::sessions::get_active_session_dir(session_id).is_none()
    {
        return Err("no such thread".to_owned());
    }
    let machine = machine.trim();
    if machine.is_empty() || machine.len() > MAX_MACHINE_ID_BYTES {
        return Err("machine must be a fleet id".to_owned());
    }
    let shown_on = crate::sessions::save_session_shown_on(session_id, machine, shown)?;
    super::status::announce(session_id, update(&shown_on));
    Ok(shown_on)
}

fn update(shown_on: &BTreeMap<String, bool>) -> SessionUpdate {
    SessionUpdate::SessionInfoUpdate(SessionInfoUpdate::new().meta(serde_json::Map::from_iter([(
        "rustcode".to_owned(),
        json!({ "shownOn": shown_on }),
    )])))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mark_is_kept_per_computer_with_the_thread() {
        let id = crate::sessions::create_detached_session();
        assert_eq!(list_meta(None), json!({}));
        set(&id, "gw-a", true).unwrap();
        let marks = set(&id, "gw-b", false).unwrap();
        assert_eq!(json!(marks), json!({ "gw-a": true, "gw-b": false }));
        let marks = set(&id, "gw-a", false).unwrap();
        assert_eq!(json!(marks), json!({ "gw-a": false, "gw-b": false }));
        let value = serde_json::to_value(update(&marks)).unwrap();
        assert_eq!(value["_meta"]["rustcode"]["shownOn"]["gw-a"], false);
    }

    #[test]
    fn a_bad_thread_or_machine_is_refused() {
        let id = crate::sessions::create_detached_session();
        assert!(set("../escape", "gw-a", true).is_err());
        assert!(set(&id, " ", true).is_err());
        assert!(set(&id, &"x".repeat(MAX_MACHINE_ID_BYTES + 1), true).is_err());
    }
}
