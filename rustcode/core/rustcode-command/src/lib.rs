//! Dependency-neutral foreground shell execution.
//!
//! This crate owns only process lifecycle and bounded stdout/stderr capture.
//! Tool schemas, command authorization, workspace path resolution, and
//! background task orchestration stay in the application crate.

use std::collections::VecDeque;
use std::ffi::{OsStr, OsString};
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

mod shell;

pub use shell::{
    ShellArguments, ShellKind, command_length_error, detached_command, detached_command_with_log,
    host_shell, powershell_script, select_windows_shell, shell_arguments, shell_label,
};

/// Maximum bytes retained for each output stream.
pub const MAX_OUTPUT_BYTES: usize = 100_000;
const CAPTURE_HEAD_BYTES: usize = MAX_OUTPUT_BYTES * 3 / 10;
const CAPTURE_TAIL_BYTES: usize = MAX_OUTPUT_BYTES - CAPTURE_HEAD_BYTES;

/// A fully resolved command request. Callers resolve aliases such as
/// `sandbox` and inject the effective environment before crossing this seam.
#[derive(Clone, Debug)]
pub struct CommandRequest {
    pub command: String,
    /// Original shell text used to interpret exit metadata when `command` is
    /// wrapped by an operating-system sandbox launcher.
    pub status_command: Option<String>,
    /// Marks a shell command whose first process is an operating-system
    /// sandbox launcher. Startup-sensitive environment must not run in the
    /// outer shell before that launcher begins.
    pub sandboxed_shell: bool,
    pub cwd: Option<PathBuf>,
    pub env: Vec<(OsString, OsString)>,
    pub timeout: Duration,
    /// Background callers request a process group so they can terminate the
    /// shell and its descendants from the application-owned task manager.
    pub process_group: bool,
    /// File descriptors explicitly inherited by the command process.
    /// Linux bubblewrap uses this only to read a seccomp policy at startup.
    pub inherited_fds: Vec<Arc<std::fs::File>>,
}

impl PartialEq for CommandRequest {
    fn eq(&self, other: &Self) -> bool {
        self.command == other.command
            && self.status_command == other.status_command
            && self.sandboxed_shell == other.sandboxed_shell
            && self.cwd == other.cwd
            && self.env == other.env
            && self.timeout == other.timeout
            && self.process_group == other.process_group
            && self.inherited_fds.len() == other.inherited_fds.len()
            && self
                .inherited_fds
                .iter()
                .zip(&other.inherited_fds)
                .all(|(left, right)| Arc::ptr_eq(left, right))
    }
}

impl Eq for CommandRequest {}

/// Callback invoked as bytes arrive from stdout or stderr.
pub type ProgressCallback = Arc<dyn Fn(&[u8], bool) + Send + Sync + 'static>;

/// Callback invoked immediately after the child process is spawned. The root
/// background-task adapter uses this to publish the PID without moving its
/// task registry into this crate.
pub type StartedCallback = Arc<dyn Fn(u32) + Send + Sync + 'static>;

/// Callback polled while a foreground process is running. Returning `true`
/// requests termination of the process and its descendants.
pub type CancellationCallback = Arc<dyn Fn() -> bool + Send + Sync + 'static>;

/// Bounded output retained from one process stream.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CapturedOutput {
    bytes: Vec<u8>,
    total_bytes: usize,
}

impl CapturedOutput {
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }

    pub fn captured_len(&self) -> usize {
        self.bytes.len()
    }

    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }

    pub fn is_truncated(&self) -> bool {
        self.total_bytes > MAX_OUTPUT_BYTES
    }
}

/// Result of a completed process.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommandOutput {
    pub success: bool,
    pub exit_code: Option<i32>,
    /// The native terminating signal, or the signal encoded by a pipefail
    /// status such as 141 (SIGPIPE).
    pub signal: Option<i32>,
    /// True when SIGPIPE came from a downstream pipeline consumer stopping
    /// after receiving the requested amount of output.
    pub downstream_consumer_terminated: bool,
    pub stdout: CapturedOutput,
    pub stderr: CapturedOutput,
}

#[derive(Default)]
struct BoundedOutput {
    head: Vec<u8>,
    tail: VecDeque<u8>,
    total_bytes: usize,
}

impl BoundedOutput {
    fn push(&mut self, bytes: &[u8]) {
        self.total_bytes = self.total_bytes.saturating_add(bytes.len());

        let head_remaining = CAPTURE_HEAD_BYTES.saturating_sub(self.head.len());
        let head_len = head_remaining.min(bytes.len());
        self.head.extend_from_slice(&bytes[..head_len]);

        for byte in &bytes[head_len..] {
            if self.tail.len() == CAPTURE_TAIL_BYTES {
                self.tail.pop_front();
            }
            self.tail.push_back(*byte);
        }
    }

