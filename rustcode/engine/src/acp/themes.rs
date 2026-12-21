//! Themes over ACP (`docs/themes.md`, *ACP*): `_rustcode/themes` lists every
//! theme with its desktop tokens resolved, `_rustcode/themes/set` makes one
//! active, `_rustcode/themes/new` writes a user theme copied from another, and `_rustcode/themes/changed` tells the client when a theme file
//! or the active theme changed, so the app restyles live.

use crate::themes::{ThemesSnapshot, watch};
use std::path::PathBuf;

/// `_rustcode/themes`.
#[derive(
    Debug,
    Clone,
    Default,
    serde::Serialize,
    serde::Deserialize,
    agent_client_protocol::JsonRpcRequest,
)]
#[request(method = "_rustcode/themes", response = serde_json::Value)]
pub(crate) struct ThemesRequest {
    /// The client's project, whose `.rustcode/themes` are listed too.
    #[serde(default)]
    pub cwd: Option<PathBuf>,
}

/// `_rustcode/themes/set`: answers with the snapshot.
#[derive(
    Debug, Clone, serde::Serialize, serde::Deserialize, agent_client_protocol::JsonRpcRequest,
)]
#[request(method = "_rustcode/themes/set", response = serde_json::Value)]
pub(crate) struct SetThemeRequest {
    pub name: String,
    #[serde(default)]
    pub cwd: Option<PathBuf>,
}

/// `_rustcode/themes/new`: answers with the new file's `path`.
#[derive(
    Debug, Clone, serde::Serialize, serde::Deserialize, agent_client_protocol::JsonRpcRequest,
)]
#[request(method = "_rustcode/themes/new", response = serde_json::Value)]
pub(crate) struct NewThemeRequest {
    pub name: String,
    /// The theme to copy; the default theme when absent.
    #[serde(default)]
    pub from: Option<String>,
    #[serde(default)]
    pub cwd: Option<PathBuf>,
}

#[derive(
    Debug, Clone, serde::Serialize, serde::Deserialize, agent_client_protocol::JsonRpcRequest,
)]
#[request(method = "_rustcode/themes/edit", response = serde_json::Value)]
pub(crate) struct EditThemeRequest {
    pub cwd: Option<PathBuf>,
    pub edit: crate::themes::edit::Edit,
}

/// Theme requests run off the async runtime.
pub(crate) enum ThemeChange {
    Set(SetThemeRequest),
    New(NewThemeRequest),
    Edit(EditThemeRequest),
}

impl ThemeChange {
    pub(crate) fn answer(self) -> Result<serde_json::Value, agent_client_protocol::Error> {
        match self {
            Self::Set(request) => answer_set(request),
            Self::New(request) => answer_new(request),
            Self::Edit(request) => request
                .edit
                .apply(request.cwd.as_deref())
                .map(|entry| serde_json::json!(entry))
                .map_err(|message| agent_client_protocol::Error::invalid_params().data(message)),
        }
    }
}

/// `_rustcode/themes/changed`: the snapshot, as `_rustcode/themes` answers.
#[derive(
    Debug, Clone, serde::Serialize, serde::Deserialize, agent_client_protocol::JsonRpcNotification,
)]
#[notification(method = "_rustcode/themes/changed")]
pub(crate) struct ThemesChangedNotification {
    #[serde(flatten)]
    pub snapshot: ThemesSnapshot,
}

pub(crate) fn answer(request: ThemesRequest) -> serde_json::Value {
    let workspace = request.cwd;
    serde_json::to_value(crate::themes::snapshot(workspace.as_deref())).unwrap_or_default()
}

pub(crate) fn answer_set(
    request: SetThemeRequest,
) -> Result<serde_json::Value, agent_client_protocol::Error> {
    let workspace = request.cwd;
    crate::themes::set_active(&request.name, workspace.as_deref())
        .map(|snapshot| serde_json::to_value(snapshot).unwrap_or_default())
        .map_err(|message| agent_client_protocol::Error::invalid_params().data(message))
}

pub(crate) fn answer_new(
    request: NewThemeRequest,
) -> Result<serde_json::Value, agent_client_protocol::Error> {
    let workspace = request.cwd;
    crate::themes::create(&request.name, request.from.as_deref(), workspace.as_deref())
        .map(|path| serde_json::json!({ "path": path }))
        .map_err(|message| agent_client_protocol::Error::invalid_params().data(message))
}

/// Answer `responder` with `answer`, run on a blocking thread: theme requests read and write files.
pub(crate) fn respond_blocking(
    connection: &agent_client_protocol::ConnectionTo<agent_client_protocol::Client>,
    responder: agent_client_protocol::Responder,
    answer: impl FnOnce() -> Result<serde_json::Value, agent_client_protocol::Error> + Send + 'static,
) -> Result<(), agent_client_protocol::Error> {
    connection.spawn(async move {
        match tokio::task::spawn_blocking(answer).await {
            Ok(Ok(answer)) => responder.respond(answer)?,
            Ok(Err(error)) => responder.respond_with_error(error)?,
            Err(error) => responder.respond_with_error(
                agent_client_protocol::Error::internal_error().data(error.to_string()),
            )?,
        }
        Ok(())
    })
}

