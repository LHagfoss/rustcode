//! The orchestration calls the engine answers itself, for a thread whose
//! client does not host them (#3422): a terminal or headless run, a session
//! owner started by a paired machine, or a server-only thread whose app has
//! closed. The app stays the host whenever its client is attached and another
//! call can reach it; this is the fallback behind that call, not a second
//! answer in front of it.
//!
//! Reads need no approval, so they are served here directly from the same
//! store the app reads: threads, harnesses, the paired machines on disk, the
//! link book the app saves, and the thread status files. Starting and
//! messaging threads (`start_session`, `message_session`, `fan_out`) open a
//! loopback ACP connection to this engine and run the same `session/new` and
//! `session/prompt` the app would ([`local_threads`]), and only at Full
//! access: with no app there is nobody to approve a card. `configure_session`
//! reads a thread's model and effort, and changes them over the same loopback
//! (`session/set_config_option`). The other management tools still need the
//! app, and say so by name instead of disappearing.

use std::collections::{BTreeSet, HashMap};
use std::path::Path;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use rustcode_core::ChatMessage;

mod fleet_usage;
#[cfg(test)]
mod fleet_usage_tests;
pub(super) mod inventory_route;
pub(super) mod machines;
pub(crate) mod paired_read;
#[cfg(test)]
mod paired_read_tests;
pub(crate) mod thread_reads;

/// One `read_session` page, as the app pages it.
const READ_BYTES: usize = 16 * 1024;
/// Models listed per harness, and the most a `model` filter returns.
const LISTED_MODELS: usize = 12;
const FILTERED_MODELS: usize = 50;
/// The most delegates one `thread_status` reports.
const MAX_DELEGATES: usize = 12;
/// The most threads `search_sessions` returns, as the app's.
const MAX_SEARCH_HITS: usize = 30;
/// How often a local `wait_session` re-reads the link book.
const WAIT_CHECK: Duration = Duration::from_millis(250);
/// What `list_machines` calls this computer, as the app does.
pub(super) const LOCAL_MACHINE_ID: &str = "local";

/// Answer one orchestration call without the app, as the tool result the
/// engine's built-in harness returns.
pub(crate) async fn answer(
    session_id: &str,
    cancel: &CancellationToken,
    name: &str,
    args: &Value,
) -> rustcode_tools::ToolExecutionOutput {
    super::output(name, answer_json(session_id, cancel, name, args).await)
}

/// Answer one orchestration call without the app, as the client's JSON shape,
/// so `orchestration::output` formats it the way it formats the app's answer.
pub(crate) async fn answer_json(
    session_id: &str,
    cancel: &CancellationToken,
    name: &str,
    args: &Value,
) -> Value {
    answer_json_with_asker(session_id, cancel, name, args, None).await
}

/// The hub supplies the harness's permission channel for engine-owned merges
/// and for the account card a delegate on a named login needs.
pub(crate) async fn answer_json_with_asker(
    session_id: &str,
    cancel: &CancellationToken,
    name: &str,
    args: &Value,
    asker: Option<super::ask_user::Asker>,
) -> Value {
    if !super::is_tool(name) {
        return error("invalid", format!("{name} is not an orchestration tool"));
    }
    if let Err(reason) = super::validate(name, args) {
        return error("invalid", format!("invalid {name} call: {reason}"));
    }
    if let Some(refusal) = super::direct_read::preflight(name, args) {
        return serde_json::from_str(&refusal.content)
            .unwrap_or_else(|_| error("invalid", "Invalid machine selector"));
    }
    // On a hub, a thread's call that targets a linked member forwards over the
    // hub link just as an outside agent's call does, gated by the caller's
    // own access level.
    if !super::outside::is_caller(session_id) && targets_remote_machine(args) {
        let needs_write = super::outside::changes_things(name, args);
        if needs_write {
            if let Err(refusal) = super::local_threads::delegation(session_id, name) {
                return refusal;
            }
        } else if read_needs_approval(session_id) {
            return error(
                "unavailable",
                format!(
                    "{name} needs the RustCode app open to approve the read; this thread runs on a machine whose app is not attached. Open the RustCode app and retry. Nothing was sent."
                ),
            );
        }
        if let Some(forwarded) =
            super::outside_hub::forward_from_thread(session_id, name, args).await
        {
            return forwarded;
        }
        if let Some(answer) = super::direct_inventory::forward(session_id, name, args, cancel).await
        {
            return serde_json::from_str(&answer.content).unwrap_or_else(|_| {
                error(
                    "unavailable",
                    "The paired machine returned an invalid answer",
                )
            });
        }
    }
    if name == super::START_SESSION {
        return super::local_threads::start(session_id, args, asker.as_ref(), cancel).await;
    }
    // A retry key makes a call that must not happen twice safe to retry.
    let key = args
        .get(super::CLIENT_REQUEST_ID)
        .and_then(Value::as_str)
        .filter(|key| !key.is_empty());
    if let Some(key) = key {
        if let Some(answer) = super::hub_receipts::earlier(session_id, key, name, args) {
            return answer;
        }
        match receipts().earlier(session_id, key, name, args) {
            Earlier::Replayed(answer) => return replay(answer),
            Earlier::Conflict => {
                return error(
                    "invalid",
                    "client_request_id reused with different arguments",
                );
            }
            Earlier::None => {}
        }
    }
    let answer = match name {
        super::LIST_SESSIONS => thread_reads::list_sessions(session_id, args),
        super::THREAD_TODOS => super::thread_todos::answer(Some(session_id), args),
        super::READ_SESSION => read_session(session_id, args),
        super::SEARCH_SESSIONS => search_sessions(session_id, args).await,
        super::LIST_PROJECTS => thread_reads::list_projects(args),
        super::LIST_HARNESSES => list_harnesses(args).await,
        super::LIST_MACHINES => list_machines(session_id, cancel, args).await,
        super::RUN_MACHINE_COMMAND => run_machine_command(session_id, cancel, args).await,
        super::LIST_WORKTREES => list_worktrees(session_id, args),
        super::READ_PROJECT => read_project(session_id, args),
        super::READ_ACTIVITY => read_activity(session_id, args),
        super::THREAD_STATUS => thread_status(session_id, args),
        super::WAIT_SESSION => wait_session(session_id, cancel, args).await,
        super::MESSAGE_SESSION => super::local_threads::message(session_id, args).await,
        super::FAN_OUT => {
            super::local_threads::fan_out(session_id, args, asker.as_ref(), cancel).await
        }
        super::UPDATE_SESSION => update_own_session(session_id, args),
        super::CONFIGURE_SESSION => super::local_threads::configure(session_id, args).await,
        super::COMPACT_SESSION => super::local_compact::answer(session_id, args),
        super::INTERRUPT_SESSION => super::local_interrupt::answer(session_id, args).await,
        super::THREAD_USAGE => thread_usage(session_id, args),
        super::QUERY_DATA => query_data(args),
        super::MERGE_WHEN_GREEN => {
            super::local_merge::answer(session_id, args, asker, cancel).await
        }
        _ => app_required(name),
    };
    if let Some(key) = key
        && answer.get("error").is_none()
    {
        receipts().record(session_id, key, name, args, &answer);
        super::hub_receipts::record(session_id, key, name, args, &answer);
    }
    answer
}

fn error(code: &str, message: impl Into<String>) -> Value {
    json!({ "error": { "code": code, "message": message.into() } })
}

fn app_required(name: &str) -> Value {
    let verb = if super::KEYED_TOOL_NAMES.contains(&name) {
        "approve and run it"
    } else {
        "answer it"
    };
    let instead = cli_instead(name)
        .map(|command| format!(" On this machine `{command}` answers it from a shell."))
        .unwrap_or_default();
    error(
        "unavailable",
        format!(
            "{name} needs the RustCode app open to {verb}; this thread runs on a machine whose app is not attached. Open the RustCode app and retry.{instead} Nothing was sent."
        ),
    )
}

/// The shell command that answers a tool's question without the app, for the
/// tools the engine still cannot answer itself (issue 4094).
fn cli_instead(name: &str) -> Option<&'static str> {
    Some(match name {
        super::WORKTREE_STATUS => "rc worktree status <path>",
        super::LIST_PULL_REQUESTS => "gh pr list",
        _ => return None,
    })
}

