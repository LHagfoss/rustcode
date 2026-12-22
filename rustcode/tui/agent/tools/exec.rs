use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

pub(crate) use super::get_active_session_id;
pub(crate) use super::parse_json_bool;
pub(crate) use super::parse_json_number;

use rustcode_tasks::{
    CancelResult, ProcessTerminator, SessionId, TaskEvent, TaskManager, TaskSpec, TaskStartBarrier,
    TaskState,
};

use super::{Tool, ToolCapability, ToolSafety};

mod policy;
pub(crate) mod sandbox;

#[cfg(test)]
pub(crate) use policy::command_confirmation_scope;
pub(crate) use policy::{
    approved_command_prefix_covers_call, command_confirmation_preview,
    command_requires_confirmation, denied_command_prefix_covers_call,
    persisted_approved_command_prefix, pull_request_base, reject_broad_git_stage,
    rememberable_command_forbid_prefix_for_call, rememberable_command_prefix_for_call,
};
use policy::{has_interactive_sudo, is_short_discovery_command};

static BACKGROUND_TASK_SEQUENCE: AtomicU64 = AtomicU64::new(1);
static BACKGROUND_TASK_MANAGER: OnceLock<TaskManager> = OnceLock::new();
static BACKGROUND_START_BARRIERS: OnceLock<Mutex<HashMap<String, (String, TaskStartBarrier)>>> =
    OnceLock::new();
const BACKGROUND_START_BARRIER_CAPACITY: usize = 1024;

fn background_start_barriers() -> &'static Mutex<HashMap<String, (String, TaskStartBarrier)>> {
    BACKGROUND_START_BARRIERS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn register_background_start(session_id: &str, call_id: &str) -> TaskStartBarrier {
    let barrier = TaskStartBarrier::new();
    let mut barriers = background_start_barriers()
        .lock()
        .expect("background start barrier mutex poisoned");
    if barriers.len() >= BACKGROUND_START_BARRIER_CAPACITY {
        if let Some(key) = barriers.keys().next().cloned() {
            if let Some((_, expired)) = barriers.remove(&key) {
                expired.release();
            }
        }
    }
    if let Some((_, previous)) =
        barriers.insert(call_id.to_owned(), (session_id.to_owned(), barrier.clone()))
    {
        previous.release();
    }
    barrier
}

pub(crate) fn release_background_start(call_id: &str) -> bool {
    let barrier = background_start_barriers()
        .lock()
        .expect("background start barrier mutex poisoned")
        .remove(call_id)
        .map(|(_, barrier)| barrier);
    if let Some(barrier) = barrier {
        barrier.release();
        true
    } else {
        false
    }
}

pub(crate) fn abort_background_starts(session_id: &str) {
    let barriers = {
        let mut all = background_start_barriers()
            .lock()
            .expect("background start barrier mutex poisoned");
        let keys = all
            .iter()
            .filter(|(_, (owner, _))| owner == session_id)
            .map(|(call_id, _)| call_id.clone())
            .collect::<Vec<_>>();
        keys.into_iter()
            .filter_map(|call_id| all.remove(&call_id).map(|(_, barrier)| barrier))
            .collect::<Vec<_>>()
    };
    for barrier in barriers {
        barrier.release();
    }
}

pub fn background_task_manager() -> &'static TaskManager {
    BACKGROUND_TASK_MANAGER.get_or_init(|| TaskManager::new(Arc::new(RootProcessTerminator)))
}

struct RootProcessTerminator;

impl ProcessTerminator for RootProcessTerminator {
    fn terminate(&self, pid: u32) -> bool {
        terminate_background_pid(pid)
    }
}

pub(crate) fn task_event_to_tool_output(
    event: TaskEvent,
) -> Option<(String, String, super::ToolExecutionOutput)> {
    let (id, session_id, output) = match event {
        TaskEvent::Finished {
            id,
            session_id,
            command,
            output,
            ..
        } => {
            let mut output = match output {
                Ok(output) => command_output_to_tool_output(&command, output),
                Err(error) => {
                    let error = error.strip_prefix("failed to spawn process:").map_or_else(
                        || format!("failed to wait: {error}"),
                        |cause| format!("failed to spawn:{cause}"),
                    );
                    super::ToolExecutionOutput::failure(error)
                }
            };
            output.command = Some(command);
            (id, session_id, output)
        }
        TaskEvent::Cancelled {
            id,
            session_id,
            command,
            ..
        } => {
            let mut output = super::ToolExecutionOutput::failure_with_kind(
                "Background task cancelled (termination succeeded; there is no process exit code). Use manage_task action 'logs' to inspect captured output.".to_string(),
                super::ToolErrorKind::Cancelled,
                false,
            );
            output.command = Some(command);
            (id, session_id, output)
        }
        TaskEvent::Started { .. } => return None,
    };
    Some((id.to_string(), session_id.to_string(), output))
}

fn command_output_to_tool_output(
    command: &str,
    output: rustcode_command::CommandOutput,
) -> super::ToolExecutionOutput {
    let command_status = command_result_metadata(&output);
    let out_str = rustcode_command::format_bounded_output(&output.stdout);
    let err_str = rustcode_command::format_bounded_output(&output.stderr);
    let mut full = format!(
        "{}\n{}",
        format_command_status(output.success, &command_status),
        out_str
    );
    if !err_str.is_empty() {
        full.push_str("\nstderr:\n");
        full.push_str(&err_str);
    }
    if !output.success {
        full = format!("exit code {:?}\n{full}", output.exit_code);
    }
    if out_str.is_empty() && err_str.is_empty() {
        full.push_str("\n[no stdout or stderr was produced]");
    }
    super::ToolExecutionOutput {
        content: full,
        success: output.success,
        pending: false,
        command: Some(command.to_owned()),
        exit_code: output.exit_code,
        truncated: output.stdout.is_truncated() || output.stderr.is_truncated(),
        completeness: if output.stdout.is_truncated() || output.stderr.is_truncated() {
            rustcode_core::ToolResultCompleteness::ByteTruncated
        } else {
            rustcode_core::ToolResultCompleteness::Complete
        },
        replayed: false,
        error_kind: (!output.success).then_some(super::ToolErrorKind::CommandFailed),
        retryable: false,
        command_status: Some(command_status),
    }
}

fn command_result_metadata(
    output: &rustcode_command::CommandOutput,
) -> rustcode_core::CommandResultMetadata {
    let output_truncated = output.stdout.is_truncated() || output.stderr.is_truncated();
    rustcode_core::CommandResultMetadata {
        completed: true,
        exit_code: output.exit_code,
        signal: output.signal,
        downstream_consumer_terminated: output.downstream_consumer_terminated,
        bytes_returned: output
            .stdout
            .captured_len()
            .saturating_add(output.stderr.captured_len()) as u64,
        total_output_bytes: Some(
            output
                .stdout
                .total_bytes()
                .saturating_add(output.stderr.total_bytes()) as u64,
        ),
        output_truncated,
    }
}

