//! Scheduled job (Loop) thread execution on a local engine.

use std::path::PathBuf;

use agent_client_protocol::schema::v1::{LoadSessionRequest, NewSessionRequest, StopReason};
use serde_json::{Map, Value, json};

use super::engine::{CREATE_TIMEOUT, Engine, LOAD_TIMEOUT};
use super::policy::{Access, unavailable};
use super::resolve::{account_for, harness_for, model_for};
use super::{LoopRunEnd, LoopThread, VerdictKind};
use crate::daemon::model::RunVisibility;

fn archive_result(mode: RunVisibility, fresh: bool, kind: Option<VerdictKind>) -> bool {
    fresh
        && match mode {
            RunVisibility::Smart => kind == Some(VerdictKind::Quiet),
            RunVisibility::All => false,
            RunVisibility::History => kind != Some(VerdictKind::Blocked),
        }
}

#[test]
fn visibility_preserves_existing_threads_and_blockers() {
    use VerdictKind::{Attention, Blocked, Clear, Quiet};
    for mode in [
        RunVisibility::All,
        RunVisibility::Smart,
        RunVisibility::History,
    ] {
        assert!(!archive_result(mode, false, Some(Quiet)));
        assert!(!archive_result(mode, true, Some(Blocked)));
    }
    assert!(archive_result(RunVisibility::Smart, true, Some(Quiet)));
    assert!(!archive_result(RunVisibility::Smart, true, Some(Attention)));
    assert!(!archive_result(RunVisibility::All, true, Some(Quiet)));
    assert!(archive_result(
        RunVisibility::History,
        true,
        Some(Attention)
    ));
    assert!(archive_result(RunVisibility::History, true, Some(Clear)));
}

/// Prefer the app's engine, then the shared server. A crash can leave a stale
/// endpoint description, so try the connection before starting a server.
pub(super) async fn open_job_engine(
    access: Access,
    thread_id: Option<&str>,
) -> Result<(Engine, u32), Value> {
    let run_dir = crate::server::run_dir().map_err(|error| {
        unavailable(format!(
            "could not locate the RustCode run directory: {error}"
        ))
    })?;
    let app = crate::server::engine_endpoint::published(&run_dir);
    let shared = crate::server::running();
    let mut candidates = [app, shared];
    // A repeat run should use the engine already holding its thread, even
    // if the app has been opened since the previous run.
    if let (Some(thread_id), Some(config_dir)) = (thread_id, crate::config::get_config_dir()) {
        candidates.sort_by_cached_key(|info| {
            info.as_ref().is_none_or(|info| {
                crate::sessions::session_open_elsewhere(&config_dir, thread_id, info.pid)
            })
        });
    }
    for info in candidates.into_iter().flatten() {
        if let Ok(engine) = Engine::open_at(info.endpoint, access).await {
            return Ok((engine, info.pid));
        }
    }

    let program = std::env::current_exe().map_err(|error| {
        unavailable(format!("could not locate the RustCode executable: {error}"))
    })?;
    let stream = crate::server::start_and_connect(&program)
        .await
        .map_err(|error| {
            unavailable(format!("could not start the server for this job: {error}"))
        })?;
    let info = crate::server::running()
        .ok_or_else(|| unavailable("the shared server stopped while the job was connecting"))?;
    let engine = Engine::open_stream(stream, access).await?;
    Ok((engine, info.pid))
}

/// The account a scheduled job's run starts on: the job's own, else the one a
/// new thread on the harness would get. A harness with named accounts never
/// falls back to its bare default login, which is often signed out: that is
/// the account the user's turns last ran on, else its first named account.
fn loop_account(
    harness: &crate::harness::ResolvedHarness,
    asked: Option<&str>,
) -> Result<Option<String>, Value> {
    if asked.is_some_and(|asked| !asked.trim().is_empty()) {
        return account_for(harness, asked);
    }
    let Ok(dir) = crate::harness::config::config_dir() else {
        return Ok(None);
    };
    let accounts = crate::harness::config::accounts_of(
        &crate::harness::config::load_accounts_in(&dir),
        &harness.id,
    );
    if accounts.is_empty() {
        return Ok(None);
    }
    let last = crate::data_store::last_account(&harness.id);
    Ok(default_job_account(&accounts, last.as_deref()))
}