/// `thread_usage` from this machine's data store, read as `rc usage` reads it
/// and scoped as the app scopes it: every project while "Let agents read
/// threads in other projects" is on, else only the caller's (issue 4094).
fn thread_usage(session_id: &str, args: &Value) -> Value {
    if let Err(remote) = local_machine(args) {
        return remote;
    }
    let text = |key: &str| {
        args.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    let asked = text("project");
    let (project, scope) = if read_across_projects() {
        let scope = if asked.is_some() {
            "this project"
        } else {
            "every project"
        };
        (asked, scope)
    } else {
        let own = crate::sessions::session_meta_by_id(session_id)
            .map(|meta| project_of(session_id, &meta))
            .filter(|own| !own.is_empty());
        let refused = || {
            error(
                "not_allowed",
                "reading usage across projects is off; turn on “Let agents read threads in other projects” in Settings › Delegation",
            )
        };
        let Some(own) = own else {
            return refused();
        };
        if asked.is_some_and(|asked| clean_path(&asked) != own) {
            return refused();
        }
        (Some(own), "this project")
    };
    let request = crate::acp::data::DataUsageRequest {
        since: text("since"),
        group_by: text("group_by"),
        project,
        thread_id: text("thread_id"),
        utc_offset_minutes: None,
        sections: super::usage_sections(args),
    };
    match crate::acp::data::usage(request) {
        Ok(mut answer) => {
            if let Some(object) = answer.as_object_mut() {
                object.insert("scope".to_owned(), json!(scope));
            }
            super::data_scope::mark_local(super::THREAD_USAGE, &mut answer);
            answer
        }
        Err(why) => error("failed", format!("the data store did not answer: {why}")),
    }
}

/// `query_data` from this machine's data store, through the guards
/// `rc data query` uses. SQL cannot be narrowed to one project, so it needs
/// the cross-project setting, as in the app (issue 4094).
fn query_data(args: &Value) -> Value {
    if let Err(remote) = local_machine(args) {
        return remote;
    }
    if !read_across_projects() {
        return error(
            "not_allowed",
            "SQL reads every project, so it needs “Let agents read threads in other projects” in Settings › Delegation",
        );
    }
    let request = crate::acp::data::DataQueryRequest {
        sql: args
            .get("sql")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        limit: args
            .get("limit")
            .and_then(Value::as_u64)
            .map(|limit| u32::try_from(limit).unwrap_or(u32::MAX)),
    };
    match crate::acp::data::query(request) {
        Ok(mut answer) => {
            super::data_scope::mark_local(super::QUERY_DATA, &mut answer);
            answer
        }
        Err(why) => error("failed", format!("the data store did not answer: {why}")),
    }
}

/// `update_session` on the caller's own thread: its status and pin, stored in
/// the thread's folder and told to every client (`thread_status`). This is
/// how an agent settles itself on a machine whose app is not the host. Its
/// title is saved here too (issue 4094), unless the user named the thread,
/// which keeps their name as the app does (issue 3599). A read mark or a
/// snooze needs the app: in a call that also sets the status, pin or title
/// they are skipped and named in `not_applied` (issue 3921), and on their own
/// the call fails naming them. Another thread (which asks the user first)
/// still needs the app, and then nothing is changed.
fn update_own_session(session_id: &str, args: &Value) -> Value {
    if let Err(remote) = local_machine(args) {
        return remote;
    }
    let target = args
        .get("session_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|target| !target.is_empty())
        .map(strip_own_host);
    if target.is_some_and(|target| target != session_id) {
        return app_required(super::UPDATE_SESSION);
    }
    let given = |key: &str| !matches!(args.get(key), None | Some(Value::Null));
    let new_title = args
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|title| !title.is_empty());
    let not_applied: Vec<&str> = given("unread")
        .then_some("unread")
        .into_iter()
        .chain(
            args.get("snoozed_until")
                .is_some()
                .then_some("snoozed_until"),
        )
        .collect();
    if !not_applied.is_empty() && !given("status") && !given("pinned") && new_title.is_none() {
        return app_only_fields(&not_applied);
    }
    let requested = args.get("requested_by_user").and_then(Value::as_bool) == Some(true);
    let title_kept = new_title.is_some() && !requested && user_titled(session_id);
    if let Some(title) = new_title
        && !title_kept
    {
        if requested {
            crate::sessions::save_user_session_title(session_id, title);
        } else {
            crate::sessions::save_session_title(session_id, title);
        }
        crate::threads::status::announce(
            session_id,
            agent_client_protocol::schema::v1::SessionUpdate::SessionInfoUpdate(
                agent_client_protocol::schema::v1::SessionInfoUpdate::new().title(title.to_owned()),
            ),
        );
    }
    if let Some(pinned) = args.get("pinned").and_then(Value::as_bool)
        && let Err(why) = crate::threads::status::set_pinned(session_id, pinned)
    {
        return error("failed", why);
    }
    let status = args
        .get("status")
        .and_then(Value::as_str)
        .map(|choice| match choice {
            "settled" => "done",
            "active" => "idle",
            other => other,
        });
    if let Some(status) = status
        && let Err(why) = crate::threads::status::set_own_status(session_id, status)
    {
        return error("failed", why);
    }
    let title = crate::sessions::load_session_title(session_id)
        .or_else(|| crate::sessions::session_meta_by_id(session_id).map(|meta| meta.title));
    let mut answer = json!({
        "session_id": session_id,
        "title": title,
        "pinned": crate::threads::status::pinned(session_id),
        // The status this call set: a thread settled in its own last turn still
        // runs until that turn ends (issue 3529); `running` says so.
        "status": status.unwrap_or_else(|| crate::threads::status::current(session_id).as_str()),
        "running": crate::threads::status::is_running(session_id),
        "snoozed_until": Value::Null,
        "not_applied": not_applied,
    });
    if title_kept {
        answer["title_kept"] = json!("The user named this thread, so its title stays as it is.");
    }
    answer
}

/// Whether the user named the thread themselves: the engine's record of a
/// `/change_title`, or the marker the app leaves beside it on a rename.
fn user_titled(session_id: &str) -> bool {
    crate::threads::status::user_titled(session_id)
}

/// The refusal for a call that sets only what needs the app, naming it.
fn app_only_fields(fields: &[&str]) -> Value {
    let name = super::UPDATE_SESSION;
    let fields = fields.join(", ");
    error(
        "unavailable",
        format!(
            "{name} cannot set {fields} without the RustCode app attached to this machine; status, pinned and title work without it. Nothing was changed."
        ),
    )
}

/// This computer's gateway id (`remote/gateway.json`), or empty while none exists.
pub(super) fn own_host_id() -> String {
    crate::config::get_config_dir()
        .map(|dir| crate::fleet::own_id(&dir))
        .unwrap_or_default()
}

/// Whether `asked` names this computer: `"local"`, its display name, its OS
/// host name, or its own `gateway_id`.
pub(super) fn is_local_machine_name(asked: &str) -> bool {
    let asked = asked.trim();
    if asked.is_empty() {
        return true;
    }
    if asked.eq_ignore_ascii_case(LOCAL_MACHINE_ID) || asked.eq_ignore_ascii_case(&local_name()) {
        return true;
    }
    if sysinfo::System::host_name()
        .as_deref()
        .is_some_and(|os_name| asked.eq_ignore_ascii_case(os_name))
    {
        return true;
    }
    let own = own_host_id();
    !own.is_empty() && asked.eq_ignore_ascii_case(&own)
}

/// Strip `<host_id>/` from a keyed thread id when `<host_id>` names this
/// computer (for example when a user pastes a remote thread id from the app
/// into a thread running on that very machine).
pub(super) fn strip_own_host(id: &str) -> &str {
    let trimmed = id.trim();
    if let Some((host, rest)) = trimmed.split_once('/')
        && !rest.is_empty()
        && is_local_machine_name(host)
    {
        return rest;
    }
    trimmed
}

/// Whether `args` targets a machine other than this computer (via `machine` or
/// a `<host>/<session_id>` prefix).
pub(super) fn targets_remote_machine(args: &Value) -> bool {
    if let Some(asked) = args
        .get("machine")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|asked| !asked.is_empty())
    {
        return !is_local_machine_name(asked);
    }
    if let Some(session) = args.get("session_id").and_then(Value::as_str)
        && let Some((host, rest)) = session.trim().split_once('/')
        && !host.is_empty()
        && !rest.is_empty()
    {
        return !is_local_machine_name(host);
    }
    false
}

/// The call's `machine` names this computer, or the tool needs the app to
/// reach another one.
pub(super) fn local_machine(args: &Value) -> Result<(), Value> {
    let Some(asked) = args
        .get("machine")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|asked| !asked.is_empty())
    else {
        return Ok(());
    };
    if is_local_machine_name(asked) {
        return Ok(());
    }
    Err(error(
        "unavailable",
        format!(
            "reading or acting on {asked} needs the RustCode app open or a hub link; this engine serves only this computer's threads. Nothing was sent."
        ),
    ))
}

/// The app's "Let agents read threads in other projects" setting, which it
/// seeds into `<config>/settings.json`. On unless the machine says otherwise,
/// as the registry default is.
pub(crate) fn read_across_projects() -> bool {
    crate::acp::settings::value("read-across-projects")
        .and_then(|value| value.as_bool())
        .unwrap_or(true)
}

pub(super) fn reach_refused() -> String {
    "reading across projects is off; turn on “Let agents read threads in other projects” in Settings › Harnesses".to_owned()
}

/// Whether `caller` may act on `target`: the same project, a thread it
/// started, or the cross-project setting (the app's `checkManage`).
pub(super) fn may_reach(caller: &str, target: &str, meta: &crate::sessions::SessionMeta) -> bool {
    let caller_meta = crate::sessions::session_meta_by_id(caller);
    caller_meta.as_ref().is_some_and(|caller_meta| {
        same_project(
            Some(&reach_of(caller, caller_meta)),
            &reach_of(target, meta),
        )
    }) || crate::sessions::load_session_parent(target)
        .and_then(|parent| parent.id)
        .is_some_and(|parent| parent == caller)
        || read_across_projects()
}

/// Whether a read would have shown the app's approval card: a Full-access
/// thread reads without one, Auto-edit lets reads through, Ask asks first.
fn read_needs_approval(session_id: &str) -> bool {
    super::local_threads::read_needs_approval(session_id)
}

/// cross-project setting.
async fn search_sessions(session_id: &str, args: &Value) -> Value {
    if let Err(remote) = local_machine(args) {
        return remote;
    }
    let all_projects = args
        .get("all_projects")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if all_projects && !read_across_projects() {
        return error("not_allowed", reach_refused());
    }
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_owned();
    let request = crate::threads::index::SearchRequest {
        query: query.clone(),
        limit: Some(100),
    };
    // The index is a convenience: a title match still answers without it.
    let said: HashMap<String, String> =
        tokio::task::spawn_blocking(move || crate::threads::index::answer_search(&request))
            .await
            .ok()
            .and_then(Result::ok)
            .and_then(|found| found.get("results").and_then(Value::as_array).cloned())
            .unwrap_or_default()
            .into_iter()
            .filter_map(|hit| {
                Some((
                    hit.get("session_id")?.as_str()?.to_owned(),
                    hit.get("snippet")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                ))
            })
            .collect();
    let words: Vec<String> = query
        .to_lowercase()
        .split_whitespace()
        .map(str::to_owned)
        .collect();
    let caller = crate::sessions::session_meta_by_id(session_id);
    let caller_reach = caller.as_ref().map(|meta| reach_of(session_id, meta));
    let mut rows: Vec<(String, Value)> = Vec::new();
    for meta in crate::sessions::list_sessions() {
        let Some(id) = crate::sessions::session_id_from_path(&meta.path) else {
            continue;
        };
        if id == session_id {
            continue;
        }
        let title = meta.title.to_lowercase();
        if !said.contains_key(&id) && !words.iter().all(|word| title.contains(word)) {
            continue;
        }
        if !all_projects {
            let started_by_caller = crate::sessions::load_session_parent(&id)
                .and_then(|parent| parent.id)
                .is_some_and(|parent| parent == session_id);
            if !same_project(caller_reach.as_deref(), &reach_of(&id, &meta)) && !started_by_caller {
                continue;
            }
        }
        let mut row = json!({
            "session_id": id,
            "title": meta.title.clone(),
            "status": crate::threads::status::current(&id).as_str(),
        });
        if all_projects {
            row["project"] = json!(project_of(&id, &meta));
        }
        if let Some(snippet) = said.get(&id).filter(|snippet| !snippet.is_empty()) {
            row["snippet"] = json!(snippet);
        }
        rows.push((updated_at(&meta).unwrap_or_default(), row));
    }
    rows.sort_by(|left, right| right.0.cmp(&left.0));
    let sessions: Vec<Value> = rows
        .into_iter()
        .take(MAX_SEARCH_HITS)
        .map(|(_, row)| row)
        .collect();
    json!({
        "machine": local_name(),
        "machine_id": LOCAL_MACHINE_ID,
        "sessions": sessions,
    })
}

