use super::*;
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

/// snake_case / kebab-case → PascalCase, e.g. `use_skill` → `UseSkill`. Used so
/// custom and MCP tools render like the built-ins (no underscores, capitalized)
/// instead of leaking their raw internal names.
pub(super) fn to_pascal_case(name: &str) -> String {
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

pub(super) fn contract_home_path(path: &str, home_path: Option<&str>) -> String {
    if path.is_empty() {
        return String::new();
    }
    if let Some(home) = home_path.filter(|home| !home.is_empty()) {
        if path.starts_with(&home) {
            return format!("~{}", &path[home.len()..]);
        }
    }
    path.to_string()
}

pub(super) fn format_pi_tool_action(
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
            terminal_agent::controller::shell_label().to_string()
        }
        "search_web" | "searchweb" | "codebase_search" | "codebasesearch" => "Search".to_string(),
        "get_project_map" | "getprojectmap" => "ProjectMap".to_string(),
        "manage_task" | "managetask" => "ManageTask".to_string(),
        "background_task" | "backgroundtask" => "Task".to_string(),
        "ask_question" | "askquestion" => "Asked".to_string(),
        "remember" => "Remember".to_string(),
        "recall_memory" | "recallmemory" => "Recall".to_string(),
        "forget_memory" | "forgetmemory" => "Forget".to_string(),
        _ => terminal_agent::controller::mcp_tool_display_name(name)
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
pub(super) fn spawn_agent_target(args: &serde_json::Value, result: Option<&str>) -> String {
    let receipt = result
        .and_then(|result| serde_json::from_str::<serde_json::Value>(result.trim()).ok())
        .filter(|receipt| receipt.get("agent_id").is_some());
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
    let parts = [
        field("nickname"),
        field("agent_type").filter(|role| role != "default"),
        task,
        field("model"),
        receipt
            .as_ref()
            .and_then(|receipt| text(receipt.get("status"))),
    ];
    let target = parts.into_iter().flatten().collect::<Vec<_>>().join(" · ");
    if target.is_empty() {
        "agent task".to_owned()
    } else {
        target
    }
}

pub(super) fn format_generic_tool_args(args: &serde_json::Value) -> String {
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

pub(super) fn resolve_tool_result_name(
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

/// Memoized conversation render. Building every message's spans and wrapping
/// them several times per frame is O(history) and dominates scroll latency on
/// long sessions. The rendered lines only change when the history, viewport
/// width, expanded-thoughts, modal state, or copy-badge state changes — so we
/// cache them and reuse across the many frames where nothing but the scroll
/// offset moved.
#[allow(dead_code)]
pub(super) struct ChatCache {
    key: ChatKey,
    lines: Vec<Line<'static>>,
    copy_wrapped_rows: Vec<(u16, String)>,
    msg_wrapped_rows: Vec<u16>,
    total_wrapped_lines: u16,
}

#[allow(dead_code)]
#[derive(PartialEq, Clone)]
pub(super) struct ChatKey {
    hist_len: usize,
    total_len: usize,
    last_len: usize,
    history_display_start: usize,
    width: u16,
    show_picker: bool,
    copied_recently: Option<(String, bool)>,
    theme: String,
}

thread_local! {
    static CHAT_CACHE: std::cell::RefCell<Option<ChatCache>> =
        const { std::cell::RefCell::new(None) };
}

/// Deep-copy a borrowed `Line` into an owned `'static` one so it can outlive the
/// `state.history` borrow it was built from and sit in the frame cache.
pub(super) fn own_line(line: &Line) -> Line<'static> {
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

/// Maximum number of rendered tool results kept in [`TOOL_RESULT_CACHE`].
pub(super) const TOOL_RESULT_CACHE_CAP: usize = 256;

thread_local! {
    /// Rendered tool results keyed by content hash. Bounded with LRU eviction
    /// so overflowing the cap drops one cold entry instead of flushing every
    /// still-visible result and forcing a full re-highlight on the next frame.
    pub(super) static TOOL_RESULT_CACHE: RefCell<lru::LruCache<u64, Vec<Line<'static>>>> =
        RefCell::new(lru::LruCache::new(TOOL_RESULT_CACHE_CAP));
}

pub(super) fn tool_result_cache_key(
    tool_name: &str,
    result: &str,
    width: usize,
    verbosity: &terminal_agent::controller::Verbosity,
    show_picker: bool,
) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    tool_name.hash(&mut hasher);
    result.hash(&mut hasher);
    width.hash(&mut hasher);
    verbosity.hash(&mut hasher);
    show_picker.hash(&mut hasher);
    theme::active_palette().name.hash(&mut hasher);
    hasher.finish()
}

pub(super) fn cached_tool_result(
    tool_name: &str,
    result: &str,
    width: usize,
    verbosity: &terminal_agent::controller::Verbosity,
    show_picker: bool,
) -> Vec<Line<'static>> {
    let key = tool_result_cache_key(tool_name, result, width, verbosity, show_picker);

    TOOL_RESULT_CACHE.with(|cache| {
        cached_tool_result_in(cache, key, || {
            render_tool_result(tool_name, result, width, verbosity, show_picker)
                .iter()
                .map(own_line)
                .collect()
        })
    })
}

fn cached_file_edit_diff(
    diff: &str,
    path: &str,
    width: usize,
    show_picker: bool,
) -> Vec<Line<'static>> {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    (
        "inline-file-diff",
        diff,
        path,
        width,
        show_picker,
        theme::active_palette().name,
    )
        .hash(&mut hasher);
    let key = hasher.finish();
    TOOL_RESULT_CACHE.with(|cache| {
        cached_tool_result_in(cache, key, || {
            render_file_edit_diff_for_path(diff, path, width, show_picker)
        })
    })
}

pub(super) fn cached_tool_result_in(
    cache: &RefCell<lru::LruCache<u64, Vec<Line<'static>>>>,
    key: u64,
    render: impl FnOnce() -> Vec<Line<'static>>,
) -> Vec<Line<'static>> {
    if let Some(lines) = cache.borrow_mut().get(&key) {
        return lines.clone();
    }
    let lines = render();
    cache.borrow_mut().insert(key, lines.clone());
    lines
}

pub(super) fn tool_result_is_hidden(tool_name: &str) -> bool {
    matches!(tool_name, "set_goal" | "todo_write" | "complete_task")
}

