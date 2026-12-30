//! Starting and messaging threads with no app attached (#3422): the mutating
//! half of [`super::local`], for `start_session`, `message_session` and
//! `fan_out`.
//!
//! The engine cannot hand a thread to a client that is not there, so it opens
//! one itself: a loopback ACP connection to the endpoint this very process
//! published (`server/engine_endpoint.rs`, `server/mod.rs`), and the same
//! `session/new` and `session/prompt` the app sends. The new thread is an
//! ordinary engine thread on any harness, saved in the store and listed when
//! a client opens the app; its updates go to this connection, which answers
//! its permission requests itself — only ever when the caller runs at Full
//! access, because nobody else can approve a card.
//!
//! Links are written to the app's own link book, so `wait_session` settles a
//! delegate however it was started and the app shows the same links when it
//! opens. The turn that settles a link runs here, in the engine, so a link
//! reaches `done` with no app to update it.
//!
//! What this path does not do is stated in `docs/orchestrator.md` › *No app
//! attached*: another machine is out of scope, attachments need the app, and
//! a thread's per-thread access is app-only, so the caller's access is read
//! from what the engine can see (its `/yolo` and Settings › General › Default
//! access).

mod configure;
mod engine;
pub(crate) mod job_workflow;
mod links;
mod loop_run;
mod loops;
mod memory;
mod policy;
mod resolve;
#[cfg(test)]
mod tests;
mod verdict;

use std::path::PathBuf;

use agent_client_protocol::schema::v1::{LoadSessionRequest, NewSessionRequest};
use serde_json::{Map, Value, json};

use super::local::project_of;
pub(crate) use configure::configure;
pub use configure::configure_from_shell;
use engine::{CREATE_TIMEOUT, Engine, LOAD_TIMEOUT};
use links::{
    Reservation, deliver, fan_id, link_gate, links_left, record_fan_out, record_link, reserve,
    slot_refusal,
};
pub(super) use links::{
    cancel_turns, deliver_notice, link_book, merge_notice, stop_link, wakes_without_app,
};
pub(crate) use links::{clear_waiting_links, is_delegate};
pub(crate) use loop_run::{LoopRunEnd, LoopThread};
#[cfg(test)]
pub(crate) use loops::{default_job_account, is_sign_in_failure, signed_out_message};
pub(crate) use loops::{is_transient_failure, run_loop_thread};
pub(crate) use memory::{MEMORY_SCAN_RUNS, notes_from_outputs};
pub(crate) use policy::starts_threads_without_app;
use policy::{
    Access, MAX_DEPTH, access_of, chain_refusal, delegated, delivered_from, error, failed,
    has_active_link, loop_or_linked, needs_app, not_allowed, title_from, unavailable,
};
pub(super) use policy::{caller_approves, delegation, read_needs_approval};
pub(super) use resolve::{account_for, harness_for};
use resolve::{approve_account, is_own_account, model_for, project_for};
pub(crate) use verdict::{VerdictKind, loop_prompt};
#[cfg(test)]
pub(crate) use verdict::{loop_reply_is_quiet, loop_reply_verdict};

/// The preview a `message_session` answer carries.
const PREVIEW_CHARS: usize = 200;

/// One thread this call starts.
struct Ask<'a> {
    prompt: &'a str,
    title: Option<&'a str>,
    project: Option<&'a str>,
    harness: Option<&'a str>,
    model: Option<&'a str>,
    effort: Option<&'a str>,
    account: Option<&'a str>,
    worktree: Option<bool>,
    standalone: bool,
    fan_out: Option<&'a str>,
    /// The most the thread may do (`ask`, `edits`, `full`); never widens it.
    access: Option<Access>,
}

