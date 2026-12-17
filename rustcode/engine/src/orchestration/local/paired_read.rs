use serde_json::{Value, json};

use super::{LOCAL_MACHINE_ID, error, local_name, page_of, project_of, render_read, turns};

pub(super) fn answer_with(
    args: &Value,
    allow_across_projects: bool,
    read: impl FnOnce(&Value) -> Value,
) -> Value {
    if let Err(message) = crate::orchestration::validate(crate::orchestration::READ_SESSION, args) {
        return error("invalid", message);
    }
    let id = args.get("session_id").and_then(Value::as_str).unwrap_or("");
    if id.trim() != id || id.contains('/') || args.get("machine").is_some() {
        return error(
            "invalid",
            "A paired read requires an unqualified thread id on this machine",
        );
    }
    if !allow_across_projects {
        return error("not_allowed", super::reach_refused());
    }
    read(args)
}

pub(crate) fn answer(args: &Value) -> Value {
    answer_with(args, super::read_across_projects(), read)
}

pub(super) fn read(args: &Value) -> Value {
    let target = args["session_id"].as_str().unwrap_or("");
    let Some(meta) = crate::sessions::session_meta_by_id(target) else {
        return error("not_found", "no thread has that id; use list_sessions");
    };
    render(target, &meta, args)
}

pub(super) fn render(target: &str, meta: &crate::sessions::SessionMeta, args: &Value) -> Value {
    let title = meta.title.clone();
    let status = crate::threads::status::current(target).as_str().to_owned();
    let project = project_of(target, meta);
    let history = crate::sessions::load_session_file(&meta.path);
    let last_turns = args
        .get("last_turns")
        .and_then(Value::as_u64)
        .unwrap_or(super::super::DEFAULT_LAST_TURNS)
        .clamp(1, super::super::MAX_LAST_TURNS) as usize;
    let all = turns(&history);
    let start = all.len().saturating_sub(last_turns);
    let rendered = render_read(&title, target, &status, &project, &all[start..]);
    let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let (text, next) = match page_of(&rendered, offset) {
        Ok(page) => page,
        Err(reason) => return error("invalid", reason),
    };
    let mut answer = json!({
        "session_id": target,
        "title": title,
        "status": status,
        "project": project,
        "offset": offset,
        "text": text,
        "machine": local_name(),
        "machine_id": LOCAL_MACHINE_ID,
    });
    match next {
        Some(next) => answer["next_offset"] = json!(next),
        None => answer["complete"] = json!(true),
    }
    answer
}