    fn finish(self) -> CapturedOutput {
        let mut bytes = Vec::with_capacity(self.head.len() + self.tail.len());
        bytes.extend_from_slice(&self.head);
        bytes.extend(self.tail);
        CapturedOutput {
            bytes,
            total_bytes: self.total_bytes,
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn shell_command(command: &str) -> Command {
    let bash = std::path::Path::new("/bin/bash");
    let mut cmd = if bash.is_file() {
        hidden_command(bash)
    } else {
        hidden_command("sh")
    };
    if bash.is_file() {
        cmd.args(["-o", "pipefail", "-c", command]);
    } else {
        cmd.args(["-c", command]);
    }
    cmd
}

#[cfg(target_os = "windows")]
fn shell_command(command: &str) -> Command {
    use std::os::windows::process::CommandExt;

    let (kind, program) = shell::windows_shell();
    let mut cmd = hidden_command(program);
    match shell_arguments(*kind, command) {
        ShellArguments::Escaped(arguments) => {
            cmd.args(arguments);
        }
        ShellArguments::Raw(tail) => {
            cmd.raw_arg(tail);
        }
    }
    cmd
}

fn build_command(request: &CommandRequest) -> Command {
    build_command_with_environment(request, None)
}

fn build_command_with_environment(
    request: &CommandRequest,
    allowlist: Option<&[String]>,
) -> Command {
    let mut command = shell_command(&request.command);
    if request.sandboxed_shell || allowlist.is_some() {
        command.env_clear();
        for (name, value) in std::env::vars_os() {
            let allowed = allowlist.is_none_or(|allowlist| {
                allowlist
                    .iter()
                    .any(|allowed_name| name == OsStr::new(allowed_name))
            });
            if allowed && (!request.sandboxed_shell || !is_unsafe_pre_sandbox_environment(&name)) {
                command.env(name, value);
            }
        }
    }
    command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null());
    if let Some(cwd) = &request.cwd {
        command.current_dir(cwd);
    }
    for (key, value) in &request.env {
        command.env(key, value);
    }
    #[cfg(unix)]
    if request.process_group || !request.inherited_fds.is_empty() {
        use std::os::unix::process::CommandExt;
        if request.process_group {
            command.process_group(0);
        }
        let inherited_fds = request
            .inherited_fds
            .iter()
            .map(|file| {
                use std::os::fd::AsRawFd;
                file.as_raw_fd()
            })
            .collect::<Vec<_>>();
        // SAFETY: this child hook only changes close-on-exec flags on caller
        // owned descriptors before exec. The Arc<File>s stay alive because
        // run_* borrows CommandRequest until the child completes.
        unsafe {
            command.pre_exec(move || {
                for fd in &inherited_fds {
                    let flags = libc::fcntl(*fd, libc::F_GETFD);
                    if flags == -1
                        || libc::fcntl(*fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC) == -1
                    {
                        return Err(std::io::Error::last_os_error());
                    }
                }
                Ok(())
            });
        }
    }
    command
}

/// Run a resolved command with the existing timeout and output semantics.
pub fn run_with_timeout(
    request: &CommandRequest,
    progress: Option<ProgressCallback>,
) -> Result<CommandOutput, String> {
    run_internal(request, Some(request.timeout), progress, None, None)
}

/// Run a resolved command with timeout semantics and cooperative cancellation.
pub fn run_with_timeout_cancellable(
    request: &CommandRequest,
    progress: Option<ProgressCallback>,
    cancellation: Option<CancellationCallback>,
) -> Result<CommandOutput, String> {
    run_internal(request, Some(request.timeout), progress, None, cancellation)
}

/// Scheduled commands inherit only explicitly recorded environment names.
/// Ordinary foreground and background callers retain their existing behavior.
pub fn run_with_timeout_cancellable_env(
    request: &CommandRequest,
    progress: Option<ProgressCallback>,
    cancellation: Option<CancellationCallback>,
    allowlist: &[String],
) -> Result<CommandOutput, String> {
    if request.sandboxed_shell
        && let Some(name) = allowlist
            .iter()
            .find(|name| is_unsafe_pre_sandbox_environment(std::ffi::OsStr::new(name)))
    {
        return Err(format!(
            "sandboxed shell refuses startup environment variable '{}' in the scheduled environment allowlist; command was not run",
            name
        ));
    }
    run_command_internal(
        request,
        Some(request.timeout),
        progress,
        None,
        cancellation,
        build_command_with_environment(request, Some(allowlist)),
    )
}

/// Callback polled while a foreground process is running. Returning `true`
/// hands the still-running process back to the caller instead of waiting.
pub type HandoffCallback = Arc<dyn Fn() -> bool + Send + Sync + 'static>;

/// How a run that may be handed off ended.
pub enum RunOutcome {
    Finished(CommandOutput),
    /// The handoff callback fired first; the process is still running.
    HandedOff(RunningCommand),
}

/// A process handed off mid-run. Its output readers keep draining, so
/// nothing printed before or after the handoff is lost.
pub struct RunningCommand {
    child: std::process::Child,
    status: Option<std::process::ExitStatus>,
    stdout: thread::JoinHandle<BoundedOutput>,
    stderr: thread::JoinHandle<BoundedOutput>,
    status_command: String,
}

impl RunningCommand {
    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    /// Block until the process exits and its output is drained. No timeout
    /// applies: the caller stops the process through its process group.
    pub fn wait(mut self) -> Result<CommandOutput, String> {
        let status = match self.status {
            Some(status) => status,
            None => self
                .child
                .wait()
                .map_err(|e| format!("failed to wait on process: {e}"))?,
        };
        Ok(finished_output(
            status,
            self.stdout,
            self.stderr,
            &self.status_command,
        ))
    }
}

/// Run like [`run_with_timeout_cancellable`], but return the running process
/// to the caller as soon as `handoff` reports true.
pub fn run_with_timeout_or_handoff(
    request: &CommandRequest,
    progress: Option<ProgressCallback>,
    cancellation: Option<CancellationCallback>,
    handoff: HandoffCallback,
) -> Result<RunOutcome, String> {
    run_command_outcome(
        request,
        Some(request.timeout),
        progress,
        None,
        cancellation,
        Some(handoff),
        build_command(request),
    )
}

/// Run a resolved command until it exits. This is retained for the root
/// background adapter, whose existing behavior has no command timeout.
pub fn run_until_exit(
    request: &CommandRequest,
    progress: Option<ProgressCallback>,
    started: Option<StartedCallback>,
) -> Result<CommandOutput, String> {
    run_internal(request, None, progress, started, None)
}

fn run_internal(
    request: &CommandRequest,
    timeout: Option<Duration>,
    progress: Option<ProgressCallback>,
    started: Option<StartedCallback>,
    cancellation: Option<CancellationCallback>,
) -> Result<CommandOutput, String> {
    run_command_internal(
        request,
        timeout,
        progress,
        started,
        cancellation,
        build_command(request),
    )
}

fn run_command_internal(
    request: &CommandRequest,
    timeout: Option<Duration>,
    progress: Option<ProgressCallback>,
    started: Option<StartedCallback>,
    cancellation: Option<CancellationCallback>,
    command: Command,
) -> Result<CommandOutput, String> {
    match run_command_outcome(
        request,
        timeout,
        progress,
        started,
        cancellation,
        None,
        command,
    )? {
        RunOutcome::Finished(output) => Ok(output),
        RunOutcome::HandedOff(running) => running.wait(),
    }
}

fn run_command_outcome(
    request: &CommandRequest,
    timeout: Option<Duration>,
    progress: Option<ProgressCallback>,
    started: Option<StartedCallback>,
    cancellation: Option<CancellationCallback>,
    handoff: Option<HandoffCallback>,
    mut command: Command,
) -> Result<RunOutcome, String> {
    if request.sandboxed_shell
        && let Some((name, _)) = request
            .env
            .iter()
            .find(|(name, _)| is_unsafe_pre_sandbox_environment(name))
    {
        return Err(format!(
            "sandboxed shell refuses explicit startup environment variable '{}'; command was not run",
            name.to_string_lossy()
        ));
    }

    if let Some(error) = command_length_error(host_shell(), &request.command) {
        return Err(error);
    }

    let mut child = command
        .spawn()
        .map_err(|e| format!("failed to spawn process: {e}"))?;
    let start = Instant::now();
    if let Some(callback) = started {
        callback(child.id());
    }
    let child_stdout = child.stdout.take().ok_or("no stdout pipe")?;
    let child_stderr = child.stderr.take().ok_or("no stderr pipe")?;

    let status_command = request
        .status_command
        .as_deref()
        .unwrap_or(&request.command);
    let stdout_progress = progress.clone();
    let out_handle = spawn_output_reader(child_stdout, stdout_progress, false);
    let err_handle = spawn_output_reader(child_stderr, progress, true);

    let status = if let Some(timeout) = timeout {
        loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) => {
                    if cancellation.as_ref().is_some_and(|callback| callback()) {
                        terminate_process_tree(&mut child, request.process_group);
                        return Err("command cancelled by user".to_string());
                    }
                    if handoff.as_ref().is_some_and(|callback| callback()) {
                        return Ok(RunOutcome::HandedOff(RunningCommand {
                            child,
                            status: None,
                            stdout: out_handle,
                            stderr: err_handle,
                            status_command: status_command.to_owned(),
                        }));
                    }
                    if start.elapsed() >= timeout {
                        terminate_process_tree(&mut child, request.process_group);
                        return Err(format!(
                            "command timed out after {} ms and was killed",
                            timeout.as_millis()
                        ));
                    }
                    thread::sleep(Duration::from_millis(20));
                }
                Err(e) => return Err(format!("failed to wait on process: {e}")),
            }
        }
    } else {
        child
            .wait()
            .map_err(|e| format!("failed to wait on process: {e}"))?
    };

    // Descendants can retain stdout/stderr after the shell exits. Include pipe
    // draining in the hard timeout instead of blocking forever in join().
    while !out_handle.is_finished() || !err_handle.is_finished() {
        if cancellation.as_ref().is_some_and(|callback| callback()) {
            terminate_process_tree(&mut child, request.process_group);
            return Err("command cancelled by user".to_string());
        }
        // The shell is gone but a descendant still holds the pipes.
        if handoff.as_ref().is_some_and(|callback| callback()) {
            return Ok(RunOutcome::HandedOff(RunningCommand {
                child,
                status: Some(status),
                stdout: out_handle,
                stderr: err_handle,
                status_command: status_command.to_owned(),
            }));
        }
        if let Some(timeout) = timeout {
            if start.elapsed() >= timeout {
                terminate_process_tree(&mut child, request.process_group);
                return Err(format!(
                    "command timed out after {} ms and was killed",
                    timeout.as_millis()
                ));
            }
        }
        thread::sleep(Duration::from_millis(20));
    }
    Ok(RunOutcome::Finished(finished_output(
        status,
        out_handle,
        err_handle,
        status_command,
    )))
}

