//! Approvals a thread's access level covers, answered by the engine.
//!
//! The app used to answer them, so a thread at Full access stopped at its next
//! tool call once the computer showing it went to sleep. The level is kept only
//! from a client that also reports changes made while a turn runs
//! (`_meta.rustcode.accessUpdates` on a prompt, then `_rustcode/session/access`):
//! for any other client every approval is still sent to it, so one that narrows
//! a thread mid-turn is never overruled. The rules match `autoAnswer` in
//! `apps/desktop/src/state/permissions.ts`.

use agent_client_protocol::schema::v1::{
    PermissionOptionKind, RequestPermissionOutcome, RequestPermissionRequest,
    RequestPermissionResponse, SelectedPermissionOutcome, ToolKind,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::{Clients, SessionClients};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum LiveAccess {
    Ask,
    Edits,
    Full,
}

impl LiveAccess {
    fn name(self) -> &'static str {
        match self {
            Self::Ask => "ask",
            Self::Edits => "edits",
            Self::Full => "full",
        }
    }

    fn covers(self, kind: ToolKind) -> bool {
        match self {
            Self::Ask => matches!(kind, ToolKind::Read | ToolKind::Search | ToolKind::Think),
            Self::Edits => matches!(
                kind,
                ToolKind::Read
                    | ToolKind::Search
                    | ToolKind::Think
                    | ToolKind::Edit
                    | ToolKind::Move
                    | ToolKind::Fetch
            ),
            Self::Full => true,
        }
    }
}

/// `_rustcode/session/access`: the user changed what a thread may do without
/// asking, which applies to the turn already running.
#[derive(Debug, Clone, Serialize, Deserialize, agent_client_protocol::JsonRpcRequest)]
#[request(method = "_rustcode/session/access", response = serde_json::Value)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionAccessRequest {
    pub session_id: String,
    pub access: LiveAccess,
}

/// The kind of the call that asks. The built-in harness sends none, and its
/// title starts with the tool's name.
fn kind_of(request: &RequestPermissionRequest) -> ToolKind {
    let fields = &request.tool_call.fields;
    if let Some(kind) = fields.kind.filter(|kind| *kind != ToolKind::Other) {
        return kind;
    }
    let title = fields.title.as_deref().unwrap_or_default();
    match title.split_whitespace().next().unwrap_or_default() {
        "replace_file_content"
        | "multi_replace_file_content"
        | "write_to_file"
        | "write_file_chunk"
        | "copy_file" => ToolKind::Edit,
        "move_file" => ToolKind::Move,
        "view_file" => ToolKind::Read,
        "delete_file" => ToolKind::Delete,
        "run_command" => ToolKind::Execute,
        _ => ToolKind::Other,
    }
}

/// The answer `access` gives `request`, or `None` when the user has to: for
/// what it does not cover, and at every level for a question, a secret and a
/// plan review.
fn covered(
    request: &RequestPermissionRequest,
    access: LiveAccess,
) -> Option<RequestPermissionResponse> {
    let only_the_user = request
        .meta
        .as_ref()
        .and_then(|meta| meta.get("rustcode"))
        .and_then(|rustcode| rustcode.get("kind"))
        .and_then(Value::as_str)
        .is_some_and(|kind| matches!(kind, "question" | "secret"));
    let kind = kind_of(request);
    if only_the_user || kind == ToolKind::SwitchMode || !access.covers(kind) {
        return None;
    }
    let find = |kind| request.options.iter().find(|option| option.kind == kind);
    let option = find(PermissionOptionKind::AllowOnce)
        .or_else(|| find(PermissionOptionKind::AllowAlways))?;
    Some(RequestPermissionResponse::new(
        RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(
            option.option_id.clone(),
        )),
    ))
}

impl Clients {
    /// Keep the access a prompt was sent with, and whether the engine may
    /// answer at it.
    pub(crate) fn prompt_access(&self, session_id: &str, meta: Option<&Map<String, Value>>) {
        let Some(rustcode) = meta.and_then(|meta| meta.get("rustcode")) else {
            return;
        };
        let Some(access) = rustcode.get("access").and_then(Value::as_str) else {
            return;
        };
        crate::sessions::save_session_access(session_id, access);
        let updates = rustcode.get("accessUpdates").and_then(Value::as_bool) == Some(true);
        let live = serde_json::from_value(Value::from(access))
            .ok()
            .filter(|_| updates);
        let mut registry = self.registry();
        match live {
            Some(live) => registry.live_access.insert(session_id.to_owned(), live),
            None => registry.live_access.remove(session_id),
        };
    }

