//! Starting and stopping a harness process. Each runs in its own process
//! group in the thread's working directory; its stderr goes to the thread's
//! debug log. Killing a harness kills its whole group, so tools it started
//! go with it.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use tokio::io::AsyncBufReadExt;
use tokio::process::{Child, ChildStdin, ChildStdout};

#[cfg(windows)]
#[path = "job.rs"]
mod job;
#[path = "orphans.rs"]
pub(crate) mod orphans;

/// Which harness a process group runs, and for which thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Owner {
    pub(crate) harness: String,
    pub(crate) thread: Option<String>,
}

/// Process groups of running harnesses, killed when the engine stops.
fn live_groups() -> &'static Mutex<HashMap<i32, Owner>> {
    static GROUPS: OnceLock<Mutex<HashMap<i32, Owner>>> = OnceLock::new();
    GROUPS.get_or_init(Default::default)
}

/// The process ids of the harnesses this engine runs: each leads its own group.
pub(crate) fn live_leaders() -> HashSet<u32> {
    live_owners().into_keys().collect()
}

/// [`live_leaders`], each with what it runs.
pub(crate) fn live_owners() -> HashMap<u32, Owner> {
    live_groups()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .iter()
        .filter_map(|(group, owner)| Some((u32::try_from(*group).ok()?, owner.clone())))
        .collect()
}

pub(crate) struct HarnessProcess {
    child: Mutex<Option<Child>>,
    group: Option<i32>,
    #[cfg(windows)]
    job: Option<job::Job>,
    /// The child's last stderr lines, so a harness that exits before the ACP
    /// handshake says why (`Unknown interactive flag: --acp`).
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
}

/// How many of the child's last stderr lines [`HarnessProcess::stderr_tail`] keeps.
const STDERR_TAIL_LINES: usize = 8;

impl HarnessProcess {
    /// The child's last stderr lines, joined, or `None` when it wrote none.
    pub(crate) fn stderr_tail(&self) -> Option<String> {
        let tail = self
            .stderr_tail
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let text = tail
            .iter()
            .map(|line| line.trim_end())
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        (!text.is_empty()).then_some(text)
    }

    /// The harness's process id: the root of the tree whose children a turn is
    /// waiting on ([`super::child_activity`]).
    pub(crate) fn pid(&self) -> Option<u32> {
        self.group.and_then(|group| u32::try_from(group).ok())
    }

    /// Kill the harness and its process group now.
    pub(crate) fn kill(&self) {
        #[cfg(windows)]
        if let Some(job) = &self.job {
            job.terminate();
        }
        if let Some(group) = self.group {
            kill_group(group);
            live_groups()
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .remove(&group);
            forget_group(group);
        }
        let child = self
            .child
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        if let Some(mut child) = child {
            let _ = child.start_kill();
            // Reap it so it does not linger as a zombie.
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    let _ = child.wait().await;
                });
            }
        }
    }
}

impl Drop for HarnessProcess {
    fn drop(&mut self) {
        self.kill();
    }
}

fn kill_group(group: i32) {
    #[cfg(unix)]
    // SAFETY: kill(2) with a negative pid signals a process group we created.
    unsafe {
        libc::kill(-group, libc::SIGKILL);
    }
    #[cfg(not(unix))]
    let _ = group;
}

/// Kill every harness process group this engine started. Runs when the ACP
/// connection closes and when the engine exits.
pub(crate) fn kill_all() {
    let groups = std::mem::take(
        &mut *live_groups()
            .lock()
            .unwrap_or_else(|error| error.into_inner()),
    );
    for group in groups.into_keys() {
        kill_group(group);
        forget_group(group);
    }
}

fn forget_group(group: i32) {
    if let Some(dir) = orphans::directory() {
        orphans::forget(&dir, group);
    }
}