fn finished_output(
    status: std::process::ExitStatus,
    stdout: thread::JoinHandle<BoundedOutput>,
    stderr: thread::JoinHandle<BoundedOutput>,
    status_command: &str,
) -> CommandOutput {
    let stdout = stdout.join().unwrap_or_default().finish();
    let stderr = stderr.join().unwrap_or_default().finish();
    let signal = terminating_signal(&status, status_command);
    let downstream_consumer_terminated = is_downstream_consumer_termination(signal, status_command);
    CommandOutput {
        success: status.success() || downstream_consumer_terminated,
        exit_code: status.code(),
        signal,
        downstream_consumer_terminated,
        stdout,
        stderr,
    }
}

fn is_unsafe_pre_sandbox_environment(name: &std::ffi::OsStr) -> bool {
    let name = name.to_string_lossy();
    matches!(name.as_ref(), "BASH_ENV" | "ENV" | "SHELLOPTS" | "BASHOPTS")
        || name.starts_with("BASH_FUNC_")
        || name.starts_with("LD_")
        || name.starts_with("DYLD_")
}

#[cfg(unix)]
fn terminating_signal(status: &std::process::ExitStatus, command: &str) -> Option<i32> {
    use std::os::unix::process::ExitStatusExt;

    status.signal().or_else(|| {
        // With bash's `pipefail`, an upstream process killed by SIGPIPE is
        // reported by the shell as 128 + SIGPIPE rather than as a native
        // signal on the shell's ExitStatus.
        (status.code() == Some(128 + libc::SIGPIPE) && has_shell_pipeline(command))
            .then_some(libc::SIGPIPE)
    })
}