    pub(crate) fn change_access(&self, request: &SessionAccessRequest) {
        crate::sessions::save_session_access(&request.session_id, request.access.name());
        self.registry()
            .live_access
            .insert(request.session_id.clone(), request.access);
    }
}

impl SessionClients {
    /// Approve a tool call: at once when the thread's access covers it,
    /// whether or not a client is there, else by asking one.
    pub(crate) async fn approve_tool(
        &self,
        request: RequestPermissionRequest,
    ) -> Result<RequestPermissionResponse, agent_client_protocol::Error> {
        let access = self
            .clients
            .registry()
            .live_access
            .get(&self.session_id)
            .copied();
        if let Some(answer) = access.and_then(|access| covered(&request, access)) {
            return Ok(answer);
        }
        let session_scoped = request
            .meta
            .as_ref()
            .and_then(|meta| meta.get("rustcode"))
            .is_some_and(|meta| meta["kind"] == "secret" && meta["secretReceipt"] == true);
        self.request_scoped_approval(request, session_scoped).await
    }
}

#[cfg(test)]
mod tests {
    use agent_client_protocol::schema::v1::{
        PermissionOption, ToolCallUpdate, ToolCallUpdateFields,
    };
    use futures_util::FutureExt;
    use serde_json::json;

    use super::*;

    fn request(kind: ToolKind) -> RequestPermissionRequest {
        RequestPermissionRequest::new(
            "thread",
            ToolCallUpdate::new("call", ToolCallUpdateFields::new().kind(kind)),
            vec![
                PermissionOption::new("always", "Always", PermissionOptionKind::AllowAlways),
                PermissionOption::new("once", "Once", PermissionOptionKind::AllowOnce),
                PermissionOption::new("no", "No", PermissionOptionKind::RejectOnce),
            ],
        )
    }

    fn prompt(clients: &Clients, rustcode: Value) {
        let meta = Map::from_iter([("rustcode".to_owned(), rustcode)]);
        clients.prompt_access("thread", Some(&meta));
    }

    /// What the engine answers with no client attached; `None` is a wait.
    fn answer(clients: &Clients, request: RequestPermissionRequest) -> Option<String> {
        let response = clients
            .session("thread")
            .approve_tool(request)
            .now_or_never()?;
        match response.expect("answered").outcome {
            RequestPermissionOutcome::Selected(selected) => Some(selected.option_id.0.to_string()),
            _ => None,
        }
    }

    #[test]
    fn full_access_is_answered_with_no_client_until_it_is_narrowed() {
        let clients = Clients::default();
        prompt(&clients, json!({"access": "full", "accessUpdates": true}));
        let run = || request(ToolKind::Execute);
        assert_eq!(answer(&clients, run()).as_deref(), Some("once"));

        clients.change_access(&SessionAccessRequest {
            session_id: "thread".to_owned(),
            access: LiveAccess::Ask,
        });
        assert_eq!(answer(&clients, run()), None);
        let read = request(ToolKind::Read);
        assert_eq!(answer(&clients, read).as_deref(), Some("once"));
    }

    #[test]
    fn a_client_that_does_not_report_changes_is_always_asked() {
        let clients = Clients::default();
        prompt(&clients, json!({"access": "full", "accessUpdates": true}));
        prompt(&clients, json!({"access": "full"}));
        assert_eq!(answer(&clients, request(ToolKind::Execute)), None);
    }

    #[test]
    fn each_level_covers_what_the_app_says_and_never_what_only_the_user_answers() {
        for (access, kind, allowed) in [
            (LiveAccess::Ask, ToolKind::Search, true),
            (LiveAccess::Ask, ToolKind::Fetch, false),
            (LiveAccess::Ask, ToolKind::Edit, false),
            (LiveAccess::Edits, ToolKind::Edit, true),
            (LiveAccess::Edits, ToolKind::Delete, false),
            (LiveAccess::Edits, ToolKind::Execute, false),
            (LiveAccess::Edits, ToolKind::Other, false),
            (LiveAccess::Full, ToolKind::Other, true),
            (LiveAccess::Full, ToolKind::SwitchMode, false),
        ] {
            let answer = covered(&request(kind), access);
            assert_eq!(answer.is_some(), allowed, "{access:?} {kind:?}");
        }
        for kind in ["question", "secret"] {
            let meta = Map::from_iter([("rustcode".to_owned(), json!({ "kind": kind }))]);
            let asked = request(ToolKind::Other).meta(meta);
            assert!(covered(&asked, LiveAccess::Full).is_none(), "{kind}");
        }
    }
}