fn ask_of(args: &Value) -> Ask<'_> {
    Ask {
        prompt: args.get("prompt").and_then(Value::as_str).unwrap_or(""),
        title: args.get("title").and_then(Value::as_str),
        project: args.get("project").and_then(Value::as_str),
        harness: args.get("harness").and_then(Value::as_str),
        model: args.get("model").and_then(Value::as_str),
        effort: args.get("effort").and_then(Value::as_str),
        account: args.get("account").and_then(Value::as_str),
        worktree: args.get("worktree").and_then(Value::as_bool),
        standalone: args.get("standalone").and_then(Value::as_bool) == Some(true),
        fan_out: None,
        access: args
            .get("access")
            .and_then(Value::as_str)
            .and_then(|mode| match mode {
                "ask" => Some(Access::Ask),
                "edits" => Some(Access::Edits),
                "full" => Some(Access::Full),
                _ => None,
            }),
    }
}

fn earlier_start(receipt: &crate::data_store::ReceiptRow) -> Result<Option<Value>, Value> {
    use crate::data_store::Receipt;
    match crate::data_store::check_receipt(
        &receipt.caller,
        &receipt.client_request_id,
        &receipt.action,
        &receipt.args_hash,
    ) {
        Ok(Receipt::None) => Ok(None),
        Ok(Receipt::Replay { result, .. }) => Ok(Some(super::local::replay(result))),
        Ok(Receipt::Conflict) => Err(json!({
            "error": {"code": "invalid", "message": "client_request_id reused with different arguments"}
        })),
        Err(error) => Err(unavailable(format!(
            "could not read the start receipt: {error}"
        ))),
    }
}

/// `start_session`: one thread, its first turn running on its own from here.
pub(crate) async fn start(
    caller: &str,
    args: &Value,
    asker: Option<&super::ask_user::Asker>,
    cancel: &tokio_util::sync::CancellationToken,
) -> Value {
    if let Err(remote) = super::local::local_machine(args) {
        return remote;
    }
    if let Err(refusal) = delegation(caller, "start_session") {
        return refusal;
    }
    start_approved(caller, args, asker, cancel).await
}

pub(crate) async fn start_paired(
    args: &Value,
    cancel: &tokio_util::sync::CancellationToken,
) -> Value {
    let mut args = match super::direct_start::prepare_target(args) {
        Ok(args) => args,
        Err(message) => return error("invalid", message),
    };
    if !super::local::read_across_projects() {
        return not_allowed("Cross-project access is disabled on this machine");
    }
    if args["access"].is_null() {
        args["access"] = json!("edits");
    }
    let caller = format!("outside:paired-start-{}", uuid::Uuid::new_v4());
    start_approved(&caller, &args, None, cancel).await
}

async fn start_approved(
    caller: &str,
    args: &Value,
    asker: Option<&super::ask_user::Asker>,
    cancel: &tokio_util::sync::CancellationToken,
) -> Value {
    let mut receipt = args.get(super::CLIENT_REQUEST_ID).and_then(Value::as_str).map(|key| {
        crate::data_store::ReceiptRow {
            caller: caller.to_owned(),
            client_request_id: key.to_owned(),
            action: super::START_SESSION.to_owned(),
            args_hash: super::args_hash(super::START_SESSION, args),
            result_json: failed(format!(
                "start {key} is in progress or its outcome is unknown; check list_sessions in the target project before starting again"
            )).to_string(),
        }
    });
    if let Some(receipt) = &receipt {
        match earlier_start(receipt) {
            Ok(None) => {}
            Ok(Some(answer)) | Err(answer) => return answer,
        }
    }
    let ask = ask_of(args);
    // The slot is checked and held under the gate, which is let go before the
    // thread starts: a harness that takes minutes to start blocks only itself.
    let reservation = if ask.standalone {
        None
    } else {
        match reserve(caller, 1).await {
            Ok(reservation) => Some(reservation),
            Err(refusal) => return refusal,
        }
    };
    match start_one(
        caller,
        &ask,
        reservation.as_ref(),
        asker,
        cancel,
        receipt.as_mut(),
    )
    .await
    {
        Ok(answer) => answer,
        Err(refusal) => refusal,
    }
}

