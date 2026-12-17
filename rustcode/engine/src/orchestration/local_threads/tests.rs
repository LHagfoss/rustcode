#[cfg(unix)]
use agent_client_protocol::schema::v1::LoadSessionRequest;
use agent_client_protocol::schema::v1::{
    RequestPermissionOutcome, RequestPermissionRequest, StopReason,
};
use serde_json::{Map, Value, json};

use super::configure::configure;
#[cfg(unix)]
use super::configure::{apply_config, select_values};
#[cfg(unix)]
use super::engine::{Engine, LOAD_TIMEOUT};
use super::engine::{answer_permission, prompt_meta};
use super::links::{
    MAX_LINK_EVENTS, active_links, empty_book, is_active, link_after, link_book, note_event, now,
    record_link, reserve, reserved, settle, slot_limits,
};
use super::policy::{
    Access, DELEGATE_REPORT, Target, access_of, approved_by_access, caller_approves, delegated,
    delivered, delivered_from, read_needs_approval, title_from,
};
use super::resolve::{authorize_account, is_own_account};
use super::{message, message_with_caller, start, test_thread};

fn set_setting(key: &str, value: Value) {
    let mut values = serde_json::Map::new();
    values.insert(key.to_owned(), value);
    crate::acp::settings::write(crate::acp::settings::SetSettingsRequest {
        values,
        ..Default::default()
    })
    .expect("the test setting is written");
}

fn caller_with(access: Access) -> String {
    let caller = crate::sessions::create_detached_session();
    match access {
        Access::Full => crate::sessions::save_session_yolo(&caller, true),
        Access::Ask | Access::Edits => crate::sessions::save_session_yolo(&caller, false),
    }
    if access == Access::Edits {
        set_setting("default-permission-mode", json!("edits"));
    }
    caller
}

#[tokio::test]
async fn a_thread_without_full_access_is_refused_and_nothing_starts() {
    let caller = caller_with(Access::Ask);
    set_setting("default-permission-mode", json!("ask"));
    for (tool, args) in [
        (super::super::START_SESSION, json!({"prompt": "go"})),
        (
            super::super::MESSAGE_SESSION,
            json!({"session_id": "thread-b", "message": "go"}),
        ),
        (
            super::super::FAN_OUT,
            json!({"prompt": "go", "harnesses": [{"harness": "codex"}, {"harness": "pi"}]}),
        ),
    ] {
        let answer = super::super::local::answer_json(
            &caller,
            &tokio_util::sync::CancellationToken::new(),
            tool,
            &args,
        )
        .await;
        let message = answer["error"]["message"].as_str().unwrap_or("");
        assert!(message.contains("Full access"), "{tool}: {message}");
        assert!(
            message.contains(crate::permission_places::THREAD_ACCESS),
            "{tool}: {message}"
        );
        assert!(answer["session_id"].is_null(), "{tool}: {answer}");
        assert!(answer["link_id"].is_null(), "{tool}: {answer}");
    }
    let _ =
        crate::sessions::get_active_session_dir(&caller).map(|dir| std::fs::remove_dir_all(dir));
}

#[tokio::test]
async fn delegating_on_another_machine_is_refused_by_name() {
    let caller = caller_with(Access::Full);
    let answer = super::super::local::answer_json(
        &caller,
        &tokio_util::sync::CancellationToken::new(),
        super::super::START_SESSION,
        &json!({"prompt": "go", "machine": "studio"}),
    )
    .await;
    assert_eq!(answer["error"]["code"], json!("unavailable"), "{answer}");
    let message = answer["error"]["message"].as_str().unwrap_or("");
    assert!(message.contains("studio"), "{message}");
    let _ =
        crate::sessions::get_active_session_dir(&caller).map(|dir| std::fs::remove_dir_all(dir));
}