fn format_command_status(success: bool, status: &rustcode_core::CommandResultMetadata) -> String {
    let signal = status.signal.map_or_else(
        || "none".to_string(),
        |signal| match signal {
            13 => "13 (SIGPIPE)".to_string(),
            signal => signal.to_string(),
        },
    );
    format!(
        "[command status: completed={}; success={success}; exit_code={:?}; signal={signal}; downstream_consumer_terminated={}; bytes_returned={}; total_output_bytes={:?}; output_truncated_by_rustcode={}]",
        status.completed,
        status.exit_code,
        status.downstream_consumer_terminated,
        status.bytes_returned,
        status.total_output_bytes,
        status.output_truncated,
    )
}

fn run_command_schema() -> Value {
    serde_json::json!({
        "type": "object", "properties": {
            "command": { "type": "string" }, "cwd": { "type": "string" },
            "timeout_ms": { "type": "integer", "minimum": 1 },
            "background": { "type": "boolean", "default": false },
            "detached": { "type": "boolean", "default": false },
            "notify_on_complete": { "type": "boolean" },
            "network_access": { "type": "boolean", "default": false },
            "filesystem_write_path": { "type": "string" },
            "env": { "type": "object", "additionalProperties": { "type": "string" } }
        }, "required": ["command"]
    })
}

/// Sent on every request and part of the cached prompt prefix: the POSIX text
/// must stay byte-for-byte stable.
const POSIX_RUN_COMMAND_DESCRIPTION: &str = "Run one shell command; returns stdout, stderr and exit code. Pipelines fail if any stage fails; timeout defaults to 120s; interactive sudo is disabled. Prefer view_file over cat/sed/head for file reads. The OS sandbox (none on Windows) fails closed and a denied command reports which permission to request: network_access=true or filesystem_write_path (an existing absolute directory, outside the workspace in restricted modes) grants it for this command only, with confirmation unless YOLO is on. background=true runs a long job (a build, a test suite) and resumes you on completion (notify_on_complete=false: no turn); a quick command needs no background. detached=true starts a long-lived server or watcher, returns a task ID at once and stays silent unless notify_on_complete=true. Use manage_task for logs, wait and kill; never poll. For external jobs run the provider's blocking watch command once with background=true. A command containing '&' is treated as detached unless the script waits on or kills its own jobs; never add '&' with detached=true. Git: branch and worktree handling follows the repository `AGENTS.md`, which outranks generic workflow skills. Never `git rebase`, `git reset --hard` or force-push in the active checkout, or discard uncommitted work. Branch there with `git switch -c`; `git worktree add` under /tmp only when it is genuinely required (concurrent or unrelated dirty work), then `git worktree remove`, `git worktree prune`, `git branch -d`. End on the original branch after `git pull --ff-only`.";

/// Windows runs commands through PowerShell (see `rustcode_command::ShellKind`),
/// so the model is told to write PowerShell and where it differs from sh.
const WINDOWS_RUN_COMMAND_DESCRIPTION: &str = "Run one PowerShell command; returns stdout, stderr and the exit code of its last statement. The shell is PowerShell 7 (pwsh) when installed, else Windows PowerShell 5.1; the `Shell` line of the runtime context says which (if it says cmd.exe, write cmd syntax instead). Write PowerShell, not POSIX sh: chain with `;` (`&&` and `||` exist only in PowerShell 7); no heredocs, create files with write_to_file; set variables with `$env:NAME = 'value'`; run a quoted path with `& 'C:\\dir with spaces\\tool.exe'`; `/` and `\\` both separate paths; discard output with `> $null`; in 5.1 `curl` and `wget` are aliases, so call `curl.exe`; when a `.ps1` shim is blocked by execution policy call the `.cmd` one (`npm.cmd`). stderr is already captured, so omit `2>&1`. Timeout defaults to 120s; the session is non-interactive. Prefer view_file, grep, glob and list_directory over Get-Content, Select-String and Get-ChildItem. There is no OS sandbox on Windows. background=true runs a long job (a build, a test suite) and resumes you on completion (notify_on_complete=false: no turn); a quick command needs no background. detached=true starts a long-lived server or watcher, returns a task ID at once and stays silent unless notify_on_complete=true. Use manage_task for logs, wait and kill; never poll. For external jobs run the provider's blocking watch command once with background=true. Git: branch and worktree handling follows the repository `AGENTS.md`, which outranks generic workflow skills. Never `git rebase`, `git reset --hard` or force-push in the active checkout, or discard uncommitted work. Branch there with `git switch -c`; `git worktree add` under `$env:TEMP` only when it is genuinely required (concurrent or unrelated dirty work), then `git worktree remove`, `git worktree prune`, `git branch -d`. End on the original branch after `git pull --ff-only`.";

const fn run_command_description(windows: bool) -> &'static str {
    if windows {
        WINDOWS_RUN_COMMAND_DESCRIPTION
    } else {
        POSIX_RUN_COMMAND_DESCRIPTION
    }
}

pub const RUN_COMMAND: Tool = Tool {
    name: "run_command",
    description: run_command_description(cfg!(target_os = "windows")),
    arguments: r#"{"command": "full shell command string", "cwd": "optional working directory", "timeout_ms": "optional timeout in ms", "background": "optional bool for asynchronous execution that pauses until completion (default false)", "detached": "optional bool for a long-lived server/watcher; returns a completed start result with task ID and keeps it killable (default false)", "notify_on_complete": "optional bool; defaults false for detached and true for background", "network_access": "optional bool requesting one-shot network access; requires confirmation unless YOLO is enabled", "filesystem_write_path": "optional existing absolute directory requested for one-command write access; requires confirmation unless YOLO is enabled"}"#,
    handler: run_command,
    requires_confirmation: true,
    schema: run_command_schema,
    capabilities: &[ToolCapability::ExecuteCommands],
    safety: ToolSafety::ProcessControl,
};

fn manage_task_schema() -> Value {
    serde_json::json!({
        "type": "object", "properties": {
            "action": { "type": "string", "enum": ["list", "status", "logs", "kill", "wait"] },
            "task_id": { "type": "string" },
            "task_ids": { "type": "array", "items": { "type": "string" } },
            "timeout_ms": { "type": "integer", "minimum": 1000, "maximum": 1800000 },
            "tail_bytes": { "type": "integer", "minimum": 1, "maximum": 65536 },
            "full": { "type": "boolean", "description": "Whole log instead of its tail" }
        }, "required": ["action"]
    })
}

pub const MANAGE_TASK: Tool = Tool {
    name: "manage_task",
    description: "Manage run_command tasks. 'wait' blocks until a task (or the first of task_ids) finishes; never poll. 'logs' returns captured output. Detached tasks are silent unless waited on or started with notify_on_complete.",
    arguments: r#"{"action": "list, status, logs, kill, or wait", "task_id": "required for status/kill/logs or single-task wait", "task_ids": "optional list of IDs for wait-any", "full": "optional true to retrieve the complete log", "tail_bytes": "optional log tail limit, max 65536", "timeout_ms": "optional wait timeout in ms, default 600000, max 1800000"}"#,
    handler: manage_task_tool,
    requires_confirmation: false,
    schema: manage_task_schema,
    capabilities: &[ToolCapability::ExecuteCommands],
    safety: ToolSafety::ProcessControl,
};