#[cfg(target_os = "windows")]
fn terminating_signal(_status: &std::process::ExitStatus, _command: &str) -> Option<i32> {
    None
}

fn is_downstream_consumer_termination(signal: Option<i32>, command: &str) -> bool {
    #[cfg(unix)]
    {
        signal == Some(libc::SIGPIPE) && has_shell_pipeline(command)
    }
    #[cfg(target_os = "windows")]
    {
        let _ = (signal, command);
        false
    }
}

fn has_shell_pipeline(command: &str) -> bool {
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
        if byte != b'|' || single_quote || double_quote {
            continue;
        }

        let previous = index.checked_sub(1).and_then(|i| bytes.get(i)).copied();
        let next = bytes.get(index + 1).copied();
        if previous != Some(b'|') && next != Some(b'|') {
            return true;
        }
    }
    false
}

fn terminate_process_tree(child: &mut std::process::Child, process_group: bool) {
    #[cfg(unix)]
    if process_group {
        // The shell is created as its own process-group leader. A negative PID
        // targets that group, including descendants that outlive the shell.
        if let Ok(group_id) = libc::pid_t::try_from(child.id())
            && group_id > 0
        {
            // Best effort: wait below still reaps the direct child if it has
            // already exited or the group was already gone.
            unsafe {
                libc::kill(-group_id, libc::SIGKILL);
            }
        }
    }

    #[cfg(windows)]
    {
        // taskkill's tree flag covers descendants even when the shell did not
        // create a Windows process group of its own.
        let _ = hidden_command("taskkill")
            .args(["/F", "/T", "/PID", &child.id().to_string()])
            .status();
    }

    let _ = child.kill();
    let _ = child.wait();
}