/// Extract the human question from an `ask_question` call's arguments, across
/// both the flat (`question`) and nested (`questions[0].question`) shapes the
/// harness accepts.
pub(super) fn ask_question_text(args: &serde_json::Value) -> String {
    let nested = args
        .get("questions")
        .and_then(|value| value.as_array())
        .and_then(|items| items.first());
    let text = nested
        .and_then(|item| {
            item.get("question")
                .or_else(|| item.get("prompt"))
                .or_else(|| item.get("message"))
        })
        .and_then(|value| value.as_str())
        .or_else(|| {
            args.get("question")
                .or_else(|| args.get("prompt"))
                .or_else(|| args.get("message"))
                .and_then(|value| value.as_str())
        })
        .unwrap_or("");
    let clean = rustcode_core::activity::sanitize_tool_parameter(text, 110);
    if clean.is_empty() {
        "a question".to_owned()
    } else {
        clean
    }
}

/// Extract the user's answer from a committed `ask_question` tool message.
/// The executor records a single answer as `User selected: <answer>` and a
/// chain as `User answers:` plus one `[header] question → answer` line each;
/// a cancellation arrives as a plain notice. Surface a compact summary so the
/// transcript child line reads as a prompt/response pair.
pub(super) fn ask_question_answer(history: &[ChatMessage], message_index: usize) -> String {
    let raw = history
        .get(message_index)
        .map(|message| message.content.as_str())
        .unwrap_or("");
    let result = raw.split_once(": ").map(|(_, rest)| rest).unwrap_or(raw);
    let summary = if let Some(body) = result.strip_prefix("User answers:") {
        body.lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join("; ")
    } else {
        result
            .strip_prefix("User selected: ")
            .unwrap_or(result)
            .to_owned()
    };
    let summary = summary.trim();
    let summary = if summary == "User cancelled prompt." {
        "cancelled"
    } else {
        summary
    };
    let clean = rustcode_core::activity::sanitize_tool_parameter(summary, 90);
    if clean.is_empty() {
        "no answer".to_owned()
    } else {
        clean
    }
}

pub(super) fn tool_result_action(
    state: &RenderSnapshot,
    message_index: usize,
    tool_name: &str,
) -> (String, String) {
    if tool_name == "ask_question" {
        let args = tool_call_arguments(state, message_index, tool_name);
        let answer =
            replace_emoji_shortcodes(&ask_question_answer(state.active_history(), message_index));
        let chain_len = args
            .get("questions")
            .and_then(|value| value.as_array())
            .map(|items| items.len())
            .unwrap_or(0);
        if chain_len > 1 {
            return (
                "Asked".to_owned(),
                format!("{chain_len} questions → {answer}"),
            );
        }
        let question = replace_emoji_shortcodes(&ask_question_text(&args));
        return ("Asked".to_owned(), format!("{question} → {answer}"));
    }
    let args = tool_call_arguments(state, message_index, tool_name);
    let (action, target) = format_pi_tool_action(tool_name, &args, state.home_path());
    if tool_name == "spawn_agent" {
        let result = state
            .active_history()
            .get(message_index)
            .and_then(|message| message.content.split_once(": "))
            .map(|(_, result)| result);
        return (action, spawn_agent_target(&args, result));
    }
    (action, target)
}

pub(super) fn tool_result_status(
    message: &ChatMessage,
    tool_name: &str,
    result: &str,
) -> (bool, String) {
    if let Some(record) = &message.tool_result {
        if record.pending {
            return (true, "background".to_owned());
        }
        if record
            .error_kind
            .as_deref()
            .is_some_and(|kind| kind == "Cancelled")
        {
            return (false, "cancelled".to_owned());
        }
        return match record.exit_code {
            Some(code) => (record.success, format!("exit {code}")),
            None if record.success => (true, "completed".to_owned()),
            None => (false, "failed".to_owned()),
        };
    }

    if tool_name == "run_command" {
        if let Some(code) = result.lines().find_map(|line| {
            line.strip_prefix("exit code: ")
                .and_then(|code| code.trim().parse::<i32>().ok())
        }) {
            return (code == 0, format!("exit {code}"));
        }
    }

    let failed = result
        .lines()
        .find(|line| !line.trim().is_empty())
        .is_some_and(|line| {
            let line = line.trim_start().to_ascii_lowercase();
            line.starts_with("error") || line.starts_with('✗')
        });
    if failed {
        (false, "failed".to_owned())
    } else {
        (true, "completed".to_owned())
    }
}

/// Hang a body row under the group's side spine, stripping the payload's own
/// baked gutter (`  │ ` stdout, `  ! ` stderr) so wrapped rows keep one
/// continuous line instead of a dangling stub (#1725). Returns the prefixed
/// spans plus the matching wrap continuation.
fn spine_body_spans(line: Line<'static>, show_picker: bool) -> (Vec<Span<'static>>, Span<'static>) {
    let mut spans_iter = line.spans.into_iter();
    let mut first = spans_iter.next().expect("non-empty line");
    let stderr = if let Some(rest) = first.content.strip_prefix("  ! ") {
        first.content = rest.to_owned().into();
        true
    } else {
        if let Some(rest) = first.content.strip_prefix("  │ ") {
            first.content = rest.to_owned().into();
        } else if first.content == "  │" {
            first.content = "".into();
        }
        false
    };
    let mut spans = Vec::with_capacity(spans_iter.len() + 2);
    spans.push(tool_body_spine(show_picker));
    if stderr {
        spans.push(Span::styled(
            "! ",
            get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::empty(), show_picker),
        ));
    }
    spans.push(first);
    spans.extend(spans_iter);
    let continuation = if stderr {
        Span::styled(
            "  │   ",
            get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::DIM, show_picker),
        )
    } else {
        tool_body_spine(show_picker)
    };
    (spans, continuation)
}