const DEFAULT_COMMAND_TIMEOUT_MS: u64 = 120_000;

/// Return whether a command contains an unquoted shell background operator.
/// This deliberately recognizes only a standalone `&`; `&&`, redirections,
/// and quoted/escaped ampersands are not background jobs.
#[cfg(not(target_os = "windows"))]
pub(crate) fn has_shell_background_operator(command: &str) -> bool {
    let bytes = command.as_bytes();
    let mut single_quote = false;
    let mut double_quote = false;
    let mut escaped = false;

    for (index, &byte) in bytes.iter().enumerate() {
        if escaped {
            escaped = false;
            continue;
        }
        if byte == b'\\' && !single_quote {
            escaped = true;
            continue;
        }
        if byte == b'\'' && !double_quote {
            single_quote = !single_quote;
            continue;
        }
        if byte == b'"' && !single_quote {
            double_quote = !double_quote;
            continue;
        }
        if byte != b'&' || single_quote || double_quote {
            continue;
        }

        let previous = index.checked_sub(1).and_then(|i| bytes.get(i)).copied();
        let next = bytes.get(index + 1).copied();
        let is_and = previous == Some(b'&') || next == Some(b'&');
        let is_redirection = matches!(previous, Some(b'>') | Some(b'<'))
            || matches!(next, Some(b'>') | Some(b'<') | Some(b'0'..=b'9'));
        if !is_and && !is_redirection {
            return true;
        }
    }
    false
}

#[cfg(target_os = "windows")]
pub(crate) fn has_shell_background_operator(_command: &str) -> bool {
    false
}

/// Return whether a command already synchronizes its own background jobs via
/// `wait` or via `$!` paired with `kill`/`pkill`.
///
/// Such scripts (e.g. `server > log 2>&1 & pid=$!; …; curl …; kill $pid`)
/// start a helper, verify it, then tear it down in one compound command. The
/// verification output is the point of the call, so auto-detaching on the
/// embedded `&` would discard exactly what the author meant to read. These
/// run in the foreground under the normal timeout instead; a bare trailing
/// `&` with no synchronization still auto-detaches.
#[cfg(not(target_os = "windows"))]
fn command_manages_own_background_jobs(command: &str) -> bool {
    let mut code = String::with_capacity(command.len());
    let bytes = command.as_bytes();
    let mut single_quote = false;
    let mut double_quote = false;
    let mut escaped = false;
    for &byte in bytes {
        if escaped {
            escaped = false;
            code.push(' ');
            continue;
        }
        if byte == b'\\' && !single_quote {
            escaped = true;
            code.push(' ');
            continue;
        }
        if byte == b'\'' && !double_quote {
            single_quote = !single_quote;
            continue;
        }
        if byte == b'"' && !single_quote {
            double_quote = !double_quote;
            continue;
        }
        if single_quote || double_quote {
            continue;
        }
        code.push(byte as char);
    }
    let words: Vec<&str> = code
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|token| !token.is_empty())
        .collect();
    let has_wait = words.iter().any(|token| *token == "wait");
    let has_pid_ref = code.contains("$!");
    let has_kill = words
        .iter()
        .any(|token| *token == "kill" || *token == "pkill" || *token == "killall");
    has_wait || (has_pid_ref && has_kill)
}

#[cfg(target_os = "windows")]
fn command_manages_own_background_jobs(_command: &str) -> bool {
    false
}

/// Keep a detached shell alive for its background children while ensuring no
/// child inherits RustCode's output pipes. The shell remains the process-group
/// leader (the process-tree root on Windows), so the task manager can still
/// terminate everything it started.
fn detached_shell_command(command: &str, has_background_operator: bool) -> String {
    rustcode_command::detached_command(
        rustcode_command::host_shell(),
        command,
        has_background_operator,
    )
}

pub fn run_command(args: &Value) -> Result<String, String> {
    run_command_output(args).map(|output| output.content)
}

pub(super) fn run_command_output(args: &Value) -> Result<super::ToolExecutionOutput, String> {
    run_command_output_inner(args, None, None, None, None)
}

#[cfg(test)]
pub(crate) fn run_command_output_with_workspace(
    args: &Value,
    workspace_root: Option<std::path::PathBuf>,
) -> Result<super::ToolExecutionOutput, String> {
    run_command_output_inner(args, None, None, None, Some(workspace_root))
}

pub(crate) fn run_command_output_with_workspace_for_call(
    args: &Value,
    cancel_token: Option<tokio_util::sync::CancellationToken>,
    call_id: Option<&str>,
    workspace_root: Option<std::path::PathBuf>,
) -> super::ToolExecutionOutput {
    run_command_output_with_workspace_and_progress_for_call(
        args,
        None,
        cancel_token,
        call_id,
        workspace_root,
    )
}

#[cfg(test)]
pub(crate) fn run_command_output_cancellable(
    args: &Value,
    cancel_token: Option<tokio_util::sync::CancellationToken>,
) -> Result<super::ToolExecutionOutput, String> {
    match run_command_output_inner(args, None, cancel_token, None, None) {
        Ok(output) => Ok(output),
        Err(error) if error == "command cancelled by user" => {
            Ok(super::ToolExecutionOutput::failure_with_kind(
                "error: tool execution cancelled by user".to_string(),
                super::ToolErrorKind::Cancelled,
                true,
            ))
        }
        Err(error) => Err(error),
    }
}

pub(crate) fn run_command_output_with_call_id(
    args: &Value,
    cancel_token: Option<tokio_util::sync::CancellationToken>,
    call_id: Option<&str>,
) -> Result<super::ToolExecutionOutput, String> {
    match run_command_output_inner(args, None, cancel_token, call_id, None) {
        Ok(output) => Ok(output),
        Err(error) if error == "command cancelled by user" => {
            Ok(super::ToolExecutionOutput::failure_with_kind(
                "error: tool execution cancelled by user".to_string(),
                super::ToolErrorKind::Cancelled,
                true,
            ))
        }
        Err(error) => Err(error),
    }
}

pub(crate) type CommandProgressCallback = rustcode_command::ProgressCallback;

#[cfg(test)]
pub(crate) fn run_command_output_with_progress(
    args: &Value,
    progress: CommandProgressCallback,
) -> Result<super::ToolExecutionOutput, String> {
    run_command_output_inner(args, Some(progress), None, None, None)
}

pub(crate) fn run_command_output_with_progress_cancellable_for_call_and_workspace(
    args: &Value,
    progress: CommandProgressCallback,
    cancel_token: Option<tokio_util::sync::CancellationToken>,
    call_id: Option<&str>,
    workspace_root: Option<std::path::PathBuf>,
) -> super::ToolExecutionOutput {
    run_command_output_with_workspace_and_progress_for_call(
        args,
        Some(progress),
        cancel_token,
        call_id,
        workspace_root,
    )
}