#[test]
fn a_link_is_recorded_in_the_apps_book_and_settles_with_an_answer() {
    let book = empty_book();
    assert_eq!(book["links"].as_array().map(Vec::len), Some(0));

    let link = json!({
        "id": "caller/1",
        "orchestrator": "caller",
        "target": "delegate",
        "state": "working",
        "startedAt": 1000,
    });
    let done = link_after(
        link.clone(),
        &json!({"state": "done", "answer": "the task is done", "settledAt": 5000}),
        5000,
    );
    assert_eq!(done["state"], json!("done"));
    assert_eq!(done["answer"], json!("the task is done"));
    let events = done["events"].as_array().cloned().unwrap_or_default();
    assert_eq!(events.last().unwrap()["kind"], json!("answered"));

    // A state set again is not news, and the event list is bounded.
    let same = link_after(done.clone(), &json!({"state": "done"}), 6000);
    assert_eq!(
        same["events"].as_array().map(Vec::len),
        done["events"].as_array().map(Vec::len)
    );
    let mut busy = link;
    for at in 0..40 {
        note_event(&mut busy, "working", at, None);
    }
    assert_eq!(
        busy["events"].as_array().map(Vec::len),
        Some(MAX_LINK_EVENTS)
    );
}

fn row(id: &str) -> Value {
    link_book()
        .get("links")
        .and_then(Value::as_array)
        .and_then(|links| {
            links
                .iter()
                .find(|row| row.get("id").and_then(Value::as_str) == Some(id))
                .cloned()
        })
        .unwrap_or(Value::Null)
}

#[test]
fn a_link_the_engine_records_settles_when_the_turn_ends_with_no_app() {
    let caller = format!("caller-{}-{}", std::process::id(), now());
    let mut ids = Vec::new();
    for (n, outcome, state) in [
        (0, Ok(StopReason::EndTurn), "done"),
        (1, Ok(StopReason::Cancelled), "cancelled"),
        (2, Err("the harness exited".to_owned()), "failed"),
    ] {
        let target = format!("delegate-{n}");
        let id = record_link(
            &caller,
            "Caller",
            &target,
            "task",
            "do it",
            "rustcode",
            "RustCode",
            None,
            None,
            Some("fan-1"),
            true,
        )
        .expect("the link is recorded");
        assert_eq!(id, format!("{caller}/{}", n + 1));
        let working = row(&id);
        assert_eq!(working["state"], json!("working"), "{working}");
        assert_eq!(working["orchestrator"], json!(caller), "{working}");
        assert_eq!(working["target"], json!(target), "{working}");
        assert_eq!(working["started"], json!(true), "{working}");
        assert_eq!(working["fanOut"], json!("fan-1"), "{working}");
        assert!(is_active("working"));

        settle(&id, &target, outcome);
        let settled = row(&id);
        assert_eq!(settled["state"], json!(state), "{settled}");
        assert!(settled["settledAt"].is_i64(), "{settled}");
        assert!(!is_active(state));
        ids.push(id);
    }
    assert_eq!(
        row(&ids[2])["error"],
        json!("the harness exited"),
        "a failed turn keeps its reason"
    );
    // A settled link no longer takes a slot, and a message is not a start.
    assert_eq!(active_links(&caller).0, 0);
    let message = record_link(
        &caller,
        "Caller",
        "delegate-0",
        "",
        "again",
        "rustcode",
        "RustCode",
        None,
        None,
        None,
        false,
    )
    .expect("a message link is recorded");
    assert_eq!(row(&message)["started"], json!(false));
    assert_eq!(active_links(&caller).0, 1);
    settle(&message, "delegate-0", Ok(StopReason::EndTurn));
}