pub(super) fn indent_tool_result_body(
    lines: Vec<Line<'static>>,
    tool_name: &str,
    verbosity: &terminal_agent::controller::Verbosity,
    width: u16,
    expanded: bool,
) -> Vec<Line<'static>> {
    if matches!(verbosity, terminal_agent::controller::Verbosity::High) && !expanded {
        return Vec::new();
    }

    let filtered = lines
        .into_iter()
        .filter(|line| {
            tool_name != "run_command"
                || !line
                    .spans
                    .iter()
                    .any(|span| span.content.trim_start().starts_with('✗'))
        })
        .collect::<Vec<_>>();
    let visible = filtered;
    let max_w = (width as usize).max(10);
    let mut indented = Vec::new();
    for line in visible {
        if line.spans.is_empty() {
            indented.push(Line::from(tool_body_spine(false)));
            continue;
        }
        let (spans, continuation) = spine_body_spans(line, false);
        push_wrapped_with_continuation(&mut indented, spans, max_w, Some(continuation));
    }
    if expanded {
        indented
    } else {
        cap_collapsed_tool_body(indented, false)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ToolTranscriptKind {
    Explored,
    Command,
    Edit,
    Tool,
}

pub(crate) fn tool_transcript_kind(tool_name: &str) -> ToolTranscriptKind {
    if rustcode_core::activity::is_exploration_tool(tool_name) {
        ToolTranscriptKind::Explored
    } else if tool_name == "run_command" || tool_name.eq_ignore_ascii_case("bash") {
        ToolTranscriptKind::Command
    } else if rustcode_core::activity::is_editing_tool(tool_name) {
        ToolTranscriptKind::Edit
    } else {
        ToolTranscriptKind::Tool
    }
}

pub(crate) fn tool_result_group_kind(
    state: &RenderSnapshot,
    message_indices: &[usize],
    width: u16,
) -> Option<ToolTranscriptKind> {
    let mut kinds = message_indices
        .iter()
        .filter_map(|&index| tool_transcript_entry(state, index, width, false))
        .map(|entry| entry.kind);
    let first = kinds.next()?;
    Some(if kinds.all(|kind| kind == first) {
        first
    } else {
        ToolTranscriptKind::Tool
    })
}

pub(super) fn format_exploration_action(
    name: &str,
    args: &serde_json::Value,
    home_path: Option<&str>,
) -> (String, String) {
    match name {
        "view_file" => {
            let path = args
                .get("TargetFile")
                .or_else(|| args.get("AbsolutePath"))
                .or_else(|| args.get("path"))
                .and_then(|value| value.as_str())
                .unwrap_or("?");
            ("Read".to_string(), contract_home_path(path, home_path))
        }
        "list_directory" | "list_dir" | "glob" => {
            let path = args
                .get("DirectoryPath")
                .or_else(|| args.get("SearchPath"))
                .or_else(|| args.get("path"))
                .or_else(|| args.get("pattern"))
                .and_then(|value| value.as_str())
                .unwrap_or(".");
            ("List".to_string(), contract_home_path(path, home_path))
        }
        "grep" | "grep_search" => {
            let query = args
                .get("Query")
                .or_else(|| args.get("query"))
                .or_else(|| args.get("pattern"))
                .and_then(|value| value.as_str())
                .unwrap_or("?");
            let path = args
                .get("SearchPath")
                .or_else(|| args.get("path"))
                .and_then(|value| value.as_str())
                .filter(|path| !path.is_empty() && *path != ".");
            let target = path
                .map(|path| format!("{query} in {}", contract_home_path(path, home_path)))
                .unwrap_or_else(|| query.to_string());
            ("Search".to_string(), target)
        }
        "find_symbol" | "codebase_search" | "codebase_symbol" => {
            let query = args
                .get("query")
                .or_else(|| args.get("Query"))
                .and_then(|value| value.as_str())
                .unwrap_or("?");
            ("Search".to_string(), query.to_string())
        }
        "get_project_map" => ("Read".to_string(), "project map".to_string()),
        _ => format_pi_tool_action(name, args, home_path),
    }
}

pub(super) struct ToolTranscriptEntry {
    pub(super) message_index: usize,
    pub(super) tool_name: String,
    pub(super) action: String,
    pub(super) target: String,
    pub(super) success: bool,
    pub(super) status: String,
    pub(super) body: Vec<Line<'static>>,
    pub(super) kind: ToolTranscriptKind,
    pub(super) diff_counts: Option<(usize, usize)>,
    /// Task completions folded into this row by [`fold_task_completions`],
    /// and how many of those did not succeed.
    pub(super) earlier: usize,
    pub(super) earlier_failed: usize,
    /// The target stands in for a command history no longer holds, so it is
    /// drawn as a note instead of as the command.
    pub(super) target_is_note: bool,
}

/// What a command or task row says when its command cannot be recovered.
const UNKNOWN_COMMAND_NOTE: &str = "(command not recorded)";

fn target_is_missing(target: &str) -> bool {
    target.is_empty() || target == "?"
}

/// The command a background launch receipt quotes
/// (`… Command: <cmd>. Completion notification: …`).
fn launched_command(result: &str) -> Option<&str> {
    let rest = result.split_once(" Command: ")?.1;
    let command = rest
        .rsplit_once(". Completion notification: ")
        .map_or(rest, |(command, _)| command);
    (!command.trim().is_empty()).then_some(command)
}

/// Whether a command result is the receipt for a task that was started, not
/// the output of a command that ran.
fn is_launch_receipt(result: &str) -> bool {
    (result.starts_with("Task started in background.")
        || result.starts_with("Detached task started."))
        && launched_task_id(result).is_some()
}

/// The task id a completion names (`Task <id> completed.`).
fn completed_task_id(result: &str) -> Option<&str> {
    let id = result.strip_prefix("Task ")?.split_once(" completed.")?.0;
    (!id.is_empty() && !id.contains(char::is_whitespace)).then_some(id)
}

/// Tool name of the result a finished background task adds to history.
const TASK_COMPLETION_TOOL: &str = "background_task";

/// The task id a background launch receipt names (`… Task ID: <id>. Status: …`).
fn launched_task_id(result: &str) -> Option<&str> {
    let rest = result.split_once("Task ID: ")?.1;
    let id = rest
        .split(char::is_whitespace)
        .next()?
        .trim_end_matches('.');
    (!id.is_empty()).then_some(id)
}

fn message_tool_name(message: &ChatMessage) -> Option<String> {
    resolve_tool_result_name(
        None,
        message
            .tool_result
            .as_ref()
            .map(|result| result.tool_name.as_str()),
        &message.content,
    )
}

fn message_tool_payload(message: &ChatMessage) -> &str {
    message
        .content
        .split_once(": ")
        .map(|(_, result)| result)
        .unwrap_or(&message.content)
}

/// Outcome named by a `manage_task` `wait` result for `task_id`. A result the
/// model read through `wait` never becomes a `background_task` message.
fn waited_task_outcome(result: &str, task_id: &str) -> Option<(bool, String)> {
    let rest = result.strip_prefix(&format!("Task '{task_id}' "))?;
    if rest.starts_with("exited successfully") {
        Some((true, "completed".to_owned()))
    } else if rest.starts_with("cancelled") {
        Some((false, "cancelled".to_owned()))
    } else if let Some(code) = rest.strip_prefix("failed (exit code ") {
        let code = code.split(')').next().unwrap_or_default();
        Some(match code.parse::<i32>() {
            Ok(code) => (false, format!("exit {code}")),
            Err(_) => (false, "failed".to_owned()),
        })
    } else if rest.starts_with("terminated by")
        || rest.starts_with("spawn failed")
        || rest.starts_with("failed")
    {
        Some((false, "failed".to_owned()))
    } else {
        None
    }
}

/// How the task started by the launch receipt at `message_index` ended, read
/// from the later result for the same task id. `None` while history holds no
/// such result, which is what a still-running task looks like.
///
/// Deriving this per render keeps history append-only: the receipt the model
/// saw is never rewritten.
fn background_launch_outcome(
    history: &[ChatMessage],
    message_index: usize,
    launch_result: &str,
) -> Option<(bool, String)> {
    let task_id = launched_task_id(launch_result)?;
    let completed = format!("Task {task_id} completed.");
    history[message_index + 1..]
        .iter()
        .filter(|message| message.role == "tool")
        .find_map(|message| {
            let payload = message_tool_payload(message);
            match message_tool_name(message)?.as_str() {
                TASK_COMPLETION_TOOL if payload.starts_with(&completed) => {
                    Some(tool_result_status(message, TASK_COMPLETION_TOOL, payload))
                }
                "manage_task" => waited_task_outcome(payload, task_id),
                _ => None,
            }
        })
}

/// Command and output of a task completion (`Task <id> completed. Command:
/// <cmd>. Output:\n<output>`).
fn task_completion_parts(result: &str) -> (Option<&str>, &str) {
    let Some((head, output)) = result.split_once(" Output:\n") else {
        return (None, result);
    };
    let command = head
        .split_once(" Command: ")
        .map(|(_, command)| command.strip_suffix('.').unwrap_or(command));
    (command, output)
}

/// Draw each run of consecutive task completions as its latest one.
///
/// Tasks that finish during a turn join history together at its end, so ten
/// tasks used to add ten rows. The kept entry counts what it stands for; the
/// expand key and a click act on it alone, so they open the latest output.
pub(super) fn fold_task_completions(entries: Vec<ToolTranscriptEntry>) -> Vec<ToolTranscriptEntry> {
    let mut folded: Vec<ToolTranscriptEntry> = Vec::with_capacity(entries.len());
    for mut entry in entries {
        if entry.tool_name == TASK_COMPLETION_TOOL
            && let Some(previous) = folded
                .last()
                .filter(|previous| previous.tool_name == TASK_COMPLETION_TOOL)
        {
            entry.earlier = previous.earlier + 1;
            entry.earlier_failed = previous.earlier_failed + usize::from(!previous.success);
            folded.pop();
        }
        folded.push(entry);
    }
    folded
}

/// ` · +2 earlier` behind a folded task completion row.
fn earlier_completions_suffix(entry: &ToolTranscriptEntry) -> Option<String> {
    (entry.earlier > 0).then(|| {
        if entry.earlier_failed > 0 {
            format!(
                " · +{} earlier ({} failed)",
                entry.earlier, entry.earlier_failed
            )
        } else {
            format!(" · +{} earlier", entry.earlier)
        }
    })
}

pub(super) fn tool_call_arguments(
    state: &RenderSnapshot,
    message_index: usize,
    tool_name: &str,
) -> serde_json::Value {
    let history = state.active_history();
    let message = &history[message_index];
    if let Some(call_id) = message.tool_call_id.as_deref() {
        return history[..message_index]
            .iter()
            .rev()
            .filter(|message| message.role == "assistant")
            .flat_map(|message| message.tool_calls.iter().rev())
            .find(|call| call.id == call_id)
            .and_then(|call| serde_json::from_str(&call.arguments).ok())
            .unwrap_or(serde_json::Value::Null);
    }

    let candidates = state.tool_call_candidate_indices();
    let before_result = candidates.partition_point(|index| *index < message_index);

    if let Some(hash) = message
        .tool_result
        .as_ref()
        .map(|record| record.arguments_hash.as_str())
        .filter(|hash| !hash.is_empty())
    {
        let turn_start = history[..message_index]
            .iter()
            .rposition(|message| message.role == "user")
            .unwrap_or(0);
        for &assistant_index in candidates[..before_result]
            .iter()
            .rev()
            .take_while(|index| **index >= turn_start)
        {
            let calls = rustcode_tool_protocol::resolve_tool_calls(
                &history[assistant_index],
                state.active_tool_protocol(),
            );
            if let Some(call) = calls.into_iter().find(|call| {
                call.name == tool_name
                    && terminal_agent::controller::tool_arguments_hash(&call.arguments) == hash
            }) {
                return call.arguments;
            }
        }
    }

    for &assistant_index in candidates[..before_result].iter().rev() {
        let assistant = &history[assistant_index];
        let calls =
            rustcode_tool_protocol::resolve_tool_calls(assistant, state.active_tool_protocol());
        if !calls.iter().any(|call| call.name == tool_name) {
            continue;
        }
        let prior_same_name_results = history[assistant_index + 1..message_index]
            .iter()
            .filter(|message| {
                message.role == "tool"
                    && resolve_tool_result_name(
                        None,
                        message
                            .tool_result
                            .as_ref()
                            .map(|result| result.tool_name.as_str()),
                        &message.content,
                    )
                    .as_deref()
                        == Some(tool_name)
            })
            .count();
        if let Some(call) = calls
            .into_iter()
            .filter(|call| call.name == tool_name)
            .nth(prior_same_name_results)
        {
            return call.arguments;
        }
    }

    serde_json::Value::Null
}

pub(super) fn tool_transcript_entry(
    state: &RenderSnapshot,
    message_index: usize,
    width: u16,
    show_picker: bool,
) -> Option<ToolTranscriptEntry> {
    let message = state.active_history().get(message_index)?;
    if message.role != "tool" {
        return None;
    }
    if message
        .tool_result
        .as_ref()
        .and_then(|record| record.error_kind.as_deref())
        .is_some_and(|kind| kind == "Deferred")
        || message
            .content
            .contains("error: intentionally deferred by the scheduler")
    {
        return None;
    }
    let tool_name = resolve_tool_result_name(
        None,
        message
            .tool_result
            .as_ref()
            .map(|result| result.tool_name.as_str()),
        &message.content,
    )
    .unwrap_or_else(|| "Tool".to_owned());
    if tool_result_is_hidden(&tool_name) {
        return None;
    }

    let result = message
        .content
        .split_once(": ")
        .map(|(_, result)| result)
        .unwrap_or(&message.content);
    let kind = tool_transcript_kind(&tool_name);
    let is_task_completion = tool_name == TASK_COMPLETION_TOOL;
    let (task_command, task_output) = if is_task_completion {
        task_completion_parts(result)
    } else {
        (None, result)
    };
    let (action, mut target) = if kind == ToolTranscriptKind::Explored {
        let args = tool_call_arguments(state, message_index, &tool_name);
        format_exploration_action(&tool_name, &args, state.home_path())
    } else {
        tool_result_action(state, message_index, &tool_name)
    };
    let recorded_command = message
        .tool_result
        .as_ref()
        .and_then(|record| record.command.as_deref())
        .filter(|command| !command.trim().is_empty());
    let mut target_is_note = false;
    if is_task_completion && target_is_missing(&target) {
        target = recorded_command
            .or(task_command.filter(|command| !command.trim().is_empty()))
            .or_else(|| completed_task_id(result))
            .map(str::to_owned)
            .unwrap_or_else(|| {
                target_is_note = true;
                UNKNOWN_COMMAND_NOTE.to_owned()
            });
    } else if kind == ToolTranscriptKind::Command && target_is_missing(&target) {
        match recorded_command.or_else(|| launched_command(result)) {
            Some(command) => target = command.to_owned(),
            None => {
                target_is_note = true;
                target = launched_task_id(result)
                    .map(|id| format!("(task {id})"))
                    .unwrap_or_else(|| UNKNOWN_COMMAND_NOTE.to_owned());
            }
        }
    }
    let (mut success, mut status) = tool_result_status(message, &tool_name, result);
    if status == "background"
        && let Some(outcome) =
            background_launch_outcome(state.active_history(), message_index, result)
    {
        (success, status) = outcome;
    }
    let edit_diff = if kind == ToolTranscriptKind::Edit && success && !edit_result_is_noop(result) {
        message
            .diff
            .as_deref()
            .filter(|diff| !diff.is_empty() && !diff.contains('\0'))
            .or_else(|| embedded_edit_diff(result))
    } else {
        None
    };
    let diff_counts = edit_diff.and_then(edit_diff_counts);
    let mut body = if let Some(diff) = edit_diff {
        cached_file_edit_diff(
            diff,
            &target,
            usize::from(width).saturating_sub(tool_body_spine(show_picker).width()),
            show_picker,
        )
    } else if is_launch_receipt(result) {
        Vec::new()
    } else if kind == ToolTranscriptKind::Edit {
        Vec::new()
    } else {
        cached_tool_result(
            if is_task_completion {
                "run_command"
            } else {
                &tool_name
            },
            task_output,
            width as usize,
            &terminal_agent::controller::Verbosity::Low,
            show_picker,
        )
    };
    if kind == ToolTranscriptKind::Edit && success && edit_result_is_noop(result) {
        status = "no changes".to_owned();
    }
    if kind == ToolTranscriptKind::Edit
        && success
        && !edit_result_is_noop(result)
        && !edit_diff_unavailable(result)
        && edit_diff.is_none()
        && !result_has_embedded_diff(result)
    {
        let args = tool_call_arguments(state, message_index, &tool_name);
        let preview = synthesized_edit_preview(
            &tool_name,
            &args,
            result,
            success,
            usize::from(width).saturating_sub(tool_body_spine(show_picker).width()),
            show_picker,
        );
        if !preview.is_empty() {
            let status = std::mem::take(&mut body);
            body = preview;
            body.extend(status);
        }
    }

    Some(ToolTranscriptEntry {
        message_index,
        tool_name,
        action,
        target,
        success,
        status,
        body,
        kind,
        diff_counts,
        earlier: 0,
        earlier_failed: 0,
        target_is_note,
    })
}

/// The heading of a tool block. It never changes: calls in flight, finished
/// and failed all sit under the same heading, and each row carries its own
/// state (#1850).
pub(super) fn tool_group_header(title: &str, show_picker: bool) -> Line<'static> {
    Line::from(vec![
        Span::styled(
            "• ",
            get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::BOLD, show_picker),
        ),
        Span::styled(
            title.to_owned(),
            get_themed_style(COLOR_TEXT(), COLOR_BG(), Modifier::BOLD, show_picker),
        ),
    ])
}