/// [`loop_account`]'s pick among `accounts` (one harness's, in config order)
/// when the job names none: the last one used while it still exists, else the first.
pub(crate) fn default_job_account(
    accounts: &[crate::harness::config::HarnessAccount],
    last: Option<&str>,
) -> Option<String> {
    accounts
        .iter()
        .find(|account| Some(account.id.as_str()) == last)
        .or_else(|| accounts.first())
        .map(|account| account.id.clone())
}

/// Whether a harness's error says its login is signed out.
pub(crate) fn is_sign_in_failure(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    [
        "authentication required",
        "not logged in",
        "not signed in",
        "please run /login",
    ]
    .iter()
    .any(|phrase| error.contains(phrase))
}

/// Whether a job run failure looks transient (network blip, rate limit, or
/// temporary provider outage) and should retry with backoff before counting
/// against the auto-pause strike limit.
pub(crate) fn is_transient_failure(error: &str) -> bool {
    if is_sign_in_failure(error) {
        return false;
    }
    let error = error.to_ascii_lowercase();
    [
        "timed out",
        "timeout",
        "connection reset",
        "connection refused",
        "broken pipe",
        "econnreset",
        "temporarily unavailable",
        "service unavailable",
        "overloaded",
        "rate limit",
        "too many requests",
        "http 429",
        "http 502",
        "http 503",
        "http 504",
        "502 bad gateway",
        "503 service",
        "504 gateway",
        "network error",
    ]
    .iter()
    .any(|phrase| error.contains(phrase))
}

/// What a run on a signed-out login says: which login, where it lives, and
/// how to sign it in again.
pub(crate) fn signed_out_message(
    harness: &crate::harness::ResolvedHarness,
    account: Option<&crate::harness::config::HarnessAccount>,
) -> String {
    let layout = crate::harness::config::account_layout(&harness.id);
    let folder = match (account, layout) {
        (Some(account), _) => Some(account.config_dir.clone()),
        (None, Some(layout)) => Some(format!("~/{}", layout.dir_name)),
        (None, None) => None,
    };
    let login = match account {
        Some(account) => format!("the account “{}”", account.display_name()),
        None => "its default login".to_owned(),
    };
    let mut text = format!("{} is not signed in on {login}", harness.name);
    if let Some(folder) = folder.as_deref() {
        text.push_str(&format!(" ({folder})"));
    }
    text.push_str(". Sign in");
    if let (Some(layout), Some(folder)) = (layout, folder.as_deref()) {
        text.push_str(&format!(
            " with `{}={folder} {}`, or in Settings › Harnesses",
            layout.env_var,
            layout.login_command.join(" ")
        ));
    } else {
        text.push_str(" in Settings › Harnesses");
    }
    text.push_str(", or pick a signed-in account in the job's settings; then resume the job.");
    text
}

pub(super) fn refusal(value: Value) -> String {
    value
        .get("message")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| value.to_string())
}