fn run_command_output_with_workspace_and_progress_for_call(
    args: &Value,
    progress: Option<CommandProgressCallback>,
    cancel_token: Option<tokio_util::sync::CancellationToken>,
    call_id: Option<&str>,
    workspace_root: Option<std::path::PathBuf>,
) -> super::ToolExecutionOutput {
    match run_command_output_inner(args, progress, cancel_token, call_id, Some(workspace_root)) {
        Ok(output) => output,
        Err(error) if error == "command cancelled by user" => {
            super::ToolExecutionOutput::failure_with_kind(
                "error: tool execution cancelled by user".to_string(),
                super::ToolErrorKind::Cancelled,
                true,
            )
        }
        Err(error) => super::ToolExecutionOutput::failure_with_kind(
            format!("error: {error}"),
            super::ToolErrorKind::CommandFailed,
            true,
        ),
    }
}

fn run_command_output_inner(
    args: &Value,
    progress: Option<CommandProgressCallback>,
    cancel_token: Option<tokio_util::sync::CancellationToken>,
    call_id: Option<&str>,
    explicit_workspace_root: Option<Option<std::path::PathBuf>>,
) -> Result<super::ToolExecutionOutput, String> {
    let command_str = args
        .get("command")
        .and_then(|c| c.as_str())
        .ok_or("missing 'command' argument")?;

    if let Some(reason) = reject_broad_git_stage(command_str) {
        return Err(reason.to_string());
    }

    if has_interactive_sudo(command_str.trim()) {
        return Err("Interactive 'sudo' commands requiring password input are disabled in subshell execution. Use non-privileged commands or pass 'sudo -n' to fail fast.".to_string());
    }

    let cwd = args.get("cwd").and_then(|c| c.as_str());
    let timeout_ms = args
        .get("timeout_ms")
        .and_then(parse_json_number)
        .unwrap_or(DEFAULT_COMMAND_TIMEOUT_MS);
    let env = args.get("env").and_then(|e| e.as_object());

    let context = super::current_tool_context();
    #[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
    let has_explicit_workspace_root = explicit_workspace_root.is_some();
    let workspace_root = explicit_workspace_root.unwrap_or_else(|| super::active_workspace_root());
    let resolved_cwd = match cwd {
        Some("sandbox") | Some("./sandbox") => {
            if let Some(session_id) = get_active_session_id() {
                crate::config::get_active_session_sandbox_dir(&session_id)
            } else {
                None
            }
        }
        Some(other) => Some(
            rustcode_tools::validate_tool_path_with_context(other, &context, false)
                .map_err(|error| format!("invalid command cwd: {error}"))?,
        ),
        None => context
            .task_working_directory
            .clone()
            .or(workspace_root.clone()),
    };

    if let Some(ref cwd_path) = resolved_cwd
        && !cwd_path.is_dir()
    {
        return Err(format!("cwd '{}' is not a directory", cwd_path.display()));
    }

    if let Some(base) = pull_request_base(command_str)
        && remote_base_missing(resolved_cwd.as_deref(), &base)
    {
        return Ok(pr_creation_guard_output(command_str, &base));
    }

    let mut command_env = vec![(
        std::ffi::OsString::from("PATH"),
        std::ffi::OsString::from(crate::platform::augmented_path()),
    )];
    if let Some(env_map) = env {
        for (k, v) in env_map {
            if let Some(val) = v.as_str() {
                command_env.push((k.clone().into(), val.into()));
            }
        }
    }

    let background_requested = args
        .get("background")
        .and_then(parse_json_bool)
        .unwrap_or(false);
    let detached_requested = args
        .get("detached")
        .and_then(parse_json_bool)
        .unwrap_or(false);
    let has_background_operator = has_shell_background_operator(command_str);
    let detached = detached_requested
        || (has_background_operator && !command_manages_own_background_jobs(command_str));
    let run_in_bg = (background_requested || detached)
        && (detached || !is_short_discovery_command(command_str));
    let notify_on_complete = args
        .get("notify_on_complete")
        .and_then(parse_json_bool)
        .unwrap_or(!detached);
    let shell_command = if detached {
        detached_shell_command(command_str, has_background_operator)
    } else {
        command_str.to_owned()
    };
    let session_scratch = get_active_session_id()
        .and_then(|session_id| crate::config::get_active_session_sandbox_dir(&session_id));
    #[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
    let workspace_root = if !has_explicit_workspace_root {
        workspace_root.or_else(|| {
            resolved_cwd.clone().or_else(|| {
                static TEST_WORKSPACE: std::sync::OnceLock<tempfile::TempDir> =
                    std::sync::OnceLock::new();
                Some(
                    TEST_WORKSPACE
                        .get_or_init(|| tempfile::tempdir().expect("test workspace"))
                        .path()
                        .to_path_buf(),
                )
            })
        })
    } else {
        workspace_root
    };
    let mut writable_roots = workspace_root.iter().cloned().collect::<Vec<_>>();
    let session_scratch_roots = session_scratch.iter().cloned().collect::<Vec<_>>();
    writable_roots.extend(session_scratch_roots.iter().cloned());
    if let Some(task_dir) = context.task_working_directory.clone()
        && task_dir.is_dir()
        && !writable_roots.iter().any(|root| root == &task_dir)
    {
        writable_roots.push(task_dir);
    }
    let sandbox_mode = super::active_sandbox_mode();
    let one_shot_network_access = args
        .get("network_access")
        .and_then(parse_json_bool)
        .unwrap_or(false);
    let one_shot_writable_roots =
        if !sandbox_mode.is_trusted() && args.get("filesystem_write_path").is_some() {
            let path = args
                .get("filesystem_write_path")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    "filesystem_write_path must be an absolute directory string".to_string()
                })?;
            vec![sandbox::resolve_scoped_writable_root(
                path,
                workspace_root.as_deref().ok_or_else(|| {
                    "one-shot filesystem permission requires an active workspace".to_string()
                })?,
            )?]
        } else {
            Vec::new()
        };
    let sandboxed = if sandbox_mode.is_trusted() {
        sandbox::passthrough_command(&shell_command)
    } else {
        sandbox::command(
            &shell_command,
            sandbox::SandboxPolicy {
                command_cwd: resolved_cwd.as_deref(),
                workspace_root: workspace_root.as_deref(),
                writable_roots: &writable_roots,
                session_scratch_roots: &session_scratch_roots,
                one_shot_writable_roots: &one_shot_writable_roots,
                write_access: sandbox_mode.allows_workspace_write(),
                network_access: sandbox_mode.allows_network() || one_shot_network_access,
            },
        )?
    };
    let command_request = rustcode_command::CommandRequest {
        command: sandboxed.command,
        status_command: Some(command_str.to_owned()),
        sandboxed_shell: true,
        cwd: resolved_cwd.clone(),
        env: command_env,
        timeout: Duration::from_millis(timeout_ms.max(1)),
        process_group: true,
        inherited_fds: sandboxed.inherited_fds,
    };

    let sandbox_context = CommandSandboxContext {
        mode: sandbox_mode,
        network_access: sandbox_mode.allows_network() || one_shot_network_access,
        writable_roots: &writable_roots,
        one_shot_writable_roots: &one_shot_writable_roots,
    };

    if run_in_bg {
        let session_id = get_active_session_id().unwrap_or_default();
        let cmd_str = command_str.to_string();
        let task_id = format!(
            "task_{}_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or(std::time::Duration::from_secs(0))
                .as_millis(),
            BACKGROUND_TASK_SEQUENCE.fetch_add(1, Ordering::Relaxed)
        );

        let task_manager = background_task_manager();
        let mut task_spec = TaskSpec::new(SessionId::new(session_id.clone()), command_request);
        task_spec.command = cmd_str.clone();
        task_spec.notify_on_complete = notify_on_complete;
        task_spec.output_log = task_output_log_path(&session_id, &task_id)?;
        let task_spec = call_id
            .map(|call_id| task_spec.clone().with_call_id(call_id))
            .unwrap_or(task_spec);
        let output_log = task_spec.output_log.clone();
        let start_barrier = call_id
            .filter(|_| crate::acp::is_acp_session(&session_id))
            .map(|call_id| register_background_start(&session_id, call_id));
        let has_start_barrier = start_barrier.is_some();
        let inline_barrier = if detached {
            None
        } else {
            Some(start_barrier.clone().unwrap_or_default())
        };
        let spawn_result = if let Some(barrier) = start_barrier.or(inline_barrier.clone()) {
            task_manager.spawn_with_id_and_start_barrier(task_id.clone(), task_spec, barrier)
        } else {
            task_manager.spawn_with_id(task_id.clone(), task_spec)
        };
        if let Err(error) = spawn_result {
            if has_start_barrier && let Some(call_id) = call_id {
                release_background_start(call_id);
            }
            return Err(format!("failed to start background task: {error}"));
        }

        task_manager.wait_until_started(&task_id, Duration::from_secs(5));

        if detached {
            return Ok(super::ToolExecutionOutput {
                content: format!(
                    "Detached task started. Task ID: {task_id}. Status: Running. Command: {cmd_str}. Completion notification: {}. Captured output is available with manage_task action 'logs'.",
                    if notify_on_complete {
                        "enabled"
                    } else {
                        "disabled"
                    }
                ),
                success: true,
                pending: false,
                command: Some(cmd_str),
                exit_code: None,
                truncated: false,
                completeness: rustcode_core::ToolResultCompleteness::Complete,
                replayed: false,
                error_kind: None,
                retryable: false,
                command_status: Some(rustcode_core::CommandResultMetadata {
                    completed: false,
                    ..Default::default()
                }),
            });
        }

        if let Some(barrier) = inline_barrier {
            let finished =
                finished_within_grace(task_manager, &session_id, &task_id, cancel_token.as_ref());
            if let Some(output) = finished
                && barrier.discard()
            {
                task_manager.take_completion(&session_id, &task_id);
                if has_start_barrier && let Some(call_id) = call_id {
                    release_background_start(call_id);
                }
                if let Some(path) = output_log {
                    let _ = std::fs::remove_file(path);
                }
                return Ok(foreground_command_output(&output, &sandbox_context));
            }
            if !has_start_barrier {
                barrier.release();
            }
        }

        return Ok(super::ToolExecutionOutput {
            content: format!(
                "Task started in background. Task ID: {task_id}. Status: Pending. Command: {cmd_str}. Completion notification: {}. Use manage_task action 'wait' to block until it finishes; captured output is available with manage_task action 'logs'.",
                if notify_on_complete {
                    "enabled"
                } else {
                    "disabled"
                }
            ),
            success: !notify_on_complete,
            pending: notify_on_complete,
            command: Some(cmd_str),
            exit_code: None,
            truncated: false,
            completeness: rustcode_core::ToolResultCompleteness::Complete,
            replayed: false,
            error_kind: None,
            retryable: false,
            command_status: Some(rustcode_core::CommandResultMetadata {
                completed: false,
                ..Default::default()
            }),
        });
    }

    let verification_identity = if !run_in_bg
        && env.is_none()
        && !one_shot_network_access
        && one_shot_writable_roots.is_empty()
        && !cancel_token
            .as_ref()
            .is_some_and(|token| token.is_cancelled())
    {
        resolved_cwd.as_deref().and_then(|root| {
            crate::network::compiler::verification_identity(root, command_str, sandbox_mode)
        })
    } else {
        None
    };
    if let Some(content) = verification_identity
        .as_ref()
        .and_then(crate::network::compiler::cached_verification)
        && !cancel_token
            .as_ref()
            .is_some_and(|token| token.is_cancelled())
    {
        let mut output = super::ToolExecutionOutput::success(content);
        output.exit_code = Some(0);
        output.replayed = true;
        output.command = Some(command_str.to_owned());
        output.command_status = Some(rustcode_core::CommandResultMetadata {
            completed: true,
            exit_code: Some(0),
            ..Default::default()
        });
        return Ok(output);
    }
    let verification_cancel = cancel_token.clone();
    let cancellation = cancel_token.map(|token| {
        std::sync::Arc::new(move || token.is_cancelled()) as rustcode_command::CancellationCallback
    });
    let output =
        rustcode_command::run_with_timeout_cancellable(&command_request, progress, cancellation)?;
    let result = foreground_command_output(&output, &sandbox_context);
    if result.success
        && !result.truncated
        && !verification_cancel
            .as_ref()
            .is_some_and(|token| token.is_cancelled())
    {
        if let Some(identity) = verification_identity {
            crate::network::compiler::record_verification(identity, result.content.clone());
        }
    }
    Ok(result)
}