/// The heading every tool block carries.
pub(super) const TOOL_BLOCK_HEADING: &str = "Ran";

/// Whether an assistant step between two tool rounds shows nothing: it only
/// carries the calls of the next round. Such a step sits inside the tool
/// block around it. A step that says or thinks something is a boundary: its
/// text is rendered as text and the next round opens a block of its own.
pub(crate) fn tool_step_is_silent(state: &RenderSnapshot, index: usize) -> bool {
    let Some(message) = state.active_history().get(index) else {
        return false;
    };
    message.role == "assistant"
        && !message.conversation_recap
        && (!message.tool_calls.is_empty()
            || !rustcode_tool_protocol::resolve_tool_calls(message, state.active_tool_protocol())
                .is_empty())
        && (message.content.trim().is_empty()
            || super::render_committed_history_block_snapshot(state, index, 80).is_empty())
}

/// Expand affordance appended to a collapsed body row. Reserved out of the
/// wrap width so it always lands on the entry's own first row (#1541).
/// Ctrl+O toggles every collapsible entry while Ctrl+Shift+O steps a single
/// entry, so the hint names both (#1601).
pub(super) const EXPAND_HINT: &str = " (ctrl+o all · shift+o one)";
const COMPACT_EXPAND_HINT: &str = " (ctrl+o all)";
const SHORT_EXPAND_HINT: &str = " (o)";

