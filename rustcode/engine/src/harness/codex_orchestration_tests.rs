use super::super::session::StartOptions;
use super::tests::{Script, requests, start};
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
    let (_thread, mut seen) = start(
        Script::Reply,
        None,
        StartOptions {
            orchestrator: Some(windows_launch()),
            ..StartOptions::default()
        },
    )
    .await;
    let started = requests(&mut seen)
        .into_iter()
        .find(|(method, _)| method == "thread/start")
        .expect("thread/start was sent")
        .1;
    let server = &started["config"]["mcp_servers.rustcode"];
    assert_eq!(server["command"], r"C:\Users\dev\.rustcode\bin\rc.exe");
    assert_eq!(
        server["args"],
        json!([
            "mcp-orchestrator",
            "--session",
            "thread-win",
            "--socket",
            r"\\.\pipe\rustcode-orchestrator-win"
        ])
    );
    assert_eq!(server["env"]["RUSTCODE_ORCHESTRATOR_TOKEN"], "win-secret");
    assert!(!server["args"].to_string().contains("win-secret"));

    let (_thread, mut seen) = start(
        Script::Reply,
        None,
        StartOptions {
            resume: Some("thr_prev".to_owned()),
            orchestrator: Some(windows_launch()),
            ..StartOptions::default()
        },
    )
    .await;
    let resumed = requests(&mut seen)
        .into_iter()
        .find(|(method, _)| method == "thread/resume")
        .expect("thread/resume was sent")
        .1;
    let server = &resumed["config"]["mcp_servers.rustcode"];
    assert_eq!(server["command"], r"C:\Users\dev\.rustcode\bin\rc.exe");
    assert_eq!(server["args"][4], r"\\.\pipe\rustcode-orchestrator-win");
    assert_eq!(server["env"]["RUSTCODE_ORCHESTRATOR_TOKEN"], "win-secret");
}

#[tokio::test]
async fn codex_respects_cli_only_and_disabled_orchestration_on_start_and_resume() {
    for resume in [None, Some("thr_prev".to_owned())] {
        let expected_method = if resume.is_some() {
            "thread/resume"
        } else {
            "thread/start"
        };

        let (_thread, mut seen) = start(
            Script::Reply,
            None,
            StartOptions {
                resume: resume.clone(),
                orchestrator: Some(windows_launch().with_cli_only(true)),
                ..StartOptions::default()
            },
        )
        .await;
        let sent = requests(&mut seen)
            .into_iter()
            .find(|(method, _)| method == expected_method)
            .expect("thread request was sent")
            .1;
        assert!(sent["config"]["mcp_servers.rustcode"].is_null());

        let (_thread, mut seen) = start(
            Script::Reply,
            None,
            StartOptions {
                resume,
                orchestrator: None,
                ..StartOptions::default()
            },
        )
        .await;
        let sent = requests(&mut seen)
            .into_iter()
            .find(|(method, _)| method == expected_method)
            .expect("thread request was sent")
            .1;
        assert!(sent.get("config").is_none());
    }
}