/// Note `group` so an engine started after this one dies can end it ([`orphans`]).
fn remember_group(group: i32, harness_id: &str, thread: Option<&str>) {
    let Some(dir) = orphans::directory() else {
        return;
    };
    #[cfg(unix)]
    let started = orphans::started(group as u32);
    #[cfg(not(unix))]
    let started = None;
    orphans::remember(
        &dir,
        group,
        &orphans::Record {
            engine_pid: std::process::id(),
            harness: harness_id.to_owned(),
            thread: thread.map(str::to_owned),
            started,
        },
    );
}

/// The message a thread shows when its harness cannot start.
pub(crate) fn not_found_message(program: &str) -> String {
    format!("{program} not found on PATH")
}

/// How a harness child behaves with no terminal. It has no TTY, so a git
/// editor (`rebase --continue`, a merge, a commit) or a pager waits for a
/// person who will never answer: the child hangs until someone stops it.
/// Explicit `env` still wins, so a harness that needs a value can set one.
const NON_INTERACTIVE_ENV: [(&str, &str); 6] = [
    ("GIT_EDITOR", "true"),
    ("GIT_SEQUENCE_EDITOR", "true"),
    ("GIT_PAGER", "cat"),
    ("PAGER", "cat"),
    ("GIT_TERMINAL_PROMPT", "0"),
    ("GIT_MERGE_AUTOEDIT", "no"),
];

/// Claude Code keeps its checklist tools (`TodoWrite`, `TaskCreate` and the
/// rest of the Task tools) for models it lists by name and hides them from
/// newer ones unless this is set. The adapter reports the checklist as an ACP
/// plan, which is the thread's to-do list, so without it a Claude Code
/// thread on a current model never has one.
const CLAUDE_CODE_TODO_TOOLS: (&str, &str) = ("CLAUDE_CODE_ENABLE_TODO_TOOLS", "1");

fn required_harness_env(harness: &str) -> &'static [(&'static str, &'static str)] {
    match harness {
        "claude-code" => &[
            ("CLAUDE_CODE_DISABLE_BACKGROUND_TASKS", "1"),
            ("CLAUDE_CODE_NO_MODEL_FALLBACK", "1"),
            ("CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK", "1"),
        ],
        _ => &[],
    }
}

/// The variables `harness_id` gets by default, unless the user's environment
/// or the harness's own settings already name them.
fn harness_default_env(
    harness_id: &str,
    inherited: impl Fn(&str) -> bool,
    env: &[(String, String)],
) -> Vec<(&'static str, &'static str)> {
    let defaults: &[(&str, &str)] = match harness_id {
        "claude-code" => &[CLAUDE_CODE_TODO_TOOLS],
        _ => &[],
    };
    defaults
        .iter()
        .filter(|(name, _)| !inherited(name) && !env.iter().any(|(set, _)| set == name))
        .copied()
        .collect()
}

const CLAUDE_EXECUTABLE: &str = "CLAUDE_CODE_EXECUTABLE";

fn claude_executable(
    harness: &str,
    command: &[String],
    inherited: bool,
    resolve: impl FnOnce(&str) -> Option<std::path::PathBuf>,
) -> Option<std::path::PathBuf> {
    if inherited || harness != "claude-code" {
        return None;
    }
    let default = super::known(harness)?.command;
    if command != default
        && !command.iter().map(String::as_str).eq(default
            .iter()
            .copied()
            .filter(|arg| *arg != "--prefer-offline"))
    {
        return None;
    }
    let path = resolve("claude")?;
    if cfg!(windows) && !path.extension()?.eq_ignore_ascii_case("exe") {
        return None;
    }
    std::path::absolute(path).ok()
}

/// Start `command` in `cwd`. `log_session` names the thread whose debug log
/// receives the child's stderr. `env` adds variables; `remove` drops ones the
/// login shell brought in, so a chosen harness account is not overridden.
#[cfg(all(test, unix))]
pub(crate) fn spawn(
    harness_id: &str,
    command: &[String],
    cwd: &Path,
    log_session: Option<String>,
    env: &[(String, String)],
    remove: &[&str],
) -> Result<(HarnessProcess, ChildStdout, ChildStdin), String> {
    spawn_with(
        harness_id,
        command,
        cwd,
        log_session,
        env,
        remove,
        super::build_env::Priority::Normal,
    )
}