/// Maximum terminal rows in a collapsed tool-result preview, including the
/// omission marker (#1602).
pub(super) const COLLAPSED_TOOL_BODY_MAX_LINES: usize = 5;
const COLLAPSED_FILE_DIFF_PREVIEW_LINES: usize = 5;

/// Row window shared by committed and live tool previews. Callers supply their
/// own marker text so live output can retain its omitted-byte note.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ToolPreviewWindow {
    pub(super) head_rows: usize,
    pub(super) tail_rows: usize,
    pub(super) omitted_rows: usize,
}

pub(super) fn tool_preview_window(
    row_count: usize,
    force_marker: bool,
) -> Option<ToolPreviewWindow> {
    if row_count <= COLLAPSED_TOOL_BODY_MAX_LINES && !force_marker {
        return None;
    }
    if row_count.saturating_add(1) <= COLLAPSED_TOOL_BODY_MAX_LINES {
        return Some(ToolPreviewWindow {
            head_rows: row_count,
            tail_rows: 0,
            omitted_rows: 0,
        });
    }

    let head_rows = (COLLAPSED_TOOL_BODY_MAX_LINES - 1) / 2;
    let tail_rows = COLLAPSED_TOOL_BODY_MAX_LINES - head_rows - 1;
    Some(ToolPreviewWindow {
        head_rows,
        tail_rows,
        omitted_rows: row_count.saturating_sub(head_rows + tail_rows),
    })
}