/// What a failed command's sandbox attribution note needs to know.
struct CommandSandboxContext<'a> {
    mode: crate::config::SandboxMode,
    network_access: bool,
    writable_roots: &'a [std::path::PathBuf],
    one_shot_writable_roots: &'a [std::path::PathBuf],
}

/// Render a finished command as the `run_command` result the model reads.
fn foreground_command_output(
    output: &rustcode_command::CommandOutput,
    sandbox: &CommandSandboxContext<'_>,
) -> super::ToolExecutionOutput {
    let exit_code = output.exit_code.unwrap_or(-1);

    let command_status = command_result_metadata(output);
    let mut result = String::new();
    result.push_str(&format!(
        "{}\nexit code: {exit_code}\n",
        format_command_status(output.success, &command_status)
    ));

    let failed = !output.success;
    let truncated = output.stdout.is_truncated() || output.stderr.is_truncated();
    let stdout = rustcode_command::format_bounded_output(&output.stdout);
    let stderr = rustcode_command::format_bounded_output(&output.stderr);

    if !stdout.is_empty() {
        result.push_str("stdout:\n");
        result.push_str(&stdout);
        if !stdout.ends_with('\n') {
            result.push('\n');
        }
    }
    if !stderr.is_empty() {
        result.push_str("stderr:\n");
        result.push_str(&stderr);
        if !stderr.ends_with('\n') {
            result.push('\n');
        }
    }
    if stdout.is_empty() && stderr.is_empty() {
        result.push_str("(no output)\n");
    }
    if failed && !sandbox.mode.is_trusted() && cfg!(any(target_os = "linux", target_os = "macos")) {
        let observed = format!("{stdout}\n{stderr}");
        let denial = sandbox::classify_denial(&observed);
        let roots = effective_writable_roots(
            sandbox.writable_roots,
            sandbox.one_shot_writable_roots,
            sandbox.mode.allows_workspace_write(),
        );
        result.push('\n');
        result.push_str(&sandbox::failure_attribution(
            sandbox.mode,
            sandbox.network_access,
            true,
            denial,
            &roots,
        ));
        result.push('\n');
    }
    super::ToolExecutionOutput {
        content: result.trim_end().to_string(),
        success: !failed,
        pending: false,
        command: None,
        exit_code: Some(exit_code),
        truncated,
        completeness: if truncated {
            rustcode_core::ToolResultCompleteness::ByteTruncated
        } else {
            rustcode_core::ToolResultCompleteness::Complete
        },
        replayed: false,
        error_kind: failed.then_some(super::ToolErrorKind::CommandFailed),
        retryable: false,
        command_status: Some(command_status),
    }
}