fn spawn_output_reader<R: Read + Send + 'static>(
    mut reader: R,
    progress: Option<ProgressCallback>,
    is_stderr: bool,
) -> thread::JoinHandle<BoundedOutput> {
    thread::spawn(move || {
        let mut output = BoundedOutput::default();
        let mut chunk = [0u8; 4096];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(read) => {
                    if let Some(callback) = progress.as_ref() {
                        callback(&chunk[..read], is_stderr);
                    }
                    output.push(&chunk[..read]);
                }
            }
        }
        output
    })
}

/// Format bounded output with the same head/tail marker used by RustCode's
/// existing command tool.
pub fn format_bounded_output(output: &CapturedOutput) -> String {
    if !output.is_truncated() {
        return String::from_utf8_lossy(&output.bytes).to_string();
    }

    let head_len = CAPTURE_HEAD_BYTES.min(output.bytes.len());
    let tail_len = output.bytes.len().saturating_sub(head_len);
    let head = String::from_utf8_lossy(&output.bytes[..head_len]);
    let tail = String::from_utf8_lossy(&output.bytes[head_len..]);
    format!(
        "{head}\n... (truncated, {} bytes total — showing first {head_len} and last {tail_len} bytes) ...\n{tail}\n",
        output.total_bytes
    )
}

#[cfg(test)]
mod tests {
    use super::{
        CancellationCallback, CommandRequest, HandoffCallback, MAX_OUTPUT_BYTES, ProgressCallback,
        RunOutcome, StartedCallback, format_bounded_output, run_until_exit, run_with_timeout,
        run_with_timeout_cancellable, run_with_timeout_cancellable_env,
        run_with_timeout_or_handoff,
    };
    use std::ffi::OsString;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread;
    use std::time::Duration;

    static MARKER_SEQUENCE: AtomicU64 = AtomicU64::new(1);

    struct MarkerCleanup(PathBuf);

    impl Drop for MarkerCleanup {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "rustcode-command-test-{}-{}",
                std::process::id(),
                MARKER_SEQUENCE.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }

        fn path(&self) -> &std::path::Path {
            &self.0
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn request(command: &str) -> CommandRequest {
        CommandRequest {
            command: command.to_owned(),
            status_command: None,
            sandboxed_shell: false,
            cwd: None,
            env: Vec::new(),
            timeout: Duration::from_secs(5),
            process_group: false,
            inherited_fds: Vec::new(),
        }
    }

    #[cfg(unix)]
    #[test]
    fn handed_off_command_keeps_running_and_keeps_all_of_its_output() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let seen = Arc::new(AtomicBool::new(false));
        let progress_seen = Arc::clone(&seen);
        let progress: ProgressCallback = Arc::new(move |_, _| {
            progress_seen.store(true, Ordering::Relaxed);
        });
        // Hand off once the first line has arrived, well before the exit.
        let handoff: HandoffCallback = Arc::new(move || seen.load(Ordering::Relaxed));
        let request = CommandRequest {
            timeout: Duration::from_millis(600),
            ..request("printf 'before\\n'; sleep 1; printf 'after\\n'; exit 3")
        };

        let outcome = run_with_timeout_or_handoff(&request, Some(progress), None, handoff).unwrap();
        let RunOutcome::HandedOff(running) = outcome else {
            panic!("the command should be handed off while it sleeps");
        };
        assert!(running.pid() > 0);
        // The foreground timeout no longer applies after the hand-off.
        let output = running.wait().unwrap();
        assert_eq!(output.exit_code, Some(3));
        assert_eq!(
            String::from_utf8_lossy(output.stdout.bytes()),
            "before\nafter\n"
        );
    }