fn read_session(caller: &str, args: &Value) -> Value {
    if let Err(remote) = local_machine(args) {
        return remote;
    }
    let target = strip_own_host(args.get("session_id").and_then(Value::as_str).unwrap_or(""));
    if target == caller {
        return error("not_allowed", "a thread cannot read itself");
    }
    let Some(meta) = crate::sessions::session_meta_by_id(target) else {
        return error("not_found", "no thread has that id; use list_sessions");
    };
    let caller_meta = crate::sessions::session_meta_by_id(caller);
    let reaches = caller_meta.as_ref().is_some_and(|caller_meta| {
        same_project(
            Some(&reach_of(caller, caller_meta)),
            &reach_of(target, &meta),
        )
    }) || crate::sessions::load_session_parent(target)
        .and_then(|parent| parent.id)
        .is_some_and(|parent| parent == caller);
    if !reaches && !read_across_projects() {
        return error("not_allowed", reach_refused());
    }
    // In Ask mode the app shows a read card before it reads another thread.
    // No app means no card, so refuse instead of reading without the answer.
    if read_needs_approval(caller) {
        return error(
            "unavailable",
            format!(
                "read_session on {target} needs the RustCode app open to approve the read; this thread runs on a machine whose app is not attached. Open the RustCode app and retry. Nothing was sent."
            ),
        );
    }
    paired_read::render(target, &meta, args)
}

/// A thread's turns as `read_session` gives them: the request, its replies,
/// and how many files its tools changed.
struct Turn {
    user: String,
    /// The turn's last assistant item, as the app's `turnsOf` keeps it.
    assistant: String,
    files: BTreeSet<String>,
}

fn turns(history: &[ChatMessage]) -> Vec<Turn> {
    let mut out = Vec::new();
    let mut current: Option<Turn> = None;
    for message in history {
        if message.is_user_request() {
            out.extend(current.take());
            current = Some(Turn {
                user: message.content.clone(),
                assistant: String::new(),
                files: BTreeSet::new(),
            });
            continue;
        }
        let Some(turn) = current.as_mut() else {
            continue;
        };
        if message.role == "assistant"
            && !message.conversation_recap
            && !message.content.trim().is_empty()
        {
            turn.assistant = message.content.clone();
        }
        if let Some(result) = &message.tool_result {
            turn.files.extend(result.changed_paths.iter().cloned());
        }
    }
    out.extend(current);
    out
}

fn render_read(
    title: &str,
    session_id: &str,
    status: &str,
    project: &str,
    turns: &[Turn],
) -> String {
    let mut lines = vec![
        format!("Thread: {title}"),
        format!("Thread ID: {session_id}"),
        format!("Status: {status}"),
        format!("Project: {project}"),
        format!("Turns: {}", turns.len()),
        String::new(),
    ];
    for (index, turn) in turns.iter().enumerate() {
        lines.push(format!("Turn {}", index + 1));
        lines.push("  user:".to_owned());
        for line in turn.user.split('\n') {
            lines.push(format!("    {line}"));
        }
        lines.push("  assistant:".to_owned());
        for line in turn.assistant.split('\n') {
            lines.push(format!("    {line}"));
        }
        lines.push(format!("  files changed: {}", turn.files.len()));
        lines.push(String::new());
    }
    lines.join("\n")
}

/// `text` from byte `offset`, at most [`READ_BYTES`], cut on a character
/// boundary: the next offset, or `None` at the end.
fn page_of(text: &str, offset: usize) -> Result<(String, Option<usize>), String> {
    let bytes = text.as_bytes();
    if offset > bytes.len() {
        return Err(format!(
            "offset {offset} is out of range; this answer is {} bytes",
            bytes.len()
        ));
    }
    if offset < bytes.len() && (bytes[offset] & 0xc0) == 0x80 {
        return Err(
            "offset must be on a UTF-8 character boundary; use the returned next_offset".to_owned(),
        );
    }
    let mut end = (offset + READ_BYTES).min(bytes.len());
    while end > offset && end < bytes.len() && (bytes[end] & 0xc0) == 0x80 {
        end -= 1;
    }
    let page = text
        .get(offset..end)
        .ok_or_else(|| "offset must be on a UTF-8 character boundary".to_owned())?;
    Ok((page.to_owned(), (end < bytes.len()).then_some(end)))
}