/// The directories a sandboxed command could write to, mirroring what the
/// launcher does with the policy: a read-only mode grants only one-shot
/// grants add to the configured roots. Used only to name them in a denial
/// note; canonicalization and symlink checks stay in the launcher.
fn effective_writable_roots(
    writable_roots: &[std::path::PathBuf],
    one_shot_writable_roots: &[std::path::PathBuf],
    write_access: bool,
) -> Vec<std::path::PathBuf> {
    let mut roots = if write_access {
        writable_roots.to_vec()
    } else {
        Vec::new()
    };
    for root in one_shot_writable_roots {
        if !roots.contains(root) {
            roots.push(root.clone());
        }
    }
    roots
}

/// Check the remote used by the default `gh` repository resolution without
/// running the requested PR mutation. A failed `ls-remote` caused by a
/// transport/authentication problem is deliberately inconclusive and lets
/// `gh` report that real problem; only an absent remote or absent ref blocks.
fn remote_base_missing(cwd: Option<&std::path::Path>, base: &str) -> bool {
    let mut remote = std::process::Command::new("git");
    if let Some(cwd) = cwd {
        remote.current_dir(cwd);
    }
    let Ok(remote) = remote.args(["remote", "get-url", "origin"]).output() else {
        return false;
    };
    if !remote.status.success() {
        return true;
    }

    let ref_name = format!("refs/heads/{base}");
    let mut refs = std::process::Command::new("git");
    if let Some(cwd) = cwd {
        refs.current_dir(cwd);
    }
    let Ok(refs) = refs
        .args(["ls-remote", "--exit-code", "--heads", "origin", &ref_name])
        .output()
    else {
        return false;
    };
    refs.status.code() == Some(2)
}

fn pr_creation_guard_output(command: &str, base: &str) -> super::ToolExecutionOutput {
    super::ToolExecutionOutput {
        content: format!(
            "[harness: PR creation blocked — remote base branch `{base}` does not exist on `origin`. Create or push that base branch, or choose an existing remote base, before retrying `gh pr create`. The PR command was not run.]"
        ),
        success: false,
        pending: false,
        command: Some(command.to_owned()),
        exit_code: Some(2),
        truncated: false,
        completeness: rustcode_core::ToolResultCompleteness::Complete,
        replayed: false,
        error_kind: Some(super::ToolErrorKind::CommandFailed),
        retryable: false,
        command_status: Some(rustcode_core::CommandResultMetadata {
            completed: true,
            exit_code: Some(2),
            ..Default::default()
        }),
    }
}

/// How long a `background=true` start waits for the command to finish before
/// handing back a task ID. Quick commands sent to the background otherwise
/// cost a second model request just to read their result.
const BACKGROUND_INLINE_GRACE: Duration = Duration::from_millis(1500);

