use std::io;
use std::path::Path;

use agent_client_protocol::schema::v1::{
    Meta, Plan, PlanEntry, PlanEntryPriority, PlanEntryStatus, SessionUpdate,
};
use serde_json::{Value, json};

use crate::app::{TodoItem, apply_todo_write};

use super::local;

fn failure(code: &str, message: impl Into<String>) -> Value {
    json!({"error": {"code": code, "message": message.into()}})
}

/// Whether a call changes the list rather than reading it.
pub(crate) fn is_write(args: &Value) -> bool {
    ["todos", "remove"]
        .iter()
        .any(|key| args.get(key).is_some_and(|value| !value.is_null()))
}

pub(crate) fn answer(caller: Option<&str>, args: &Value) -> Value {
    if let Err(remote) = local::local_machine(args) {
        return remote;
    }
    let Some(target) = args.get("session_id").and_then(Value::as_str).or(caller) else {
        return failure("invalid", "thread_id is required outside a thread");
    };
    let target = local::strip_own_host(target);
    if !rustcode_session::valid_session_id(target) {
        return failure("invalid", "invalid thread id");
    }
    let meta = crate::sessions::session_meta_by_id(target);
    if meta.is_none() && !crate::acp::is_acp_session(target) {
        return failure("not_found", "no thread has that id");
    }
    if let Some(caller) = caller.filter(|caller| *caller != target) {
        if !meta
            .as_ref()
            .is_some_and(|meta| local::may_reach(caller, target, meta))
        {
            return failure("not_allowed", local::reach_refused());
        }
        if !super::outside::is_caller(caller) {
            if is_write(args) {
                if let Err(error) = super::local_threads::delegation(caller, super::THREAD_TODOS) {
                    return error;
                }
            } else if super::local_threads::read_needs_approval(caller) {
                return failure(
                    "not_allowed",
                    "this thread's Ask access requires approval to read another thread",
                );
            }
        }
    }
    let external = match crate::harness::store::load_for_restore(target) {
        Ok(record) => record.is_some(),
        Err(error) => return failure("failed", error),
    };
    let result = match (is_write(args), external) {
        (true, true) => edit_external(target, args),
        (true, false) => replace(target, &[], args),
        (false, true) => external_todos(target),
        (false, false) => load(target).map(Option::unwrap_or_default),
    };
    match result {
        Ok(todos) => json!({"todos": todos, "writable": true}),
        Err(error) => failure("failed", error.to_string()),
    }
}

/// The `_rustcode/session/todos` request: what a person does to a thread's
/// list in an app. Answers like [`answer`].
#[derive(
    Debug, Clone, serde::Serialize, serde::Deserialize, agent_client_protocol::JsonRpcRequest,
)]
#[request(method = "_rustcode/session/todos", response = serde_json::Value)]
pub(crate) struct TodosRequest {
    #[serde(alias = "sessionId")]
    pub session_id: String,
    pub todos: Value,
}

pub(crate) fn set_from_app(
    request: Result<TodosRequest, agent_client_protocol::Error>,
) -> Result<Value, agent_client_protocol::Error> {
    let request = request?;
    crate::local_thread_todos(&request.session_id, Some(request.todos))
        .map_err(|why| agent_client_protocol::Error::invalid_params().data(why))
}

fn directory(id: &str) -> io::Result<std::path::PathBuf> {
    crate::sessions::get_active_session_dir(id)
        .ok_or_else(|| io::Error::other("thread storage is unavailable"))
}

/// Keep the plan a harness reported, and answer the one to show: without the
/// steps removed from the list since the harness last dropped them. Once a
/// list was edited, `todos.json` is what is shown, so it follows the report.
pub(crate) fn record_external_plan(id: &str, plan: &Plan) -> io::Result<Plan> {
    record_plan(&directory(id)?, plan)
}

fn record_plan(directory: &Path, plan: &Plan) -> io::Result<Plan> {
    let mut plan = plan.clone();
    let _lock = lock(directory)?;
    if let Some(current) = read(directory)? {
        let mut removed = read_removed(directory)?;
        removed.retain(|content| plan.entries.iter().any(|entry| &entry.content == content));
        plan.entries
            .retain(|entry| !removed.contains(&entry.content));
        save_json(directory, REMOVED_FILE, &removed)?;
        save_json(directory, TODOS_FILE, &plan_todos(&current, &plan)?)?;
    }
    save_json(directory, "harness-plan.json", &plan)?;
    Ok(plan)
}

