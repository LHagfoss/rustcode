//! Operating-system command isolation.
//!
//! Linux uses bubblewrap to give shell commands a read-only view of the host
//! and writable access only to the active workspace/session scratch directory.
//! Network access is isolated with a private network namespace when bubblewrap
//! can configure loopback; otherwise seccomp restricts network syscalls and
//! socket families. macOS uses Seatbelt through `/usr/bin/sandbox-exec` with
//! the same workspace and network restrictions. Other platforms retain their
//! existing execution path.

use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Debug)]
pub(crate) struct SandboxedCommand {
    pub command: String,
    pub inherited_fds: Vec<Arc<std::fs::File>>,
}

/// Permission inputs shared by native sandbox backends.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) struct SandboxPolicy<'a> {
    pub command_cwd: Option<&'a Path>,
    pub workspace_root: Option<&'a Path>,
    pub writable_roots: &'a [PathBuf],
    pub session_scratch_roots: &'a [PathBuf],
    /// User-approved directories writable for this command only.
    pub one_shot_writable_roots: &'a [PathBuf],
    pub write_access: bool,
    /// Network is enabled by the configured mode or a user-approved one-shot request.
    pub network_access: bool,
}

/// Resolve a one-command writable directory and reject scopes that overlap the
/// active workspace (which already has its own configured permission policy).
pub(crate) fn resolve_scoped_writable_root(
    requested: &str,
    workspace: &Path,
) -> Result<PathBuf, String> {
    let requested = Path::new(requested);
    if !requested.is_absolute() {
        return Err("one-shot filesystem permission requires an absolute directory path".into());
    }
    let root = requested.canonicalize().map_err(|error| {
        format!(
            "cannot resolve one-shot writable directory '{}': {error}",
            requested.display()
        )
    })?;
    if !root.is_dir() {
        return Err(format!(
            "one-shot writable path '{}' is not a directory",
            root.display()
        ));
    }
    if root == Path::new("/") {
        return Err("one-shot filesystem permission cannot grant access to `/`".into());
    }
    let workspace = workspace.canonicalize().map_err(|error| {
        format!(
            "cannot resolve active workspace '{}': {error}",
            workspace.display()
        )
    })?;
    if root.starts_with(&workspace) || workspace.starts_with(&root) {
        return Err("one-shot writable directory must not overlap the active workspace".into());
    }
    Ok(root)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(crate) fn command(
    command: &str,
    policy: SandboxPolicy<'_>,
) -> Result<SandboxedCommand, String> {
    #[cfg(target_os = "linux")]
    return linux_command(command, policy);

    #[cfg(target_os = "macos")]
    return macos_command(command, policy);
}

#[cfg(target_os = "linux")]
fn linux_command(command: &str, policy: SandboxPolicy<'_>) -> Result<SandboxedCommand, String> {
    let workspace = canonical_directory(policy.workspace_root, "active workspace")?;
    let cwd = match policy.command_cwd {
        Some(path) => canonical_directory(Some(path), "command working directory")?,
        None => workspace.clone(),
    };
    let mut writable_roots = Vec::new();
    for root in policy.writable_roots.iter().filter(|_| policy.write_access) {
        let canonical = if policy.session_scratch_roots.contains(root) {
            match std::fs::symlink_metadata(root) {
                Ok(_) => canonical_session_scratch(root)?,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => {
                    return Err(format!(
                        "Linux shell sandbox could not inspect session scratch directory '{}': {error}; command was not run",
                        root.display()
                    ));
                }
            }
        } else {
            canonical_directory(Some(root), "writable root")?
        };
        if canonical == Path::new("/") {
            return Err(
                "Linux shell sandbox refused `/` as a writable root; command was not run"
                    .to_string(),
            );
        }
        writable_roots.push(canonical);
    }
    for root in policy.one_shot_writable_roots {
        let canonical = canonical_directory(Some(root), "one-shot writable root")?;
        if canonical == Path::new("/") {
            return Err(
                "Linux shell sandbox refused `/` as a one-shot writable root; command was not run"
                    .into(),
            );
        }
        if !writable_roots.contains(&canonical) {
            writable_roots.push(canonical);
        }
    }
    if policy.write_access && !writable_roots.contains(&workspace) {
        return Err("Linux shell sandbox requires the active workspace in its writable roots; command was not run".to_string());
    }
    let bubblewrap = find_bubblewrap().ok_or_else(|| {
        "Linux shell sandbox unavailable: install bubblewrap (`bwrap`) in a root-owned system PATH directory such as /usr/bin; command was not run".to_string()
    })?;
    let cwd_in_workspace = cwd.starts_with(&workspace)
        || policy
            .session_scratch_roots
            .iter()
            .any(|root| cwd.starts_with(root));
    if !cwd_in_workspace {
        return Err("Linux shell sandbox refused a working directory outside its writable roots; command was not run".to_string());
    }

    let seccomp = if !policy.network_access {
        Some(Arc::new(create_network_filter()?))
    } else {
        None
    };
    let use_network_namespace = match seccomp.as_ref() {
        Some(filter) => Some(probe_network_namespace(&bubblewrap, filter)?),
        None => None,
    };

    use std::os::fd::AsRawFd;
    let mut args = base_bubblewrap_arguments(
        use_network_namespace == Some(true),
        seccomp.as_ref().map(|filter| filter.as_raw_fd()),
    );
    for root in writable_roots {
        args.extend([
            "--bind".to_string(),
            root.display().to_string(),
            root.display().to_string(),
        ]);
    }
    args.extend([
        "--chdir".to_string(),
        cwd.display().to_string(),
        "--".to_string(),
        "/bin/bash".to_string(),
        "-o".to_string(),
        "pipefail".to_string(),
        "-c".to_string(),
        command.to_string(),
    ]);

    let mut wrapped = shell_quote(&bubblewrap.to_string_lossy());
    for argument in args {
        wrapped.push(' ');
        wrapped.push_str(&shell_quote(&argument));
    }
    Ok(SandboxedCommand {
        command: wrapped,
        inherited_fds: seccomp.into_iter().collect(),
    })
}

#[cfg(target_os = "linux")]
fn base_bubblewrap_arguments(
    isolate_network: bool,
    seccomp_fd: Option<std::os::fd::RawFd>,
) -> Vec<String> {
    let mut args = vec![
        "--die-with-parent".to_string(),
        "--new-session".to_string(),
        "--unshare-user".to_string(),
        "--unshare-pid".to_string(),
        "--unshare-ipc".to_string(),
        "--disable-userns".to_string(),
        "--cap-drop".to_string(),
        "ALL".to_string(),
        "--ro-bind".to_string(),
        "/".to_string(),
        "/".to_string(),
        "--dev".to_string(),
        "/dev".to_string(),
        "--proc".to_string(),
        "/proc".to_string(),
        "--tmpfs".to_string(),
        "/tmp".to_string(),
        "--tmpfs".to_string(),
        "/run".to_string(),
    ];
    if isolate_network {
        args.push("--unshare-net".to_string());
    }
    if let Some(fd) = seccomp_fd {
        args.extend(["--seccomp".to_string(), fd.to_string()]);
    }
    args
}

/// Whether this test host can execute commands inside the production sandbox.
/// A runner without user namespace support cannot exercise command behavior,
/// but production must continue to fail closed in that case.
#[cfg(test)]
pub(crate) fn runtime_tests_available() -> bool {
    #[cfg(not(target_os = "linux"))]
    return true;

    #[cfg(target_os = "linux")]
    {
        use std::sync::OnceLock;
        static RESULT: OnceLock<Result<(), String>> = OnceLock::new();
        match RESULT.get_or_init(|| {
            let bubblewrap = match find_bubblewrap() {
                Some(path) => path,
                None if !bubblewrap_candidate_exists() => {
                    return Err("bubblewrap is not installed".to_string());
                }
                None => return Err("installed bubblewrap is not trusted".to_string()),
            };
            let workspace = tempfile::tempdir()
                .map_err(|error| format!("could not create sandbox probe workspace: {error}"))?;
            let writable_roots = vec![workspace.path().to_path_buf()];
            let prepared = command(
                "true",
                SandboxPolicy {
                    command_cwd: Some(workspace.path()),
                    workspace_root: Some(workspace.path()),
                    writable_roots: &writable_roots,
                    session_scratch_roots: &[],
                    one_shot_writable_roots: &[],
                    write_access: true,
                    network_access: false,
                },
            )?;
            let request = rustcode_command::CommandRequest {
                command: prepared.command,
                sandboxed_shell: true,
                cwd: Some(workspace.path().to_path_buf()),
                env: Vec::new(),
                timeout: std::time::Duration::from_secs(5),
                process_group: true,
                inherited_fds: prepared.inherited_fds,
                status_command: None,
            };
            let output = rustcode_command::run_with_timeout(&request, None)
                .map_err(|error| format!("sandbox execution probe failed: {error}"))?;
            if output.success {
                Ok(())
            } else {
                Err(String::from_utf8_lossy(output.stderr.bytes()).into_owned())
            }
        }) {
            Ok(()) => true,
            Err(reason)
                if reason == "bubblewrap is not installed"
                    || reason.contains("setting up uid map: Permission denied") =>
            {
                eprintln!("skipping shell execution assertion: {reason}");
                false
            }
            Err(reason) => panic!("sandbox test preflight failed unexpectedly: {reason}"),
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
fn bubblewrap_candidate_exists() -> bool {
    let mut directories = std::env::var_os("PATH")
        .map(|path| std::env::split_paths(&path).collect::<Vec<_>>())
        .unwrap_or_default();
    directories.extend([PathBuf::from("/usr/bin"), PathBuf::from("/bin")]);
    directories
        .into_iter()
        .any(|directory| directory.join("bwrap").exists())
}

#[cfg(target_os = "macos")]
const MACOS_PATH_TO_SEATBELT_EXECUTABLE: &str = "/usr/bin/sandbox-exec";

#[cfg(target_os = "macos")]
fn macos_command(command: &str, policy: SandboxPolicy<'_>) -> Result<SandboxedCommand, String> {
    command_with_seatbelt_path(
        command,
        policy,
        Path::new(MACOS_PATH_TO_SEATBELT_EXECUTABLE),
    )
}

#[cfg(target_os = "macos")]
fn command_with_seatbelt_path(
    command: &str,
    policy: SandboxPolicy<'_>,
    seatbelt: &Path,
) -> Result<SandboxedCommand, String> {
    let workspace = canonical_directory(policy.workspace_root, "active workspace")?;
    let cwd = match policy.command_cwd {
        Some(path) => canonical_directory(Some(path), "command working directory")?,
        None => workspace.clone(),
    };

    let mut writable_roots = Vec::new();
    for root in policy.writable_roots.iter().filter(|_| policy.write_access) {
        let canonical = if policy.session_scratch_roots.contains(root) {
            match std::fs::symlink_metadata(root) {
                Ok(_) => canonical_session_scratch(root)?,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => {
                    return Err(format!(
                        "macOS shell sandbox could not inspect session scratch directory '{}': {error}; command was not run",
                        root.display()
                    ));
                }
            }
        } else {
            canonical_directory(Some(root), "writable root")?
        };
        if canonical == Path::new("/") {
            return Err(
                "macOS shell sandbox refused `/` as a writable root; command was not run"
                    .to_string(),
            );
        }
        if !writable_roots.contains(&canonical) {
            writable_roots.push(canonical);
        }
    }
    for root in policy.one_shot_writable_roots {
        let canonical = canonical_directory(Some(root), "one-shot writable root")?;
        if canonical == Path::new("/") {
            return Err(
                "macOS shell sandbox refused `/` as a one-shot writable root; command was not run"
                    .into(),
            );
        }
        if !writable_roots.contains(&canonical) {
            writable_roots.push(canonical);
        }
    }
    if workspace == Path::new("/") {
        return Err(
            "macOS shell sandbox refused `/` as the active workspace; command was not run"
                .to_string(),
        );
    }
    if policy.write_access && !writable_roots.contains(&workspace) {
        return Err("macOS shell sandbox requires the active workspace in its writable roots; command was not run".to_string());
    }
    let cwd_in_workspace = cwd.starts_with(&workspace)
        || policy
            .session_scratch_roots
            .iter()
            .any(|root| cwd.starts_with(root));
    if !cwd_in_workspace {
        return Err("macOS shell sandbox refused a working directory outside its writable roots; command was not run".to_string());
    }

    if seatbelt != Path::new(MACOS_PATH_TO_SEATBELT_EXECUTABLE) && !seatbelt.is_file() {
        return Err(format!(
            "macOS shell sandbox unavailable: '{}' is not a regular sandbox-exec file; command was not run",
            seatbelt.display()
        ));
    }
    if !seatbelt.is_file() {
        return Err(format!(
            "macOS shell sandbox unavailable: required '{}' was not found; command was not run",
            MACOS_PATH_TO_SEATBELT_EXECUTABLE
        ));
    }

    let profile = seatbelt_profile(writable_roots.len(), policy.network_access);
    let mut arguments = vec!["-p".to_string(), profile];
    for (index, root) in writable_roots.iter().enumerate() {
        arguments.push(format!("-DWRITABLE_ROOT_{index}={}", root.display()));
    }
    arguments.extend([
        "--".to_string(),
        "/bin/bash".to_string(),
        "-o".to_string(),
        "pipefail".to_string(),
        "-c".to_string(),
        command.to_string(),
    ]);

    let temp_dir = policy
        .session_scratch_roots
        .iter()
        .find(|scratch| scratch.is_dir())
        .map(|scratch| scratch.to_string_lossy().into_owned())
        .unwrap_or_else(|| workspace.to_string_lossy().into_owned());
    let temp_dir = shell_quote(&temp_dir);
    let mut wrapped = format!("TMPDIR={temp_dir} TMP={temp_dir} TEMP={temp_dir} ");
    wrapped.push_str(&shell_quote(&seatbelt.to_string_lossy()));
    for argument in arguments {
        wrapped.push(' ');
        wrapped.push_str(&shell_quote(&argument));
    }
    Ok(SandboxedCommand {
        command: wrapped,
        inherited_fds: Vec::new(),
    })
}

#[cfg(target_os = "macos")]
fn seatbelt_profile(writable_root_count: usize, network_access: bool) -> String {
    let mut profile = String::from(
        r#"(version 1)
(deny default)
(allow process-exec)
(allow process-fork)
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))
(allow file-read*)
(allow file-write-data (require-all (literal "/dev/null") (vnode-type CHARACTER-DEVICE)))
(allow sysctl-read)
"#,
    );
    for index in 0..writable_root_count {
        profile.push_str(&format!(
            "(allow file-write* (subpath (param \"WRITABLE_ROOT_{index}\")))\n"
        ));
    }
    if network_access {
        profile
            .push_str("(allow network-outbound)\n(allow network-inbound)\n(allow network-bind)\n");
    }
    profile
}

#[cfg(target_os = "macos")]
fn canonical_directory(path: Option<&Path>, description: &str) -> Result<PathBuf, String> {
    let path = path.ok_or_else(|| {
        format!("macOS shell sandbox needs an {description}; command was not run")
    })?;
    let canonical = path.canonicalize().map_err(|error| {
        format!(
            "macOS shell sandbox could not resolve {description} '{}': {error}; command was not run",
            path.display()
        )
    })?;
    if !canonical.is_dir() {
        return Err(format!(
            "macOS shell sandbox {description} '{}' is not a directory; command was not run",
            path.display()
        ));
    }
    Ok(canonical)
}

#[cfg(target_os = "macos")]
fn canonical_session_scratch(path: &Path) -> Result<PathBuf, String> {
    let metadata = std::fs::symlink_metadata(path).map_err(|error| {
        format!(
            "macOS shell sandbox could not inspect session scratch directory '{}': {error}; command was not run",
            path.display()
        )
    })?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(
            "macOS shell sandbox refused an invalid session scratch directory; command was not run"
                .to_string(),
        );
    }
    let canonical = path.canonicalize().map_err(|error| {
        format!(
            "macOS shell sandbox could not resolve session scratch directory '{}': {error}; command was not run",
            path.display()
        )
    })?;
    let parent = path
        .parent()
        .and_then(|parent| parent.canonicalize().ok())
        .ok_or_else(|| {
            "macOS shell sandbox could not resolve the session directory; command was not run"
                .to_string()
        })?;
    if canonical != parent.join("sandbox") {
        return Err("macOS shell sandbox refused a redirected session scratch directory; command was not run".to_string());
    }
    Ok(canonical)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub(crate) fn command(
    command: &str,
    _policy: SandboxPolicy<'_>,
) -> Result<SandboxedCommand, String> {
    Ok(SandboxedCommand {
        command: command.to_string(),
        inherited_fds: Vec::new(),
    })
}

/// Explicit trusted-mode execution (#1496): no OS sandbox wrapping. The
/// command runs with RustCode process permissions on all platforms. Only
/// reachable via user-level opt-in (`/sandbox trusted`); shell approvals
/// still apply and command stderr (auth/SSH/certs/network) is reported as
/// a tool result, never as a sandbox denial.
pub(crate) fn passthrough_command(command: &str) -> SandboxedCommand {
    SandboxedCommand {
        command: command.to_string(),
        inherited_fds: Vec::new(),
    }
}

/// The single OS restriction a failed sandboxed command most likely hit.
///
/// A command's own stderr is not proof of sandbox enforcement: GitHub
/// authentication, SSH key lookup, and certificate validation failures read
/// like network failures. These variants therefore name only the restriction
/// classes the active mode can actually enforce, and the classifier refuses
/// to guess when the output matches a known credential failure instead.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SandboxDenial {
    Network,
    Write,
    Read,
}

/// Credential, SSH, and authorization failures that a network-denying mode
/// would otherwise be blamed for (#1496: never attribute these to the
/// sandbox). Checked before the restriction signatures on purpose.
const CREDENTIAL_FAILURE_SIGNATURES: &[&str] = &[
    "publickey",
    "authentication failed",
    "could not read username",
    "invalid username",
    "403 forbidden",
    "401 unauthorized",
    "http 403",
    "http 401",
    "rate limit exceeded",
];

/// Permission-specific network errors that may indicate sandbox enforcement.
const NETWORK_DENIAL_SIGNATURES: &[&str] = &[
    "deny network",
    "connect: operation not permitted",
    "socket: address family not supported",
];

/// Failure text that means a read outside the mode's exposed paths was
/// refused. Matched before the generic filesystem denials because a write
/// denial also reports `operation not permitted`.
const READ_DENIAL_SIGNATURES: &[&str] = &[
    "deny file-read",
    "file-read-data",
    "operation not permitted (read)",
    "permission denied (open for reading)",
    "permission denied (os error 13) (read)",
];

/// Explicit write-policy errors. Generic host permission failures are ambiguous.
const WRITE_DENIAL_SIGNATURES: &[&str] = &["deny file-write", "read-only file system"];

fn mentions(text: &str, signatures: &[&str]) -> bool {
    signatures.iter().any(|needle| text.contains(needle))
}

/// Name a possible restriction a failed sandboxed command hit, or `None` when the
/// output matches no sandbox signature (or matches a credential failure that
/// the sandbox cannot explain). `None` is not proof of innocence: it means
/// the harness must not invent a reason.
pub(crate) fn classify_denial(output: &str) -> Option<SandboxDenial> {
    let text = output.to_lowercase();
    if mentions(&text, CREDENTIAL_FAILURE_SIGNATURES) {
        return None;
    }
    if mentions(&text, NETWORK_DENIAL_SIGNATURES) {
        return Some(SandboxDenial::Network);
    }
    if mentions(&text, READ_DENIAL_SIGNATURES) {
        return Some(SandboxDenial::Read);
    }
    if mentions(&text, WRITE_DENIAL_SIGNATURES) {
        return Some(SandboxDenial::Write);
    }
    None
}

/// Attribution line appended to a failed sandboxed command result so the
/// model reads the reason instead of guessing it (#1540). Names the mode, the
/// possible restriction that matched, the writable roots in effect, and the smallest
/// command that widens the request. The command's own output is never
/// rewritten: attribution is additive and always names one source of truth.
pub(crate) fn failure_attribution(
    mode: crate::config::SandboxMode,
    network_access: bool,
    os_enforced: bool,
    denial: Option<SandboxDenial>,
    writable_roots: &[PathBuf],
) -> String {
    if !os_enforced || mode.is_trusted() {
        return String::new();
    }
    let mode_text = format!("{} ({})", mode.as_str(), mode.description());
    let effective = format!(
        "Effective network access: {}. Writable roots for this command: {}.",
        if network_access {
            "enabled"
        } else {
            "disabled"
        },
        render_roots(writable_roots)
    );
    let reason = match denial {
        Some(SandboxDenial::Network) if !network_access => {
            "Possible denied class: network. This command denies outbound network; its network-permission error may be sandbox enforcement. Request network_access=true for this command, /sandbox workspace_write_network, or /sandbox trusted. Check the command's own error before widening permissions."
        }
        Some(SandboxDenial::Network) => {
            "Network access was enabled for this command. This failure is not evidence of sandbox network enforcement; check host networking and the command's own error."
        }
        Some(SandboxDenial::Write) => {
            "Possible denied class: write. A filesystem write error may be sandbox enforcement outside these writable roots, or host filesystem permissions. Request filesystem_write_path=<dir> for an additional root or /sandbox trusted only after checking the failing path."
        }
        Some(SandboxDenial::Read) => {
            "Possible denied class: read. A read-permission error may be sandbox enforcement; writable grants do not change the read policy. Check the failing path and host permissions before /sandbox trusted."
        }
        None => {
            "Denied class: unknown. This failure matches no sandbox denial signature; treat it as a command, credential, or environment failure rather than proven sandbox enforcement."
        }
    };
    format!("[harness: OS sandbox mode {mode_text} is active. {effective} {reason}]")
}

fn render_roots(writable_roots: &[PathBuf]) -> String {
    if writable_roots.is_empty() {
        return "none".to_string();
    }
    writable_roots
        .iter()
        .map(|root| root.display().to_string())
        .collect::<Vec<_>>()
        .join(", ")
}

#[cfg(target_os = "linux")]
fn create_network_filter() -> Result<std::fs::File, String> {
    use std::io::{Seek, SeekFrom, Write};
    use std::os::fd::FromRawFd;

    let instructions = network_filter_instructions()?;
    let name = std::ffi::CString::new("rustcode-network-filter").unwrap();
    // SAFETY: the name is a valid NUL-terminated C string.
    let fd =
        unsafe { libc::memfd_create(name.as_ptr(), libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING) };
    if fd < 0 {
        return Err(format!(
            "Linux shell sandbox could not create seccomp filter: {}; command was not run",
            std::io::Error::last_os_error()
        ));
    }
    // SAFETY: memfd_create returned a new owned descriptor.
    let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
    for instruction in instructions {
        file.write_all(&instruction.code.to_ne_bytes())
            .and_then(|_| file.write_all(&[instruction.jt, instruction.jf]))
            .and_then(|_| file.write_all(&instruction.k.to_ne_bytes()))
            .map_err(|error| format!("Linux shell sandbox could not write seccomp filter: {error}; command was not run"))?;
    }
    file.seek(SeekFrom::Start(0)).map_err(|error| {
        format!("Linux shell sandbox could not rewind seccomp filter: {error}; command was not run")
    })?;
    Ok(file)
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy)]
struct BpfInstruction {
    code: u16,
    jt: u8,
    jf: u8,
    k: u32,
}

