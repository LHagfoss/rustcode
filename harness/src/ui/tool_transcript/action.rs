//! Tool action/target formatting, subagent receipt formatting, and argument summarization.

use super::cache::ask_question_text;
use super::separators::format_elapsed_compact;
use crate::ui::*;

/// snake_case / kebab-case → PascalCase, e.g. `use_skill` → `UseSkill`. Used so
/// custom and MCP tools render like the built-ins (no underscores, capitalized)
/// instead of leaking their raw internal names.
pub(in crate::ui) fn to_pascal_case(name: &str) -> String {
    name.split(['_', '-'])
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => String::new(),
            }
        })
        .collect()
}

pub(in crate::ui) fn contract_home_path(path: &str, home_path: Option<&str>) -> String {
    rustcode::controller::contract_home(
        std::path::Path::new(path),
        home_path.map(std::path::Path::new),
    )
    .to_string_lossy()
    .into_owned()
}

pub(in crate::ui) fn format_pi_tool_action(
    name: &str,
    args: &serde_json::Value,
    home_path: Option<&str>,
) -> (String, String) {
    let name_lower = name.to_ascii_lowercase();
    let action_label = match name_lower.as_str() {
        "view_file" | "viewfile" | "read_file" | "readfile" => "Read".to_string(),
        "replace_file_content"
        | "replacefilecontent"
        | "multi_replace_file_content"
        | "multireplacefilecontent"
        | "edit_file"
        | "editfile"
        | "patch_file"
        | "patchfile" => "Edit".to_string(),
        "write_to_file" | "writetofile" | "write_file" | "writefile" | "create_file"
        | "createfile" | "write_file_chunk" => "Write".to_string(),
        "delete_file" | "deletefile" => "Delete".to_string(),
        "move_file" | "movefile" => "Move".to_string(),
        "copy_file" | "copyfile" => "Copy".to_string(),
        "list_directory" | "list_dir" | "listdir" | "glob" => "ListDir".to_string(),
        "grep" | "grep_search" | "grepsearch" => "Search".to_string(),
        "find_symbol" | "findsymbol" | "codebase_symbol" | "codebasesymbol" => "Symbol".to_string(),
        "run_command" | "runcommand" | "execute_command" | "bash" => {
            rustcode::controller::shell_label().to_string()
        }
        "search_web" | "searchweb" | "codebase_search" | "codebasesearch" => "Search".to_string(),
        "read_url" | "readurl" => "Fetch".to_string(),
        "get_project_map" | "getprojectmap" => "ProjectMap".to_string(),
        "manage_task" | "managetask" => "ManageTask".to_string(),
        "background_task" | "backgroundtask" => "Task".to_string(),
        "ask_question" | "askquestion" => "Asked".to_string(),
        "remember" => "Remember".to_string(),
        "recall_memory" | "recallmemory" => "Recall".to_string(),
        "forget_memory" | "forgetmemory" => "Forget".to_string(),
        _ => rustcode::controller::mcp_tool_display_name(name)
            .unwrap_or_else(|| to_pascal_case(name)),
    };

    if let Some(target) =
        rustcode_core::activity::exploration_tool_parameters(name, args, home_path)
    {
        return (action_label, target);
    }

    let target_arg = match name_lower.as_str() {
        "view_file"
        | "viewfile"
        | "read_file"
        | "readfile"
        | "replace_file_content"
        | "replacefilecontent"
        | "multi_replace_file_content"
        | "multireplacefilecontent"
        | "write_to_file"
        | "write_file_chunk"
        | "writetofile"
        | "write_file"
        | "writefile"
        | "edit_file"
        | "editfile"
        | "create_file"
        | "createfile"
        | "patch_file"
        | "patchfile"
        | "delete_file"
        | "deletefile" => {
            let path = args
                .get("TargetFile")
                .or_else(|| args.get("target_file"))
                .or_else(|| args.get("AbsolutePath"))
                .or_else(|| args.get("absolute_path"))
                .or_else(|| args.get("path"))
                .or_else(|| args.get("file"))
                .or_else(|| args.get("filePath"))
                .or_else(|| args.get("filepath"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            contract_home_path(path, home_path)
        }
        "move_file" | "movefile" | "copy_file" | "copyfile" => {
            let src = args
                .get("src")
                .or_else(|| args.get("source"))
                .or_else(|| args.get("from"))
                .and_then(|v| v.as_str())
                .unwrap_or("?");
            let dest = args
                .get("dest")
                .or_else(|| args.get("destination"))
                .or_else(|| args.get("to"))
                .and_then(|v| v.as_str())
                .unwrap_or("?");
            format!("{} -> {}", src, dest)
        }
        "list_directory" | "list_dir" | "glob" => {
            let path = args
                .get("DirectoryPath")
                .or_else(|| args.get("SearchPath"))
                .or_else(|| args.get("path"))
                .or_else(|| args.get("pattern"))
                .and_then(|v| v.as_str())
                .unwrap_or(".");
            contract_home_path(path, home_path)
        }
        "grep" | "grep_search" => {
            let query = args
                .get("Query")
                .or_else(|| args.get("query"))
                .or_else(|| args.get("pattern"))
                .and_then(|v| v.as_str())
                .unwrap_or("?");
            format!("Grep {query}")
        }
        "run_command" => args
            .get("CommandLine")
            .or_else(|| args.get("command"))
            .and_then(|v| v.as_str())
            .unwrap_or("?")
            .to_string(),
        "read_url" => args
            .get("url")
            .and_then(|v| v.as_str())
            .unwrap_or("?")
            .to_string(),
        "search_web" | "codebase_search" | "find_symbol" | "codebase_symbol" | "recall_memory" => {
            args.get("query")
                .or_else(|| args.get("Query"))
                .and_then(|v| v.as_str())
                .unwrap_or("?")
                .to_string()
        }
        "remember" | "forget_memory" => args
            .get("key")
            .and_then(|v| v.as_str())
            .map(|v| rustcode_core::activity::sanitize_tool_parameter(v, 100))
            .unwrap_or_else(|| "?".to_owned()),
        "use_skill" => args
            .get("name")
            .or_else(|| args.get("skill"))
            .or_else(|| args.get("skill_name"))
            .and_then(|v| v.as_str())
            .map(|v| rustcode_core::activity::sanitize_tool_parameter(v, 100))
            .unwrap_or_default(),
        "spawn_agent" => spawn_agent_target(args, None),
        "send_agent" => "agent message".to_owned(),
        "wait_agent" | "cancel_agent" => args
            .get("id")
            .map(|value| {
                value
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| value.to_string())
            })
            .unwrap_or_default(),
        "set_goal" => "goal".to_owned(),
        "ask_question" | "askquestion" => ask_question_text(args),
        "manage_task" => {
            let action = args
                .get("Action")
                .or_else(|| args.get("action"))
                .and_then(|v| v.as_str())
                .unwrap_or("status");
            let task_id = args
                .get("TaskId")
                .or_else(|| args.get("task_id"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let clean_id = task_id.rsplit_once('/').map(|(_, r)| r).unwrap_or(task_id);
            if !clean_id.is_empty() {
                format!("{action} {clean_id}")
            } else {
                action.to_string()
            }
        }
        "background_task" => {
            let task_id = args
                .get("TaskId")
                .or_else(|| args.get("task_id"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let clean_id = task_id.rsplit_once('/').map(|(_, r)| r).unwrap_or(task_id);
            clean_id.to_string()
        }
        _ => format_generic_tool_args(args),
    };

    (action_label, target_arg)
}

/// What a `spawn_agent` row says: the child's name once it exists, its role
/// when one was asked for, what it was asked to do, its model, and the state
/// the spawn left it in. `result` is the tool's JSON receipt; without one
/// (the call is still running, or failed) the row is built from the call.
pub(in crate::ui) fn spawn_agent_target(args: &serde_json::Value, result: Option<&str>) -> String {
    spawn_agent_row_target(args, result, None)
}

/// A `spawn_agent` JSON receipt, read up to its end: the harness may append
/// notes after it.
fn spawn_receipt(result: &str) -> Option<serde_json::Value> {
    serde_json::Deserializer::from_str(result.trim())
        .into_iter::<serde_json::Value>()
        .next()?
        .ok()
        .filter(|receipt| receipt.get("agent_id").is_some())
}

/// The child id a `spawn_agent` result names: its JSON receipt, or the
/// `subagent N started` line older sessions recorded.
pub(in crate::ui) fn spawn_receipt_agent_id(result: &str) -> Option<u32> {
    if let Some(receipt) = spawn_receipt(result) {
        return receipt
            .get("agent_id")?
            .as_u64()
            .and_then(|id| u32::try_from(id).ok());
    }
    let rest = result.trim_start().strip_prefix("subagent ")?;
    let (id, rest) = rest.split_once(' ')?;
    rest.starts_with("started").then(|| id.parse().ok())?
}

/// How a spawned child stands now, as its transcript row says it: a mark,
/// its state, and once it ended how long it ran (#2327). A running child
/// shows no clock, so its row changes only when its state does.
pub(in crate::ui) fn subagent_live_status(
    agent: &crate::ui::render_snapshot::SubAgentSnapshot,
) -> String {
    use rustcode::controller::SubAgentStatus;
    let took = || rustcode_core::status::format_elapsed_compact(agent.elapsed_ms / 1000);
    match agent.status {
        SubAgentStatus::Queued => "◌ queued".to_owned(),
        SubAgentStatus::Running => "● running".to_owned(),
        SubAgentStatus::Completed => format!("✓ done {}", took()),
        SubAgentStatus::Failed => format!("✗ failed {}", took()),
        SubAgentStatus::Cancelled => format!("■ cancelled {}", took()),
        SubAgentStatus::Interrupted => "■ interrupted".to_owned(),
    }
}

/// [`spawn_agent_target`] with the child as it stands now: its name and live
/// state replace what the receipt recorded at spawn.
pub(in crate::ui) fn spawn_agent_row_target(
    args: &serde_json::Value,
    result: Option<&str>,
    live: Option<&crate::ui::render_snapshot::SubAgentSnapshot>,
) -> String {
    let receipt = result.and_then(spawn_receipt);
    let text = |value: Option<&serde_json::Value>| {
        value
            .and_then(|value| value.as_str())
            .map(|value| rustcode_core::activity::sanitize_tool_parameter(value, 40))
            .filter(|value| !value.is_empty())
    };
    let field = |key: &str| {
        text(receipt.as_ref().and_then(|receipt| receipt.get(key))).or_else(|| text(args.get(key)))
    };
    let task = args
        .get("task")
        .and_then(|value| value.as_str())
        .and_then(|task| task.lines().find(|line| !line.trim().is_empty()))
        .map(|line| rustcode_core::activity::sanitize_tool_parameter(line.trim(), 48))
        .filter(|task| !task.is_empty());
    let name = live
        .map(|agent| rustcode_core::activity::sanitize_tool_parameter(&agent.name, 40))
        .or_else(|| field("nickname"));
    let status = match live {
        Some(agent) => Some(subagent_live_status(agent)),
        None => receipt
            .as_ref()
            .and_then(|receipt| text(receipt.get("status"))),
    };
    // A live state leads, after the name, so a narrow row keeps it.
    let (early, late) = if live.is_some() {
        (status, None)
    } else {
        (None, status)
    };
    let parts = [
        name,
        early,
        field("agent_type").filter(|role| role != "default"),
        task,
        field("model").or_else(|| live.and_then(|agent| agent.model.clone())),
        late,
    ];
    let target = parts.into_iter().flatten().collect::<Vec<_>>().join(" · ");
    if target.is_empty() {
        "agent task".to_owned()
    } else {
        target
    }
}

pub(in crate::ui) fn format_generic_tool_args(args: &serde_json::Value) -> String {
    let Some(obj) = args.as_object() else {
        return String::new();
    };
    if obj.is_empty() {
        return String::new();
    }

    let mut parts = Vec::new();
    for (k, v) in obj {
        let key_lower = k.to_ascii_lowercase();
        if k == "CodeContent"
            || k == "ReplacementContent"
            || k == "content"
            || k == "system_prompt"
            || k == "Code"
            || k == "toolSummary"
            || k == "toolAction"
            || key_lower.contains("prompt")
            || key_lower.contains("password")
            || key_lower.contains("secret")
            || key_lower.contains("token")
            || key_lower.contains("credential")
            || key_lower.contains("authorization")
        {
            continue;
        }
        let val_str = match v {
            serde_json::Value::String(s) => {
                let first_line = rustcode_core::activity::sanitize_tool_parameter(
                    s.lines().next().unwrap_or("").trim(),
                    30,
                );
                if first_line.chars().count() > 30 {
                    format!("\"{}...\"", first_line.chars().take(27).collect::<String>())
                } else {
                    format!("\"{}\"", first_line)
                }
            }
            serde_json::Value::Number(n) => n.to_string(),
            serde_json::Value::Bool(b) => b.to_string(),
            serde_json::Value::Array(a) => format!("[{} items]", a.len()),
            serde_json::Value::Object(_) => "{...}".to_string(),
            serde_json::Value::Null => "null".to_string(),
        };
        parts.push(format!("{k}={val_str}"));
    }

    if parts.is_empty() {
        if let Some(target) = obj
            .get("TargetFile")
            .or_else(|| obj.get("path"))
            .and_then(|v| v.as_str())
        {
            return target.to_string();
        }
    }

    parts.join(", ")
}

pub(in crate::ui) fn resolve_tool_result_name(
    preceding_call_name: Option<&str>,
    persisted_name: Option<&str>,
    content: &str,
) -> Option<String> {
    preceding_call_name
        .or(persisted_name)
        .or_else(|| content.split_once(": ").map(|(name, _)| name))
        .filter(|name| !name.is_empty())
        .map(str::to_string)
}

/// Deep-copy a borrowed `Line` into an owned `'static` one so it can outlive the
/// `state.history` borrow it was built from and sit in the frame cache.
pub(in crate::ui) fn own_line(line: &Line) -> Line<'static> {
    let spans: Vec<Span<'static>> = line
        .spans
        .iter()
        .map(|s| Span::styled(s.content.clone().into_owned(), s.style))
        .collect();
    let mut owned = Line::from(spans);
    owned.style = line.style;
    owned.alignment = line.alignment;
    owned
}