/// Keep the beginning and end of an already wrapped tool body within the
/// collapsed visual-row budget. The marker occupies one of the five rows.
fn cap_collapsed_tool_body(mut lines: Vec<Line<'static>>, show_picker: bool) -> Vec<Line<'static>> {
    let Some(window) = tool_preview_window(lines.len(), false) else {
        return lines;
    };
    let mut preview = Vec::with_capacity(COLLAPSED_TOOL_BODY_MAX_LINES);
    let tail_start = lines.len().saturating_sub(window.tail_rows);
    let tail = lines.split_off(tail_start);
    lines.truncate(window.head_rows);
    preview.extend(lines);
    preview.push(Line::from(vec![
        tool_body_spine(show_picker),
        Span::styled(
            format!("… +{} lines", window.omitted_rows),
            get_themed_style(
                COLOR_MUTED(),
                COLOR_BG(),
                Modifier::ITALIC | Modifier::DIM,
                show_picker,
            ),
        ),
    ]));
    preview.extend(tail);
    preview
}

fn expand_hint_span(width: u16, show_picker: bool) -> Span<'static> {
    let hint = if width >= 29 {
        EXPAND_HINT
    } else if width >= 19 {
        COMPACT_EXPAND_HINT
    } else {
        SHORT_EXPAND_HINT
    };
    Span::styled(
        hint,
        get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::ITALIC, show_picker),
    )
}

/// Every sibling owns a status marker; wrapped body rows use hanging spaces.
/// The tree connector (`├`/`└`) restores the inward side lines that point at
/// each child, while the marker keeps the execution state (#1725). Both are
/// 4 columns wide combined, matching the previous flat indent.
/// Models write chat-style shortcodes into option labels, and a terminal shows
/// them as `:white_check_mark:`. The few that mark a choice become the glyph
/// they stand for; anything else is left as written.
pub(super) fn replace_emoji_shortcodes(text: &str) -> String {
    const SHORTCODES: &[(&str, &str)] = &[
        (":white_check_mark:", "✓"),
        (":heavy_check_mark:", "✓"),
        (":check:", "✓"),
        (":x:", "✗"),
        (":no_entry:", "✗"),
        (":warning:", "!"),
    ];
    if !text.contains(':') {
        return text.to_owned();
    }
    let mut text = text.to_owned();
    for (code, glyph) in SHORTCODES {
        text = text.replace(code, glyph);
    }
    text
}

/// A call that has not finished, whether it is running or waiting its turn.
pub(super) const LIVE_ROW_GLYPH: char = '○';

fn tool_status_glyph(entry: &ToolTranscriptEntry) -> char {
    match entry.status.as_str() {
        "running" => LIVE_ROW_GLYPH,
        _ if entry.success => '✓',
        _ => '✗',
    }
}

pub(super) fn tool_tree_prefix(is_last: bool, show_picker: bool) -> Span<'static> {
    Span::styled(
        {
            let _ = is_last;
            "  "
        },
        get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::empty(), show_picker),
    )
}

fn tool_title_continuation(is_last: bool, show_picker: bool) -> Span<'static> {
    Span::styled(
        {
            let _ = is_last;
            "    "
        },
        get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::empty(), show_picker),
    )
}

/// Continuous side spine for tool body rows. Bodies used to indent with plain
/// spaces (and command payloads carried their own gutter), so a wrapped body
/// showed a dangling `│` stub on its first row and nothing below it (#1725).
/// Every body row — first, wrapped continuation, omission marker — hangs under
/// the same spine instead.
pub(super) fn tool_body_spine(show_picker: bool) -> Span<'static> {
    Span::styled(
        "  │ ",
        get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::DIM, show_picker),
    )
}

fn tool_status_marker(entry: &ToolTranscriptEntry) -> String {
    format!("{} ", tool_status_glyph(entry))
}

/// Which end of a target survives when it is too long for its row.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum TargetKeep {
    /// A command or a query is recognised by how it starts.
    Head,
    /// A path is recognised by how it ends.
    Tail,
}

/// One piece of the state behind a row, and whether the row may drop it when
/// the terminal is too narrow to hold everything.
pub(super) struct RowState {
    pub(super) span: Span<'static>,
    pub(super) required: bool,
}

impl RowState {
    pub(super) fn required(span: Span<'static>) -> Self {
        Self {
            span,
            required: true,
        }
    }

    pub(super) fn optional(span: Span<'static>) -> Self {
        Self {
            span,
            required: false,
        }
    }
}

fn spans_width(spans: &[Span<'static>]) -> usize {
    spans.iter().map(|span| span.content.width()).sum()
}

/// Shorten styled spans to `max_width` columns, marking the cut with `…`.
pub(super) fn clip_spans(
    spans: Vec<Span<'static>>,
    max_width: usize,
    keep: TargetKeep,
) -> Vec<Span<'static>> {
    if spans_width(&spans) <= max_width {
        return spans;
    }
    if max_width == 0 {
        return Vec::new();
    }
    let mut remaining = max_width - 1;
    let mut kept: Vec<Span<'static>> = Vec::new();
    let mut cut_style = spans.first().map(|span| span.style).unwrap_or_default();
    match keep {
        TargetKeep::Head => {
            'spans: for span in spans {
                cut_style = span.style;
                let mut text = String::new();
                for grapheme in span.content.graphemes(true) {
                    let grapheme_width = grapheme.width();
                    if grapheme_width > remaining {
                        if !text.is_empty() {
                            kept.push(Span::styled(text, span.style));
                        }
                        break 'spans;
                    }
                    remaining -= grapheme_width;
                    text.push_str(grapheme);
                }
                if !text.is_empty() {
                    kept.push(Span::styled(text, span.style));
                }
            }
            while let Some(last) = kept.last_mut() {
                let trimmed = last.content.trim_end().to_owned();
                if trimmed.is_empty() {
                    kept.pop();
                } else {
                    last.content = trimmed.into();
                    break;
                }
            }
            kept.push(Span::styled("…", cut_style));
        }
        TargetKeep::Tail => {
            'spans: for span in spans.into_iter().rev() {
                cut_style = span.style;
                let mut graphemes: Vec<&str> = Vec::new();
                let mut complete = true;
                for grapheme in span.content.graphemes(true).rev() {
                    let grapheme_width = grapheme.width();
                    if grapheme_width > remaining {
                        complete = false;
                        break;
                    }
                    remaining -= grapheme_width;
                    graphemes.push(grapheme);
                }
                if !graphemes.is_empty() {
                    let text = graphemes.into_iter().rev().collect::<String>();
                    kept.push(Span::styled(text, span.style));
                }
                if !complete {
                    break 'spans;
                }
            }
            kept.push(Span::styled("…", cut_style));
            kept.reverse();
        }
    }
    kept
}

