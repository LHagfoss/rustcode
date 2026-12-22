//! The thread and project listings, which count thread folders and page by
//! cursor (issue 4856). Split out of `local.rs`, which keeps the dispatch.

use std::collections::HashMap;
use std::path::Path;

use serde_json::{Value, json};

use super::{
    LOCAL_MACHINE_ID, clean_path, error, local_machine, local_name, project_of, reach_of,
    reach_refused, read_across_projects, same_project, updated_at,
};
use crate::threads::inventory;

/// `list_sessions`: the caller's project's threads, or every project's, newest
/// first and without transcripts, one page at a time with the counts behind it
/// (issue 4856). The page never cuts at fifty without saying so: `total`,
/// `matching`, `has_more` and `next` say what the scope holds and how to see
/// the rest. A whole-store read follows the cross-project setting even with no
/// app attached, so a closed app never widens it (#3422).
pub(crate) fn list_sessions(session_id: &str, args: &Value) -> Value {
    list_sessions_with_access(session_id, args, read_across_projects())
}

pub(crate) fn list_sessions_with_access(
    session_id: &str,
    args: &Value,
    read_across: bool,
) -> Value {
    if let Err(remote) = local_machine(args) {
        return remote;
    }
    let all_projects = args
        .get("all_projects")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let requested_project = args
        .get("project")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(clean_path);
    if all_projects && !read_across {
        return error("not_allowed", reach_refused());
    }
    let caller = crate::sessions::session_meta_by_id(session_id);
    let caller_reach = caller.as_ref().map(|meta| reach_of(session_id, meta));
    if !read_across
        && requested_project
            .as_deref()
            .is_some_and(|project| !same_project(caller_reach.as_deref(), project))
    {
        return error("not_allowed", reach_refused());
    }
    let (filter, limit) = match read_filters(args) {
        Ok(read) => read,
        Err(why) => return error("invalid", why),
    };
    let mut scope: Vec<inventory::Entry> = Vec::new();
    let mut worktrees: HashMap<String, Value> = HashMap::new();
    for meta in crate::sessions::list_sessions() {
        let Some(id) = crate::sessions::session_id_from_path(&meta.path) else {
            continue;
        };
        if id == session_id {
            continue;
        }
        if let Some(project) = requested_project.as_deref() {
            let reach = reach_of(&id, &meta);
            if !same_project(Some(project), &reach) {
                continue;
            }
        } else if !all_projects {
            let parent = crate::sessions::load_session_parent(&id)
                .and_then(|parent| parent.id)
                .is_some_and(|parent| parent == session_id);
            let reach = reach_of(&id, &meta);
            if !same_project(caller_reach.as_deref(), &reach) && !parent {
                continue;
            }
        }
        if let Some(worktree) = crate::worktrees::list_meta(&id) {
            worktrees.insert(id.clone(), worktree);
        }
        scope.push(entry_of(&id, &meta, worktrees.contains_key(&id)));
    }
    let project_scope =
        requested_project
            .as_deref()
            .unwrap_or(if all_projects { "all" } else { "current" });
    session_page(
        scope,
        &worktrees,
        args,
        filter,
        limit,
        all_projects || requested_project.is_some(),
        project_scope,
        &local_name(),
    )
}

fn session_page(
    scope: Vec<inventory::Entry>,
    worktrees: &HashMap<String, Value>,
    args: &Value,
    filter: inventory::Filter,
    limit: usize,
    include_project: bool,
    project_scope: &str,
    machine: &str,
) -> Value {
    let sort = args["sort"].as_str().unwrap_or("recent");
    let summary = args["summary_only"] == true;
    let counts = inventory::Counts::of(&scope, &filter);
    let mut matching: Vec<inventory::Entry> = scope
        .into_iter()
        .filter(|entry| !summary && filter.matches(entry))
        .collect();
    inventory::sort_entries(&mut matching, sort);
    let paged = match inventory::page_by(
        &matching,
        |entry| entry.id.as_str(),
        args.get("after").and_then(Value::as_str),
        limit,
    ) {
        Ok(paged) => paged,
        Err(why) => return error("invalid", why),
    };
    let sessions: Vec<Value> = matching[paged.start..paged.end]
        .iter()
        .map(|entry| {
            let mut row = json!({
                "session_id": entry.id,
                "title": entry.title,
                "working": entry.working(),
                "lifecycle": entry.lifecycle.as_str(),
                "execution": entry.execution.as_str(),
                "harness": entry.harness,
                "machine": machine,
                "machine_id": LOCAL_MACHINE_ID,
            });
            row["status"] = json!(merged_status(entry));
            if include_project {
                row["project"] = json!(entry.project);
            }
            if entry.snoozed {
                row["snoozed"] = json!(true);
                if let Some(until) = &entry.snoozed_until {
                    row["snoozed_until"] = json!(until);
                }
            }
            if !entry.updated_at.is_empty() {
                row["updated_at"] = json!(entry.updated_at);
            }
            if let Some(worktree) = worktrees.get(&entry.id) {
                row["worktree"] = worktree.clone();
            }
            row
        })
        .collect();
    let mut scope_json = json!({
        "machine": machine,
        "machine_id": LOCAL_MACHINE_ID,
        "projects": project_scope,
        "view": filter.view.as_deref().unwrap_or("all"),
        "sort": sort,
        "summary_only": summary,
        "include_children": filter.children,
        "include_worktrees": filter.worktrees,
        "include_unassigned": filter.unassigned,
        "include_snoozed": filter.snoozed,
    });
    if let Some(harness) = &filter.harness {
        scope_json["harness"] = json!(harness);
    }
    if let Some(lifecycle) = filter.lifecycle {
        scope_json["lifecycle"] = json!(lifecycle.as_str());
    }
    if let Some(execution) = filter.execution {
        scope_json["execution"] = json!(execution.as_str());
    }
    json!({
        "machine": machine,
        "machine_id": LOCAL_MACHINE_ID,
        "scope": scope_json,
        "sessions": sessions,
        "total": counts.matching,
        "returned": sessions.len(),
        "has_more": paged.has_more,
        "next": paged.next,
        "counts": counts.to_json(),
    })
}