/// `fan_out`: the same task on two to four harnesses, one link each.
pub(crate) async fn fan_out(
    caller: &str,
    args: &Value,
    asker: Option<&super::ask_user::Asker>,
    cancel: &tokio_util::sync::CancellationToken,
) -> Value {
    if let Err(remote) = super::local::local_machine(args) {
        return remote;
    }
    if let Err(refusal) = delegation(caller, "fan_out") {
        return refusal;
    }
    if chain_refusal(caller) {
        return not_allowed(format!(
            "delegation goes {MAX_DEPTH} levels deep; this thread is at the bottom of one and cannot fan out"
        ));
    }
    let Some(entries) = args.get("harnesses").and_then(Value::as_array) else {
        return error("invalid", "harnesses is required");
    };
    if !(super::MIN_FAN_OUT..=super::MAX_FAN_OUT).contains(&entries.len()) {
        return error(
            "invalid",
            format!(
                "fan_out takes {} to {} harnesses, and this call names {}; use start_session for one",
                super::MIN_FAN_OUT,
                super::MAX_FAN_OUT,
                entries.len()
            ),
        );
    }
    let base = ask_of(args);
    let reservation = if base.standalone {
        None
    } else {
        match reserve(caller, entries.len() as u64).await {
            Ok(reservation) => Some(reservation),
            Err(refusal) => return refusal,
        }
    };
    let fan_id = fan_id();
    let title = title_of(&base);
    let mut out: Vec<Value> = Vec::new();
    let mut link_ids: Vec<String> = Vec::new();
    for entry in entries {
        let ask = Ask {
            prompt: base.prompt,
            title: base.title,
            project: base.project,
            harness: entry.get("harness").and_then(Value::as_str),
            model: entry.get("model").and_then(Value::as_str),
            effort: entry.get("effort").and_then(Value::as_str),
            account: entry.get("account").and_then(Value::as_str),
            worktree: base.worktree,
            standalone: base.standalone,
            fan_out: Some(&fan_id),
            access: base.access,
        };
        match start_one(caller, &ask, reservation.as_ref(), asker, cancel, None).await {
            Ok(answer) => {
                if let Some(link) = answer.get("link_id").and_then(Value::as_str) {
                    link_ids.push(link.to_owned());
                }
                out.push(answer);
            }
            Err(refusal) => out.push(json!({
                "harness": ask.harness,
                "error": refusal.get("error").cloned().unwrap_or(refusal),
            })),
        }
    }
    if !base.standalone && !link_ids.is_empty() {
        record_fan_out(caller, &fan_id, &title, base.prompt, &link_ids);
    }
    if base.standalone {
        // A fan-out of the user's own threads: nothing links them or comes back.
        return json!({ "links": out, "standalone": true });
    }
    json!({
        "links": out,
        "fan_out_id": fan_id,
        "links_left": links_left(caller),
    })
}

fn title_of(ask: &Ask<'_>) -> String {
    ask.title
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| title_from(ask.prompt, 60))
}

