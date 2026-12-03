//! Reading and updating a thread's model and effort without the app.

use std::path::PathBuf;

use agent_client_protocol::schema::v1::{
    LoadSessionRequest, SessionConfigKind, SessionConfigOption, SessionConfigSelectOptions,
    SetSessionConfigOptionRequest,
};
use serde_json::{Value, json};

use super::super::local::project_of;
use super::engine::{Engine, LOAD_TIMEOUT};
use super::policy::{Access, delegation, error, failed, not_allowed, unavailable};

/// What `configure_session` reports about a thread from the records the
/// engine keeps: its harness, access, model and effort. An external harness
/// keeps its own model and effort in its record; the built-in harness keeps
/// them in the thread's config.
fn configured(target: &str) -> Value {
    let record = crate::harness::store::load(target);
    let harness = record
        .as_ref()
        .map(|record| record.harness.clone())
        .unwrap_or_else(|| crate::harness::BUILTIN_ID.to_owned());
    let access = crate::sessions::load_session_access(target).unwrap_or_else(|| "ask".to_owned());
    let mut answer = json!({ "session_id": target, "harness": harness, "access": access });
    let (model, effort) = match record.filter(|record| record.harness != crate::harness::BUILTIN_ID)
    {
        Some(record) => (record.model, record.effort),
        None => crate::sessions::load_session_model(target)
            .map(|model| (Some(model.profile), model.reasoning_effort))
            .unwrap_or_default(),
    };
    if let Some(model) = model.filter(|model| !model.is_empty()) {
        answer["model"] = json!(model);
    }
    if let Some(effort) = effort.filter(|effort| !effort.is_empty()) {
        answer["effort"] = json!(effort);
    }
    answer
}

/// The `model` and `effort` a `configure_session` call asks for, in the order
/// the app applies them: a model first, since it decides which efforts exist.
fn config_changes(args: &Value) -> Vec<(&'static str, String)> {
    ["model", "effort"]
        .into_iter()
        .filter_map(|id| {
            let value = args.get(id).and_then(Value::as_str).map(str::trim)?;
            (!value.is_empty()).then(|| (id, value.to_owned()))
        })
        .collect()
}

/// `configure_session` with no app attached (issue 4144). Without `model` or
/// `effort` it reads the thread's settings, which needs no approval. A change
/// to its own thread is the caller's to make, as in the app; a change to
/// another thread needs Full access, because nobody is here to approve the
/// app's card. Reach follows the other thread tools'.
pub(crate) async fn configure(caller: &str, args: &Value) -> Value {
    if let Err(remote) = super::super::local::local_machine(args) {
        return remote;
    }
    let target = args
        .get("session_id")
        .and_then(Value::as_str)
        .map(super::super::local::strip_own_host)
        .filter(|target| !target.is_empty())
        .unwrap_or(caller)
        .to_owned();
    let Some(meta) = crate::sessions::session_meta_by_id(&target) else {
        return error("not_found", "no thread has that id; use list_sessions");
    };
    if target != caller && !super::super::local::may_reach(caller, &target, &meta) {
        return not_allowed(super::super::local::reach_refused());
    }
    let changes = config_changes(args);
    if changes.is_empty() {
        return configured(&target);
    }
    if target != caller
        && let Err(refusal) = delegation(caller, "configure_session")
    {
        return refusal;
    }
    let engine = match Engine::open(Access::Ask).await {
        Ok(engine) => engine,
        Err(refusal) => return refusal,
    };
    apply_config(&engine, &target, &meta, &changes).await
}

/// `rc threads configure`: change a thread's model or effort through the
/// running server, which owns the thread's harness process, as the app's
/// pickers do. Reading needs no server.
pub async fn configure_from_shell(
    session_id: &str,
    model: Option<&str>,
    effort: Option<&str>,
) -> Result<Value, String> {
    let Some(meta) = crate::sessions::session_meta_by_id(session_id) else {
        return Err("no thread has that id; `rc threads list --all` lists them".to_owned());
    };
    let args = json!({ "model": model, "effort": effort });
    let changes = config_changes(&args);
    if changes.is_empty() {
        return Ok(configured(session_id));
    }
    let Some(info) = crate::server::running() else {
        return Err(
            "no RustCode server is running, and a thread's model changes in the server that runs it; start the app or `rc server install`, then retry".to_owned(),
        );
    };
    let engine = Engine::open_at(info.endpoint, Access::Ask)
        .await
        .map_err(|refusal| refusal_text(&refusal))?;
    let answer = apply_config(&engine, session_id, &meta, &changes).await;
    if answer.get("error").is_some() {
        return Err(refusal_text(&answer));
    }
    Ok(answer)
}