#[cfg(target_os = "linux")]
fn network_filter_instructions() -> Result<Vec<BpfInstruction>, String> {
    const LD_W_ABS: u16 = 0x20;
    const JMP_JEQ_K: u16 = 0x15;
    const JMP_JSET_K: u16 = 0x45;
    const RET_K: u16 = 0x06;
    const ALLOW: u32 = 0x7fff_0000;
    const ERRNO_EPERM: u32 = 0x0005_0000 | libc::EPERM as u32;
    const KILL_PROCESS: u32 = 0x8000_0000;
    const AUDIT_ARCH_X86_64: u32 = 0xc000_003e;
    const AUDIT_ARCH_AARCH64: u32 = 0xc000_00b7;
    const OFF_NR: u32 = 0;
    const OFF_ARCH: u32 = 4;
    const OFF_ARG0: u32 = 16;

    #[cfg(target_arch = "x86_64")]
    let audit_arch = AUDIT_ARCH_X86_64;
    #[cfg(target_arch = "aarch64")]
    let audit_arch = AUDIT_ARCH_AARCH64;
    #[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
    return Err("Linux shell sandbox has no network seccomp filter for this architecture; command was not run".to_string());

    let mut bpf = vec![
        BpfInstruction {
            code: LD_W_ABS,
            jt: 0,
            jf: 0,
            k: OFF_ARCH,
        },
        BpfInstruction {
            code: JMP_JEQ_K,
            jt: 1,
            jf: 0,
            k: audit_arch,
        },
        BpfInstruction {
            code: RET_K,
            jt: 0,
            jf: 0,
            k: KILL_PROCESS,
        },
        BpfInstruction {
            code: LD_W_ABS,
            jt: 0,
            jf: 0,
            k: OFF_NR,
        },
    ];
    #[cfg(target_arch = "x86_64")]
    {
        bpf.extend([
            BpfInstruction {
                code: JMP_JSET_K,
                jt: 0,
                jf: 1,
                k: 0x4000_0000,
            },
            BpfInstruction {
                code: RET_K,
                jt: 0,
                jf: 0,
                k: ERRNO_EPERM,
            },
            BpfInstruction {
                code: LD_W_ABS,
                jt: 0,
                jf: 0,
                k: OFF_NR,
            },
        ]);
    }
    let denied = [
        libc::SYS_connect,
        libc::SYS_accept,
        libc::SYS_accept4,
        libc::SYS_bind,
        libc::SYS_listen,
        libc::SYS_getpeername,
        libc::SYS_getsockname,
        libc::SYS_shutdown,
        libc::SYS_sendto,
        libc::SYS_sendmmsg,
        libc::SYS_recvmmsg,
        libc::SYS_getsockopt,
        libc::SYS_setsockopt,
        libc::SYS_io_uring_setup,
        libc::SYS_io_uring_enter,
        libc::SYS_io_uring_register,
    ];
    for syscall in denied {
        bpf.extend([
            BpfInstruction {
                code: JMP_JEQ_K,
                jt: 0,
                jf: 1,
                k: syscall as u32,
            },
            BpfInstruction {
                code: RET_K,
                jt: 0,
                jf: 0,
                k: ERRNO_EPERM,
            },
        ]);
    }
    for syscall in [libc::SYS_socket, libc::SYS_socketpair] {
        bpf.extend([
            BpfInstruction {
                code: JMP_JEQ_K,
                jt: 0,
                jf: 3,
                k: syscall as u32,
            },
            BpfInstruction {
                code: LD_W_ABS,
                jt: 0,
                jf: 0,
                k: OFF_ARG0,
            },
            BpfInstruction {
                code: JMP_JEQ_K,
                jt: 1,
                jf: 0,
                k: libc::AF_UNIX as u32,
            },
            BpfInstruction {
                code: RET_K,
                jt: 0,
                jf: 0,
                k: ERRNO_EPERM,
            },
            BpfInstruction {
                code: LD_W_ABS,
                jt: 0,
                jf: 0,
                k: OFF_NR,
            },
        ]);
    }
    bpf.push(BpfInstruction {
        code: RET_K,
        jt: 0,
        jf: 0,
        k: ALLOW,
    });
    Ok(bpf)
}