/// The fewest columns a shortened target may take; below this it says nothing
/// and the row drops it.
const MIN_TARGET_WIDTH: usize = 4;

/// The fewest columns a shortened label may take.
const MIN_LABEL_WIDTH: usize = 3;

/// Lay a row out on exactly one terminal line: `lead label target state`.
///
/// The state is what the reader scans the block for, so its width is taken
/// out of the row first and the target gets what is left. On a terminal too
/// narrow for that the row gives up, in order, its optional state (from the
/// end), its target, and then the end of its label. The required state is only
/// cut, at the right edge, when no stub of the label would fit beside it.
///
/// The row used to be wrapped after the target had been cut to a guessed
/// width, which sent the state, or half of it, to a line of its own (#1828).
pub(super) fn fit_tool_row(
    lead: Vec<Span<'static>>,
    label: Vec<Span<'static>>,
    target: Vec<Span<'static>>,
    keep: TargetKeep,
    mut state: Vec<RowState>,
    width: usize,
) -> Line<'static> {
    let lead_width = spans_width(&lead);
    let label_width = spans_width(&label);
    let state_width =
        |state: &[RowState]| -> usize { state.iter().map(|part| part.span.content.width()).sum() };
    while lead_width + label_width + state_width(&state) > width {
        let Some(droppable) = state.iter().rposition(|part| !part.required) else {
            break;
        };
        state.remove(droppable);
    }
    let fixed = lead_width + state_width(&state);
    let mut spans = lead;
    if fixed + MIN_LABEL_WIDTH > width {
        spans.extend(label);
    } else if fixed + label_width > width {
        spans.extend(clip_spans(label, width - fixed, TargetKeep::Head));
    } else {
        spans.extend(label);
        let room = width - fixed - label_width;
        if !target.is_empty() && room > MIN_TARGET_WIDTH {
            let gap_style = target[0].style;
            spans.push(Span::styled(" ", gap_style));
            spans.extend(clip_spans(target, room - 1, keep));
        }
    }
    spans.extend(state.into_iter().map(|part| part.span));
    Line::from(clip_spans(spans, width, TargetKeep::Head))
}

/// Whether a row's target is a path, which keeps its end when shortened.
fn target_keep(entry: &ToolTranscriptEntry) -> TargetKeep {
    if entry.kind == ToolTranscriptKind::Edit
        || matches!(
            entry.action.as_str(),
            "Read" | "Edit" | "Write" | "Delete" | "List" | "ListDir"
        )
    {
        TargetKeep::Tail
    } else {
        TargetKeep::Head
    }
}

/// The state a finished row carries behind it, most important first.
fn entry_row_state(
    entry: &ToolTranscriptEntry,
    show_hint: bool,
    width: u16,
    show_picker: bool,
) -> Vec<RowState> {
    let muted = get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::empty(), show_picker);
    let mut state = Vec::new();
    if let Some((added, removed)) = entry.diff_counts {
        state.push(RowState::optional(Span::styled(
            format!(" (+{added} -{removed})"),
            muted,
        )));
    }
    if !entry.success || entry.status == "background" || entry.status == "no changes" {
        state.push(RowState::required(Span::styled(
            format!(" · {}", entry.status),
            muted,
        )));
    }
    if let Some(earlier) = earlier_completions_suffix(entry) {
        state.push(RowState::optional(Span::styled(
            earlier,
            get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::DIM, show_picker),
        )));
    }
    if show_hint {
        state.push(RowState::optional(expand_hint_span(width, show_picker)));
    }
    state
}

fn entry_row_lead(
    entry: &ToolTranscriptEntry,
    is_last: bool,
    show_picker: bool,
) -> Vec<Span<'static>> {
    vec![
        tool_tree_prefix(is_last, show_picker),
        Span::styled(
            tool_status_marker(entry),
            get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::empty(), show_picker),
        ),
    ]
}

fn note_style(show_picker: bool) -> Style {
    get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::ITALIC, show_picker)
}

pub(super) fn tool_child_line(
    entry: &ToolTranscriptEntry,
    is_last: bool,
    show_hint: bool,
    width: u16,
    show_picker: bool,
) -> Vec<Line<'static>> {
    let lead = entry_row_lead(entry, is_last, show_picker);
    let is_mcp = entry.kind == ToolTranscriptKind::Tool && entry.action.contains('.');
    let label = vec![Span::styled(
        if is_mcp {
            "Mcp".to_owned()
        } else {
            entry.action.clone()
        },
        get_themed_style(COLOR_TEXT(), COLOR_BG(), Modifier::BOLD, show_picker),
    )];
    let target_style = if entry.target_is_note {
        note_style(show_picker)
    } else {
        get_themed_style(COLOR_TEXT(), COLOR_BG(), Modifier::empty(), show_picker)
    };
    let state = entry_row_state(entry, show_hint, width, show_picker);

    if entry.tool_name == "ask_question" && !target_is_missing(&entry.target) {
        let state_width: usize = state.iter().map(|part| part.span.content.width()).sum();
        let mut spans = lead;
        spans.extend(label);
        spans.push(Span::raw(" "));
        spans.push(Span::styled(entry.target.clone(), target_style));
        let mut lines = Vec::new();
        push_wrapped_with_continuation(
            &mut lines,
            spans,
            usize::from(width).saturating_sub(state_width).max(10),
            Some(tool_title_continuation(is_last, show_picker)),
        );
        if let Some(first) = lines.first_mut() {
            first.spans.extend(state.into_iter().map(|part| part.span));
        }
        return lines;
    }

    let mut target = if target_is_missing(&entry.target) {
        Vec::new()
    } else {
        vec![Span::styled(
            entry
                .target
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" "),
            target_style,
        )]
    };
    if is_mcp {
        let name = if target.is_empty() {
            entry.action.clone()
        } else {
            format!("{} ", entry.action)
        };
        target.insert(
            0,
            Span::styled(
                name,
                get_themed_style(COLOR_TEXT(), COLOR_BG(), Modifier::empty(), show_picker),
            ),
        );
    }
    vec![fit_tool_row(
        lead,
        label,
        target,
        target_keep(entry),
        state,
        usize::from(width),
    )]
}

/// Collapse a shell command to a single-line preview: newlines become spaces
/// and the result is width-truncated with an ellipsis. Width is display
/// columns, not bytes, so CJK/wide glyphs don't overflow the transcript.
pub(super) fn collapse_command_preview(target: &str, max_width: usize) -> String {
    if max_width == 0 {
        return String::new();
    }
    let single = target.split_whitespace().collect::<Vec<_>>().join(" ");
    if single.width() <= max_width {
        return single;
    }
    let suffix = '…';
    let budget = max_width.saturating_sub(1);
    let mut output = String::new();
    let mut used = 0;
    for grapheme in single.graphemes(true) {
        let w = grapheme.width();
        if used + w > budget {
            break;
        }
        used += w;
        output.push_str(grapheme);
    }
    output.push(suffix);
    output
}