/// Start watching themes, once per engine, for every client that listed them.
pub(crate) fn start_watching(clients: &super::clients::Clients) {
    static STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if STARTED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    let notify = clients.clone();
    tokio::spawn(async move {
        watch::run(
            || notify.theme_workspaces(),
            |workspace, snapshot| {
                notify.publish_themes(workspace, ThemesChangedNotification { snapshot });
            },
        )
        .await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol::JsonRpcMessage;
    use serde_json::json;

    #[test]
    fn requests_use_the_rustcode_extension_methods() {
        assert!(ThemesRequest::matches_method("_rustcode/themes"));
        assert!(SetThemeRequest::matches_method("_rustcode/themes/set"));
        assert!(ThemesChangedNotification::matches_method(
            "_rustcode/themes/changed"
        ));
        let empty: ThemesRequest = serde_json::from_value(json!({})).unwrap();
        assert!(empty.cwd.is_none());
        let set: SetThemeRequest = serde_json::from_value(json!({ "name": "nord" })).unwrap();
        assert_eq!(set.name, "nord");
        assert!(NewThemeRequest::matches_method("_rustcode/themes/new"));
        let new: NewThemeRequest =
            serde_json::from_value(json!({ "name": "mine", "from": "nord" })).unwrap();
        assert_eq!(new.from.as_deref(), Some("nord"));
    }

    #[test]
    fn the_answers_and_the_notification_carry_the_snapshot() {
        let listed = answer(ThemesRequest::default());
        assert_eq!(listed["active"], crate::themes::DEFAULT_THEME_NAME);
        assert!(listed["themes"][0]["tokens"]["accent"].is_string());

        let set = answer_set(SetThemeRequest {
            name: "light".into(),
            cwd: None,
        })
        .unwrap();
        assert_eq!(set["active"], "light");
        assert!(
            answer_set(SetThemeRequest {
                name: "nope".into(),
                cwd: None
            })
            .is_err()
        );

        let created = ThemeChange::New(NewThemeRequest {
            name: "from-the-app".into(),
            from: Some("nord".into()),
            cwd: None,
        })
        .answer()
        .unwrap();
        assert!(
            created["path"]
                .as_str()
                .unwrap()
                .ends_with("from-the-app.toml")
        );
        let listed = answer(ThemesRequest::default());
        let names = listed["themes"].as_array().unwrap();
        assert!(names.iter().any(|t| t["name"] == "from-the-app"));
        assert!(
            answer_new(NewThemeRequest {
                name: "from-the-app".into(),
                from: None,
                cwd: None
            })
            .is_err(),
            "exists"
        );

        let snapshot: ThemesSnapshot = serde_json::from_value(set.clone()).unwrap();
        let notification = serde_json::to_value(ThemesChangedNotification { snapshot }).unwrap();
        assert_eq!(notification, set, "the params are the snapshot itself");
    }
}

#[cfg(test)]
mod editor_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn preview_is_transient_and_saves_never_replace_a_theme() {
        let edit = |data| {
            ThemeChange::Edit(serde_json::from_value(json!({"edit": data})).unwrap()).answer()
        };
        let mut data = json!({"from":"nightly-black", "palette":{"bg":"#ffffff","accent":"#ffffff"}, "tokens":{"message":"#abcdff"}});
        let preview = edit(data.clone()).unwrap();
        assert_eq!(preview["mode"], "light");
        assert_ne!(preview["tokens"]["accent"], "#ffffff");
        assert_eq!(preview["tokens"]["message"], "#abcdff");
        assert!(preview.get("path").is_none());
        data["name"] = json!("my-ink");
        let saved = edit(data.clone()).unwrap();
        assert_eq!(preview["tokens"], saved["tokens"]);
        assert!(edit(data).is_err());
        let themes = crate::themes::load_themes(None);
        let copy = crate::themes::find(&themes, "my-ink").unwrap();
        assert_eq!(copy.desktop.tokens.get("message"), Some("#abcdff"));
        for bad in [json!({"message":"reset"}), json!({"unknown":"#123456"})] {
            assert!(edit(json!({"from":"rustcode","tokens":bad,"name":"invalid"})).is_err());
        }
        assert!(edit(json!({"from":"rustcode","name":"../escape"})).is_err());
        assert!(edit(json!({"from":"rustcode","name":"nightly-black"})).is_err());
        let copy =
            edit(json!({"from":"nightly-black","name":"copy-black","tokens":{"bg":"#010203"}}))
                .unwrap();
        assert_eq!(copy["tokens"]["bg"], "#010203");
        assert_eq!(copy["tokens"]["message"], "#1e1e1e");
    }
}
