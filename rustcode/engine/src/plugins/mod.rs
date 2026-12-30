mod install;
mod maker;
pub(crate) mod views;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use tokio::sync::Mutex;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
const FOLDER: &str = "open-maker-0.2.0";
pub const ID: &str = "3d-design";
pub const ACTIONS: &[&str] = &[
    "list", "enable", "disable", "repair", "remove", "tools", "call", "show",
];
static WORKER: Mutex<Option<maker::Worker>> = Mutex::const_new(None);

fn python(dir: &Path) -> PathBuf {
    dir.join(if cfg!(windows) {
        ".venv/Scripts/python.exe"
    } else {
        ".venv/bin/python"
    })
}

fn supported() -> bool {
    cfg!(any(
        all(
            target_os = "macos",
            any(target_arch = "aarch64", target_arch = "x86_64")
        ),
        all(any(target_os = "linux", windows), target_arch = "x86_64")
    ))
}

async fn bounded(mut response: reqwest::Response, limit: usize) -> Result<Vec<u8>> {
    response.error_for_status_ref()?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if bytes.len() + chunk.len() > limit {
            return Err("File exceeds the transfer limit".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[derive(Default, Serialize, Deserialize)]
struct State {
    runtime: Option<String>,
    enabled: bool,
}

impl State {
    fn dir(&self, root: &Path) -> Result<Option<PathBuf>> {
        let Some(name) = &self.runtime else {
            return Ok(None);
        };
        if !name
            .strip_prefix("runtime-")
            .is_some_and(|s| s.len() == 6 && s.bytes().all(|c| c.is_ascii_alphanumeric()))
        {
            return Err("Invalid plugin runtime directory".into());
        }
        Ok(Some(root.join(name).join(FOLDER)))
    }
    fn save(&self, root: &Path) -> Result<()> {
        crate::atomic_file::write_described(&root.join("state.json"), &serde_json::to_vec(self)?)?;
        Ok(())
    }
}

fn model_path(root: &Path, args: &Value) -> Result<PathBuf> {
    let id = args["design"].as_str().ok_or("Missing design")?;
    let version = args["version"]
        .as_u64()
        .filter(|v| *v > 0)
        .ok_or("Missing version")?;
    if id.is_empty()
        || id.len() > 160
        || !id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err("Invalid design id".into());
    }
    Ok(root.join("designs").join(id).join(version.to_string()))
}

async fn preview(root: &Path, args: &Value) -> Result<Value> {
    let folder = model_path(root, args)?;
    let path = folder.join("part.stl");
    let designs = root.join("designs").canonicalize()?;
    for file in [
        &path,
        &folder.join("version.json"),
        &folder.join("../design.json"),
    ] {
        if !file.canonicalize()?.starts_with(&designs) || file.metadata()?.len() > 8 * 1024 * 1024 {
            return Err("Model unavailable or over the 8 MiB inline limit".into());
        }
    }
    let version: Value =
        serde_json::from_slice(&tokio::fs::read(folder.join("version.json")).await?)?;
    let design: Value =
        serde_json::from_slice(&tokio::fs::read(folder.join("../design.json")).await?)?;
    Ok(
        json!({"title":design["title"],"versions":design["versions"],"version":version,"data":STANDARD.encode(tokio::fs::read(path).await?)}),
    )
}

pub async fn request(args: &Value) -> std::result::Result<Value, String> {
    let root = crate::config::get_config_dir()
        .ok_or("No RustCode configuration directory")?
        .join("plugins")
        .join(ID);
    run(&root, args).await.map_err(|e| e.to_string())
}

async fn run(root: &Path, args: &Value) -> Result<Value> {
    let action = args["action"].as_str().ok_or("Missing plugin action")?;
    if action != "list" && args["name"] != ID {
        return Err("Unknown plugin".into());
    }
    if action == "preview" {
        return preview(root, args).await;
    }
    let mut worker = WORKER.lock().await;
    let mut state: State = match std::fs::read(root.join("state.json")) {
        Ok(bytes) => serde_json::from_slice(&bytes)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => State::default(),
        Err(e) => return Err(e.into()),
    };
    let old = state.dir(root)?;
    let installed = old.as_ref().is_some_and(|dir| python(dir).is_file());
    match action {
        "list" => {}
        "doctor" => {
            let dir = old.ok_or("3D Design is not installed")?;
            install::test(&dir).await?;
            return Ok(json!({"name":ID,"test_drawing":"passed"}));
        }
        "enable" | "repair" | "disable" | "remove" => {
            std::fs::create_dir_all(root)?;
            let enable = matches!(action, "enable" | "repair");
            if enable && !supported() {
                return Err("Open Maker needs macOS or x64 Windows/Linux".into());
            }
            if enable && (!installed || action == "repair") {
                state.runtime = Some(install::install(root).await?);
            } else if action == "remove" {
                state.runtime = None;
            }
            state.enabled = enable;
            state.save(root)?;
            if let Some(app) = worker.take() {
                app.stop().await;
            }
            if let Some(dir) = old
                && Some(&dir) != state.dir(root)?.as_ref()
                && let Some(runtime) = dir.parent()
                && runtime.exists()
            {
                tokio::fs::remove_dir_all(runtime).await?;
            }
        }
        "tools" | "call" | "export" | "resize" => {
            if !state.enabled || !installed {
                return Err("3D Design is off. Request manage_capabilities kind=plugin action=enable name=3d-design for approval.".into());
            }
            let dir = old.ok_or("Missing runtime")?;
            if !worker.as_mut().is_some_and(|app| app.running(&dir)) {
                *worker = Some(maker::Worker::start(&dir, root).await?);
            }
            if action == "resize" {
                let folder = model_path(root, args)?;
                let design: Value =
                    serde_json::from_slice(&tokio::fs::read(folder.join("../design.json")).await?)?;
                if design["shown"] != args["version"] {
                    return Err(
                        "This design changed. Open the latest version before resizing.".into(),
                    );
                }
            }
            let app = worker.as_ref().ok_or("Open Maker did not start")?;
            return app.run(action, args).await;
        }
        _ => return Err("Unknown plugin action".into()),
    }
    let ready = state.dir(root)?.is_some_and(|dir| python(&dir).is_file());
    Ok(
        json!({"plugins":[{"name":ID,"title":"3D Design","provider":"Open Maker","version":"0.2.0","supported":supported(),"installed":ready,"enabled":state.enabled&&ready,"next":if state.enabled&&ready{"Use action tools then call how_to_draw before drawing."}else{"Use enable to ask to install and start 3D Design (2 GB)."}}]}),
    )
}

pub(crate) fn image_content(tool: &str, body: &Value) -> Option<Value> {
    if tool != crate::manage::MANAGE_CAPABILITIES {
        return crate::computer_use::screenshot_content(body);
    }
    let text = body["text"].as_str()?;
    let image = body.get("image")?;
    Some(json!([{"type":"text","text":text},image]))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn off_never_installs_and_removal_preserves_designs() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let list = json!({"action":"list"});
        assert_eq!(
            run(root, &list).await.unwrap()["plugins"][0]["enabled"],
            false
        );
        assert!(
            run(root, &json!({"action":"call","name":ID}))
                .await
                .is_err()
        );
        assert_eq!(root.read_dir().unwrap().count(), 0);
        let model = root.join("designs/test/1");
        std::fs::create_dir_all(&model).unwrap();
        let state = State {
            runtime: Some("runtime-abc123".into()),
            enabled: true,
        };
        let runtime = state.dir(root).unwrap().unwrap();
        std::fs::create_dir_all(&runtime).unwrap();
        state.save(root).unwrap();
        for action in ["disable", "remove"] {
            run(root, &json!({"name":ID,"action":action}))
                .await
                .unwrap();
            assert_eq!(runtime.exists(), action == "disable");
            assert!(model.exists());
        }
        std::fs::write(
            model.join("../design.json"),
            br#"{"title":"Test","versions":[{"number":1}]}"#,
        )
        .unwrap();
        std::fs::write(model.join("version.json"), br#"{"number":1}"#).unwrap();
        std::fs::write(model.join("part.stl"), [1, 2, 3]).unwrap();
        let reply = preview(root, &json!({"design":"test","version":1}))
            .await
            .unwrap();
        assert_eq!(reply["data"], "AQID");
        assert_eq!(reply["version"]["number"], 1);
        for design in ["..", "/etc", "a/b", "a\\b", ""] {
            assert!(model_path(root, &json!({"design":design,"version":1})).is_err());
        }
    }
}