/// The output of a background task that exited on its own within the grace
/// period. Cancelled or unspawnable tasks, and a cancelled tool call, report
/// through the ordinary background path instead.
fn finished_within_grace(
    manager: &TaskManager,
    session_id: &str,
    task_id: &str,
    cancel_token: Option<&tokio_util::sync::CancellationToken>,
) -> Option<rustcode_command::CommandOutput> {
    let deadline = std::time::Instant::now() + BACKGROUND_INLINE_GRACE;
    loop {
        if cancel_token.is_some_and(|token| token.is_cancelled()) {
            return None;
        }
        if let Some(completion) = manager.completion(session_id, task_id) {
            return completion.output;
        }
        if std::time::Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

const DEFAULT_WAIT_TIMEOUT_MS: u64 = 600_000;
const MAX_WAIT_TIMEOUT_MS: u64 = 1_800_000;

fn wait_timeout(args: &Value) -> std::time::Duration {
    let ms = args
        .get("timeout_ms")
        .and_then(|timeout| timeout.as_u64())
        .unwrap_or(DEFAULT_WAIT_TIMEOUT_MS);
    std::time::Duration::from_millis(ms.clamp(1_000, MAX_WAIT_TIMEOUT_MS))
}

fn task_output_log_path(
    session_id: &str,
    task_id: &str,
) -> Result<Option<std::path::PathBuf>, String> {
    let Some(session_dir) = crate::config::get_active_session_dir(session_id) else {
        return Ok(None);
    };
    let directory = session_dir.join("task-logs");
    std::fs::create_dir_all(&directory)
        .map_err(|error| format!("failed to create private task log directory: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("failed to protect task log directory: {error}"))?;
    }
    Ok(Some(directory.join(format!("{task_id}.log"))))
}

/// Terminal results `manage_task` `wait` already handed to the model, keyed by
/// (session, task). The completion notice for the same task would repeat the
/// output, so the turn loop drops it instead of delivering it twice.
fn wait_delivered() -> &'static Mutex<std::collections::HashSet<(String, String)>> {
    static DELIVERED: OnceLock<Mutex<std::collections::HashSet<(String, String)>>> =
        OnceLock::new();
    DELIVERED.get_or_init(Default::default)
}

pub(crate) fn note_wait_delivered(session_id: &str, task_id: &str) {
    wait_delivered()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert((session_id.to_owned(), task_id.to_owned()));
}

/// Whether `wait` already returned this task's terminal result to the model.
pub(crate) fn background_result_delivered_by_wait(session_id: &str, task_id: &str) -> bool {
    wait_delivered()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .contains(&(session_id.to_owned(), task_id.to_owned()))
}

/// Block until one background task reaches a terminal state, so agents wait
/// with a single tool call instead of hand-rolled sleep/poll shell loops.
/// Runs on a blocking worker thread; Esc still interrupts the wait through
/// the normal tool-cancellation path.
fn wait_for_background_tasks(
    manager: &TaskManager,
    session_id: &str,
    task_ids: &[String],
    timeout: std::time::Duration,
) -> String {
    let subscription = manager.subscribe_session(session_id.to_owned());
    let deliver = |completion: &rustcode_tasks::TaskCompletion| {
        note_wait_delivered(session_id, completion.id.as_str());
        format_completion_result(completion)
    };
    if task_ids.is_empty() {
        return "No task IDs were provided to wait for.".to_owned();
    }
    if let Some(completion) = manager
        .completions(session_id)
        .into_iter()
        .find(|completion| task_ids.iter().any(|id| id == completion.id.as_str()))
    {
        return deliver(&completion);
    }
    let running = manager.list(session_id);
    let matched = task_ids
        .iter()
        .filter(|id| running.iter().any(|task| task.id.as_str() == id.as_str()))
        .cloned()
        .collect::<Vec<_>>();
    if matched.is_empty() {
        if let Some(completion) = manager
            .completions(session_id)
            .into_iter()
            .find(|completion| task_ids.iter().any(|id| id == completion.id.as_str()))
        {
            return deliver(&completion);
        }
        return format!(
            "None of the requested tasks are running or retained: {}",
            task_ids.join(", ")
        );
    }
    let deadline = std::time::Instant::now() + timeout;
    loop {
        let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now()) else {
            break;
        };
        match subscription.recv_timeout(remaining) {
            Ok(event)
                if task_ids.iter().any(|id| id == event.task_id().as_str())
                    && event.is_terminal() =>
            {
                if let Some(completion) = manager.completion(session_id, event.task_id()) {
                    return deliver(&completion);
                }
                let task_id = event.task_id().to_string();
                note_wait_delivered(session_id, &task_id);
                return format_wait_result(&task_id, event);
            }
            Ok(_) => continue,
            Err(_) => break,
        }
    }
    if let Some(completion) = manager
        .completions(session_id)
        .into_iter()
        .find(|completion| task_ids.iter().any(|id| id == completion.id.as_str()))
    {
        deliver(&completion)
    } else {
        let still_running = manager.list(session_id);
        let running_ids = matched
            .iter()
            .filter(|id| {
                still_running
                    .iter()
                    .any(|task| task.id.as_str() == id.as_str())
            })
            .cloned()
            .collect::<Vec<_>>();
        if running_ids.is_empty() {
            format!(
                "Requested tasks are no longer retained: {}",
                task_ids.join(", ")
            )
        } else {
            format!(
                "Tasks {} are still running after {}s. Call 'wait' again to keep waiting, or continue other work meanwhile.",
                running_ids.join(", "),
                timeout.as_secs()
            )
        }
    }
}

fn format_completion_result(completion: &rustcode_tasks::TaskCompletion) -> String {
    use rustcode_tasks::TaskTerminalReason;
    let status = match &completion.reason {
        TaskTerminalReason::Exited {
            success: true,
            code,
        } => {
            format!(
                "exited successfully (code {})",
                code.map_or("unknown".to_owned(), |c| c.to_string())
            )
        }
        TaskTerminalReason::Exited {
            success: false,
            code,
        } => {
            format!(
                "failed (exit code {})",
                code.map_or("unknown".to_owned(), |c| c.to_string())
            )
        }
        TaskTerminalReason::Signalled { signal } => {
            format!("terminated by {} ({signal})", signal_name(*signal))
        }
        TaskTerminalReason::Cancelled => "cancelled".to_owned(),
        TaskTerminalReason::SpawnFailed(error) => format!("spawn failed: {error}"),
        TaskTerminalReason::Failed(error) => format!("failed: {error}"),
    };
    let output = completion
        .output
        .as_ref()
        .map(|output| {
            let stdout = rustcode_command::format_bounded_output(&output.stdout);
            let stderr = rustcode_command::format_bounded_output(&output.stderr);
            let mut text = String::new();
            if !stdout.is_empty() {
                text.push_str(&stdout);
            }
            if !stderr.is_empty() {
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str("stderr:\n");
                text.push_str(&stderr);
            }
            if text.is_empty() {
                "[no stdout or stderr was produced]".to_owned()
            } else {
                text
            }
        })
        .or_else(|| completion.error.clone())
        .unwrap_or_else(|| {
            if completion.output_log.is_some() {
                "[no in-memory output retained; inspect the captured log]".to_owned()
            } else {
                "[no output captured]".to_owned()
            }
        });
    format!(
        "Task '{}' {}. Started at {} ms; ended at {} ms. Command: {}. Output:\n{}{}{}",
        completion.id,
        status,
        completion.started_at_unix_ms,
        completion.ended_at_unix_ms,
        completion.command,
        output,
        completion
            .log_error
            .as_ref()
            .map_or_else(String::new, |error| format!(
                "\nLog capture stopped early: {error}"
            )),
        if completion.output_log.is_some() {
            format!(
                "\nCaptured log: manage_task action 'logs' for task '{}'.",
                completion.id
            )
        } else {
            String::new()
        }
    )
}

fn signal_name(signal: i32) -> &'static str {
    match signal {
        1 => "SIGHUP",
        2 => "SIGINT",
        3 => "SIGQUIT",
        6 => "SIGABRT",
        9 => "SIGKILL",
        13 => "SIGPIPE",
        14 => "SIGALRM",
        15 => "SIGTERM",
        _ => "signal",
    }
}

fn task_state_label(state: TaskState) -> &'static str {
    match state {
        TaskState::Starting => "STARTING",
        TaskState::Running { .. } => "RUNNING",
        TaskState::Terminating { .. } => "TERMINATING",
        TaskState::CancelRequested => "CANCEL REQUESTED",
    }
}

fn task_wait_hint(task_id: &str, notify_on_complete: bool, has_log: bool) -> String {
    let policy = if notify_on_complete {
        "A completion turn is enabled."
    } else {
        "Completion is silent; use manage_task action 'wait' when you need the result."
    };
    let log = if has_log {
        format!(" Full output is available with manage_task action 'logs' for '{task_id}'.")
    } else {
        String::new()
    };
    format!("{policy}{log}")
}

pub(crate) fn read_task_log(
    path: &std::path::Path,
    full: bool,
    tail_bytes: usize,
) -> Result<(String, usize, usize), String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file =
        std::fs::File::open(path).map_err(|error| format!("failed to read task log: {error}"))?;
    let total = file
        .metadata()
        .map_err(|error| format!("failed to inspect task log: {error}"))?
        .len() as usize;
    let start = if full {
        0
    } else {
        total.saturating_sub(tail_bytes)
    };
    file.seek(SeekFrom::Start(start as u64))
        .map_err(|error| format!("failed to seek task log: {error}"))?;
    let mut bytes = Vec::with_capacity(total.saturating_sub(start));
    file.take(total.saturating_sub(start) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("failed to read task log: {error}"))?;
    Ok((String::from_utf8_lossy(&bytes).into_owned(), start, total))
}

fn format_wait_result(task_id: &str, event: TaskEvent) -> String {
    match task_event_to_tool_output(event) {
        Some((_, _, output)) => {
            let status = if output.success {
                "finished successfully"
            } else {
                "finished"
            };
            format!("Task '{task_id}' {status}. Output:\n{}", output.content)
        }
        None => format!("Task '{task_id}' finished."),
    }
}

