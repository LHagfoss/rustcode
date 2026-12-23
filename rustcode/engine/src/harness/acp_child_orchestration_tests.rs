use super::super::session::StartOptions;
use super::tests::{requests, start};
use crate::orchestration::tool_socket::Launch;
use serde_json::json;

fn windows_launch() -> Launch {
    Launch::new(
        r"C:\Users\dev\.rustcode\bin\rc.exe".into(),
        "thread-win",
        std::path::Path::new(r"\\.\pipe\rustcode-orchestrator-win"),
        "win-secret",
    )
}

#[tokio::test]
async fn windows_named_pipe_orchestrator_is_injected_on_start_and_resume() {
    let expected = json!([{
        "name": "rustcode",
        "command": r"C:\Users\dev\.rustcode\bin\rc.exe",
        "args": [
            "mcp-orchestrator",
            "--session",
            "thread-win",
            "--socket",
            r"\\.\pipe\rustcode-orchestrator-win"
        ],
        "env": [
            { "name": "RUSTCODE_ORCHESTRATOR_TOKEN", "value": "win-secret" },
            {
                "name": "RUSTCODE_ORCHESTRATION_VERSION",
                "value": crate::orchestration::VERSION.to_string()
            },
        ],
    }]);

    let (_thread, mut seen) = start(
        None,
        StartOptions {
            orchestrator: Some(windows_launch()),
            ..StartOptions::default()
        },
    )
    .await;
    let new = requests(&mut seen)
        .into_iter()
        .find(|(method, _)| method == "session/new")
        .expect("session/new was sent")
        .1;
    assert_eq!(new["mcpServers"], expected);

    let (_thread, mut seen) = start(
        None,
        StartOptions {
            resume: Some("child-prev".to_owned()),
            orchestrator: Some(windows_launch()),
            ..StartOptions::default()
        },
    )
    .await;
    let load = requests(&mut seen)
        .into_iter()
        .find(|(method, _)| method == "session/load")
        .expect("session/load was sent")
        .1;
    assert_eq!(load["mcpServers"], expected);
}

#[tokio::test]
async fn acp_respects_cli_only_and_disabled_orchestration_on_resume() {
    let (_thread, mut seen) = start(
        None,
        StartOptions {
            resume: Some("child-prev".to_owned()),
            orchestrator: Some(windows_launch().with_cli_only(true)),
            ..StartOptions::default()
        },
    )
    .await;
    let load = requests(&mut seen)
        .into_iter()
        .find(|(method, _)| method == "session/load")
        .expect("session/load was sent")
        .1;
    assert_eq!(load["mcpServers"], json!([]));

    let (_thread, mut seen) = start(
        None,
        StartOptions {
            resume: Some("child-prev".to_owned()),
            orchestrator: None,
            ..StartOptions::default()
        },
    )
    .await;
    let load = requests(&mut seen)
        .into_iter()
        .find(|(method, _)| method == "session/load")
        .expect("session/load was sent")
        .1;
    assert_eq!(load["mcpServers"], json!([]));
}
