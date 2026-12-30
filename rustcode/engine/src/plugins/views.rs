use crate::acp::clients::SessionClients;
use crate::manage::{Approval, MANAGE_CAPABILITIES};
use crate::orchestration::tool_socket::CallAnswer;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

#[derive(
    Debug, Clone, serde::Serialize, serde::Deserialize, agent_client_protocol::JsonRpcNotification,
)]
#[notification(method = "_rustcode/model/changed")]
#[serde(rename_all = "camelCase")]
struct ModelChange {
    session_id: String,
    event: String,
    source: Option<String>,
}

fn source(value: &Value) -> Option<String> {
    super::model_path(std::path::Path::new(""), value).ok()?;
    let version = value["version"].as_u64()?;
    (version <= 999_999_999)
        .then(|| format!("{} {version}", value["design"].as_str().unwrap_or_default()))
}

fn notify(clients: &SessionClients, event: &str, source: Option<String>) -> bool {
    clients
        .notify(ModelChange {
            session_id: clients.session_id().into(),
            event: event.into(),
            source,
        })
        .is_ok()
}

fn view(args: &Value) -> Result<(&str, Option<String>), &'static str> {
    let view = args["view"]
        .as_str()
        .filter(|v| matches!(*v, "panel" | "inline"))
        .ok_or("Choose arguments.view panel or inline")?;
    let model = if args.get("design").is_some() || args.get("version").is_some() {
        Some(source(args).ok_or("Provide a design ID and a positive version together")?)
    } else {
        None
    };
    Ok((view, model))
}

pub(crate) async fn answer(
    args: &Value,
    clients: Option<&SessionClients>,
    approval: Approval,
    cancel: &CancellationToken,
) -> CallAnswer {
    if args["name"] == super::ID && args["action"] == "show" {
        let (mode, model) = match view(&args["arguments"]) {
            Ok(view) => view,
            Err(error) => return CallAnswer::failure(error),
        };
        if !clients.is_some_and(|c| c.app_attached() && notify(c, mode, model)) {
            return CallAnswer::failure(
                "No RustCode window attached. Include the saved rustcode-3d block in your reply.",
            );
        }
        return CallAnswer { success: true, content: json!({"requested":mode,"next":"Save meaningful intermediate revisions with draw or resize to update the live view. Include the saved rustcode-3d block in the final reply."}).to_string() };
    }
    let updates = clients.filter(|_| {
        args["name"] == super::ID
            && args["action"] == "call"
            && matches!(args["tool"].as_str(), Some("draw" | "resize"))
    });
    if let Some(c) = updates {
        notify(c, "building", None);
    }
    let answer = crate::manage::answer(MANAGE_CAPABILITIES, args, approval, cancel).await;
    if let Some(c) = updates {
        let model = serde_json::from_str::<Value>(&answer.content)
            .ok()
            .and_then(|v| source(&v));
        notify(
            c,
            if model.is_some() {
                "saved"
            } else {
                "unavailable"
            },
            model,
        );
    }
    CallAnswer {
        success: answer.success,
        content: answer.content,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn live_view_can_wait_or_open_a_saved_revision() {
        assert_eq!(view(&json!({"view":"inline"})), Ok(("inline", None)));
        assert_eq!(
            view(&json!({"view":"panel","design":"sample-abc","version":2})),
            Ok(("panel", Some("sample-abc 2".into())))
        );
        for bad in [
            json!({"view":"window"}),
            json!({"view":"panel","design":"../other","version":1}),
            json!({"view":"panel","version":1}),
            json!({"view":"inline","design":"x","version":0}),
        ] {
            assert!(view(&bad).is_err());
        }
    }
}