/// Start one job run's thread on a local engine and wait for its turn to
/// end. A read-only run answers every permission request with a refusal, the
/// way an Ask thread with nobody at the keyboard would; otherwise it runs at
/// Full access, as a delegate does.
pub(crate) async fn run_loop_thread(
    run: LoopThread,
    cancellation: tokio_util::sync::CancellationToken,
) -> LoopRunEnd {
    let failed = |error: String| LoopRunEnd::Failed {
        thread_id: None,
        error,
    };
    if !std::path::Path::new(&run.workspace).is_dir() {
        return failed(format!("{} is not a folder", run.workspace));
    }
    let access = if run.read_only {
        Access::Ask
    } else {
        Access::Full
    };
    let (engine, engine_pid) = tokio::select! {
        biased;
        _ = cancellation.cancelled() => return LoopRunEnd::Cancelled { thread_id: None },
        result = open_job_engine(access, run.thread_id.as_deref()) => match result {
            Ok(engine) => engine,
            Err(value) => return failed(refusal(value)),
        },
    };
    let fresh = run.thread_id.is_none();
    // The harness and account a fresh thread started on, for a sign-in error.
    let mut run_login: Option<(crate::harness::ResolvedHarness, Option<String>)> = None;
    let thread_id = match run.thread_id.as_deref() {
        Some(thread_id) => {
            match open_loop_thread(
                &engine,
                engine_pid,
                thread_id,
                &run.workspace,
                &cancellation,
            )
            .await
            {
                Ok(()) => thread_id.to_owned(),
                Err(end) => return end,
            }
        }
        None => match start_job_thread(&engine, &run, &cancellation).await {
            Ok((thread_id, login)) => {
                run_login = Some(login);
                thread_id
            }
            Err(end) => return end,
        },
    };
    let mut text = super::verdict::loop_prompt(&run.name, &run.prompt, run.read_only);
    if fresh {
        text.push_str(&super::memory::memory_text(&run.memory));
    }
    let ended = tokio::select! {
        _ = cancellation.cancelled() => {
            let _ = engine.cancel(&thread_id);
            return LoopRunEnd::Cancelled { thread_id: Some(thread_id) };
        }
        ended = engine.prompt(&thread_id, &text) => ended,
    };
    match ended {
        Ok(StopReason::EndTurn) => {
            let reply = super::super::local::last_reply_cut(&thread_id).map(|(reply, _)| reply);
            let classified = reply.as_deref().map(super::verdict::classify_reply);
            let note = fresh
                .then(|| reply.as_deref().and_then(super::memory::last_note))
                .flatten();
            let kind = classified.as_ref().map(|(kind, _)| *kind);
            if archive_result(run.results, fresh, kind) {
                let _ = crate::threads::status::set(&thread_id, "done");
            }
            let quiet = fresh && kind == Some(VerdictKind::Quiet);
            let (outcome, verdict) = if quiet {
                (None, None)
            } else if let Some((kind, text)) = classified {
                let outcome = (kind != VerdictKind::Quiet).then_some(kind);
                (outcome, text)
            } else {
                (None, None)
            };
            LoopRunEnd::Finished {
                thread_id,
                quiet,
                verdict,
                outcome,
                note,
                suggestion: reply.as_deref().and_then(super::memory::last_suggestion),
            }
        }
        Ok(other) => LoopRunEnd::Failed {
            thread_id: Some(thread_id),
            error: format!("the turn stopped: {other:?}"),
        },
        Err(message) if is_sign_in_failure(&message) => LoopRunEnd::SignedOut {
            error: signed_out_error(&thread_id, run_login, &message),
            thread_id: Some(thread_id),
        },
        Err(message) => LoopRunEnd::Failed {
            thread_id: Some(thread_id),
            error: message,
        },
    }
}