/// Run `builder`'s child at `priority`: the process and everything it starts.
fn apply_priority(builder: &mut tokio::process::Command, priority: super::build_env::Priority) {
    use super::build_env::Priority;
    match priority {
        Priority::Normal => {}
        #[cfg(unix)]
        Priority::Nice(level) => {
            // SAFETY: setpriority(2) is async-signal-safe and touches no shared state.
            unsafe {
                builder.pre_exec(move || {
                    libc::setpriority(libc::PRIO_PROCESS, 0, level);
                    Ok(())
                });
            }
        }
        #[cfg(windows)]
        Priority::BelowNormal => {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
            // Setting the flags replaces `hide_console_window`'s, so keep them.
            builder.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
        }
        // Another operating system's policy: nothing to set here.
        #[allow(unreachable_patterns)]
        _ => {}
    }
}

/// A stale inherited OpenSSL directory override suppresses platform roots in
/// rustls-native-certs even when none of its directories exists. Explicit
/// harness choices stay intact, so Codex can report their configuration errors.
fn discard_missing_codex_cert_dirs(
    builder: &mut tokio::process::Command,
    harness_id: &str,
    inherited: Option<&std::ffi::OsStr>,
    env: &[(String, String)],
) {
    if harness_id != "codex" || env.iter().any(|(name, _)| name == "SSL_CERT_DIR") {
        return;
    }
    if let Some(dirs) = inherited {
        if !std::env::split_paths(dirs).any(|dir| !dir.as_os_str().is_empty() && dir.is_dir()) {
            builder.env_remove("SSL_CERT_DIR");
            crate::dbg_log!(
                "ignoring inherited SSL_CERT_DIR for Codex: no directory exists; using platform roots or the configured CA file"
            );
        }
    }
}

/// [`spawn`] at `priority`.
pub(crate) fn spawn_with(
    harness_id: &str,
    command: &[String],
    cwd: &Path,
    log_session: Option<String>,
    env: &[(String, String)],
    remove: &[&str],
    priority: super::build_env::Priority,
) -> Result<(HarnessProcess, ChildStdout, ChildStdin), String> {
    let program = command
        .first()
        .ok_or_else(|| format!("{harness_id} has no command configured"))?;
    let path = super::detect::resolve_program(program).ok_or_else(|| not_found_message(program))?;
    let mut builder = crate::platform::tokio_command(path);
    builder
        .args(&command[1..])
        .current_dir(cwd)
        .env("PATH", super::detect::search_path())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    // The engine's own settings are not the harness's business; it keeps
    // the rest of the user's environment and its own sign-in.
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().starts_with("RUSTCODE_") {
            builder.env_remove(name);
        }
    }
    for name in remove {
        builder.env_remove(name);
    }
    // No TTY: an editor or pager would wait forever. These first, so an
    // explicit `env` below still wins.
    discard_missing_codex_cert_dirs(
        &mut builder,
        harness_id,
        std::env::var_os("SSL_CERT_DIR").as_deref(),
        env,
    );
    builder.envs(NON_INTERACTIVE_ENV);
    builder.envs(harness_default_env(
        harness_id,
        |name| std::env::var_os(name).is_some(),
        env,
    ));
    if let Some(path) = claude_executable(
        harness_id,
        command,
        std::env::var_os(CLAUDE_EXECUTABLE).is_some(),
        super::detect::resolve_program,
    ) {
        builder.env(CLAUDE_EXECUTABLE, path);
    }
    builder.envs(env.iter().map(|(name, value)| (name, value)));
    builder.envs(required_harness_env(harness_id).iter().copied());
    #[cfg(unix)]
    builder.process_group(0);
    apply_priority(&mut builder, priority);
    let mut child = builder
        .spawn()
        .map_err(|error| format!("could not start {program}: {error}"))?;
    let stdout = child.stdout.take().ok_or("harness stdout unavailable")?;
    let stdin = child.stdin.take().ok_or("harness stdin unavailable")?;
    let stderr_tail = Arc::new(Mutex::new(VecDeque::with_capacity(STDERR_TAIL_LINES)));
    let thread = log_session.clone();
    if let Some(stderr) = child.stderr.take() {
        let harness_id = harness_id.to_owned();
        let tail = Arc::clone(&stderr_tail);
        tokio::spawn(async move {
            let mut lines = tokio::io::BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                {
                    let mut tail = tail.lock().unwrap_or_else(|error| error.into_inner());
                    if tail.len() == STDERR_TAIL_LINES {
                        tail.pop_front();
                    }
                    tail.push_back(line.clone());
                }
                match &log_session {
                    Some(session) => crate::logger::append_line_for_session(
                        session,
                        &format!("[harness {harness_id}] {line}"),
                    ),
                    None => crate::dbg_log!("[harness {harness_id}] {line}"),
                }
            }
        });
    }
    #[cfg(windows)]
    let job = child
        .raw_handle()
        .and_then(|handle| job::Job::holding(handle as windows_sys::Win32::Foundation::HANDLE));
    let group = child.id().map(|pid| pid as i32);
    if let Some(group) = group {
        live_groups()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(
                group,
                Owner {
                    harness: harness_id.to_owned(),
                    thread: thread.clone(),
                },
            );
        remember_group(group, harness_id, thread.as_deref());
    }
    Ok((
        HarnessProcess {
            child: Mutex::new(Some(child)),
            group,
            #[cfg(windows)]
            job,
            stderr_tail,
        },
        stdout,
        stdin,
    ))
}