/// `list_harnesses`: the harnesses this machine can run, with the models and
/// named accounts the app's own snapshot carries.
async fn list_harnesses(args: &Value) -> Value {
    if let Err(remote) = local_machine(args) {
        return remote;
    }
    let snapshot = match crate::harness::snapshot().await {
        Ok(snapshot) => snapshot,
        Err(reason) => {
            return error(
                "failed",
                format!("the harness list could not be read: {reason}"),
            );
        }
    };
    let mut rows: Vec<Value> = snapshot
        .get("harnesses")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let asked = args
        .get("harness")
        .and_then(Value::as_str)
        .map(|asked| asked.trim().to_lowercase())
        .filter(|asked| !asked.is_empty());
    if let Some(asked) = asked.as_ref() {
        let by_id: Vec<Value> = rows
            .iter()
            .filter(|row| {
                row.get("id")
                    .and_then(Value::as_str)
                    .is_some_and(|id| id.to_lowercase() == *asked)
            })
            .cloned()
            .collect();
        let field =
            |row: &Value, key: &str| row.get(key).and_then(Value::as_str).map(str::to_owned);
        let by_name = |exact: bool| -> Vec<Value> {
            rows.iter()
                .filter(|row| {
                    let (id, name) = (
                        field(row, "id").unwrap_or_default(),
                        field(row, "name").unwrap_or_default(),
                    );
                    if exact {
                        name.to_lowercase() == *asked
                    } else {
                        crate::harness::config::loosely_names(asked, &id, &name)
                    }
                })
                .cloned()
                .collect()
        };
        rows = match (by_id.is_empty(), by_name(true)) {
            (false, _) => by_id,
            (true, exact) if !exact.is_empty() => exact,
            (true, _) => by_name(false),
        };
        if rows.is_empty() {
            let known = snapshot
                .get("harnesses")
                .and_then(Value::as_array)
                .map(|rows| {
                    rows.iter()
                        .filter_map(|row| row.get("id").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .unwrap_or_default();
            return error(
                "invalid",
                format!("no harness “{asked}”; list_harnesses has {known}"),
            );
        }
        if rows.len() > 1 {
            let ids = rows
                .iter()
                .filter_map(|row| row.get("id").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join(", ");
            return error(
                "invalid",
                format!(
                    "“{asked}” names {} harnesses; pass the id: {ids}",
                    rows.len()
                ),
            );
        }
    }
    let filter = args
        .get("model")
        .and_then(Value::as_str)
        .map(|model| model.trim().to_lowercase())
        .filter(|model| !model.is_empty());
    for row in &mut rows {
        let models = row
            .get("models")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut matched: Vec<Value> = match filter.as_ref() {
            None => models,
            Some(filter) => models
                .into_iter()
                .filter(|model| {
                    ["id", "name"].iter().any(|key| {
                        model
                            .get(*key)
                            .and_then(Value::as_str)
                            .is_some_and(|value| value.to_lowercase().contains(filter))
                    })
                })
                .collect(),
        };
        let cap = if filter.is_some() {
            FILTERED_MODELS
        } else {
            LISTED_MODELS
        };
        let matched_any = !matched.is_empty();
        if matched.len() > cap {
            let omitted = matched.len() - cap;
            matched.truncate(cap);
            row["omitted_models"] = json!(omitted);
            row["filter"] = json!("pass model to search the omitted ones");
        }
        row["models"] = Value::Array(matched);
        // A filter that misses this harness does not fail the others, as in
        // the app: the row says so and the caller sees every harness.
        if filter.is_some() && !matched_any {
            row["filter"] = json!("no model matches; pass a shorter substring");
        }
    }
    json!({
        "machine": local_name(),
        "machine_id": LOCAL_MACHINE_ID,
        "harnesses": rows,
        "default": snapshot.get("default").cloned().unwrap_or(Value::Null),
    })
}

/// One saved machine, as `machines.json` keeps it. Only what `list_machines`
/// reports is read; a field this release does not know is ignored.
#[derive(Debug, Default, serde::Deserialize)]
struct SavedMachine {
    #[serde(default)]
    host_id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    icon: Option<String>,
    #[serde(default)]
    icon_tint: Option<String>,
    #[serde(default = "unknown_platform")]
    platform: String,
    #[serde(default)]
    paused: bool,
    #[serde(default)]
    last_connected_at: Option<String>,
    #[serde(default)]
    routes: Vec<SavedRoute>,
}

/// One saved route; its kind is `lan`, `vpn`, `tailscale` or `public`.
#[derive(Debug, Default, serde::Deserialize)]
struct SavedRoute {
    #[serde(default)]
    kind: String,
    #[serde(default)]
    address: String,
}

/// The gateway's port, which an address without one means.
const GATEWAY_PORT: u16 = 17879;

/// An address's lowercase host and port, with the scheme and path dropped.
fn endpoint(address: &str) -> (String, u16) {
    let address = address.trim();
    let address = address.split_once("://").map_or(address, |(_, rest)| rest);
    let address = address.split('/').next().unwrap_or(address);
    let (host, port) = if let Some(rest) = address.strip_prefix('[') {
        let (host, after) = rest.split_once(']').unwrap_or((rest, ""));
        (host, after.strip_prefix(':'))
    } else {
        match address.rsplit_once(':') {
            Some((host, port))
                if !host.contains(':') && port.chars().all(|c| c.is_ascii_digit()) =>
            {
                (host, Some(port))
            }
            _ => (address, None),
        }
    };
    let port = port
        .and_then(|port| port.parse::<u16>().ok())
        .filter(|port| *port != 0)
        .unwrap_or(GATEWAY_PORT);
    (host.to_ascii_lowercase(), port)
}

/// How long one route's TCP test may take without the app (B13): a route on
/// the same network answers in milliseconds, and every route is tested at once.
const ROUTE_PROBE_TIMEOUT: Duration = Duration::from_millis(1500);

/// Test one route the way the app's probe does, without a token: whether its
/// gateway port takes a TCP connection. `reachable`, `refused` or `timeout`,
/// with the latency of a reachable one.
async fn probe_route(address: &str) -> (&'static str, Option<u64>) {
    let (host, port) = endpoint(address);
    let started = std::time::Instant::now();
    match tokio::time::timeout(
        ROUTE_PROBE_TIMEOUT,
        tokio::net::TcpStream::connect((host.as_str(), port)),
    )
    .await
    {
        Ok(Ok(_)) => (
            "reachable",
            Some(u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)),
        ),
        Ok(Err(_)) => ("refused", None),
        Err(_) => ("timeout", None),
    }
}

impl SavedMachine {
    /// Each route with a test of it now, and whether any of them answered.
    async fn probed_routes(&self) -> (Vec<Value>, bool) {
        let tested_at = chrono::Utc::now().to_rfc3339();
        let probes =
            futures_util::future::join_all(self.routes.iter().map(|r| probe_route(&r.address)))
                .await;
        let reachable = probes.iter().any(|(result, _)| *result == "reachable");
        let rows = self
            .routes
            .iter()
            .zip(probes)
            .map(|(route, (result, latency))| {
                let mut probe = json!({"result": result, "tested_at": tested_at});
                if let Some(latency) = latency {
                    probe["latency_ms"] = json!(latency);
                }
                json!({"kind": route.kind, "address": route.address, "probe": probe})
            })
            .collect();
        (rows, reachable)
    }
}

#[derive(Debug, Default, serde::Deserialize)]
struct MachineRegistry {
    #[serde(default)]
    machines: Vec<SavedMachine>,
}

fn unknown_platform() -> String {
    "unknown".to_owned()
}

/// `list_machines`: this computer and every machine paired on disk. Routes are
/// tested by TCP; an optional authenticated probe verifies inventory access,
/// and an optional usage read reports only the figures it actually collected.
async fn list_machines(caller: &str, cancel: &CancellationToken, args: &Value) -> Value {
    let with_stats = args.get("stats").and_then(Value::as_bool).unwrap_or(false);
    let mut local_row = json!({
        "id": LOCAL_MACHINE_ID,
        "name": local_name(),
        "display_name": Value::Null,
        "icon": Value::Null,
        "icon_tint": Value::Null,
        "platform": platform(),
        "current": true,
        "state": "connected",
    });
    let host_id = own_host_id();
    if !host_id.is_empty() {
        local_row["host_id"] = json!(host_id);
    }
    let now = chrono::Utc::now();
    machines::apply_local(&mut local_row, now);
    if with_stats {
        local_row["stats"] = if read_across_projects() {
            machines::local_stats()
        } else {
            machines::stats(
                "unauthorized",
                "Cross-project reads are disabled on this machine.",
            )
        };
    }
    let fleet = crate::config::get_config_dir()
        .map(|dir| crate::fleet::Fleet::load(&dir))
        .unwrap_or_default();
    let reported = |id: &str| {
        fleet
            .entries
            .iter()
            .find(|entry| entry.host_id == id)
            .and_then(|entry| entry.capacity)
    };
    let mut machines = vec![local_row];
    let saved = crate::config::get_config_dir()
        .map(|dir| inventory_route::saved(&dir))
        .unwrap_or_default();
    let probed = futures_util::future::join_all(
        saved.machines.iter().map(|machine| machine.probed_routes()),
    )
    .await;
    for (machine, (routes, reachable)) in saved.machines.into_iter().zip(probed) {
        let mut row = json!({
            "id": machine.host_id,
            "name": machine.name,
            "display_name": machine.display_name,
            "icon": machine.icon,
            "icon_tint": machine.icon_tint,
            "platform": machine.platform,
            "state": if reachable { "reachable" } else { "offline" },
        });
        if !reachable {
            row["reason"] = json!(if routes.is_empty() {
                "it has no saved route"
            } else {
                "no saved route answered a TCP connect"
            });
        }
        if with_stats {
            row["stats"] = if reachable {
                machines::stats(
                    "unauthenticated",
                    "it answered a TCP connect and this engine sent no token, so its store was not read",
                )
            } else {
                machines::stats(
                    "unreachable",
                    "it is not reachable, so its numbers are unknown",
                )
            };
        }
        let capacity = reported(&machine.host_id);
        let route_facts: Vec<machines::RouteFacts> = machine
            .routes
            .iter()
            .zip(routes.iter())
            .map(|(saved_route, row)| machines::RouteFacts {
                kind: saved_route.kind.as_str(),
                address: saved_route.address.as_str(),
                outcome: row["probe"]["result"].as_str(),
                latency_ms: row["probe"]["latency_ms"].as_u64(),
                tested_at: row["probe"]["tested_at"].as_str(),
                last_connected_at: machine.last_connected_at.as_deref(),
            })
            .collect();
        let facts = machines::MachineFacts {
            listed: machines::Listed::Paired,
            paused: machine.paused,
            routes: route_facts,
            probed: true,
            last_connected_at: machine.last_connected_at.as_deref(),
            capacity: capacity.as_ref(),
        };
        if let Value::Object(dimensions) = machines::dimensions(&facts, now) {
            for (name, value) in dimensions {
                row[name] = value;
            }
        }
        if machine.paused {
            row["paused"] = json!(true);
        }
        if !routes.is_empty() {
            row["routes"] = json!(routes);
        }
        if let Some(last_connected) = machine.last_connected_at {
            row["last_connected"] = json!(last_connected);
        }
        if let Some(capacity) = capacity {
            row["capacity"] = capacity.row(now);
        }
        machines.push(row);
    }
    let mut answer = json!({
        "current": LOCAL_MACHINE_ID,
        "machines": machines,
        "probed": true,
        "note": "The RustCode app is not attached: paired machines come from machines.json, and each route was tested now with a TCP connect. Reachability alone is not authorization; paired project, harness, thread and usage reads can be requested directly.",
    });
    add_peers(&mut answer, fleet, &host_id, now, with_stats);
    super::outside_hub::with_members_value(&mut answer).await;
    inventory_route::describe_headless(&mut answer, caller, cancel, args).await;
    if with_stats {
        fleet_usage::collect(&mut answer, caller, cancel).await;
        if let Some(rows) = answer["machines"].as_array() {
            answer["fleet"] = machines::fleet(rows);
        }
    }
    answer
}

pub(super) fn add_peers(
    answer: &mut Value,
    fleet: crate::fleet::Fleet,
    host_id: &str,
    now: chrono::DateTime<chrono::Utc>,
    with_stats: bool,
) {
    if let Some(rows) = answer.get_mut("machines").and_then(Value::as_array_mut) {
        for peer in fleet.entries {
            if peer.host_id.is_empty()
                || peer.host_id == host_id
                || rows
                    .iter()
                    .any(|row| row.get("id").and_then(Value::as_str) == Some(peer.host_id.as_str()))
            {
                continue;
            }
            let mut row = json!({
                "id": peer.host_id,
                "name": peer.name,
                "platform": peer.platform,
                "state": "known",
            });
            let last_seen = peer
                .last_seen_at
                .map(|seen| seen.to_rfc3339_opts(chrono::SecondsFormat::Secs, true));
            let facts = machines::MachineFacts {
                listed: machines::Listed::FleetOnly,
                paused: false,
                routes: Vec::new(),
                probed: false,
                last_connected_at: last_seen.as_deref(),
                capacity: peer.capacity.as_ref(),
            };
            if let Value::Object(dimensions) = machines::dimensions(&facts, now) {
                for (name, value) in dimensions {
                    row[name] = value;
                }
            }
            if let Some(version) = peer.version {
                row["version"] = json!(version);
            }
            if let Some(last_seen) = peer.last_seen_at {
                row["last_seen"] = json!(last_seen);
            }
            if let Some(via) = peer.via {
                row["via"] = json!(via);
            }
            if let Some(capacity) = peer.capacity {
                row["capacity"] = capacity.row(now);
            }
            if with_stats {
                row["stats"] = machines::stats(
                    "unauthorized",
                    "this computer has no pairing for it, so its store is not readable here",
                );
            }
            rows.push(row);
        }
    }
}

/// `run_machine_command`: run a shell command on this computer without the app
/// (remote hub members are forwarded before reaching here).
async fn run_machine_command(caller: &str, cancel: &CancellationToken, args: &Value) -> Value {
    if let Err(remote) = local_machine(args) {
        return remote;
    }
    if let Err(refusal) = super::local_threads::delegation(caller, super::RUN_MACHINE_COMMAND) {
        return refusal;
    }
    let command = args
        .get("command")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let cwd = args
        .get("cwd")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            crate::sessions::session_meta_by_id(caller)
                .map(|meta| project_of(caller, &meta))
                .filter(|path| !path.is_empty())
        });
    let timeout_secs = args.get("timeout_secs").and_then(Value::as_u64);
    match crate::acp::machine_exec::exec(
        crate::acp::machine_exec::MachineExecRequest {
            command,
            cwd,
            timeout_secs,
        },
        cancel.clone(),
    )
    .await
    {
        Ok(mut answer) => {
            if let Some(object) = answer.as_object_mut() {
                object.insert("machine_id".to_owned(), json!(LOCAL_MACHINE_ID));
            }
            answer
        }
        Err(reason) => error("failed", reason),
    }
}

/// `list_worktrees`: worktree threads on this computer without the app.
fn list_worktrees(caller: &str, args: &Value) -> Value {
    if let Err(remote) = local_machine(args) {
        return remote;
    }
    let all_projects = args
        .get("all_projects")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if all_projects && !read_across_projects() {
        return error("not_allowed", reach_refused());
    }
    let caller_meta = crate::sessions::session_meta_by_id(caller);
    let caller_reach = caller_meta.as_ref().map(|meta| reach_of(caller, meta));
    let mut worktrees = Vec::new();
    for meta in crate::sessions::list_sessions() {
        let Some(id) = crate::sessions::session_id_from_path(&meta.path) else {
            continue;
        };
        let Some(worktree) = crate::worktrees::list_meta(&id) else {
            continue;
        };
        if !all_projects {
            let reach = reach_of(&id, &meta);
            let started_by_caller = crate::sessions::load_session_parent(&id)
                .and_then(|parent| parent.id)
                .is_some_and(|parent| parent == caller);
            if !same_project(caller_reach.as_deref(), &reach) && !started_by_caller {
                continue;
            }
        }
        let mut row = json!({
            "session_id": id,
            "title": meta.title,
            "branch": worktree.get("branch").cloned().unwrap_or(Value::Null),
            "path": worktree.get("path").cloned().unwrap_or(Value::Null),
        });
        if all_projects {
            row["project"] = json!(project_of(&id, &meta));
        }
        worktrees.push(row);
    }
    json!({
        "machine": local_name(),
        "machine_id": LOCAL_MACHINE_ID,
        "worktrees": worktrees,
    })
}

/// `read_project`: git facts for one folder on this computer without the app.
fn read_project(caller: &str, args: &Value) -> Value {
    if let Err(remote) = local_machine(args) {
        return remote;
    }
    let path = args
        .get("path")
        .and_then(Value::as_str)
        .map(clean_path)
        .unwrap_or_default();
    if !read_across_projects() {
        let own = crate::sessions::session_meta_by_id(caller).map(|meta| reach_of(caller, &meta));
        if !same_project(own.as_deref(), &path) {
            return error("not_allowed", reach_refused());
        }
    }
    match crate::acp::projects::read(crate::acp::projects::ProjectReadRequest { path }) {
        Ok(facts) => json!({
            "machine": local_name(),
            "machine_id": LOCAL_MACHINE_ID,
            "project": facts,
        }),
        Err(reason) => error("not_found", reason),
    }
}

/// `read_activity`: one thread's recorded activity from this machine's store.
fn read_activity(caller: &str, args: &Value) -> Value {
    if let Err(remote) = local_machine(args) {
        return remote;
    }
    let target = strip_own_host(args.get("session_id").and_then(Value::as_str).unwrap_or(""));
    let Some(meta) = crate::sessions::session_meta_by_id(target) else {
        return error("not_found", "no thread has that id; use list_sessions");
    };
    if !may_reach(caller, target, &meta) {
        return error("not_allowed", reach_refused());
    }
    let text = |key: &str| args.get(key).and_then(Value::as_str).map(str::to_owned);
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .map(|limit| limit.min(u64::from(u32::MAX)) as u32);
    match crate::acp::data::activity(crate::acp::data::DataActivityRequest {
        session_id: target.to_owned(),
        after: text("after"),
        order: text("order"),
        limit,
    }) {
        Ok(mut answer) => {
            if let Some(object) = answer.as_object_mut() {
                object.insert("machine".to_owned(), json!(local_name()));
                object.insert("machine_id".to_owned(), json!(LOCAL_MACHINE_ID));
            }
            answer
        }
        Err(reason) => error("failed", format!("the data store did not answer: {reason}")),
    }
}

/// `thread_status`: where this thread's delegates stand, from the link book and
/// each thread's own record. Pull requests and checks are the app's to read.
fn thread_status(caller: &str, args: &Value) -> Value {
    if let Err(remote) = local_machine(args) {
        return remote;
    }
    let links = link_book();
    let asked = args
        .get("session_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(strip_own_host);
    if asked == Some(caller) {
        return error(
            "not_allowed",
            "a thread reports its own pull request through list_pull_requests",
        );
    }
    if let Some(target) = asked {
        // The same reach a read needs: the caller's project, or a thread it
        // started, or the cross-project setting (the app's `checkManage`).
        let Some(meta) = crate::sessions::session_meta_by_id(target) else {
            return error("not_found", "no thread has that id; use list_sessions");
        };
        if !may_reach(caller, target, &meta) {
            return error("not_allowed", reach_refused());
        }
        return delegates(&[target.to_owned()]);
    }
    let targets: Vec<String> = {
        let mut seen = BTreeSet::new();
        let mut ids: Vec<String> = links
            .iter()
            .rev()
            .filter(|link| link.get("orchestrator").and_then(Value::as_str) == Some(caller))
            .filter_map(|link| link.get("target").and_then(Value::as_str))
            .filter(|target| *target != caller && seen.insert((*target).to_owned()))
            .map(str::to_owned)
            .collect();
        let omitted = ids.len().saturating_sub(MAX_DELEGATES);
        ids.truncate(MAX_DELEGATES);
        if omitted > 0 {
            let mut answer = delegates(&ids);
            answer["omitted"] = json!(omitted);
            return answer;
        }
        ids
    };
    delegates(&targets)
}

fn delegates(targets: &[String]) -> Value {
    let rows: Vec<Value> = targets
        .iter()
        .filter_map(|target| {
            let meta = crate::sessions::session_meta_by_id(target)?;
            let worktree = crate::worktrees::list_meta(target);
            let (status, working) = crate::threads::status::snapshot(target);
            let mut row = json!({
                "session_id": target,
                "title": meta.title,
                "status": status.as_str(),
                "working": working,
                "project": project_of(target, &meta),
                "pull": Value::Null,
            });
            if let Some(cleanup) = link_book()
                .iter()
                .rev()
                .find(|link| {
                    link["target"].as_str() == Some(target.as_str())
                        && link.get("cleanup").is_some()
                })
                .and_then(|link| link.get("cleanup"))
            {
                row["pull"] = cleanup.get("pull").cloned().unwrap_or(Value::Null);
                row["branch"] = cleanup.get("branch").cloned().unwrap_or(Value::Null);
            }
            if let Some(worktree) = worktree {
                row["branch"] = worktree.get("branch").cloned().unwrap_or(Value::Null);
                row["worktree"] = worktree;
            }
            Some(row)
        })
        .collect();
    json!({
        "delegates": rows,
        "note": "The RustCode app is not attached, so pull requests and checks were not read.",
    })
}

/// How much of each answer a `wait_session` with `all` carries: a wave of
/// full 8 KiB answers would outgrow what a harness shows of a tool result.
pub(crate) const ALL_ANSWER_CHARS: usize = 2048;

/// One link's row in an `all` answer, its answer cut to [`ALL_ANSWER_CHARS`].
fn cut_for_all(mut row: Value) -> Value {
    let Some(answer) = row.get("answer").and_then(Value::as_str) else {
        return row;
    };
    if answer.chars().count() <= ALL_ANSWER_CHARS {
        return row;
    }
    let cut: String = answer.chars().take(ALL_ANSWER_CHARS).collect();
    row["answer"] = Value::String(cut);
    row["answer_truncated"] = Value::Bool(true);
    row
}

/// `wait_session`: wait until a link the caller owns settles, reading the link
/// book the app saves. With no app nothing updates a working link, so a wait
/// can time out where an open app would have answered.
async fn wait_session(caller: &str, cancel: &CancellationToken, args: &Value) -> Value {
    if let Err(remote) = local_machine(args) {
        return remote;
    }
    let mut ids: Vec<String> = args
        .get("link_ids")
        .and_then(Value::as_array)
        .map(|ids| {
            ids.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    if let Some(one) = args.get("link_id").and_then(Value::as_str) {
        ids.push(one.to_owned());
    }
    let mut mine: Vec<String> = Vec::new();
    for link in link_book() {
        let Some(id) = link.get("id").and_then(Value::as_str) else {
            continue;
        };
        if !ids.iter().any(|asked| asked == id) {
            continue;
        }
        if link.get("orchestrator").and_then(Value::as_str) != Some(caller) {
            continue;
        }
        mine.push(id.to_owned());
    }
    if mine.is_empty() {
        return error("not_found", "no such link from this thread");
    }
    let all = args.get("all").and_then(Value::as_bool).unwrap_or(false);
    let wait = super::requested_wait(super::WAIT_SESSION, args)
        .unwrap_or(Duration::from_millis(super::DEFAULT_WAIT_MS));
    let deadline = tokio::time::Instant::now() + wait;
    loop {
        if cancel.is_cancelled() {
            return error("cancelled", "the wait was cancelled. Nothing was changed.");
        }
        let links = link_book();
        let mut settled = None;
        let mut current = Vec::new();
        let mut done = Vec::new();
        let mut asking = false;
        for id in &mine {
            let Some(link) = links
                .iter()
                .find(|link| link.get("id").and_then(Value::as_str) == Some(id.as_str()))
            else {
                settled.get_or_insert_with(|| {
                    json!({
                        "links": [{
                            "link_id": id,
                            "status": "failed",
                            "answer": "That link is not in the record any more.",
                        }],
                    })
                });
                continue;
            };
            let row = link_result(link);
            let state = row
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("failed");
            // `needs_user` is an answer, as it is in the app: the caller sees
            // the question instead of waiting out the timeout.
            if !matches!(state, "queued" | "working") {
                if !all {
                    settled.get_or_insert_with(|| json!({ "links": [row.clone()] }));
                }
                asking |= state == "needs_user";
                done.push(row.clone());
            }
            current.push(row);
        }
        if let Some(settled) = settled {
            return settled;
        }
        // With `all`, one answer for the whole wave: when every link has
        // settled, or sooner when one waits for the user.
        if all && !done.is_empty() && (asking || done.len() == current.len()) {
            return json!({ "links": done.into_iter().map(cut_for_all).collect::<Vec<_>>() });
        }
        if tokio::time::Instant::now() >= deadline {
            return json!({
                "status": "timeout",
                "waited_until": waited_until(wait),
                "links": current,
                "note": "Still running. The RustCode app is not attached, so these are the link states it last recorded; open the app to keep them current. A link this engine runs wakes this thread when it settles; do not poll with sleeps.",
            });
        }
        tokio::select! {
            _ = cancel.cancelled() => {
                return error("cancelled", "the wait was cancelled. Nothing was changed.");
            }
            _ = tokio::time::sleep(WAIT_CHECK) => {}
        }
    }
}

/// `wait_session`'s row for one link, with the target's last reply when the
/// link itself carries no answer.
fn link_result(link: &Value) -> Value {
    let state = link
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("failed");
    let target = link.get("target").and_then(Value::as_str).unwrap_or("");
    let mut row = json!({
        "link_id": link.get("id").cloned().unwrap_or(Value::Null),
        "status": state,
        "session_id": target,
        "title": link.get("targetTitle").cloned().unwrap_or(Value::Null),
    });
    if let Some(answer) = link.get("answer").and_then(Value::as_str) {
        row["answer"] = json!(answer);
    } else if let Some(reply) = last_reply(target) {
        row["answer"] = json!(reply);
    }
    if link.get("truncated").and_then(Value::as_bool) == Some(true) {
        row["answer_truncated"] = json!(true);
    }
    if let Some(files) = link.get("filesChanged").and_then(Value::as_i64) {
        row["files_changed"] = json!(files);
    }
    row["thread_status"] = json!(crate::threads::status::current(target).as_str());
    if state == "needs_user" {
        row["note"] = json!(
            "That thread is waiting for the user to answer it in the app, in its chat or the one above it."
        );
    }
    row
}

/// A thread's last assistant reply, cut to [`MAX_ANSWER_BYTES`].
const MAX_ANSWER_BYTES: usize = 8 * 1024;

fn last_reply(session_id: &str) -> Option<String> {
    last_reply_cut(session_id).map(|(text, _)| text)
}

/// A thread's last assistant reply cut to [`MAX_ANSWER_BYTES`], and whether
/// anything was cut.
pub(super) fn last_reply_cut(session_id: &str) -> Option<(String, bool)> {
    let meta = crate::sessions::session_meta_by_id(session_id)?;
    let history = crate::sessions::load_session_file(&meta.path);
    let reply = history
        .iter()
        .rev()
        .find(|message| message.role == "assistant" && !message.content.trim().is_empty())?;
    let mut end = reply.content.len().min(MAX_ANSWER_BYTES);
    while !reply.content.is_char_boundary(end) {
        end -= 1;
    }
    Some((reply.content[..end].to_owned(), end < reply.content.len()))
}

fn waited_until(wait: Duration) -> String {
    let wait = chrono::Duration::from_std(wait).unwrap_or_default();
    (chrono::Utc::now() + wait).to_rfc3339()
}

fn link_book() -> Vec<Value> {
    crate::data_store::load_link_book()
        .ok()
        .and_then(|stored| stored.get("book").cloned())
        .and_then(|book| book.get("links").and_then(Value::as_array).cloned())
        .unwrap_or_default()
}

/// A thread's project: its worktree's repository, else its folder.
pub(super) fn project_of(session_id: &str, meta: &crate::sessions::SessionMeta) -> String {
    let path = crate::worktrees::list_meta(session_id)
        .and_then(|worktree| {
            worktree
                .get("repo")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .or_else(|| {
            meta.workspace_cwd
                .as_ref()
                .map(|cwd| cwd.to_string_lossy().into_owned())
        })
        .unwrap_or_default();
    clean_path(&path)
}

/// The reach of a thread's tools: its repository, where a worktree and its
/// checkout meet, else its folder.
pub(crate) fn reach_of(session_id: &str, meta: &crate::sessions::SessionMeta) -> String {
    crate::worktrees::of_session(session_id)
        .map(|worktree| clean_path(&worktree.repo.to_string_lossy()))
        .or_else(|| {
            crate::sessions::load_session_metadata(session_id)
                .and_then(|metadata| metadata.repo)
                .map(|repo| clean_path(&repo.to_string_lossy()))
        })
        .unwrap_or_else(|| project_of(session_id, meta))
}

fn same_project(left: Option<&str>, right: &str) -> bool {
    left.is_some_and(|left| !left.is_empty() && left == right)
}

/// A project path as people write it: no Windows verbatim prefix, no trailing
/// slash, and no macOS `/private` in front of `/tmp`, `/var` or `/etc`.
pub(crate) fn clean_path(path: &str) -> String {
    if path.is_empty() {
        return String::new();
    }
    let stripped = rustcode_session::strip_verbatim(Path::new(path));
    let mut cleaned = stripped.to_string_lossy().into_owned();
    while cleaned.len() > 1 && cleaned.ends_with('/') {
        cleaned.pop();
    }
    cleaned = cleaned.replace("/./", "/");
    for prefix in ["/tmp", "/var", "/etc"] {
        let private = format!("/private{prefix}");
        if cleaned == private || cleaned.starts_with(&format!("{private}/")) {
            cleaned = cleaned.replacen(&private, prefix, 1);
        }
    }
    cleaned
}

/// A thread's last update as RFC 3339, from its transcript or its file.
fn updated_at(meta: &crate::sessions::SessionMeta) -> Option<String> {
    chrono::DateTime::parse_from_rfc3339(&meta.when)
        .ok()
        .map(|timestamp| timestamp.with_timezone(&chrono::Utc).to_rfc3339())
        .or_else(|| {
            std::fs::metadata(&meta.path)
                .and_then(|metadata| metadata.modified())
                .ok()
                .map(chrono::DateTime::<chrono::Utc>::from)
                .map(|timestamp| timestamp.to_rfc3339())
        })
}

/// The name this computer reports, as the app's `list_machines` names it.
pub(super) fn local_name() -> String {
    crate::fleet::own_name_override()
        .or_else(|| sysinfo::System::host_name().filter(|name| !name.trim().is_empty()))
        .unwrap_or_else(|| LOCAL_MACHINE_ID.to_owned())
}

fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "macos",
        "windows" => "windows",
        "linux" => "linux",
        other => other,
    }
}

/// The answers a retry key already produced, mirroring the app's receipt
/// store for the life of this process.
#[derive(Default)]
struct Receipts {
    entries: Mutex<HashMap<(String, String), Receipt>>,
}

struct Receipt {
    tool: String,
    args_hash: String,
    answer: Value,
}

enum Earlier {
    None,
    Conflict,
    Replayed(Value),
}

/// The most calls a process remembers: a thread's retries, not a history.
const MAX_RECEIPTS: usize = 256;

impl Receipts {
    /// What an earlier call under this caller and key answered, or that the
    /// key was used for another action or other arguments.
    fn earlier(&self, caller: &str, key: &str, tool: &str, args: &Value) -> Earlier {
        let entries = self
            .entries
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let Some(receipt) = entries.get(&(caller.to_owned(), key.to_owned())) else {
            return Earlier::None;
        };
        if receipt.tool != tool || receipt.args_hash != super::args_hash(tool, args) {
            return Earlier::Conflict;
        }
        Earlier::Replayed(receipt.answer.clone())
    }

    /// Remember a successful answer. A full map drops everything: receipts
    /// only save a retry, and a lost one costs only a repeated call.
    fn record(&self, caller: &str, key: &str, tool: &str, args: &Value, answer: &Value) {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if entries.len() >= MAX_RECEIPTS {
            entries.clear();
        }
        entries.insert(
            (caller.to_owned(), key.to_owned()),
            Receipt {
                tool: tool.to_owned(),
                args_hash: super::args_hash(tool, args),
                answer: answer.clone(),
            },
        );
    }
}

fn receipts() -> &'static Receipts {
    static RECEIPTS: LazyLock<Receipts> = LazyLock::new(Receipts::default);
    &RECEIPTS
}

/// A recorded answer, marked so an agent knows it is not new work.
pub(super) fn replay(mut answer: Value) -> Value {
    if answer.get("error").is_none()
        && let Some(object) = answer.as_object_mut()
    {
        object.insert("replayed".to_owned(), json!(true));
    }
    answer
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Without the app each route is tested now (B13): a port that takes a
    /// connection is reachable, a closed one is refused, and the machine is
    /// reachable when any of its routes is.
    #[tokio::test]
    async fn a_saved_machine_tests_each_route_without_the_app() {
        let open = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let open_port = open.local_addr().unwrap().port();
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_port = closed.local_addr().unwrap().port();
        drop(closed);
        let saved: SavedMachine = serde_json::from_value(json!({
            "host_id": "gw-a",
            "routes": [
                {"kind": "lan", "address": format!("127.0.0.1:{open_port}")},
                {"kind": "vpn", "address": format!("127.0.0.1:{closed_port}")}
            ]
        }))
        .unwrap();
        let (rows, reachable) = saved.probed_routes().await;
        assert!(reachable);
        assert_eq!(rows[0]["probe"]["result"], "reachable");
        assert!(rows[0]["probe"]["latency_ms"].is_u64());
        assert_eq!(rows[1]["probe"]["result"], "refused");
        assert_eq!(rows[1]["address"], format!("127.0.0.1:{closed_port}"));
        let none: SavedMachine = serde_json::from_value(json!({"host_id": "gw-b"})).unwrap();
        assert_eq!(none.probed_routes().await, (Vec::new(), false));
        // An address without a port means the gateway's.
        assert_eq!(endpoint("[FD00::1]"), ("fd00::1".to_owned(), GATEWAY_PORT));
        assert_eq!(endpoint("studio.local:9000").1, 9000);
    }

    /// A caller thread with Full access, so a read does not need the app's card.
    fn full_access_caller() -> String {
        let caller = crate::sessions::create_detached_session();
        crate::sessions::save_session_yolo(&caller, true);
        caller
    }

    fn set_setting(key: &str, value: Value) {
        let mut values = serde_json::Map::new();
        values.insert(key.to_owned(), value);
        crate::acp::settings::write(crate::acp::settings::SetSettingsRequest {
            values,
            ..Default::default()
        })
        .expect("the test setting is written");
    }

    #[test]
    fn a_retry_key_replays_the_same_call_and_refuses_another() {
        let receipts = Receipts::default();
        let args = json!({"all_projects": true});
        assert!(matches!(
            receipts.earlier("thread-a", "key-1", super::super::LIST_SESSIONS, &args),
            Earlier::None
        ));
        let answer = json!({"sessions": []});
        receipts.record(
            "thread-a",
            "key-1",
            super::super::LIST_SESSIONS,
            &args,
            &answer,
        );
        match receipts.earlier("thread-a", "key-1", super::super::LIST_SESSIONS, &args) {
            Earlier::Replayed(replayed) => assert_eq!(replayed, answer),
            _ => panic!("the receipt did not replay"),
        }
        // Another caller, another key, another action or other arguments is not the same call.
        assert!(matches!(
            receipts.earlier("thread-b", "key-1", super::super::LIST_SESSIONS, &args),
            Earlier::None
        ));
        assert!(matches!(
            receipts.earlier("thread-a", "key-1", super::super::READ_SESSION, &args),
            Earlier::Conflict
        ));
        assert!(matches!(
            receipts.earlier(
                "thread-a",
                "key-1",
                super::super::LIST_SESSIONS,
                &json!({"query": "other"})
            ),
            Earlier::Conflict
        ));
    }

    #[tokio::test]
    async fn the_tools_that_need_the_app_say_so_by_name() {
        let cases = [(
            super::super::UPDATE_SESSION,
            json!({"session_id": "thread-b", "title": "renamed"}),
        )];
        for (tool, args) in cases {
            let answer = answer_json("thread-a", &CancellationToken::new(), tool, &args).await;
            let message = answer["error"]["message"].as_str().unwrap_or("");
            assert!(message.contains(tool), "{message}");
            assert!(message.contains("RustCode app open"), "{message}");
        }
    }

    #[tokio::test]
    async fn a_thread_settles_and_pins_itself_without_the_app() {
        let dir = tempfile::tempdir().unwrap();
        let caller = super::super::local_threads::test_thread(dir.path());
        let answer = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::UPDATE_SESSION,
            &json!({"status": "settled", "pinned": true}),
        )
        .await;
        assert_eq!(answer["status"], "done", "{answer}");
        assert_eq!(answer["pinned"], true, "{answer}");
        assert_eq!(
            crate::threads::status::current(&caller),
            crate::threads::status::Status::Done
        );
        // Naming itself explicitly is the same call.
        let answer = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::UPDATE_SESSION,
            &json!({"session_id": caller, "status": "active"}),
        )
        .await;
        assert_eq!(answer["status"], "idle", "{answer}");
        // A read mark with a settle settles, and names the mark it skipped.
        let answer = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::UPDATE_SESSION,
            &json!({"unread": true, "status": "settled"}),
        )
        .await;
        assert_eq!(answer["status"], "done", "{answer}");
        assert_eq!(answer["not_applied"], json!(["unread"]), "{answer}");
        assert_eq!(
            crate::threads::status::current(&caller),
            crate::threads::status::Status::Done
        );
        // A read mark on its own fails, naming the field.
        let answer = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::UPDATE_SESSION,
            &json!({"unread": true}),
        )
        .await;
        assert_eq!(answer["error"]["code"], "unavailable", "{answer}");
        let message = answer["error"]["message"].as_str().unwrap_or("");
        assert!(message.contains("unread"), "{message}");
    }

    /// A thread names itself without the app (issue 4094), and a name the
    /// user chose stays (issue 3599).
    #[tokio::test]
    async fn a_thread_renames_itself_without_the_app_unless_the_user_named_it() {
        let dir = tempfile::tempdir().unwrap();
        let caller = super::super::local_threads::test_thread(dir.path());
        let rename = |title: &'static str| {
            let caller = caller.as_str();
            async move {
                answer_json(
                    caller,
                    &CancellationToken::new(),
                    super::super::UPDATE_SESSION,
                    &json!({"title": title}),
                )
                .await
            }
        };
        let answer = rename("  Local data tools  ").await;
        assert!(answer.get("error").is_none(), "{answer}");
        assert_eq!(answer["title"], "Local data tools", "{answer}");
        assert_eq!(answer["not_applied"], json!([]), "{answer}");
        assert_eq!(
            crate::sessions::load_session_title(&caller).as_deref(),
            Some("Local data tools")
        );
        crate::sessions::save_user_session_title(&caller, "Mine");
        let answer = rename("Agent name").await;
        assert_eq!(answer["title"], "Mine", "{answer}");
        assert!(answer["title_kept"].is_string(), "{answer}");
        assert_eq!(
            crate::sessions::load_session_title(&caller).as_deref(),
            Some("Mine")
        );
        let answer = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::UPDATE_SESSION,
            &json!({"title": "Requested", "requested_by_user": true}),
        )
        .await;
        assert_eq!(answer["title"], "Requested", "{answer}");
        let answer = rename("Automatic").await;
        assert_eq!(answer["title"], "Requested", "{answer}");
        assert!(answer["title_kept"].is_string(), "{answer}");
    }

    /// `thread_usage` and `query_data` read this machine's store without the
    /// app (issue 4094), under the app's cross-project rule.
    #[tokio::test]
    async fn usage_and_queries_answer_without_the_app() {
        let dir = tempfile::tempdir().unwrap();
        let caller = super::super::local_threads::test_thread(dir.path());
        let call = |name: &'static str, args: Value| {
            let caller = caller.clone();
            async move { answer_json(&caller, &CancellationToken::new(), name, &args).await }
        };
        set_setting("read-across-projects", json!(true));
        let usage = call(super::super::THREAD_USAGE, json!({})).await;
        assert!(usage.get("error").is_none(), "{usage}");
        assert_eq!(usage["scope"], "every project", "{usage}");
        assert_eq!(usage["machine_id"], "local", "{usage}");
        assert!(usage["machine"].is_string(), "{usage}");
        assert!(usage["not_recorded"].is_string(), "{usage}");
        let rows = call(
            super::super::QUERY_DATA,
            json!({"sql": "SELECT 1 AS one", "limit": 5}),
        )
        .await;
        assert!(rows.get("error").is_none(), "{rows}");
        assert_eq!(rows["columns"], json!(["one"]), "{rows}");
        assert_eq!(rows["machine_id"], "local", "{rows}");
        let write = call(
            super::super::QUERY_DATA,
            json!({"sql": "DELETE FROM turns"}),
        )
        .await;
        assert_eq!(write["error"]["code"], "failed", "{write}");

        set_setting("read-across-projects", json!(false));
        let own = call(super::super::THREAD_USAGE, json!({})).await;
        assert_eq!(own["scope"], "this project", "{own}");
        let other = call(super::super::THREAD_USAGE, json!({"project": "/elsewhere"})).await;
        assert_eq!(other["error"]["code"], "not_allowed", "{other}");
        let sql = call(super::super::QUERY_DATA, json!({"sql": "SELECT 1"})).await;
        assert_eq!(sql["error"]["code"], "not_allowed", "{sql}");
        set_setting("read-across-projects", json!(true));
    }

    #[tokio::test]
    async fn thread_status_reaches_only_the_callers_project() {
        let mine = tempfile::tempdir().unwrap();
        let theirs = tempfile::tempdir().unwrap();
        let caller = super::super::local_threads::test_thread(mine.path());
        crate::sessions::save_session_yolo(&caller, true);
        let elsewhere = tempfile::tempdir().unwrap();
        // A thread the caller started reaches across projects; a sibling in
        // the caller's own project does too.
        let child = super::super::local_threads::test_thread(elsewhere.path());
        let sibling = super::super::local_threads::test_thread(mine.path());
        let other = super::super::local_threads::test_thread(theirs.path());
        crate::threads::parent::record(
            &child,
            &caller,
            rustcode_session::SessionRelationship::Delegate,
        );
        set_setting("read-across-projects", json!(false));

        let refused = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::THREAD_STATUS,
            &json!({"session_id": other}),
        )
        .await;
        assert_eq!(refused["error"]["code"], json!("not_allowed"), "{refused}");

        // The same project, and a thread the caller started, are reachable.
        for reachable in [&sibling, &child] {
            let answer = answer_json(
                &caller,
                &CancellationToken::new(),
                super::super::THREAD_STATUS,
                &json!({"session_id": reachable}),
            )
            .await;
            assert!(answer["error"].is_null(), "{answer}");
        }
        let own = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::THREAD_STATUS,
            &json!({"session_id": caller}),
        )
        .await;
        assert_eq!(own["error"]["code"], json!("not_allowed"), "{own}");

        set_setting("read-across-projects", json!(true));
        for id in [&caller, &other, &child, &sibling] {
            let _ =
                crate::sessions::get_active_session_dir(id).map(|dir| std::fs::remove_dir_all(dir));
        }
    }

    #[tokio::test]
    async fn a_read_with_no_app_answers_from_the_store() {
        let session_id = crate::sessions::create_detached_session();
        assert!(!session_id.is_empty());
        let mut history = Vec::new();
        let mut request = ChatMessage::new("user", "find the failing test");
        request.timestamp = "2026-01-01T00:00:00Z".to_owned();
        history.push(request);
        history.push(ChatMessage::new("assistant", "The test is in `a.rs`."));
        crate::sessions::save_session_history(&session_id, &history);
        crate::sessions::flush_history();

        let caller = full_access_caller();
        let listed = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::LIST_SESSIONS,
            &json!({"all_projects": true}),
        )
        .await;
        let sessions = listed["sessions"].as_array().cloned().unwrap_or_default();
        assert!(
            sessions
                .iter()
                .any(|row| row["session_id"] == json!(session_id)),
            "{listed}"
        );

        let read = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::READ_SESSION,
            &json!({"session_id": session_id}),
        )
        .await;
        let text = read["text"].as_str().unwrap_or("");
        assert!(text.contains("Thread:"), "{read}");
        assert!(text.contains("find the failing test"), "{read}");
        assert!(text.contains("The test is in `a.rs`."), "{read}");

        let machines = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::LIST_MACHINES,
            &json!({}),
        )
        .await;
        assert_eq!(machines["current"], json!("local"));
        let _ = crate::sessions::get_active_session_dir(&session_id)
            .map(|dir| std::fs::remove_dir_all(dir));
    }

    #[tokio::test]
    async fn read_session_pages_on_a_character_boundary() {
        let session_id = crate::sessions::create_detached_session();
        let mut history = vec![ChatMessage::new("user", "å".repeat(READ_BYTES))];
        history.push(ChatMessage::new("assistant", "done"));
        crate::sessions::save_session_history(&session_id, &history);
        crate::sessions::flush_history();
        let caller = full_access_caller();
        let first = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::READ_SESSION,
            &json!({"session_id": session_id, "last_turns": 1}),
        )
        .await;
        let next = first["next_offset"].as_u64().expect("a next page") as usize;
        assert!(next > 0 && next % 2 == 0, "a cut inside å: {next}");
        assert_eq!(next, READ_BYTES);
        let second = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::READ_SESSION,
            &json!({"session_id": session_id, "last_turns": 1, "offset": next}),
        )
        .await;
        assert!(second["text"].is_string(), "{second}");
        let _ = crate::sessions::get_active_session_dir(&session_id)
            .map(|dir| std::fs::remove_dir_all(dir));
    }

    #[tokio::test]
    async fn a_closed_app_does_not_widen_cross_project_reads() {
        let caller = full_access_caller();
        let target = crate::sessions::create_detached_session();
        let history = vec![
            ChatMessage::new("user", "the other project's work"),
            ChatMessage::new("assistant", "done"),
        ];
        crate::sessions::save_session_history(&target, &history);
        crate::sessions::flush_history();

        // The app's setting is off: neither the whole-store list nor a
        // cross-project read may go through while the app is closed.
        set_setting("read-across-projects", json!(false));
        let listed = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::LIST_SESSIONS,
            &json!({"all_projects": true}),
        )
        .await;
        assert_eq!(listed["error"]["code"], json!("not_allowed"), "{listed}");
        let read = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::READ_SESSION,
            &json!({"session_id": target}),
        )
        .await;
        assert_eq!(read["error"]["code"], json!("not_allowed"), "{read}");

        // The setting is on, but the thread is on Ask: the app would show a
        // read card, so without the app the read waits for the app.
        set_setting("read-across-projects", json!(true));
        set_setting("default-permission-mode", json!("ask"));
        crate::sessions::save_session_yolo(&caller, false);
        let read = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::READ_SESSION,
            &json!({"session_id": target}),
        )
        .await;
        let message = read["error"]["message"].as_str().unwrap_or("");
        assert!(message.contains("RustCode app open"), "{read}");
        let _ = crate::sessions::get_active_session_dir(&caller)
            .map(|dir| std::fs::remove_dir_all(dir));
        let _ = crate::sessions::get_active_session_dir(&target)
            .map(|dir| std::fs::remove_dir_all(dir));
    }

    #[tokio::test]
    async fn search_sessions_finds_a_title_and_follows_the_cross_project_setting() {
        let caller = full_access_caller();
        let target = crate::sessions::create_detached_session();
        let word = format!(
            "zebrafinch{}",
            &target[..target.len().min(8)].replace('-', "")
        );
        crate::sessions::save_session_title(&target, &format!("Fix {word} parsing"));
        crate::sessions::save_session_history(
            &target,
            &vec![
                ChatMessage::new("user", "start"),
                ChatMessage::new("assistant", "done"),
            ],
        );
        crate::sessions::flush_history();

        set_setting("read-across-projects", json!(true));
        let found = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::SEARCH_SESSIONS,
            &json!({"query": word, "all_projects": true}),
        )
        .await;
        let ids: Vec<&str> = found["sessions"]
            .as_array()
            .map(|rows| {
                rows.iter()
                    .filter_map(|row| row["session_id"].as_str())
                    .collect()
            })
            .unwrap_or_default();
        assert!(ids.contains(&target.as_str()), "{found}");
        assert!(found["sessions"][0]["project"].is_string(), "{found}");

        let none = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::SEARCH_SESSIONS,
            &json!({"query": "no-such-thread-anywhere-xyzzy", "all_projects": true}),
        )
        .await;
        assert_eq!(none["sessions"], json!([]), "{none}");

        set_setting("read-across-projects", json!(false));
        let refused = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::SEARCH_SESSIONS,
            &json!({"query": word, "all_projects": true}),
        )
        .await;
        assert_eq!(refused["error"]["code"], json!("not_allowed"), "{refused}");
        set_setting("read-across-projects", json!(true));
        let _ = crate::sessions::get_active_session_dir(&caller)
            .map(|dir| std::fs::remove_dir_all(dir));
        let _ = crate::sessions::get_active_session_dir(&target)
            .map(|dir| std::fs::remove_dir_all(dir));
    }

    #[tokio::test]
    async fn list_projects_answers_without_the_app_and_names_another_machine_as_unavailable() {
        let listed = answer_json(
            "",
            &CancellationToken::new(),
            super::super::LIST_PROJECTS,
            &json!({}),
        )
        .await;
        let projects = listed["projects"].as_array().expect("a projects list");
        for project in projects {
            assert!(project["path"].is_string() && project["name"].is_string());
            assert!(project["threads"].as_u64().unwrap_or(0) >= 1);
        }
        let remote = answer_json(
            "",
            &CancellationToken::new(),
            super::super::LIST_PROJECTS,
            &json!({"machine": "some-other-machine"}),
        )
        .await;
        assert_eq!(remote["error"]["code"], json!("unavailable"), "{remote}");
    }

    #[tokio::test]
    async fn a_thread_list_counts_what_it_matched_and_pages_by_cursor() {
        let caller = full_access_caller();
        let target = crate::sessions::create_detached_session();
        crate::sessions::save_session_history(
            &target,
            &vec![
                ChatMessage::new("user", "settled work"),
                ChatMessage::new("assistant", "done"),
            ],
        );
        crate::sessions::flush_history();
        crate::sessions::set_session_status(&target, "done").unwrap();
        set_setting("read-across-projects", json!(true));

        let listed = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::LIST_SESSIONS,
            &json!({"all_projects": true, "lifecycle": "settled", "limit": 1}),
        )
        .await;
        assert_eq!(listed["returned"], json!(1), "{listed}");
        assert_eq!(listed["counts"]["matching"], listed["total"], "{listed}");
        assert!(
            listed["counts"]["settled"].as_u64().unwrap_or(0) >= 1,
            "{listed}"
        );
        assert_eq!(
            listed["sessions"][0]["lifecycle"],
            json!("settled"),
            "{listed}"
        );
        assert!(listed["sessions"][0]["execution"].is_string(), "{listed}");

        let outside = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::LIST_SESSIONS,
            &json!({"all_projects": true, "limit": 0}),
        )
        .await;
        assert_eq!(outside["error"]["code"], json!("invalid"), "{outside}");
        let stale = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::LIST_SESSIONS,
            &json!({"all_projects": true, "after": "no-such-thread"}),
        )
        .await;
        assert_eq!(stale["error"]["code"], json!("invalid"), "{stale}");

        for id in [caller, target] {
            let _ = crate::sessions::get_active_session_dir(&id)
                .map(|dir| std::fs::remove_dir_all(dir));
        }
    }

    #[test]
    fn a_turn_keeps_its_last_assistant_item() {
        let history = vec![
            ChatMessage::new("user", "do it"),
            ChatMessage::new("assistant", "first"),
            ChatMessage::new("assistant", "last"),
        ];
        let turns = turns(&history);
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0].assistant, "last");
    }

    #[test]
    fn a_project_path_drops_what_is_not_its_own() {
        assert_eq!(clean_path("/tmp/project/"), "/tmp/project");
        assert_eq!(clean_path("/private/tmp/project"), "/tmp/project");
        assert_eq!(clean_path("/a/./b"), "/a/b");
    }

    #[tokio::test]
    async fn run_machine_command_runs_at_full_access_and_refuses_at_ask_without_app() {
        let dir = tempfile::tempdir().unwrap();
        let caller = super::super::local_threads::test_thread(dir.path());
        crate::sessions::save_session_yolo(&caller, true);
        let ran = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::RUN_MACHINE_COMMAND,
            &json!({
                "command": "echo fleet-local-exec",
                "cwd": dir.path().to_string_lossy(),
                "timeout_secs": 15,
            }),
        )
        .await;
        assert_eq!(ran["success"], json!(true), "{ran}");
        assert!(
            ran["output"]
                .as_str()
                .unwrap_or_default()
                .contains("fleet-local-exec"),
            "{ran}"
        );

        crate::sessions::save_session_yolo(&caller, false);
        set_setting("default-permission-mode", json!("ask"));
        let refused = answer_json(
            &caller,
            &CancellationToken::new(),
            super::super::RUN_MACHINE_COMMAND,
            &json!({ "command": "echo blocked" }),
        )
        .await;
        assert_eq!(refused["error"]["code"], json!("unavailable"), "{refused}");
        let _ = crate::sessions::get_active_session_dir(&caller)
            .map(|dir| std::fs::remove_dir_all(dir));
    }

    #[test]
    fn strip_own_host_removes_local_prefixes_only() {
        assert_eq!(strip_own_host("local/abc-123"), "abc-123");
        assert_eq!(
            strip_own_host(&format!("{}/abc-123", local_name())),
            "abc-123"
        );
        assert_eq!(
            strip_own_host("other-machine-id/abc-123"),
            "other-machine-id/abc-123"
        );
        assert_eq!(strip_own_host("abc-123"), "abc-123");
    }
}

#[cfg(test)]
mod wait_all_tests {
    use super::*;

    #[test]
    fn a_wave_answer_cuts_each_long_answer_and_says_so() {
        let long = "é".repeat(ALL_ANSWER_CHARS + 10);
        let row = cut_for_all(json!({"link_id": "a/1", "answer": long}));
        assert_eq!(
            row["answer"].as_str().unwrap().chars().count(),
            ALL_ANSWER_CHARS
        );
        assert_eq!(row["answer_truncated"], json!(true));
        let short = cut_for_all(json!({"link_id": "a/2", "answer": "done"}));
        assert_eq!(short, json!({"link_id": "a/2", "answer": "done"}));
        let none = cut_for_all(json!({"link_id": "a/3"}));
        assert_eq!(none, json!({"link_id": "a/3"}));
    }
}