/// Task IDs named by `task_id` and `task_ids` together, in order and without
/// duplicates. An empty or blank field counts as absent, so an empty
/// `task_ids` sent alongside a valid `task_id` cannot hide it.
fn requested_task_ids(args: &Value) -> Vec<String> {
    let mut ids = Vec::<String>::new();
    let listed = args.get("task_ids").and_then(Value::as_array);
    for id in args
        .get("task_id")
        .into_iter()
        .chain(listed.into_iter().flatten())
        .filter_map(Value::as_str)
        .map(str::trim)
    {
        if !id.is_empty() && !ids.iter().any(|known| known == id) {
            ids.push(id.to_owned());
        }
    }
    ids
}

/// The one task a single-task action names, through either field.
fn single_task_id(args: &Value, action: &str) -> Result<String, String> {
    let mut ids = requested_task_ids(args);
    match ids.len() {
        0 => Err(format!("missing 'task_id' argument for {action} action")),
        1 => Ok(ids.remove(0)),
        _ => Err(format!(
            "'{action}' takes one task; pass a single 'task_id' (got {})",
            ids.join(", ")
        )),
    }
}

pub fn manage_task_tool(args: &Value) -> Result<String, String> {
    let action = args
        .get("action")
        .and_then(|a| a.as_str())
        .ok_or("missing 'action' argument (must be 'list', 'status', 'kill', or 'wait')")?;

    let session_id = get_active_session_id().unwrap_or_default();
    let manager = background_task_manager();
    let tasks = manager.list(&session_id);

    match action {
        "list" => {
            if tasks.is_empty() {
                return Ok("No running background tasks.".to_string());
            }
            let mut out = String::from("Running background tasks:\n");
            for info in &tasks {
                let elapsed = info.started_at.elapsed().as_secs();
                let pid_str = task_pid(info.state)
                    .map(|p| p.to_string())
                    .unwrap_or_else(|| "N/A".to_string());
                out.push_str(&format!(
                    "- TaskId: {}, State: {}, PID: {}, Runtime: {}s, Command: {} · notify={} · logs={}\n",
                    info.id,
                    task_state_label(info.state),
                    pid_str,
                    elapsed,
                    info.command,
                    if info.notify_on_complete { "on" } else { "off" },
                    if info.output_log.is_some() { "available" } else { "unavailable" }
                ));
            }
            out.push_str("\nUse manage_task action 'wait' with task_ids to return on the first completion in a set.");
            Ok(out.trim_end().to_string())
        }
        "status" => {
            let task_id = single_task_id(args, "status")?;
            let task_id = task_id.as_str();

            if let Some(info) = tasks.iter().find(|info| info.id.as_str() == task_id) {
                let elapsed = info.started_at.elapsed().as_secs();
                let pid_str = task_pid(info.state)
                    .map(|p| p.to_string())
                    .unwrap_or_else(|| "N/A".to_string());
                Ok(format!(
                    "TaskId: {}, Status: {}, PID: {}, Runtime: {}s, Command: {}\n{}",
                    task_id,
                    task_state_label(info.state),
                    pid_str,
                    elapsed,
                    info.command,
                    task_wait_hint(task_id, info.notify_on_complete, info.output_log.is_some())
                ))
            } else if let Some(completion) = manager.completion(&session_id, task_id) {
                Ok(format_completion_result(&completion))
            } else {
                Ok(format!(
                    "No retained task status for '{task_id}' in this session."
                ))
            }
        }
        "logs" => {
            let task_id = single_task_id(args, "logs")?;
            let task_id = task_id.as_str();
            let path = tasks
                .iter()
                .find(|task| task.id.as_str() == task_id)
                .and_then(|task| task.output_log.clone())
                .or_else(|| {
                    manager
                        .completion(&session_id, task_id)
                        .and_then(|task| task.output_log)
                });
            let Some(path) = path else {
                return Ok(format!(
                    "No captured task log for '{task_id}' in this session."
                ));
            };
            let full = args.get("full").and_then(parse_json_bool).unwrap_or(false);
            let limit = args
                .get("tail_bytes")
                .and_then(|value| value.as_u64())
                .unwrap_or(16_384)
                .clamp(1, 65_536) as usize;
            let (excerpt, start, total) = read_task_log(&path, full, limit)?;
            let prefix = if start > 0 {
                format!(
                    "Task '{}' log tail ({} of {} bytes):\n",
                    task_id,
                    total - start,
                    total
                )
            } else {
                format!("Task '{}' log ({} bytes):\n", task_id, total)
            };
            let capture_note = manager
                .completion(&session_id, task_id)
                .and_then(|completion| completion.log_error)
                .map_or_else(String::new, |error| {
                    format!("\n[log capture was incomplete: {error}]")
                });
            Ok(format!("{prefix}{excerpt}{capture_note}"))
        }
        "kill" => {
            let task_id = single_task_id(args, "kill")?;

            cancel_result_message(&task_id, manager.cancel_in_session(&session_id, &task_id))
        }
        "wait" => {
            let task_ids = requested_task_ids(args);
            if task_ids.is_empty() {
                return Err("missing 'task_id' or 'task_ids' argument for wait action".to_owned());
            }
            Ok(wait_for_background_tasks(
                manager,
                &session_id,
                &task_ids,
                wait_timeout(args),
            ))
        }
        _ => Err(format!(
            "Unknown action '{action}'. Supported actions: list, status, logs, kill, wait."
        )),
    }
}

fn cancel_result_message(task_id: &str, result: CancelResult) -> Result<String, String> {
    match result {
        CancelResult::Cancelled => Ok(format!("Task '{task_id}' terminated successfully.")),
        CancelResult::Requested => Ok(format!(
            "Task '{task_id}' termination requested; it will be cancelled when its process starts."
        )),
        CancelResult::Failed => Err(format!("Failed to terminate task '{task_id}'.")),
        CancelResult::AlreadyFinished | CancelResult::NotFound => {
            Err(format!("Task '{task_id}' not found."))
        }
    }
}

fn task_pid(state: TaskState) -> Option<u32> {
    match state {
        TaskState::Running { pid } => Some(pid),
        TaskState::Starting | TaskState::Terminating { .. } | TaskState::CancelRequested => None,
    }
}

fn terminate_background_pid(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let Ok(process_group) = i32::try_from(pid) else {
            return false;
        };
        if process_group <= 0 {
            return false;
        }
        return unsafe { libc::kill(-process_group, libc::SIGKILL) == 0 };
    }
    #[cfg(target_os = "windows")]
    {
        return std::process::Command::new("taskkill")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .status()
            .is_ok_and(|status| status.success());
    }
    #[allow(unreachable_code)]
    false
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct BackgroundStopResult {
    pub stopped: usize,
    pub requested: usize,
    pub failed: usize,
}

pub fn stop_background_tasks(session_id: &str) -> BackgroundStopResult {
    let summary = background_task_manager().cancel_session(session_id);
    BackgroundStopResult {
        stopped: summary.cancelled,
        requested: summary.requested,
        failed: summary.failed,
    }
}

#[cfg(test)]
#[path = "exec_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "exec_generation_verification_tests.rs"]
mod generation_verification_tests;