#[cfg(test)]
mod claude_tests {
    use super::*;

    #[test]
    fn only_the_default_claude_adapter_and_its_retry_use_the_installed_cli() {
        let command: Vec<_> = crate::harness::known("claude-code")
            .unwrap()
            .command
            .iter()
            .map(|arg| arg.to_string())
            .collect();
        let retry = crate::harness::npx::online_retry(&command, "ETARGET").unwrap();
        let path = std::env::current_dir()
            .unwrap()
            .join("Claude Code/claude.exe");
        let resolve = |name: &str| (name == "claude").then(|| path.clone());
        for args in [&command, &retry] {
            assert_eq!(
                claude_executable("claude-code", args, false, resolve),
                Some(path.clone())
            );
        }
        assert_eq!(
            claude_executable("claude-code", &command, true, resolve),
            None
        );
        assert_eq!(
            claude_executable("claude-code", &command, false, |_| None),
            None
        );
        assert_eq!(claude_executable("pi", &command, false, resolve), None);
        assert_eq!(
            claude_executable("claude-code", &["wrapper".into()], false, resolve),
            None
        );
        #[cfg(windows)]
        assert_eq!(
            claude_executable("claude-code", &command, false, |_| Some(
                path.with_extension("cmd")
            )),
            None
        );
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn only_claude_requires_foreground_tasks_and_disables_model_fallback() {
        let env = required_harness_env("claude-code");
        assert!(env.contains(&("CLAUDE_CODE_DISABLE_BACKGROUND_TASKS", "1")));
        assert!(env.contains(&("CLAUDE_CODE_NO_MODEL_FALLBACK", "1")));
        assert!(env.contains(&("CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK", "1")));
        assert!(required_harness_env("codex").is_empty());
    }

    #[test]
    fn claude_code_gets_its_todo_tools_unless_already_chosen() {
        let todo = CLAUDE_CODE_TODO_TOOLS.0;
        let chosen = vec![(todo.to_owned(), "0".to_owned())];
        for (harness, inherited, explicit, expected) in [
            ("claude-code", false, vec![], vec![CLAUDE_CODE_TODO_TOOLS]),
            ("claude-code", true, vec![], vec![]),
            ("claude-code", false, chosen.clone(), vec![]),
            ("codex", false, vec![], vec![]),
            ("pi", false, vec![], vec![]),
        ] {
            assert_eq!(
                harness_default_env(harness, |name| inherited && name == todo, &explicit),
                expected,
                "harness={harness}, inherited={inherited}, explicit={explicit:?}"
            );
        }
    }

    #[test]
    fn codex_drops_only_missing_inherited_certificate_directories() {
        use std::ffi::OsStr;
        let existing = tempfile::tempdir().unwrap();
        let missing = existing.path().join("missing");
        let mixed = std::env::join_paths([missing.as_path(), existing.path()]).unwrap();
        for (harness, inherited, explicit, removed) in [
            (
                "codex",
                Some(OsStr::new("$ZEROBREW_PREFIX/share/ca-certificates")),
                vec![],
                true,
            ),
            ("codex", Some(missing.as_os_str()), vec![], true),
            ("codex", Some(OsStr::new("")), vec![], true),
            ("codex", Some(existing.path().as_os_str()), vec![], false),
            ("codex", Some(mixed.as_os_str()), vec![], false),
            ("codex", None, vec![], false),
            ("claude", Some(missing.as_os_str()), vec![], false),
            (
                "codex",
                Some(missing.as_os_str()),
                vec![("SSL_CERT_DIR".into(), "chosen".into())],
                false,
            ),
        ] {
            let mut builder = tokio::process::Command::new("unused");
            discard_missing_codex_cert_dirs(&mut builder, harness, inherited, &explicit);
            assert_eq!(
                builder
                    .as_std()
                    .get_envs()
                    .any(|(key, value)| key == "SSL_CERT_DIR" && value.is_none()),
                removed,
                "harness={harness}, inherited={inherited:?}"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_child_gets_no_editor_or_pager_on_stdin_and_env_wins() {
        use tokio::io::AsyncReadExt;

        async fn read(dir: &Path, env: &[(String, String)]) -> String {
            let (process, mut stdout, _stdin) = spawn(
                "printer",
                &[
                    "sh".into(),
                    "-c".into(),
                    "printf '%s|%s|%s|%s|%s|%s' \"$GIT_EDITOR\" \"$GIT_SEQUENCE_EDITOR\" \"$GIT_PAGER\" \"$PAGER\" \"$GIT_TERMINAL_PROMPT\" \"$GIT_MERGE_AUTOEDIT\"".into(),
                ],
                dir,
                None,
                env,
                &[],
            )
            .unwrap();
            let mut text = String::new();
            stdout.read_to_string(&mut text).await.unwrap();
            process.kill();
            text
        }

        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            read(dir.path(), &[]).await,
            "true|true|cat|cat|0|no",
            "a harness child must not open an editor or pager"
        );
        let explicit = [(String::from("GIT_EDITOR"), String::from("vi"))];
        assert_eq!(read(dir.path(), &explicit).await, "vi|true|cat|cat|0|no");
    }

    #[tokio::test]
    async fn missing_programs_fail_clearly_and_kill_takes_the_group() {
        let dir = tempfile::tempdir().unwrap();
        let error = spawn(
            "ghost",
            &["rustcode-no-such-harness-binary".into()],
            dir.path(),
            None,
            &[],
            &[],
        )
        .err()
        .unwrap();
        assert_eq!(error, "rustcode-no-such-harness-binary not found on PATH");

        let (process, _stdout, _stdin) = spawn(
            "sleeper",
            &["sh".into(), "-c".into(), "sleep 30 & sleep 30".into()],
            dir.path(),
            None,
            &[],
            &[],
        )
        .unwrap();
        let group = process.group.unwrap();
        process.kill();
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        // SAFETY: probing a process group with signal 0.
        let alive = unsafe { libc::kill(-group, 0) } == 0;
        assert!(!alive, "the harness group outlived kill");
    }
}