#[cfg(target_os = "linux")]
fn probe_network_namespace(bubblewrap: &Path, filter: &Arc<std::fs::File>) -> Result<bool, String> {
    use std::os::fd::AsRawFd;
    use std::os::unix::process::CommandExt;

    let fd = filter.as_raw_fd();
    let mut probe = std::process::Command::new(bubblewrap);
    let mut args = base_bubblewrap_arguments(true, Some(fd));
    args.extend(["--".to_string(), "/bin/true".to_string()]);
    probe.args(args);
    // SAFETY: the hook only makes the filter memfd inheritable in this child.
    unsafe {
        probe.pre_exec(move || {
            let flags = libc::fcntl(fd, libc::F_GETFD);
            if flags == -1 || libc::fcntl(fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC) == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let result = probe.output().map_err(|error| format!("Linux shell sandbox could not probe bubblewrap network isolation: {error}; command was not run"))?;
    if let Err(error) = rewind_filter_fd(fd) {
        return Err(format!(
            "Linux shell sandbox could not rewind seccomp filter after network probe: {}; command was not run",
            error
        ));
    }
    if result.status.success() {
        return Ok(true);
    }
    let stderr = String::from_utf8_lossy(&result.stderr);
    if stderr.contains("loopback: Failed RTM_NEWADDR") && stderr.contains("Operation not permitted")
    {
        return Ok(false);
    }
    Err(format!(
        "Linux shell sandbox bubblewrap network probe failed: {}; command was not run",
        stderr.trim()
    ))
}

#[cfg(target_os = "linux")]
fn rewind_filter_fd(fd: std::os::fd::RawFd) -> std::io::Result<()> {
    if unsafe { libc::lseek(fd, 0, libc::SEEK_SET) } < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn find_bubblewrap() -> Option<PathBuf> {
    use std::os::unix::fs::MetadataExt;
    let mut directories = std::env::var_os("PATH")
        .map(|path| std::env::split_paths(&path).collect::<Vec<_>>())
        .unwrap_or_default();
    directories.extend([PathBuf::from("/usr/bin"), PathBuf::from("/bin")]);
    directories
        .into_iter()
        .map(|directory| directory.join("bwrap"))
        .filter_map(|path| path.canonicalize().ok())
        .find(|path| {
            let Ok(metadata) = path.metadata() else {
                return false;
            };
            if !metadata.is_file() || metadata.uid() != 0 || metadata.mode() & 0o022 != 0 {
                return false;
            }
            let executable = metadata.mode() & 0o111 != 0;
            executable
                && path.ancestors().all(|ancestor| {
                    ancestor
                        .metadata()
                        .is_ok_and(|metadata| metadata.uid() == 0 && metadata.mode() & 0o022 == 0)
                })
        })
}

#[cfg(target_os = "linux")]
fn canonical_directory(path: Option<&Path>, description: &str) -> Result<PathBuf, String> {
    let path = path.ok_or_else(|| {
        format!("Linux shell sandbox needs an {description}; command was not run")
    })?;
    let canonical = path.canonicalize().map_err(|error| {
        format!(
            "Linux shell sandbox could not resolve {description} '{}': {error}; command was not run",
            path.display()
        )
    })?;
    if !canonical.is_dir() {
        return Err(format!(
            "Linux shell sandbox {description} '{}' is not a directory; command was not run",
            path.display()
        ));
    }
    #[cfg(target_os = "linux")]
    if (description == "active workspace" || description == "writable root")
        && canonical == Path::new("/")
    {
        return Err(
            "Linux shell sandbox refused `/` as the active workspace; command was not run"
                .to_string(),
        );
    }
    Ok(canonical)
}

#[cfg(target_os = "linux")]
fn canonical_session_scratch(path: &Path) -> Result<PathBuf, String> {
    let metadata = std::fs::symlink_metadata(path).map_err(|error| {
        format!(
            "Linux shell sandbox could not inspect session scratch directory '{}': {error}; command was not run",
            path.display()
        )
    })?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(
            "Linux shell sandbox refused an invalid session scratch directory; command was not run"
                .to_string(),
        );
    }
    let canonical = path.canonicalize().map_err(|error| {
        format!(
            "Linux shell sandbox could not resolve session scratch directory '{}': {error}; command was not run",
            path.display()
        )
    })?;
    let parent = path
        .parent()
        .and_then(|parent| parent.canonicalize().ok())
        .ok_or_else(|| {
            "Linux shell sandbox could not resolve the session directory; command was not run"
                .to_string()
        })?;
    if canonical != parent.join("sandbox") {
        return Err("Linux shell sandbox refused a redirected session scratch directory; command was not run".to_string());
    }
    Ok(canonical)
}

#[cfg(any(target_os = "linux", target_os = "macos", test))]
fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

#[cfg(test)]
#[path = "sandbox_tests.rs"]
mod tests;