/// Start one thread and hand its first turn to [`deliver`].
async fn start_one(
    caller: &str,
    ask: &Ask<'_>,
    reservation: Option<&Reservation>,
    asker: Option<&super::ask_user::Asker>,
    cancel: &tokio_util::sync::CancellationToken,
    mut receipt: Option<&mut crate::data_store::ReceiptRow>,
) -> Result<Value, Value> {
    if chain_refusal(caller) {
        return Err(not_allowed(format!(
            "delegation goes {MAX_DEPTH} levels deep; this thread is at the bottom of one and cannot start another"
        )));
    }
    // An outside agent has no thread record: it starts standalone threads in a
    // project it names.
    let outside = super::outside::is_caller(caller);
    let caller_meta = crate::sessions::session_meta_by_id(caller);
    if caller_meta.is_none() && !(outside && ask.standalone) {
        return Err(failed("this thread's own record is missing"));
    }
    let caller_title = match caller_meta.as_ref() {
        Some(meta) => crate::sessions::load_session_title(caller)
            .filter(|title| !title.trim().is_empty())
            .unwrap_or_else(|| meta.title.clone()),
        None => super::outside::name_of_caller(caller).unwrap_or_default(),
    };
    let project = project_for(caller, caller_meta.as_ref(), ask.project)?;
    let harness = harness_for(ask.harness)?;
    let model = model_for(&harness, ask.model)?;
    // A delegate on the caller's own harness runs on the caller's own login
    // unless it names another: that is the usage the user already chose to
    // spend on this work, so it needs no second approval.
    let own_account = crate::harness::store::load(caller)
        .filter(|record| record.harness == harness.id)
        .and_then(|record| record.account);
    let account = account_for(&harness, ask.account)?.or_else(|| own_account.clone());
    let account_dir = crate::harness::config::config_dir()
        .map_err(|error| unavailable(format!("harness configuration is unavailable: {error}")))?;
    let has_accounts = !crate::harness::config::accounts_of(
        &crate::harness::config::load_accounts_in(&account_dir),
        &harness.id,
    )
    .is_empty();
    if has_accounts
        && !is_own_account(own_account.as_deref(), account.as_deref())
        && !caller_approves(caller, caller)
        && !(account.is_some()
            && crate::acp::settings::value("trust-delegate-accounts") == Some(json!(true)))
    {
        approve_account(
            caller,
            &harness.id,
            account.as_deref(),
            &project,
            asker,
            cancel,
        )
        .await?;
    }
    let title = title_of(ask);

    // Everything the engine reads from `session/new` sits under `_meta.rustcode`
    // (`harness::requested`, `threads::parent::requested`, `worktrees::requested`).
    let mut meta = Map::new();
    meta.insert("harness".to_owned(), json!(harness.id));
    meta.insert("title".to_owned(), json!(title));
    if let Some(model) = model.as_ref() {
        meta.insert("model".to_owned(), json!(model));
    }
    if let Some(effort) = ask
        .effort
        .map(str::trim)
        .filter(|effort| !effort.is_empty())
    {
        meta.insert("effort".to_owned(), json!(effort));
    }
    if let Some(account) = account.as_ref() {
        meta.insert("account".to_owned(), json!(account));
    }
    if !ask.standalone {
        meta.insert("parent".to_owned(), json!(caller));
    }
    // The app starts a delegate in a worktree unless the caller says otherwise,
    // and in its folder when the project is not a git repository.
    let in_git = crate::checkpoints::available(std::path::Path::new(&project));
    match ask.worktree {
        Some(true) if !in_git => {
            return Err(not_allowed(format!(
                "{project} is not a git repository, so it has no worktrees to start one in; pass worktree false to run in the folder"
            )));
        }
        Some(false) => {}
        _ if in_git => {
            let mut worktree = json!({ "repo": project, "title": title });
            if let Some(workflow) = crate::worktrees::Workflow::invocation(ask.prompt) {
                worktree["workflow"] = json!(workflow);
            }
            meta.insert("worktree".to_owned(), worktree);
        }
        _ => {}
    }

    // The work an outside agent starts runs at most at the ceiling its grant
    // sets: Auto-edit for a delegate grant, so a command that needs approval is
    // declined and nobody is asked, Full only for a manage or admin grant.
    let thread_access = if outside {
        match super::outside::scope_of_caller(caller) {
            Some(super::outside::Scope::Manage | super::outside::Scope::Admin) => Access::Full,
            _ => Access::Edits,
        }
    } else {
        Access::Full
    };
    // `access` only narrows it: a hub's read-only Loop asks for `ask`.
    let thread_access = match ask.access {
        Some(ceiling) => thread_access.min(ceiling),
        None => thread_access,
    };
    let engine = Engine::open(thread_access).await?;
    let mut request = NewSessionRequest::new(PathBuf::from(&project));
    request.meta = Some(Map::from_iter([(
        "rustcode".to_owned(),
        Value::Object(meta),
    )]));
    if let Some(receipt) = receipt.as_deref() {
        let claimed = crate::data_store::claim_start_receipt(receipt)
            .map_err(|error| unavailable(format!("could not claim the start receipt: {error}")))?;
        if !claimed {
            return earlier_start(receipt)?.ok_or_else(|| {
                unavailable("the start receipt expired during lookup; retry with the same client_request_id")
            });
        }
    }
    // The engine's own `session/new` handler makes the worktree and records it.
    let response = engine
        .request(request, CREATE_TIMEOUT)
        .await
        .map_err(|message| failed(format!(
            "could not confirm the thread start: {message}; check list_sessions in the target project before starting again"
        )))?;
    let session_id = response.session_id.to_string();

    if let Some(receipt) = receipt.as_deref_mut() {
        let checkpoint = failed(format!(
            "thread {session_id} was created; open it or use read_session to check whether its first prompt arrived"
        ));
        crate::data_store::advance_receipt(receipt, &checkpoint).map_err(|error| {
            failed(format!("thread {session_id} was created, but its start receipt could not be updated: {error}; open the thread to continue"))
        })?;
    }

    let mut answer = json!({
        "session_id": session_id,
        "receipt": "started",
        "title": title,
        "harness": harness.id,
        "harness_name": harness.name,
        "access": thread_access.meta(),
    });
    if let Some(model) = model.as_ref() {
        answer["model"] = json!(model);
    }
    if let Some(account) = account.as_ref() {
        answer["account"] = json!(account);
    }
    if ask.standalone {
        // A thread of the user's own: its prompt is its first message, with no
        // "From thread" header and no delegate report to end with (issue 3443).
        deliver(engine, session_id.clone(), ask.prompt.to_owned(), None);
        answer["standalone"] = json!(true);
        return finish_start(receipt, answer, &session_id);
    }
    // The link takes the slot from here on, so the reservation lets it go.
    if let Some(reservation) = reservation {
        reservation.release_one();
    }
    let link = match record_link(
        caller,
        &caller_title,
        &session_id,
        &title,
        ask.prompt,
        &harness.id,
        &harness.name,
        model.as_deref(),
        account.as_deref(),
        ask.fan_out,
        true,
    ) {
        Ok(link) => link,
        Err(reason) => {
            // The thread is real and its task is worth running even when the
            // link could not be written; the caller can still read it.
            deliver(
                engine,
                session_id.clone(),
                delegated(ask.prompt, &caller_title),
                None,
            );
            return Err(failed(format!(
                "the thread {session_id} was started, but its link could not be recorded ({reason}); read it with read_session"
            )));
        }
    };
    deliver(
        engine,
        session_id.clone(),
        delegated(ask.prompt, &caller_title),
        Some(link.clone()),
    );
    answer["link_id"] = json!(link);
    answer["links_left"] = json!(links_left(caller));
    finish_start(receipt, answer, &session_id)
}