/// A reported plan as to-dos, each keeping the id it has in `current`.
fn plan_todos(current: &[TodoItem], plan: &Plan) -> io::Result<Vec<TodoItem>> {
    let items: Vec<_> = plan
        .entries
        .iter()
        .filter(|entry| !entry.content.trim().is_empty())
        .map(|entry| {
            let rustcode = entry.meta.as_ref().and_then(|meta| meta.get("rustcode"));
            let blocked = rustcode.and_then(|meta| meta["blocked"].as_bool()) == Some(true);
            let status = match entry.status {
                _ if blocked => "blocked",
                PlanEntryStatus::Completed => "completed",
                PlanEntryStatus::InProgress => "in_progress",
                _ => "pending",
            };
            let priority = match entry.priority {
                PlanEntryPriority::High => "high",
                PlanEntryPriority::Low => "low",
                _ => "medium",
            };
            let reason = rustcode
                .filter(|_| blocked)
                .map_or(&Value::Null, |meta| &meta["blockedReason"]);
            json!({
                "content": entry.content,
                "status": status,
                "priority": priority,
                "blocked_reason": reason,
            })
        })
        .collect();
    apply_todo_write(current, &json!({ "todos": items }))
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))
}

fn external_todos(id: &str) -> io::Result<Vec<TodoItem>> {
    match load(id)? {
        Some(todos) => Ok(todos),
        None => plan_todos(&[], &external_plan(id)?),
    }
}

/// Edit the list of a thread on another harness. The harness keeps its own
/// list, so the steps this removes are remembered: its next report still names
/// them.
fn edit_external(id: &str, args: &Value) -> io::Result<Vec<TodoItem>> {
    let reported = plan_todos(&[], &external_plan(id)?)?;
    edit_reported(&directory(id)?, &reported, args)
}

fn edit_reported(
    directory: &Path,
    reported: &[TodoItem],
    args: &Value,
) -> io::Result<Vec<TodoItem>> {
    let _lock = lock(directory)?;
    let current = read(directory)?;
    let current = current.as_deref().unwrap_or(reported);
    let next = apply_todo_write(current, args)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))?;
    let mut removed = read_removed(directory)?;
    removed.extend(current.iter().map(|todo| todo.content.clone()));
    removed.retain(|content| !next.iter().any(|todo| &todo.content == content));
    removed.sort();
    removed.dedup();
    save_json(directory, REMOVED_FILE, &removed)?;
    save_json(directory, TODOS_FILE, &next)?;
    Ok(next)
}

const TODOS_FILE: &str = "todos.json";
const REMOVED_FILE: &str = "todos-removed.json";

fn save_json(directory: &Path, name: &str, value: &impl serde::Serialize) -> io::Result<()> {
    crate::atomic_file::write_atomic(&directory.join(name), &serde_json::to_vec(value)?)
}

fn read_removed(directory: &Path) -> io::Result<Vec<String>> {
    match std::fs::File::open(directory.join(REMOVED_FILE)) {
        Ok(file) => Ok(serde_json::from_reader(file)?),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error),
    }
}

/// Held until the file is dropped.
fn lock(directory: &Path) -> io::Result<std::fs::File> {
    std::fs::create_dir_all(directory)?;
    let lock = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(directory.join("todos.lock"))?;
    fs2::FileExt::lock_exclusive(&lock)?;
    Ok(lock)
}

fn external_plan(id: &str) -> io::Result<Plan> {
    match std::fs::File::open(directory(id)?.join("harness-plan.json")) {
        Ok(file) => Ok(serde_json::from_reader(file)?),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let history = crate::sessions::load_session_history_direct(id);
            Ok(crate::harness::transcript::latest_plan(&history)
                .unwrap_or_else(|| Plan::new(Vec::new())))
        }
        Err(error) => Err(error),
    }
}

pub(crate) fn load(id: &str) -> io::Result<Option<Vec<TodoItem>>> {
    read(&directory(id)?)
}