    #[cfg(unix)]
    #[test]
    fn explicitly_inherited_file_descriptor_reaches_shell_child() {
        use std::os::fd::AsRawFd;

        let file = Arc::new(std::fs::File::open("/dev/null").unwrap());
        let fd = file.as_raw_fd();
        let request = CommandRequest {
            command: format!("test -r /dev/fd/{fd}"),
            inherited_fds: vec![file],
            ..request("")
        };
        let output = run_with_timeout(&request, None).unwrap();
        assert!(output.success);
    }

    #[cfg(unix)]
    #[test]
    fn sandboxed_shell_rejects_explicit_startup_environment() {
        let directory = TestDirectory::new();
        let startup = directory.path().join("startup.sh");
        let marker = directory.path().join("outside-marker");
        std::fs::write(&startup, format!("touch {}\n", marker.display())).unwrap();
        for name in [
            "BASH_ENV",
            "ENV",
            "SHELLOPTS",
            "BASHOPTS",
            "BASH_FUNC_probe%%",
            "LD_PRELOAD",
            "LD_AUDIT",
            "DYLD_INSERT_LIBRARIES",
            "DYLD_LIBRARY_PATH",
        ] {
            let mut request = request("printf should-not-run");
            request.sandboxed_shell = true;
            request.env.push((
                OsString::from(name),
                if name == "BASH_ENV" {
                    startup.as_os_str().to_owned()
                } else {
                    OsString::from("unsafe")
                },
            ));

            let error = run_with_timeout(&request, None).unwrap_err();

            assert!(error.contains(name), "{error}");
            assert!(error.contains("sandbox"), "{error}");
            assert!(error.contains("command was not run"), "{error}");
            assert!(
                !marker.exists(),
                "unsafe startup script ran before rejection"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn sandboxed_scheduled_shell_rejects_startup_environment_allowlist() {
        let request = CommandRequest {
            sandboxed_shell: true,
            ..request("printf should-not-run")
        };

        let error =
            run_with_timeout_cancellable_env(&request, None, None, &["BASH_ENV".to_owned()])
                .unwrap_err();

        assert!(error.contains("BASH_ENV"), "{error}");
        assert!(error.contains("scheduled environment allowlist"), "{error}");
        assert!(error.contains("command was not run"), "{error}");
    }

    #[cfg(unix)]
    #[test]
    fn sandboxed_shell_preserves_ordinary_environment_overrides() {
        let mut request = request("printf '%s' \"$RUSTCODE_SANDBOX_ENV_TEST\"");
        request.sandboxed_shell = true;
        request.env.push((
            OsString::from("RUSTCODE_SANDBOX_ENV_TEST"),
            OsString::from("forwarded"),
        ));

        let output = run_with_timeout(&request, None).unwrap();

        assert!(output.success);
        assert_eq!(output.stdout.bytes(), b"forwarded");
    }

    #[cfg(unix)]
    #[test]
    fn sandboxed_shell_does_not_source_ambient_bash_env_before_wrapper() {
        const CHILD_MARKER_ENV: &str = "RUSTCODE_COMMAND_STARTUP_TEST_MARKER";
        const CHILD_MODE_ENV: &str = "RUSTCODE_COMMAND_STARTUP_TEST_CHILD";

        if let Some(marker) = std::env::var_os(CHILD_MARKER_ENV) {
            let mut request = request("printf shell-ran");
            request.sandboxed_shell = true;
            let output = run_with_timeout(&request, None).unwrap();
            assert!(output.success);
            assert_eq!(output.stdout.bytes(), b"shell-ran");
            assert!(!PathBuf::from(marker).exists());
            return;
        }

        let directory = TestDirectory::new();
        let startup = directory.path().join("startup.sh");
        let marker = directory.path().join("outside-marker");
        std::fs::write(&startup, format!("touch {}\n", marker.display())).unwrap();

        let status = crate::hidden_command(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "tests::sandboxed_shell_does_not_source_ambient_bash_env_before_wrapper",
                "--nocapture",
            ])
            .env(CHILD_MODE_ENV, "1")
            .env(CHILD_MARKER_ENV, &marker)
            .env("BASH_ENV", &startup)
            .status()
            .unwrap();

        assert!(status.success());
        assert!(
            !marker.exists(),
            "ambient BASH_ENV ran before wrapper execution"
        );
    }

    #[cfg(unix)]
    #[test]
    fn sandboxed_shell_does_not_import_ambient_bash_functions() {
        const CHILD_MARKER_ENV: &str = "RUSTCODE_COMMAND_FUNCTION_TEST_MARKER";
        const CHILD_MODE_ENV: &str = "RUSTCODE_COMMAND_FUNCTION_TEST_CHILD";

        if let Some(marker) = std::env::var_os(CHILD_MARKER_ENV) {
            let mut request = request("rustcode_outside_probe");
            request.sandboxed_shell = true;
            let output = run_with_timeout(&request, None).unwrap();
            assert!(
                !output.success,
                "startup function remained visible to shell"
            );
            assert!(!PathBuf::from(marker).exists());
            return;
        }

        let directory = TestDirectory::new();
        let marker = directory.path().join("outside-marker");
        let function_name = "BASH_FUNC_rustcode_outside_probe%%";
        let function_body = format!("() {{ touch {}; }}", marker.display());

        let status = crate::hidden_command(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "tests::sandboxed_shell_does_not_import_ambient_bash_functions",
                "--nocapture",
            ])
            .env(CHILD_MODE_ENV, "1")
            .env(CHILD_MARKER_ENV, &marker)
            .env(function_name, function_body)
            .status()
            .unwrap();

        assert!(status.success());
        assert!(!marker.exists(), "ambient exported function was imported");
    }

    #[test]
    fn shell_preserves_pipefail_and_chaining() {
        #[cfg(not(target_os = "windows"))]
        {
            let output = run_with_timeout(&request("false | tail -n 1"), None).unwrap();
            assert!(!output.success);
            assert_eq!(output.exit_code, Some(1));
        }
    }

    #[cfg(unix)]
    #[test]
    fn downstream_sigpipe_is_explicit_and_not_a_command_failure() {
        let output = run_with_timeout(&request("yes | head -n 1"), None).unwrap();

        assert!(output.success);
        assert_eq!(output.exit_code, Some(141));
        assert_eq!(output.signal, Some(libc::SIGPIPE));
        assert!(output.downstream_consumer_terminated);
    }

    #[cfg(unix)]
    #[test]
    fn wrapped_command_uses_original_shell_text_for_sigpipe_classification() {
        let original = "yes | head -n 1";
        let wrapped = format!("/bin/bash -o pipefail -c '{}'", original);
        let request = CommandRequest {
            command: wrapped,
            status_command: Some(original.to_owned()),
            ..request("")
        };

        let output = run_with_timeout(&request, None).unwrap();

        assert!(output.success);
        assert_eq!(output.exit_code, Some(141));
        assert_eq!(output.signal, Some(libc::SIGPIPE));
        assert!(output.downstream_consumer_terminated);
    }

    #[cfg(unix)]
    #[test]
    fn encoded_signal_without_a_pipeline_remains_an_exit_code() {
        let output = run_with_timeout(&request("exit 141"), None).unwrap();

        assert!(!output.success);
        assert_eq!(output.exit_code, Some(141));
        assert_eq!(output.signal, None);
        assert!(!output.downstream_consumer_terminated);
    }

    #[cfg(unix)]
    #[test]
    fn native_signal_is_separate_from_exit_code() {
        let output = run_with_timeout(&request("kill -TERM $$"), None).unwrap();

        assert!(!output.success);
        assert_eq!(output.exit_code, None);
        assert_eq!(output.signal, Some(libc::SIGTERM));
        assert!(!output.downstream_consumer_terminated);
    }

    #[test]
    fn explicit_environment_is_visible_to_the_shell() {
        #[cfg(not(target_os = "windows"))]
        {
            let mut command = request("printf '%s' \"$RUSTCODE_COMMAND_TEST\"");
            command.env.push((
                OsString::from("RUSTCODE_COMMAND_TEST"),
                OsString::from("present"),
            ));
            let output = run_with_timeout(&command, None).unwrap();
            assert_eq!(output.stdout.bytes(), b"present");
        }
    }

    #[test]
    fn invalid_working_directory_returns_spawn_error() {
        let mut command = request("true");
        command.cwd = Some(PathBuf::from("/definitely/not/a/rustcode-directory"));
        let error = run_with_timeout(&command, None).unwrap_err();
        assert!(error.starts_with("failed to spawn process:"), "{error}");
    }

    #[test]
    fn timeout_returns_the_existing_error_without_result_output() {
        #[cfg(not(target_os = "windows"))]
        {
            let mut command = request("sleep 1");
            command.timeout = Duration::from_millis(1);
            let error = run_with_timeout(&command, None).unwrap_err();
            assert_eq!(error, "command timed out after 1 ms and was killed");
        }
    }

    #[test]
    fn output_capture_is_bounded_and_keeps_both_ends() {
        #[cfg(not(target_os = "windows"))]
        {
            let output = run_with_timeout(
                &request("printf 'START_MARKER'; head -c 200000 /dev/zero; printf 'END_MARKER'"),
                None,
            )
            .unwrap();
            assert!(output.stdout.captured_len() <= MAX_OUTPUT_BYTES);
            assert!(output.stdout.is_truncated());
            assert!(output.stdout.total_bytes() > output.stdout.captured_len());
            let formatted = format_bounded_output(&output.stdout);
            assert!(formatted.contains("START_MARKER"));
            assert!(formatted.contains("END_MARKER"));
        }
    }

    #[test]
    fn progress_reports_stdout_and_stderr_chunks() {
        #[cfg(not(target_os = "windows"))]
        {
            let events = Arc::new(Mutex::new(Vec::new()));
            let captured = Arc::clone(&events);
            let callback: ProgressCallback = Arc::new(move |bytes, stderr| {
                captured.lock().unwrap().push((bytes.to_vec(), stderr));
            });
            run_with_timeout(&request("printf out; printf err >&2"), Some(callback)).unwrap();
            let events = events.lock().unwrap();
            assert!(
                events
                    .iter()
                    .any(|(bytes, stderr)| !stderr && bytes == b"out")
            );
            assert!(
                events
                    .iter()
                    .any(|(bytes, stderr)| *stderr && bytes == b"err")
            );
        }
    }

    #[test]
    fn started_callback_receives_the_child_pid() {
        let pid = Arc::new(AtomicU32::new(0));
        let captured = Arc::clone(&pid);
        let callback: StartedCallback = Arc::new(move |child_pid| {
            captured.store(child_pid, Ordering::Relaxed);
        });
        run_until_exit(&request("true"), None, Some(callback)).unwrap();
        assert!(pid.load(Ordering::Relaxed) > 0);
    }

    #[test]
    fn captured_output_handles_non_utf8_bytes() {
        #[cfg(not(target_os = "windows"))]
        {
            let output = run_with_timeout(&request("printf '\\377'"), None).unwrap();
            assert_eq!(output.stdout.bytes(), &[255]);
        }
    }

    #[test]
    fn cancellation_returns_once_and_kills_the_process_group() {
        #[cfg(not(target_os = "windows"))]
        {
            let cancelled = Arc::new(AtomicBool::new(false));
            let trigger = Arc::clone(&cancelled);
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(30));
                trigger.store(true, Ordering::Release);
            });
            let callback: CancellationCallback =
                Arc::new(move || cancelled.load(Ordering::Acquire));
            let marker = std::env::temp_dir().join(format!(
                "rustcode-command-cancel-marker-{}-{}",
                std::process::id(),
                MARKER_SEQUENCE.fetch_add(1, Ordering::Relaxed)
            ));
            let _cleanup = MarkerCleanup(marker.clone());
            let mut command = request(&format!(
                "(sleep 0.3; printf descendant > {}) & wait",
                marker.display()
            ));
            command.process_group = true;
            let error = run_with_timeout_cancellable(&command, None, Some(callback)).unwrap_err();
            assert_eq!(error, "command cancelled by user");
            thread::sleep(Duration::from_millis(400));
            assert!(!marker.exists());
        }
    }

    #[test]
    fn timeout_kills_descendants_with_the_process_group() {
        #[cfg(not(target_os = "windows"))]
        {
            let marker = format!(
                "/tmp/rustcode-command-timeout-marker-{}",
                std::process::id()
            );
            let _ = std::fs::remove_file(&marker);
            let mut command = request(&format!("(sleep 0.3; printf descendant > {marker}) & wait"));
            command.process_group = true;
            command.timeout = Duration::from_millis(30);
            let error = run_with_timeout(&command, None).unwrap_err();
            assert_eq!(error, "command timed out after 30 ms and was killed");
            thread::sleep(Duration::from_millis(400));
            assert!(!std::path::Path::new(&marker).exists());
            let _ = std::fs::remove_file(marker);
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_process_tree_path_compiles_and_runs() {
        let mut command = request("exit 0");
        command.process_group = true;
        assert!(run_with_timeout(&command, None).unwrap().success);
    }
}

/// Hide a non-interactive child console on Windows.
pub fn hide_console_window(command: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = command;
}

/// Construct a non-interactive command without opening a console window.
pub fn hidden_command(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
    let mut command = std::process::Command::new(program);
    hide_console_window(&mut command);
    command
}

/// Let a background process outlive whoever started it: its own session on
/// Unix, so the terminal's hangup does not reach it; on Windows its own
/// process group, so the console's Ctrl+C does not, and no console window.
pub fn detach_command(command: &mut std::process::Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        // SAFETY: setsid is async-signal-safe and the callback accesses no shared state.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        const WINDOWS_DETACH_FLAGS: u32 = 0x0000_0200 | 0x0800_0000;
        command.creation_flags(WINDOWS_DETACH_FLAGS);
    }
}