fn finish_start(
    receipt: Option<&mut crate::data_store::ReceiptRow>,
    answer: Value,
    session_id: &str,
) -> Result<Value, Value> {
    if let Some(receipt) = receipt {
        crate::data_store::advance_receipt(receipt, &answer).map_err(|error| {
            failed(format!("thread {session_id} was started, but its final receipt could not be saved: {error}; open the thread to check its first prompt"))
        })?;
    }
    Ok(answer)
}

/// `message_session`: deliver a message into a thread this engine can run.
pub(crate) async fn message(caller: &str, args: &Value) -> Value {
    message_with_caller(caller, args, false).await
}

pub(crate) async fn message_paired(args: &Value) -> Value {
    let args = match super::direct_message::prepare_target(args) {
        Ok(args) => args,
        Err(reason) => return error("invalid", reason),
    };
    if !super::local::read_across_projects() {
        return not_allowed("Cross-project access is disabled on this machine");
    }
    let caller = format!("outside:paired-message-{}", uuid::Uuid::new_v4());
    message_with_caller(&caller, &args, true).await
}

async fn message_with_caller(caller: &str, args: &Value, paired: bool) -> Value {
    if let Err(remote) = super::local::local_machine(args) {
        return remote;
    }
    let target = super::local::strip_own_host(
        args.get("session_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim(),
    );
    if target == caller {
        return error("not_allowed", "a thread cannot message itself");
    }
    if args
        .get("attachments")
        .and_then(Value::as_array)
        .is_some_and(|paths| !paths.is_empty())
    {
        return needs_app("message_session with attachments");
    }
    if !paired && let Err(refusal) = delegation(caller, "message_session") {
        return refusal;
    }
    let Some(meta) = crate::sessions::session_meta_by_id(target) else {
        return error("not_found", "no thread has that id; use list_sessions");
    };
    if !super::local::may_reach(caller, target, &meta) {
        return not_allowed(
            "that thread is in another project, and one this thread did not start; messaging across projects is off. Turn on “Let agents read threads in other projects” in Settings › Harnesses, or open the RustCode app to approve it. Nothing was sent.",
        );
    }
    // The message runs a turn on the target at the target's own access, never
    // above it. At Ask nobody is here to approve its tools.
    let target_access = access_of(target);
    if paired && target_access == Access::Full {
        return not_allowed("Paired messages cannot run a Full-access thread. Nothing was sent.");
    }
    if target_access == Access::Ask {
        return needs_app(
            "message_session to a thread that runs at Ask (its turn would stop at every tool)",
        );
    }
    if chain_refusal(caller) {
        return not_allowed(format!(
            "delegation goes {MAX_DEPTH} levels deep; this thread is at the bottom of one and cannot message another"
        ));
    }
    if let Some(refusal) = loop_or_linked(caller, target, &meta) {
        return refusal;
    }
    let caller_title = if super::outside::is_caller(caller) {
        super::outside::name_of_caller(caller).unwrap_or_default()
    } else {
        crate::sessions::load_session_title(caller).unwrap_or_default()
    };
    let text = args.get("message").and_then(Value::as_str).unwrap_or("");

    // A thread open in another RustCode process must not be opened again here:
    // two processes on one history fork it. One open in this engine is safe.
    if !crate::acp::is_acp_session(target)
        && let Some(config_dir) = crate::config::get_config_dir()
        && crate::sessions::session_open_by(&config_dir, target).is_some()
    {
        return unavailable(format!(
            "that thread is open in another RustCode process, and this engine will not open a second copy of it; open the RustCode app, or close it there, and retry. Nothing was sent."
        ));
    }

    let engine = match Engine::open(target_access).await {
        Ok(engine) => engine,
        Err(refusal) => return refusal,
    };
    let cwd = meta
        .workspace_cwd
        .clone()
        .unwrap_or_else(|| PathBuf::from(project_of(target, &meta)));
    if let Err(message) = engine
        .request(
            LoadSessionRequest::new(target.to_owned(), cwd),
            LOAD_TIMEOUT,
        )
        .await
    {
        return unavailable(format!(
            "that thread could not be opened in this engine without the app ({message}); open the RustCode app and retry. Nothing was sent."
        ));
    }
    // One turn at a time: with no queue here, a message to a thread that is
    // working joins its turn (`steer`) or is refused, never started beside it.
    if crate::threads::status::is_running(target) {
        if paired {
            return error(
                "busy",
                "that thread is working on a turn; wait until it is idle before sending a paired message. Nothing was sent.",
            );
        }
        if args.get("steer").and_then(Value::as_bool) == Some(true) {
            return match engine.steer(target, text).await {
                // A steer joins the turn already running: the app makes no new
                // link for it, and the one the caller already waits on settles with it.
                Ok(true) => json!({ "session_id": target, "steered": true }),
                Ok(false) => error(
                    "busy",
                    "that thread's turn did not take a steer (it may be waiting on the user); wait_session on it, or retry. Nothing was sent.",
                ),
                Err(reason) => error(
                    "busy",
                    format!(
                        "the steer did not reach that thread's turn ({reason}); it was not sent as a new message either. Retry."
                    ),
                ),
            };
        }
        return error(
            "busy",
            "that thread is working on a turn; send the message with steer true to join it, or wait_session on it first. Nothing was sent.",
        );
    }
    // `return_to: none` is a one-way message: no link, nothing to wait on and
    // nothing delivered back, so the caller never shows Waiting (issue 3544).
    if !super::waits_for_reply(args) {
        let message = if paired {
            format!("From a paired machine (one-way):\n\n{text}")
        } else {
            delivered_from(text, &caller_title, caller, None)
        };
        deliver(engine, target.to_owned(), message, None);
        let preview: String = text.chars().take(PREVIEW_CHARS).collect();
        return json!({ "session_id": target, "preview": preview, "return_to": "none" });
    }
    let _gate = link_gate().lock().await;
    // A follow-up to a thread this one already works with takes no new slot.
    if !has_active_link(caller, target)
        && let Some(refusal) = slot_refusal(caller, 1)
    {
        return refusal;
    }
    let harness = crate::harness::store::load(target)
        .map(|record| record.harness)
        .unwrap_or_else(|| crate::harness::BUILTIN_ID.to_owned());
    let harness_name = crate::harness::display_name(&harness);
    let title = crate::sessions::load_session_title(target).unwrap_or_default();
    let link = match record_link(
        caller,
        &caller_title,
        target,
        &title,
        text,
        &harness,
        &harness_name,
        None,
        None,
        None,
        false,
    ) {
        Ok(link) => link,
        Err(reason) => return failed(format!("the message could not be recorded: {reason}")),
    };
    deliver(
        engine,
        target.to_owned(),
        delivered_from(text, &caller_title, caller, Some(&link)),
        Some(link.clone()),
    );
    let preview: String = text.chars().take(PREVIEW_CHARS).collect();
    json!({
        "session_id": target,
        "link_id": link,
        "preview": preview,
        "links_left": links_left(caller),
    })
}

/// `interrupt_session` for an outside agent: stop the turn running on another
/// thread of this computer. The links under it are not walked here (an outside
/// agent has none); the answer says whether a turn was running.
pub(crate) async fn interrupt(caller: &str, args: &Value) -> Value {
    if let Err(remote) = super::local::local_machine(args) {
        return remote;
    }
    let target = super::local::strip_own_host(
        args.get("session_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim(),
    );
    if target.is_empty() {
        return error("invalid", "session_id is required");
    }
    if target == caller {
        return error("not_allowed", "a thread cannot stop itself");
    }
    let Some(meta) = crate::sessions::session_meta_by_id(target) else {
        return error("not_found", "no thread has that id; use list_sessions");
    };
    if !super::local::may_reach(caller, target, &meta) {
        return not_allowed(
            "that thread is in another project; acting across projects is off. Turn on “Let agents read threads in other projects” in Settings › Harnesses. Nothing was stopped.",
        );
    }
    let was_running = crate::threads::status::is_active(target);
    let engine = match Engine::open(Access::Ask).await {
        Ok(engine) => engine,
        Err(refusal) => return refusal,
    };
    if let Err(reason) = engine.cancel(target) {
        return failed(format!("the stop did not reach the engine: {reason}"));
    }
    let mut answer = json!({
        "session_id": target,
        "interrupted": was_running,
        "status": crate::threads::status::current(target).as_str(),
    });
    if !was_running {
        answer["note"] = json!("no turn was running on that thread");
    }
    answer
}

/// A thread with a saved history and folder, which the store lists and
/// `session_meta_by_id` finds (a bare detached session has no row yet).
#[cfg(test)]
pub(super) fn test_thread(dir: &std::path::Path) -> String {
    let id = crate::sessions::create_detached_session();
    let _ = crate::sessions::save_session_workspace(
        &id,
        &rustcode_session::SessionWorkspace {
            cwd: dir.to_path_buf(),
            additional_directories: Vec::new(),
            task_workspace_id: None,
        },
    );
    crate::sessions::save_session_history(
        &id,
        &vec![
            rustcode_core::ChatMessage::new("user", "a test thread"),
            rustcode_core::ChatMessage::new("assistant", "ok"),
        ],
    );
    crate::sessions::flush_history();
    id
}