pub(super) fn command_child_lines(
    entry: &ToolTranscriptEntry,
    is_last: bool,
    show_hint: bool,
    width: u16,
    show_picker: bool,
) -> Vec<Line<'static>> {
    let lead = entry_row_lead(entry, is_last, show_picker);
    let label = vec![Span::styled(
        entry.action.clone(),
        get_themed_style(COLOR_TEXT(), COLOR_BG(), Modifier::BOLD, show_picker),
    )];
    let target = if target_is_missing(&entry.target) {
        Vec::new()
    } else if entry.target_is_note {
        vec![Span::styled(entry.target.clone(), note_style(show_picker))]
    } else {
        let preview = collapse_command_preview(&entry.target, usize::from(width));
        highlight_shell_command(&preview, COLOR_BG(), show_picker)
            .into_iter()
            .flat_map(|line| line.spans)
            .collect()
    };
    let mut state = Vec::new();
    if !entry.success || entry.status == "background" {
        state.push(RowState::required(Span::styled(
            format!(" · {}", entry.status),
            get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::empty(), show_picker),
        )));
    }
    if show_hint {
        state.push(RowState::optional(expand_hint_span(width, show_picker)));
    }
    vec![fit_tool_row(
        lead,
        label,
        target,
        TargetKeep::Head,
        state,
        usize::from(width),
    )]
}

pub(super) fn indent_generic_tool_body(
    lines: Vec<Line<'static>>,
    verbosity: &terminal_agent::controller::Verbosity,
    width: u16,
    show_picker: bool,
    expanded: bool,
) -> Vec<Line<'static>> {
    if matches!(verbosity, terminal_agent::controller::Verbosity::High) && !expanded {
        return Vec::new();
    }
    if expanded {
        return indent_full_tool_body(lines, width, show_picker);
    }

    let max_w = (width as usize).max(10);
    let mut indented = Vec::new();
    for line in lines {
        if line.spans.is_empty() {
            indented.push(Line::from(tool_body_spine(show_picker)));
            continue;
        }
        let (spans, continuation) = spine_body_spans(line, show_picker);
        push_wrapped_with_continuation(&mut indented, spans, max_w, Some(continuation));
    }
    cap_collapsed_tool_body(indented, show_picker)
}

/// Indent a body without truncating it: the expanded form of a tool preview.
///
/// The collapsed preview reuses [`indent_generic_tool_body`] (shared
/// [`COLLAPSED_TOOL_BODY_MAX_LINES`] head/tail window with an omitted count).
/// Once expanded, the full body renders inline so Ctrl+O visibly changes the
/// chosen body (#1567, #1580).
pub(super) fn indent_full_tool_body(
    lines: Vec<Line<'static>>,
    width: u16,
    show_picker: bool,
) -> Vec<Line<'static>> {
    let max_w = (width as usize).max(10);
    let mut indented = Vec::new();
    for line in lines {
        if line.spans.is_empty() {
            indented.push(Line::from(tool_body_spine(show_picker)));
            continue;
        }
        let (spans, continuation) = spine_body_spans(line, show_picker);
        push_wrapped_with_continuation(&mut indented, spans, max_w, Some(continuation));
    }
    indented
}

/// Keep the first five wrapped diff rows visible while leaving the complete
/// diff available through Ctrl+O.
fn indent_file_edit_preview_body(
    lines: Vec<Line<'static>>,
    width: u16,
    show_picker: bool,
) -> Vec<Line<'static>> {
    let mut indented = indent_full_tool_body(lines, width, show_picker)
        .into_iter()
        .filter(|line| {
            !line
                .to_string()
                .trim_start()
                .trim_start_matches('│')
                .trim()
                .is_empty()
        })
        .collect::<Vec<_>>();
    if indented.len() <= COLLAPSED_FILE_DIFF_PREVIEW_LINES {
        return indented;
    }
    let omitted = indented.len() - COLLAPSED_FILE_DIFF_PREVIEW_LINES;
    indented.truncate(COLLAPSED_FILE_DIFF_PREVIEW_LINES);
    indented.push(Line::from(vec![
        tool_body_spine(show_picker),
        Span::styled(
            format!("… +{omitted} lines"),
            get_themed_style(
                COLOR_MUTED(),
                COLOR_BG(),
                Modifier::ITALIC | Modifier::DIM,
                show_picker,
            ),
        ),
    ]));
    indented
}

/// Whether an edit entry carries an expandable diff body.
///
/// Successful edits with changed lines (embedded or synthesized diffs, #1567)
/// expand; no-op (`already applied`) and failed changes keep their truthful
/// single-line status with no hint.
pub(super) fn edit_entry_is_expandable(entry: &ToolTranscriptEntry) -> bool {
    entry.kind == ToolTranscriptKind::Edit && entry.success && !entry.body.is_empty()
}

/// Keep a fitting title's hint inline; otherwise put it after the visible
/// output without shrinking the command or consuming its five-row preview.
fn append_tool_preview(
    lines: &mut Vec<Line<'static>>,
    mut title: Vec<Line<'static>>,
    body: Vec<Line<'static>>,
    entry: &ToolTranscriptEntry,
    show_hint: bool,
    width: u16,
    show_picker: bool,
) {
    let hint = expand_hint_span(width, show_picker);
    let raw_command_fits = entry.kind != ToolTranscriptKind::Command
        || (!entry.target.contains(['\n', '\r'])
            && entry.target.width() + entry.status.width() + 14 + hint.content.width()
                <= width as usize);
    let inline = show_hint
        && raw_command_fits
        && title.len() == 1
        && title[0].width() + hint.content.width() <= width as usize;
    if inline {
        title[0].spans.push(hint.clone());
    }
    lines.extend(title);
    lines.extend(body);
    if show_hint && !inline {
        let mut hint_lines = Vec::new();
        let spine = tool_body_spine(show_picker);
        let hint = Span::styled(hint.content.trim_start().to_owned(), hint.style);
        push_wrapped_with_continuation(
            &mut hint_lines,
            vec![spine.clone(), hint],
            (width as usize).max(1),
            Some(spine),
        );
        lines.extend(hint_lines);
    }
}

#[path = "tool_transcript_groups.rs"]
mod groups;
pub(crate) use groups::*;
#[cfg(test)]
#[path = "tool_transcript_tests.rs"]
mod tests;