/// Start a fresh thread for a job run in its workspace, on its harness,
/// account, model and effort, titled with the job's name and filed under it.
/// The thread's id and the login it started on.
pub(super) async fn start_job_thread(
    engine: &Engine,
    run: &LoopThread,
    cancellation: &tokio_util::sync::CancellationToken,
) -> Result<(String, (crate::harness::ResolvedHarness, Option<String>)), LoopRunEnd> {
    let failed = |error: String| LoopRunEnd::Failed {
        thread_id: None,
        error,
    };
    let harness = match harness_for(run.harness.as_deref()) {
        Ok(harness) => harness,
        Err(value) => return Err(failed(refusal(value))),
    };
    let model = match model_for(&harness, run.model.as_deref()) {
        Ok(model) => model,
        Err(value) => return Err(failed(refusal(value))),
    };
    let account = match loop_account(&harness, run.account.as_deref()) {
        Ok(account) => account,
        Err(value) => return Err(failed(refusal(value))),
    };
    let login = (harness.clone(), account.clone());
    let mut meta = Map::new();
    meta.insert("harness".to_owned(), json!(harness.id));
    if let Some(account) = account {
        meta.insert("account".to_owned(), json!(account));
    }
    meta.insert("title".to_owned(), json!(run.name));
    // The run's thread belongs to the Jobs view, not the thread list.
    // Store the stable job id so "View job" still resolves after renames
    // or beyond the recent-run history cap.
    let job_ref = if run.id.is_empty() {
        &run.name
    } else {
        &run.id
    };
    meta.insert("scheduledJob".to_owned(), json!(job_ref));
    if let Some(model) = model.as_ref() {
        meta.insert("model".to_owned(), json!(model));
    }
    if let Some(effort) = run
        .effort
        .as_deref()
        .map(str::trim)
        .filter(|effort| !effort.is_empty())
    {
        meta.insert("effort".to_owned(), json!(effort));
    }
    let mut request = NewSessionRequest::new(PathBuf::from(&run.workspace));
    request.meta = Some(Map::from_iter([(
        "rustcode".to_owned(),
        Value::Object(meta),
    )]));
    let created = tokio::select! {
        _ = cancellation.cancelled() => return Err(LoopRunEnd::Cancelled { thread_id: None }),
        created = engine.request(request, CREATE_TIMEOUT) => created,
    };
    match created {
        Ok(response) => Ok((response.session_id.to_string(), login)),
        Err(message) => Err(failed(format!("the thread could not start: {message}"))),
    }
}

/// The sign-in error of a run: the login a fresh thread started on, else the
/// one the job's own thread runs on (its `harness.json`).
fn signed_out_error(
    thread_id: &str,
    login: Option<(crate::harness::ResolvedHarness, Option<String>)>,
    message: &str,
) -> String {
    let login = login.or_else(|| {
        let record = crate::harness::store::load(thread_id)?;
        let harness = harness_for(Some(&record.harness)).ok()?;
        Some((harness, record.account))
    });
    let Some((harness, account)) = login else {
        return format!("{message}: the harness is not signed in. Sign in, then resume the loop.");
    };
    let account = account.and_then(|id| {
        let dir = crate::harness::config::config_dir().ok()?;
        crate::harness::config::find_account(
            &crate::harness::config::load_accounts_in(&dir),
            &harness.id,
            &id,
        )
        .ok()
    });
    signed_out_message(&harness, account.as_ref())
}

/// Open the thread a Loop sends every run to, in this engine. A thread that
/// is gone fails the run; one that is busy, or open in another RustCode
/// process, skips it.
async fn open_loop_thread(
    engine: &Engine,
    engine_pid: u32,
    thread_id: &str,
    workspace: &str,
    cancellation: &tokio_util::sync::CancellationToken,
) -> Result<(), LoopRunEnd> {
    let failed = |error: String| LoopRunEnd::Failed {
        thread_id: Some(thread_id.to_owned()),
        error,
    };
    let Some(meta) = crate::sessions::session_meta_by_id(thread_id) else {
        return Err(failed(format!(
            "the Loop's thread {thread_id} no longer exists; edit the Loop to pick another"
        )));
    };
    if crate::threads::status::is_running(thread_id) {
        return Err(LoopRunEnd::Skipped(
            "the Loop's thread was working on a turn, so the run was skipped".to_owned(),
        ));
    }
    if let Some(config_dir) = crate::config::get_config_dir()
        && crate::sessions::session_open_elsewhere(&config_dir, thread_id, engine_pid)
    {
        return Err(LoopRunEnd::Skipped(
            "the Loop's thread is open in another RustCode process, so the run was skipped"
                .to_owned(),
        ));
    }
    let cwd = meta
        .workspace_cwd
        .clone()
        .unwrap_or_else(|| PathBuf::from(workspace));
    let loaded = tokio::select! {
        _ = cancellation.cancelled() => {
            return Err(LoopRunEnd::Cancelled { thread_id: Some(thread_id.to_owned()) });
        }
        loaded = engine.request(LoadSessionRequest::new(thread_id.to_owned(), cwd), LOAD_TIMEOUT) => loaded,
    };
    loaded
        .map(|_| ())
        .map_err(|message| failed(format!("the Loop's thread could not be opened: {message}")))
}