fn refusal_text(refusal: &Value) -> String {
    refusal
        .pointer("/error/message")
        .and_then(Value::as_str)
        .unwrap_or("the server refused the change")
        .to_owned()
}

/// Open `target` in `engine` and set each of `changes` on it with the same
/// `session/set_config_option` the app's pickers send, so it takes effect as
/// a pick in the app does: an idle thread runs its next turn on it.
/// Values are checked against the options the thread itself lists.
pub(super) async fn apply_config(
    engine: &Engine,
    target: &str,
    meta: &crate::sessions::SessionMeta,
    changes: &[(&'static str, String)],
) -> Value {
    // A thread open in another RustCode process must not be opened again here.
    if !crate::acp::is_acp_session(target)
        && let Some(config_dir) = crate::config::get_config_dir()
        && crate::sessions::session_open_by(&config_dir, target).is_some()
    {
        return unavailable(
            "that thread is open in another RustCode process, and this engine will not open a second copy of it; change it there, or close it there, and retry. Nothing was changed.",
        );
    }
    let cwd = meta
        .workspace_cwd
        .clone()
        .unwrap_or_else(|| PathBuf::from(project_of(target, meta)));
    let loaded = match engine
        .request(
            LoadSessionRequest::new(target.to_owned(), cwd),
            LOAD_TIMEOUT,
        )
        .await
    {
        Ok(loaded) => loaded,
        Err(message) => {
            return unavailable(format!(
                "that thread could not be opened in this engine ({message}). Nothing was changed."
            ));
        }
    };
    let mut options = loaded.config_options.unwrap_or_default();
    let mut chosen = Vec::with_capacity(changes.len());
    for (id, asked) in changes {
        match config_choice(&options, id, asked) {
            Ok(value) => chosen.push((*id, value)),
            Err(refusal) => return refusal,
        }
    }
    for (id, value) in chosen {
        let request = SetSessionConfigOptionRequest::new(target.to_owned(), id, value.as_str());
        match engine.request(request, LOAD_TIMEOUT).await {
            Ok(answer) => options = answer.config_options,
            Err(message) => {
                return failed(format!("the {id} was not changed to “{value}”: {message}"));
            }
        }
    }
    let mut answer = configured(target);
    for id in ["model", "effort"] {
        if let Some(current) = select_values(&options, id).map(|(current, _)| current) {
            answer[id] = json!(current);
        }
    }
    answer
}

/// A select option's current value and every value it offers.
pub(super) fn select_values(
    options: &[SessionConfigOption],
    id: &str,
) -> Option<(String, Vec<(String, String)>)> {
    let option = options.iter().find(|option| option.id.0.as_ref() == id)?;
    let SessionConfigKind::Select(select) = &option.kind else {
        return None;
    };
    let listed = match &select.options {
        SessionConfigSelectOptions::Ungrouped(options) => options.iter().collect::<Vec<_>>(),
        SessionConfigSelectOptions::Grouped(groups) => groups
            .iter()
            .flat_map(|group| group.options.iter())
            .collect(),
        _ => Vec::new(),
    };
    let values = listed
        .into_iter()
        .map(|choice| (choice.value.0.to_string(), choice.name.clone()))
        .collect();
    Some((select.current_value.0.to_string(), values))
}

/// The value `asked` names among the thread's own choices for `id`: its exact
/// value, else one value or name that matches without regard to case.
fn config_choice(options: &[SessionConfigOption], id: &str, asked: &str) -> Result<String, Value> {
    let Some((_, values)) = select_values(options, id) else {
        return Err(not_allowed(format!("that thread has no {id} setting")));
    };
    if values.iter().any(|(value, _)| value == asked) {
        return Ok(asked.to_owned());
    }
    let wanted = asked.to_lowercase();
    let close: Vec<&String> = values
        .iter()
        .filter(|(value, name)| value.to_lowercase() == wanted || name.to_lowercase() == wanted)
        .map(|(value, _)| value)
        .collect();
    if let [only] = close.as_slice() {
        return Ok((*only).clone());
    }
    let known: Vec<&str> = values
        .iter()
        .take(25)
        .map(|(value, _)| value.as_str())
        .collect();
    Err(error(
        "invalid",
        format!("no {id} “{asked}”; choose from {}", known.join(", ")),
    ))
}