#[tokio::test]
async fn a_message_reaches_only_a_thread_the_caller_may_reach() {
    let mine = tempfile::tempdir().unwrap();
    let theirs = tempfile::tempdir().unwrap();
    let caller = test_thread(mine.path());
    crate::sessions::save_session_yolo(&caller, true);
    let other = test_thread(theirs.path());
    set_setting("read-across-projects", json!(false));
    let before = link_book()["links"].as_array().map(Vec::len);
    let refused = message(&caller, &json!({"session_id": other, "message": "hi"})).await;
    assert_eq!(refused["error"]["code"], json!("not_allowed"), "{refused}");
    assert!(refused["link_id"].is_null(), "{refused}");
    assert_eq!(link_book()["links"].as_array().map(Vec::len), before);

    // A thread cannot message itself, and attachments need the app.
    let itself = message(&caller, &json!({"session_id": caller, "message": "hi"})).await;
    assert_eq!(itself["error"]["code"], json!("not_allowed"), "{itself}");
    let attached = message(
        &caller,
        &json!({"session_id": other, "message": "hi", "attachments": ["/tmp/x"]}),
    )
    .await;
    assert!(
        attached["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("RustCode app open"),
        "{attached}"
    );
    set_setting("read-across-projects", json!(true));
    for id in [&caller, &other] {
        let _ = crate::sessions::get_active_session_dir(id).map(|dir| std::fs::remove_dir_all(dir));
    }
}

#[tokio::test]
async fn a_start_in_a_folder_that_is_not_a_project_is_refused_before_anything_starts() {
    let dir = tempfile::tempdir().unwrap();
    let caller = test_thread(dir.path());
    crate::sessions::save_session_yolo(&caller, true);
    let answer = start(
        &caller,
        &json!({"prompt": "go", "project": "/nowhere/at/all"}),
        None,
        &tokio_util::sync::CancellationToken::new(),
    )
    .await;
    assert_eq!(answer["error"]["code"], json!("not_allowed"), "{answer}");
    assert!(answer["session_id"].is_null(), "{answer}");
    let _ =
        crate::sessions::get_active_session_dir(&caller).map(|dir| std::fs::remove_dir_all(dir));
}

#[tokio::test]
async fn a_message_to_a_thread_that_runs_at_ask_is_refused_not_raised_to_full() {
    let mine = tempfile::tempdir().unwrap();
    let caller = test_thread(mine.path());
    crate::sessions::save_session_yolo(&caller, true);
    let target = test_thread(mine.path());
    // The app's last prompt to the target said Ask, whatever the default is.
    crate::sessions::save_session_access(&target, "ask");
    assert_eq!(access_of(&target), Access::Ask);
    let before = link_book()["links"].as_array().map(Vec::len);
    let answer = message(&caller, &json!({"session_id": target, "message": "hi"})).await;
    assert_eq!(answer["error"]["code"], json!("unavailable"), "{answer}");
    assert!(
        answer["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("Ask"),
        "{answer}"
    );
    assert_eq!(link_book()["links"].as_array().map(Vec::len), before);
    for id in [&caller, &target] {
        let _ = crate::sessions::get_active_session_dir(id).map(|dir| std::fs::remove_dir_all(dir));
    }
}

#[tokio::test]
async fn paired_messages_cannot_run_a_full_or_ask_target() {
    let project = tempfile::tempdir().unwrap();
    let caller = test_thread(project.path());
    let target = test_thread(project.path());
    for mode in ["full", "ask"] {
        crate::sessions::save_session_access(&target, mode);
        let answer = message_with_caller(
            &caller,
            &json!({"session_id":target, "message":"hi", "return_to":"none"}),
            true,
        )
        .await;
        assert!(answer.get("error").is_some(), "{mode}: {answer}");
        let message = answer["error"]["message"].as_str().unwrap_or("");
        assert!(
            message.contains(if mode == "full" { "Full-access" } else { "Ask" }),
            "{mode}: {answer}"
        );
        assert!(answer["preview"].is_null(), "{mode}: {answer}");
    }
    for id in [&caller, &target] {
        let _ = crate::sessions::get_active_session_dir(id).map(|dir| std::fs::remove_dir_all(dir));
    }
}

#[test]
fn a_delegate_on_its_callers_own_login_needs_no_approval() {
    assert!(is_own_account(Some("paral-2"), Some("paral-2")));
    assert!(!is_own_account(Some("paral-2"), Some("personal-1")));
    assert!(!is_own_account(None, None));
    assert!(!is_own_account(None, Some("paral-2")));
}

#[test]
fn full_access_approves_a_threads_own_work_and_its_delegates_only() {
    for access in [Access::Ask, Access::Edits, Access::Full] {
        for outside in [false, true] {
            for target in [Target::Own, Target::Delegate, Target::Unrelated] {
                let approved = matches!(
                    (access, outside, target),
                    (Access::Full, false, Target::Own | Target::Delegate)
                );
                assert_eq!(
                    approved_by_access(access, outside, target),
                    approved,
                    "{access:?} outside={outside} {target:?}"
                );
            }
        }
    }
}

#[test]
fn a_full_thread_approves_for_the_delegate_it_started_until_it_is_narrowed() {
    use rustcode_session::SessionRelationship;
    let caller = caller_with(Access::Full);
    let delegate = crate::sessions::create_detached_session();
    let fork = crate::sessions::create_detached_session();
    let unrelated = crate::sessions::create_detached_session();
    crate::threads::parent::record(&delegate, &caller, SessionRelationship::Delegate);
    crate::threads::parent::record(&fork, &caller, SessionRelationship::Fork);
    crate::sessions::save_session_access(&caller, "full");
    assert!(caller_approves(&caller, &caller));
    assert!(caller_approves(&caller, &delegate));
    assert!(!caller_approves(&caller, &fork));
    assert!(!caller_approves(&caller, &unrelated));
    crate::sessions::save_session_access(&caller, "edits");
    assert!(!caller_approves(&caller, &delegate));
    forget(&[&caller, &delegate, &fork, &unrelated]);
}

#[test]
fn the_engine_answers_approvals_itself_only_for_a_turn_it_runs_at_full() {
    for (access, meta) in [
        (Access::Ask, json!({"access": "ask"})),
        (Access::Edits, json!({"access": "edits"})),
        (
            Access::Full,
            json!({"access": "full", "accessUpdates": true}),
        ),
    ] {
        assert_eq!(prompt_meta(access)["rustcode"], meta);
    }
}

#[test]
fn account_approval_does_not_authorize_a_fallback() {
    let default = json!(["delegate-account", "local", "codex", null]).to_string();
    let scoped = json!({"grants": {"parent": [default], "other": ["start"]}});
    assert!(authorize_account(&scoped, "parent", "codex", None).is_ok());
    assert!(authorize_account(&scoped, "parent", "codex", Some("work")).is_err());
    assert!(authorize_account(&scoped, "parent", "claude-code", None).is_err());
    assert!(authorize_account(&scoped, "other", "codex", None).is_err());
    let key = json!(["delegate-account", "local", "claude-code", "paral-2"]).to_string();
    let book = json!({"grants": {"parent": ["start", key]}});
    assert!(authorize_account(&book, "parent", "claude-code", Some("paral-2")).is_ok());
    let refused =
        authorize_account(&book, "parent", "claude-code", Some("personal-1")).unwrap_err();
    let refused = refused.to_string();
    assert!(refused.contains("delegate account check"), "{refused}");
    assert!(refused.contains("Nothing was started"), "{refused}");
    assert!(
        refused.contains(crate::permission_places::TRUST_ACCOUNTS),
        "{refused}"
    );
    let default = authorize_account(&book, "parent", "claude-code", None)
        .unwrap_err()
        .to_string();
    assert!(
        !default.contains(crate::permission_places::TRUST_ACCOUNTS),
        "the trust switch does not cover the default sign-in: {default}"
    );
    assert!(authorize_account(&book, "parent", "claude-code", None).is_err());
    assert!(authorize_account(&book, "child", "claude-code", Some("paral-2")).is_err());
}

#[test]
fn a_permission_is_allowed_once_at_full_and_denied_below() {
    use agent_client_protocol::schema::v1::{
        PermissionOption, PermissionOptionKind, ToolCallUpdate, ToolCallUpdateFields,
    };
    let request = RequestPermissionRequest::new(
        "s",
        ToolCallUpdate::new("t", ToolCallUpdateFields::new()),
        vec![
            PermissionOption::new("always", "always", PermissionOptionKind::AllowAlways),
            PermissionOption::new("once", "once", PermissionOptionKind::AllowOnce),
            PermissionOption::new("no", "no", PermissionOptionKind::RejectOnce),
        ],
    );
    let chosen = |access| match answer_permission(&request, access).outcome {
        RequestPermissionOutcome::Selected(selected) => selected.option_id.to_string(),
        other => format!("{other:?}"),
    };
    assert_eq!(chosen(Access::Full), "once");
    assert_eq!(chosen(Access::Edits), "no");
    assert_eq!(chosen(Access::Ask), "no");
}

#[tokio::test]
async fn slots_checked_by_a_start_in_flight_count_until_it_records_its_link() {
    let caller = format!("caller-reserve-{}-{}", std::process::id(), now());
    let (per_thread, _) = slot_limits();
    let first = reserve(&caller, per_thread).await.expect("the slots fit");
    // Every slot is held while the threads start: a second start waits for none.
    let refused = reserve(&caller, 1).await;
    assert_eq!(
        refused
            .as_ref()
            .err()
            .map(|refusal| refusal["error"]["code"].clone()),
        Some(json!("busy")),
        "{refused:?}"
    );
    // A recorded link takes over one slot from the reservation.
    first.release_one();
    assert_eq!(reserved(&caller).0, per_thread - 1);
    drop(first);
    assert_eq!(reserved(&caller).0, 0, "the call's end gives the rest back");
    assert!(reserve(&caller, 1).await.is_ok());
}

#[test]
fn a_finished_link_is_not_counted_against_the_slots() {
    let book = json!({
        "links": [
            {"id": "a/1", "orchestrator": "a", "state": "working"},
            {"id": "a/2", "orchestrator": "a", "state": "done"},
            {"id": "b/1", "orchestrator": "b", "state": "queued"},
        ],
    });
    let links = book["links"].as_array().cloned().unwrap_or_default();
    let active: Vec<&str> = links
        .iter()
        .filter(|link| is_active(link["state"].as_str().unwrap_or("")))
        .map(|link| link["id"].as_str().unwrap_or(""))
        .collect();
    assert_eq!(active, ["a/1", "b/1"]);
}

#[tokio::test]
async fn access_is_read_from_what_the_engine_can_see() {
    let caller = crate::sessions::create_detached_session();
    crate::sessions::save_session_yolo(&caller, true);
    assert_eq!(access_of(&caller), Access::Full);
    assert!(!read_needs_approval(&caller));

    crate::sessions::save_session_yolo(&caller, false);
    set_setting("default-permission-mode", json!("edits"));
    assert_eq!(access_of(&caller), Access::Edits);
    assert!(!read_needs_approval(&caller));

    set_setting("default-permission-mode", json!("ask"));
    assert_eq!(access_of(&caller), Access::Ask);
    assert!(read_needs_approval(&caller));
    let _ =
        crate::sessions::get_active_session_dir(&caller).map(|dir| std::fs::remove_dir_all(dir));
}

#[test]
fn a_title_stops_at_a_word() {
    assert_eq!(
        title_from("  fix the flaky test\nand more", 60),
        "fix the flaky test"
    );
    assert_eq!(
        title_from("a very long title that keeps going", 12),
        "a very…"
    );
    assert_eq!(title_from("short", 60), "short");
}

#[test]
fn a_delegate_reads_who_sent_the_task_and_what_to_report() {
    let text = delegated("do it", "Parent");
    assert!(text.starts_with("From thread “Parent” (agent):\n\ndo it"));
    assert!(text.ends_with(DELEGATE_REPORT));
    assert!(!delivered("do it", "Parent").contains(DELEGATE_REPORT));
}

#[test]
fn a_message_names_its_sender_by_id_and_the_reader_finds_it() {
    let waits = delivered_from("do it", "Parent", "s1", Some("s1/2"));
    assert_eq!(
        crate::message_origin::delivered_sender(&waits),
        Some(("s1".to_owned(), Some("s1/2".to_owned())))
    );
    assert_eq!(
        crate::message_origin::delivered_title(&waits),
        Some("Parent")
    );
    assert!(waits.ends_with("\n\ndo it"));
    let one_way = delivered_from("fyi", "Parent", "s1", None);
    assert_eq!(
        crate::message_origin::delivered_sender(&one_way),
        Some(("s1".to_owned(), None))
    );
}

#[test]
fn a_question_is_not_answered_for_the_user() {
    use agent_client_protocol::schema::v1::{
        PermissionOption, PermissionOptionKind, ToolCallUpdate, ToolCallUpdateFields,
    };
    let options = vec![
        PermissionOption::new("1", "yes", PermissionOptionKind::AllowOnce),
        PermissionOption::new("2", "no", PermissionOptionKind::RejectOnce),
    ];
    let request = RequestPermissionRequest::new(
        "s",
        ToolCallUpdate::new("t", ToolCallUpdateFields::new()),
        options,
    );
    let question = request.clone().meta(Map::from_iter([(
        "rustcode".to_owned(),
        json!({ "kind": "question" }),
    )]));
    assert_eq!(
        answer_permission(&question, Access::Full).outcome,
        RequestPermissionOutcome::Cancelled
    );
    assert!(matches!(
        answer_permission(&request, Access::Full).outcome,
        RequestPermissionOutcome::Selected(_)
    ));
}

fn forget(ids: &[&String]) {
    for id in ids {
        let _ = crate::sessions::get_active_session_dir(id).map(|dir| std::fs::remove_dir_all(dir));
    }
}

#[tokio::test]
async fn a_thread_is_read_without_the_app_and_without_approval() {
    let project = tempfile::tempdir().unwrap();
    let caller = test_thread(project.path());
    crate::sessions::save_session_yolo(&caller, false);
    let other = test_thread(project.path());
    for target in [&caller, &other] {
        let answer = super::super::local::answer_json(
            &caller,
            &tokio_util::sync::CancellationToken::new(),
            super::super::CONFIGURE_SESSION,
            &json!({ "session_id": target }),
        )
        .await;
        assert!(answer.get("error").is_none(), "{answer}");
        assert_eq!(answer["session_id"], json!(target), "{answer}");
        assert_eq!(
            answer["harness"],
            json!(crate::harness::BUILTIN_ID),
            "{answer}"
        );
        assert!(answer["access"].is_string(), "{answer}");
    }
    forget(&[&caller, &other]);
}

#[tokio::test]
async fn changing_another_threads_model_needs_full_access() {
    let project = tempfile::tempdir().unwrap();
    let caller = test_thread(project.path());
    crate::sessions::save_session_access(&caller, "ask");
    let other = test_thread(project.path());
    let answer = configure(&caller, &json!({ "session_id": other, "model": "m" })).await;
    let message = answer["error"]["message"].as_str().unwrap_or("");
    assert!(message.contains("Full access"), "{answer}");
    forget(&[&caller, &other]);
}

/// An engine of this process, served over a socket pair as the loopback
/// endpoint serves it.
#[cfg(unix)]
async fn served_engine() -> Engine {
    let (ours, theirs) = tokio::net::UnixStream::pair().unwrap();
    let engine = crate::acp::AcpEngine::bare(false).expect("an engine");
    tokio::spawn(async move {
        let (read, write) = tokio::io::split(theirs);
        let _ = engine.serve(read, write).await;
    });
    Engine::open_stream(ours, Access::Ask)
        .await
        .expect("the engine answers")
}

#[cfg(unix)]
#[tokio::test]
async fn a_builtin_thread_takes_a_setting_it_lists_and_refuses_one_it_does_not() {
    let project = tempfile::tempdir().unwrap();
    let target = test_thread(project.path());
    let meta = crate::sessions::session_meta_by_id(&target).expect("the thread is saved");
    let engine = served_engine().await;
    let loaded = engine
        .request(
            LoadSessionRequest::new(target.clone(), project.path().to_path_buf()),
            LOAD_TIMEOUT,
        )
        .await
        .expect("the thread loads");
    let options = loaded.config_options.unwrap_or_default();
    // The effort when the model offers a choice of them, else the model:
    // a machine with no model profiles lists neither.
    let Some((id, (current, listed))) = ["effort", "model"]
        .into_iter()
        .find_map(|id| select_values(&options, id).map(|found| (id, found)))
    else {
        let refused = apply_config(&engine, &target, &meta, &[("effort", "high".to_owned())]).await;
        assert_eq!(refused["error"]["code"], json!("not_allowed"), "{refused}");
        forget(&[&target]);
        return;
    };

    let refused = apply_config(&engine, &target, &meta, &[(id, "no-such-value".to_owned())]).await;
    assert_eq!(refused["error"]["code"], json!("invalid"), "{refused}");
    assert!(
        refused["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("choose from"),
        "{refused}"
    );

    let wanted = listed
        .iter()
        .map(|(value, _)| value.clone())
        .find(|value| *value != current)
        .unwrap_or(current);
    let answer = apply_config(&engine, &target, &meta, &[(id, wanted.clone())]).await;
    assert!(answer.get("error").is_none(), "{answer}");
    assert_eq!(answer[id], json!(wanted), "{answer}");
    assert_eq!(
        answer["harness"],
        json!(crate::harness::BUILTIN_ID),
        "{answer}"
    );
    forget(&[&target]);
}

/// A harness's side of the loopback, as an external harness thread
/// answers through the server: it lists a model and an effort and takes
/// a change to either. Every `session/set_config_option` it gets is sent
/// to `seen`.
#[cfg(unix)]
fn external_harness(
    stream: tokio::net::UnixStream,
    seen: tokio::sync::mpsc::UnboundedSender<Value>,
) {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
    tokio::spawn(async move {
        let (read, mut write) = tokio::io::split(stream);
        let mut lines = tokio::io::BufReader::new(read).lines();
        let mut current = json!({ "model": "gemini-4-argon", "effort": "medium" });
        let options = |current: &Value| {
            json!([
                {
                    "id": "model", "name": "Model", "type": "select",
                    "currentValue": current["model"],
                    "options": [
                        { "value": "gemini-4-argon", "name": "Gemini 4 Argon" },
                        { "value": "gemini-4-neon", "name": "Gemini 4 Neon" }
                    ]
                },
                {
                    "id": "effort", "name": "Effort", "type": "select",
                    "currentValue": current["effort"],
                    "options": [
                        { "value": "medium", "name": "Medium" },
                        { "value": "high", "name": "High" }
                    ]
                }
            ])
        };
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let Some(id) = message.get("id").cloned() else {
                continue;
            };
            let result = match message["method"].as_str() {
                Some("initialize") => {
                    json!({ "protocolVersion": 1, "agentCapabilities": { "loadSession": true } })
                }
                Some("session/load") => json!({ "configOptions": options(&current) }),
                Some("session/set_config_option") => {
                    let params = message["params"].clone();
                    let _ = seen.send(params.clone());
                    if let Some(config) = params["configId"].as_str() {
                        current[config] = params["value"].clone();
                    }
                    json!({ "configOptions": options(&current) })
                }
                _ => json!({}),
            };
            let answer = json!({ "jsonrpc": "2.0", "id": id, "result": result });
            if write
                .write_all(format!("{answer}\n").as_bytes())
                .await
                .is_err()
            {
                return;
            }
        }
    });
}

#[cfg(unix)]
#[tokio::test]
async fn an_external_harness_thread_moves_to_another_model_and_effort() {
    let project = tempfile::tempdir().unwrap();
    let target = test_thread(project.path());
    let meta = crate::sessions::session_meta_by_id(&target).expect("the thread is saved");
    let (ours, theirs) = tokio::net::UnixStream::pair().unwrap();
    let (seen_tx, mut seen) = tokio::sync::mpsc::unbounded_channel();
    external_harness(theirs, seen_tx);
    let engine = Engine::open_stream(ours, Access::Ask)
        .await
        .expect("the harness answers");

    // A model the harness does not list changes nothing, not even the
    // effort asked beside it.
    let refused = apply_config(
        &engine,
        &target,
        &meta,
        &[
            ("model", "gemini-9".to_owned()),
            ("effort", "high".to_owned()),
        ],
    )
    .await;
    assert_eq!(refused["error"]["code"], json!("invalid"), "{refused}");
    let message = refused["error"]["message"].as_str().unwrap_or("");
    assert!(message.contains("gemini-4-neon"), "{refused}");
    assert!(seen.try_recv().is_err(), "nothing was set: {refused}");

    // A model named as the picker shows it is the value it stands for.
    let answer = apply_config(
        &engine,
        &target,
        &meta,
        &[
            ("model", "Gemini 4 Neon".to_owned()),
            ("effort", "high".to_owned()),
        ],
    )
    .await;
    assert!(answer.get("error").is_none(), "{answer}");
    assert_eq!(answer["model"], json!("gemini-4-neon"), "{answer}");
    assert_eq!(answer["effort"], json!("high"), "{answer}");
    let first = seen.recv().await.expect("the model was set");
    assert_eq!(first["configId"], json!("model"));
    assert_eq!(first["value"], json!("gemini-4-neon"));
    let second = seen.recv().await.expect("the effort was set");
    assert_eq!(second["configId"], json!("effort"));
    assert_eq!(second["value"], json!("high"));
    forget(&[&target]);
}