fn read(directory: &Path) -> io::Result<Option<Vec<TodoItem>>> {
    match std::fs::File::open(directory.join(TODOS_FILE)) {
        Ok(file) => Ok(Some(serde_json::from_reader(file)?)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub(crate) fn replace(id: &str, fallback: &[TodoItem], args: &Value) -> io::Result<Vec<TodoItem>> {
    write(&directory(id)?, fallback, args)
}

fn write(directory: &Path, fallback: &[TodoItem], args: &Value) -> io::Result<Vec<TodoItem>> {
    let _lock = lock(directory)?;
    let current = read(directory)?;
    let todos = apply_todo_write(current.as_deref().unwrap_or(fallback), args)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))?;
    save_json(directory, TODOS_FILE, &todos)?;
    Ok(todos)
}

pub(crate) fn update(todos: &[TodoItem]) -> SessionUpdate {
    SessionUpdate::Plan(Plan::new(todos.iter().map(plan_entry).collect()))
}

/// A step as ACP carries it. The protocol has no `blocked` status, so a step
/// the agent marked blocked goes out as pending with `_meta.rustcode.blocked`,
/// which is where a client reads it and why it stopped.
fn plan_entry(todo: &TodoItem) -> PlanEntry {
    let priority = match todo.priority.as_str() {
        "high" => PlanEntryPriority::High,
        "low" => PlanEntryPriority::Low,
        _ => PlanEntryPriority::Medium,
    };
    let status = match todo.status.as_str() {
        "completed" => PlanEntryStatus::Completed,
        "in_progress" => PlanEntryStatus::InProgress,
        _ => PlanEntryStatus::Pending,
    };
    let entry = PlanEntry::new(todo.content.clone(), priority, status);
    if todo.status != "blocked" {
        return entry;
    }
    let mut blocked = serde_json::Map::new();
    blocked.insert("blocked".into(), Value::Bool(true));
    if let Some(reason) = todo
        .blocked_reason
        .as_deref()
        .filter(|reason| !reason.is_empty())
    {
        blocked.insert("blockedReason".into(), Value::String(reason.to_owned()));
    }
    entry.meta(Meta::from_iter([(
        "rustcode".to_owned(),
        Value::Object(blocked),
    )]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replacement_is_shared_with_the_agent_and_empty_replacement_clears_the_plan() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        let initial = write(
            path,
            &[],
            &json!({"todos": [{"content": "Review", "priority": "high"}]}),
        )
        .unwrap();
        assert_eq!(read(path).unwrap().unwrap(), initial);
        assert!(
            write(
                path,
                &[],
                &json!({"todos": [{"content": "Invalid", "status": "invalid"}]})
            )
            .is_err()
        );
        let next = write(
            path,
            &[],
            &json!({"merge": true, "todos": [{"id": initial[0].id, "status": "completed"}]}),
        )
        .unwrap();
        let SessionUpdate::Plan(plan) = update(&next) else {
            panic!("expected ACP plan")
        };
        assert_eq!(plan.entries[0].content, "Review");
        assert_eq!(plan.entries[0].status, PlanEntryStatus::Completed);
        assert_eq!(plan.entries[0].priority, PlanEntryPriority::High);
        write(path, &[], &json!({"todos": []})).unwrap();
        assert_eq!(read(path).unwrap(), Some(vec![]));
    }

    #[test]
    fn an_edit_of_a_reported_plan_outlives_the_next_report() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        let plan = |steps: &[(&str, PlanEntryStatus)]| {
            Plan::new(
                steps
                    .iter()
                    .map(|(content, status)| {
                        PlanEntry::new(*content, PlanEntryPriority::Medium, status.clone())
                    })
                    .collect(),
            )
        };
        let contents = |plan: &Plan| {
            plan.entries
                .iter()
                .map(|entry| entry.content.clone())
                .collect::<Vec<_>>()
        };
        let first = plan(&[
            ("Old", PlanEntryStatus::Completed),
            ("Now", PlanEntryStatus::InProgress),
        ]);
        assert_eq!(record_plan(path, &first).unwrap(), first);
        assert_eq!(read(path).unwrap(), None);

        let reported = plan_todos(&[], &first).unwrap();
        let edited = edit_reported(path, &reported, &json!({"remove": ["t1"]})).unwrap();
        assert_eq!(edited, vec![reported[1].clone()]);

        let again = plan(&[
            ("Old", PlanEntryStatus::Completed),
            ("Now", PlanEntryStatus::Completed),
        ]);
        assert_eq!(contents(&record_plan(path, &again).unwrap()), ["Now"]);
        let shown = read(path).unwrap().unwrap();
        assert_eq!(
            (shown[0].id.as_str(), shown[0].status.as_str()),
            ("t2", "completed")
        );

        let dropped = plan(&[("Now", PlanEntryStatus::Completed)]);
        record_plan(path, &dropped).unwrap();
        assert_eq!(
            contents(&record_plan(path, &again).unwrap()),
            ["Old", "Now"]
        );
    }

    #[test]
    fn a_blocked_step_keeps_its_reason_for_the_client() {
        let todos = vec![
            TodoItem {
                id: "t1".into(),
                content: "Publish".into(),
                status: "blocked".into(),
                priority: "high".into(),
                blocked_reason: Some("needs a fixture".into()),
            },
            TodoItem {
                id: "t2".into(),
                content: "Run the checks".into(),
                status: "pending".into(),
                priority: "medium".into(),
                blocked_reason: None,
            },
        ];
        let SessionUpdate::Plan(plan) = update(&todos) else {
            panic!("expected ACP plan")
        };
        assert_eq!(plan.entries[0].status, PlanEntryStatus::Pending);
        let rustcode = &plan.entries[0].meta.as_ref().expect("meta")["rustcode"];
        assert_eq!(rustcode["blocked"], true);
        assert_eq!(rustcode["blockedReason"], "needs a fixture");
        assert_eq!(plan.entries[1].meta, None);
    }
}
