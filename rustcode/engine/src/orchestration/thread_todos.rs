use std::io;
use std::path::Path;

use agent_client_protocol::schema::v1::{
    Plan, PlanEntry, PlanEntryPriority, PlanEntryStatus, SessionUpdate,
};
use serde_json::{Value, json};

use crate::app::{TodoItem, apply_todo_write};

use super::local;

fn failure(code: &str, message: impl Into<String>) -> Value {
    json!({"error": {"code": code, "message": message.into()}})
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
            if args.get("todos").is_some() {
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
    if external {
        if args.get("todos").is_some() {
            return failure("not_allowed", "this harness exposes read-only to-dos");
        }
        return match external_plan(target) {
            Ok(plan) => json!({"todos": plan.entries, "writable": false}),
            Err(error) => failure("failed", error.to_string()),
        };
    }

    let result = if args.get("todos").is_some() {
        replace(target, &[], args)
    } else {
        load(target).map(|todos| todos.unwrap_or_default())
    };
    match result {
        Ok(todos) => json!({"todos": todos, "writable": true}),
        Err(error) => failure("failed", error.to_string()),
    }
}

fn directory(id: &str) -> io::Result<std::path::PathBuf> {
    crate::sessions::get_active_session_dir(id)
        .ok_or_else(|| io::Error::other("thread storage is unavailable"))
}

pub(crate) fn record_external_plan(id: &str, plan: &Plan) -> io::Result<()> {
    let path = directory(id)?.join("harness-plan.json");
    crate::atomic_file::write_atomic(&path, &serde_json::to_vec(plan)?)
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
    match std::fs::File::open(directory.join("todos.json")) {
        Ok(file) => Ok(Some(serde_json::from_reader(file)?)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub(crate) fn replace(id: &str, fallback: &[TodoItem], args: &Value) -> io::Result<Vec<TodoItem>> {
    write(&directory(id)?, fallback, args)
}

fn write(directory: &Path, fallback: &[TodoItem], args: &Value) -> io::Result<Vec<TodoItem>> {
    std::fs::create_dir_all(directory)?;
    let lock = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(directory.join("todos.lock"))?;
    fs2::FileExt::lock_exclusive(&lock)?;
    let current = read(directory)?;
    let todos = apply_todo_write(current.as_deref().unwrap_or(fallback), args)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))?;
    crate::atomic_file::write_atomic(&directory.join("todos.json"), &serde_json::to_vec(&todos)?)?;
    Ok(todos)
}

pub(crate) fn update(todos: &[TodoItem]) -> SessionUpdate {
    SessionUpdate::Plan(Plan::new(
        todos
            .iter()
            .map(|todo| {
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
                PlanEntry::new(todo.content.clone(), priority, status)
            })
            .collect(),
    ))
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
}