/// `status` as the tools stated it before lifecycle and execution were told
/// apart: settling wins over what the turn does, as the app shows it.
fn merged_status(entry: &inventory::Entry) -> &'static str {
    match entry.lifecycle {
        inventory::Lifecycle::Settled => "done",
        inventory::Lifecycle::Review => "review",
        inventory::Lifecycle::Active => entry.execution.as_str(),
    }
}

/// What a read narrows the inventory to, and how many rows it may return.
fn read_filters(args: &Value) -> Result<(inventory::Filter, usize), String> {
    let words: Vec<String> = args
        .get("query")
        .and_then(Value::as_str)
        .map(|query| {
            query
                .to_lowercase()
                .split_whitespace()
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let named = |key: &str| {
        args.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
    };
    let lifecycle = match named("lifecycle") {
        None => None,
        Some(name) => Some(inventory::Lifecycle::parse(name).ok_or_else(|| {
            format!(
                "lifecycle must be one of {:?}",
                inventory::Lifecycle::VALUES
            )
        })?),
    };
    let execution = match named("execution") {
        None => None,
        Some(name) => Some(inventory::Execution::parse(name).ok_or_else(|| {
            format!(
                "execution must be one of {:?}",
                inventory::Execution::VALUES
            )
        })?),
    };
    let flag = |key: &str| args.get(key).and_then(Value::as_bool).unwrap_or(true);
    let mut filter = inventory::Filter::named(
        words,
        lifecycle,
        execution,
        flag("include_children"),
        flag("include_worktrees"),
        flag("include_unassigned"),
        flag("include_snoozed"),
    );
    filter.view = named("view").map(str::to_owned);
    filter.harness = named("harness").map(str::to_owned);
    Ok((
        filter,
        inventory::limit(args.get("limit").and_then(Value::as_u64))?,
    ))
}

/// One thread as the inventory states it, read from its folder and status.
fn entry_of(
    session_id: &str,
    meta: &crate::sessions::SessionMeta,
    worktree: bool,
) -> inventory::Entry {
    let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
    let snoozed_until = crate::threads::status::snoozed_until(session_id)
        .filter(|&until| until > now_ms)
        .and_then(|until| i64::try_from(until).ok())
        .and_then(chrono::DateTime::<chrono::Utc>::from_timestamp_millis)
        .map(|dt| dt.to_rfc3339());
    inventory::Entry {
        id: session_id.to_owned(),
        title: meta.title.clone(),
        project: project_of(session_id, meta),
        lifecycle: crate::threads::status::lifecycle(session_id),
        execution: crate::threads::status::execution(session_id),
        snoozed: snoozed_until.is_some(),
        snoozed_until,
        child: crate::sessions::load_session_parent(session_id)
            .and_then(|parent| parent.id)
            .is_some(),
        worktree,
        harness: crate::harness::store::load(session_id)
            .map(|record| record.harness)
            .unwrap_or_else(|| crate::harness::BUILTIN_ID.to_owned()),
        updated_at: updated_at(meta).unwrap_or_default(),
    }
}

/// `search_sessions`: threads whose title or text matches, newest first, with
/// a snippet of what was said. Like `list_sessions`, it covers the caller's
/// project unless `all_projects` is set, and a whole-store search follows the

/// `list_projects`: the projects this computer has threads in, most recently
/// updated first, with how many threads each has and whether one is running.
/// The app also lists folders it registered before their first thread; with
/// no app, only a project with a thread shows. One page at a time, with the
/// counts behind it, so a fleet of projects is never cut at fifty silently
/// (issue 4856).
pub(super) fn list_projects(args: &Value) -> Value {
    if let Err(remote) = local_machine(args) {
        return remote;
    }
    let limit = match inventory::limit(args.get("limit").and_then(Value::as_u64)) {
        Ok(limit) => limit,
        Err(why) => return error("invalid", why),
    };
    let mut entries: Vec<inventory::Entry> = Vec::new();
    for meta in crate::sessions::list_sessions() {
        let Some(id) = crate::sessions::session_id_from_path(&meta.path) else {
            continue;
        };
        let worktree = crate::worktrees::list_meta(&id).is_some();
        let mut entry = entry_of(&id, &meta, worktree);
        if entry.project == "/" {
            entry.project.clear();
        }
        entries.push(entry);
    }
    let projects = inventory::projects_of(&entries);
    let paged = match inventory::page_by(
        &projects.rows,
        |row| row.path.as_str(),
        args.get("after").and_then(Value::as_str),
        limit,
    ) {
        Ok(paged) => paged,
        Err(why) => return error("invalid", why),
    };
    let listed: Vec<Value> = projects.rows[paged.start..paged.end]
        .iter()
        .map(|row| {
            let name = Path::new(&row.path)
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_else(|| row.path.clone());
            json!({
                "path": row.path,
                "name": name,
                "threads": row.threads,
                "working": row.working,
            })
        })
        .collect();
    json!({
        "projects": listed,
        "total": projects.rows.len(),
        "returned": listed.len(),
        "has_more": paged.has_more,
        "next": paged.next,
        "counts": projects.to_counts(listed.len()),
    })
}

#[cfg(test)]
pub(crate) fn fixture_page(args: &Value) -> Value {
    use inventory::{Entry, Execution, Lifecycle};
    let (filter, limit) = read_filters(args).unwrap();
    let requested_project = args
        .get("project")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(clean_path);
    let mut scope: Vec<Entry> = [
        ("a", Lifecycle::Active, Execution::Idle),
        ("b", Lifecycle::Active, Execution::Running),
        ("c", Lifecycle::Settled, Execution::Idle),
    ]
    .into_iter()
    .map(|(id, lifecycle, execution)| Entry {
        id: id.into(),
        title: format!("Mac only {id}"),
        lifecycle,
        execution,
        snoozed: false,
        snoozed_until: None,
        project: "/mac".into(),
        child: false,
        worktree: false,
        harness: "codex".into(),
        updated_at: String::new(),
    })
    .collect();
    if let Some(project) = requested_project.as_deref() {
        scope.retain(|entry| same_project(Some(project), &entry.project));
    }
    let project_scope = requested_project.as_deref().unwrap_or("all");
    session_page(
        scope,
        &HashMap::new(),
        args,
        filter,
        limit,
        true,
        project_scope,
        "Mac",
    )
}

#[cfg(test)]
pub(crate) fn parity_fixture_page(args: &Value) -> Value {
    use inventory::{Entry, Execution, Lifecycle};
    let (filter, limit) = read_filters(args).unwrap();
    let requested_project = args
        .get("project")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(clean_path);
    let mut scope = vec![
        Entry {
            id: "active-run".into(),
            title: "Active running".into(),
            project: "/mac/app".into(),
            lifecycle: Lifecycle::Active,
            execution: Execution::Running,
            snoozed: false,
            snoozed_until: None,
            child: false,
            worktree: false,
            harness: "codex".into(),
            updated_at: "2026-12-13T10:00:00Z".into(),
        },
        Entry {
            id: "snoozed-1".into(),
            title: "Snoozed thread".into(),
            project: "/mac/app".into(),
            lifecycle: Lifecycle::Active,
            execution: Execution::Idle,
            snoozed: true,
            snoozed_until: Some("2026-12-20T09:00:00Z".into()),
            child: false,
            worktree: false,
            harness: "codex".into(),
            updated_at: "2026-12-13T09:00:00Z".into(),
        },
        Entry {
            id: "child-1".into(),
            title: "Nested delegate".into(),
            project: "/mac/app".into(),
            lifecycle: Lifecycle::Active,
            execution: Execution::Idle,
            snoozed: false,
            snoozed_until: None,
            child: true,
            worktree: false,
            harness: "codex".into(),
            updated_at: "2026-12-13T08:00:00Z".into(),
        },
        Entry {
            id: "wt-1".into(),
            title: "Worktree thread".into(),
            project: "/mac/other".into(),
            lifecycle: Lifecycle::Review,
            execution: Execution::Idle,
            snoozed: false,
            snoozed_until: None,
            child: false,
            worktree: true,
            harness: "codex".into(),
            updated_at: "2026-12-13T07:00:00Z".into(),
        },
        Entry {
            id: "unassigned-1".into(),
            title: "No folder thread".into(),
            project: String::new(),
            lifecycle: Lifecycle::Settled,
            execution: Execution::Idle,
            snoozed: false,
            snoozed_until: None,
            child: false,
            worktree: false,
            harness: "codex".into(),
            updated_at: "2026-12-13T06:00:00Z".into(),
        },
    ];
    if let Some(project) = requested_project.as_deref() {
        scope.retain(|entry| same_project(Some(project), &entry.project));
    }
    let project_scope = requested_project.as_deref().unwrap_or("all");
    session_page(
        scope,
        &HashMap::new(),
        args,
        filter,
        limit,
        true,
        project_scope,
        "Mac",
    )
}
