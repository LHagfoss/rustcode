use super::*;

#[test]
fn trusted_passthrough_runs_without_os_sandbox_wrapping() {
    let wrapped = passthrough_command("git push origin main");
    assert_eq!(wrapped.command, "git push origin main");
    assert!(wrapped.inherited_fds.is_empty());
}

/// The originating session's `gh` failure. A network-class error under a
/// network-denying mode must be named as such, not left to the model.
#[test]
fn denial_classification_names_the_restriction_the_mode_enforces() {
    assert_eq!(
        classify_denial(
            "error connecting to api.github.com\ncheck your internet connection or \
https://githubstatus.com"
        ),
        None
    );
    assert_eq!(classify_denial("Could not resolve host: github.com"), None);
    assert_eq!(
        classify_denial("dial tcp 140.82.121.4:443: connect: connection refused"),
        None
    );
    assert_eq!(
        classify_denial("/bin/bash: /Users/me/notes.txt: Operation not permitted"),
        None
    );
    assert_eq!(
        classify_denial("open /etc/sudoers: permission denied"),
        None
    );
    assert_eq!(
        classify_denial("bash: /tmp/ro/file: Read-only file system"),
        Some(SandboxDenial::Write)
    );
    assert_eq!(
        classify_denial("deny file-read-data"),
        Some(SandboxDenial::Read)
    );
}

/// A sandbox must never be blamed for a credential or authorization
/// failure; those keep the harness silent about the mode (#1496).
#[test]
fn denial_classification_defers_to_credentials_and_unmatched_failures() {
    for output in [
        "git@github.com: Permission denied (publickey).",
        "remote: HTTP 401: Unauthorized",
        "API rate limit exceeded for user",
        "fatal: Authentication failed for 'https://github.com/x/y'",
        "cargo: command not found",
    ] {
        assert_eq!(classify_denial(output), None, "{output}");
    }
}

#[test]
fn failure_attribution_names_the_mode_the_class_and_the_smallest_fix() {
    let roots = vec![PathBuf::from("/Users/me/checkout")];
    let network = failure_attribution(
        crate::config::SandboxMode::WorkspaceWrite,
        false,
        true,
        Some(SandboxDenial::Network),
        &roots,
    );
    assert!(network.contains("workspace_write"), "{network}");
    assert!(network.contains("network-permission error"), "{network}");
    assert!(
        network.contains("Possible denied class: network"),
        "{network}"
    );
    assert!(network.contains("network_access=true"), "{network}");
    assert!(network.contains("/sandbox trusted"), "{network}");

    let write = failure_attribution(
        crate::config::SandboxMode::WorkspaceWrite,
        false,
        true,
        Some(SandboxDenial::Write),
        &roots,
    );
    assert!(write.contains("filesystem write error"), "{write}");
    assert!(write.contains("Possible denied class: write"), "{write}");
    assert!(write.contains("/Users/me/checkout"), "{write}");
    assert!(write.contains("filesystem_write_path=<dir>"), "{write}");

    let read_only = failure_attribution(
        crate::config::SandboxMode::ReadOnly,
        false,
        true,
        Some(SandboxDenial::Write),
        &roots,
    );
    assert!(read_only.contains("/Users/me/checkout"), "{read_only}");

    let unmatched = failure_attribution(
        crate::config::SandboxMode::WorkspaceWriteNetwork,
        true,
        true,
        None,
        &roots,
    );
    assert!(unmatched.contains("workspace_write_network"), "{unmatched}");
    assert!(
        unmatched.contains("matches no sandbox denial signature"),
        "{unmatched}"
    );
}

#[test]
fn enabled_network_and_host_permissions_are_not_sandbox_denials() {
    let note = failure_attribution(
        crate::config::SandboxMode::WorkspaceWriteNetwork,
        true,
        true,
        Some(SandboxDenial::Network),
        &[],
    );
    assert!(!note.contains("denies outbound network"), "{note}");
    assert!(!note.contains("Denied class: network"), "{note}");
    assert_eq!(
        classify_denial("open /etc/private: permission denied"),
        None
    );
    assert_eq!(classify_denial("dial tcp: connection refused"), None);
}

#[test]
fn attribution_lists_read_only_one_shot_writable_roots() {
    let roots = vec![PathBuf::from("/approved-one-shot")];
    let note = failure_attribution(
        crate::config::SandboxMode::ReadOnly,
        false,
        true,
        Some(SandboxDenial::Write),
        &roots,
    );
    assert!(note.contains("/approved-one-shot"), "{note}");
    assert!(!note.contains("denies every write"), "{note}");
}

#[test]
fn attribution_uses_granted_network_and_actual_backend_support() {
    let granted = failure_attribution(
        crate::config::SandboxMode::WorkspaceWrite,
        true,
        true,
        Some(SandboxDenial::Network),
        &[],
    );
    assert!(granted.contains("Network access was enabled"), "{granted}");
    assert!(
        !granted.contains("Possible denied class: network"),
        "{granted}"
    );
    for mode in crate::config::SandboxMode::ALL {
        assert!(
            failure_attribution(mode, false, false, Some(SandboxDenial::Write), &[]).is_empty()
        );
    }
    assert!(
        failure_attribution(
            crate::config::SandboxMode::Trusted,
            true,
            true,
            Some(SandboxDenial::Network),
            &[]
        )
        .is_empty()
    );
}

#[test]
fn scoped_writable_root_requires_a_canonical_directory_outside_workspace() {
    let workspace = tempfile::tempdir().unwrap();
    let permitted = tempfile::tempdir().unwrap();
    let permitted_path = permitted.path().canonicalize().unwrap();
    let resolved =
        resolve_scoped_writable_root(permitted_path.to_str().unwrap(), workspace.path()).unwrap();
    assert_eq!(resolved, permitted.path().canonicalize().unwrap());

    #[cfg(unix)]
    {
        let alias_parent = tempfile::tempdir().unwrap();
        let alias = alias_parent.path().join("permitted-alias");
        if std::os::unix::fs::symlink(permitted.path(), &alias).is_ok() {
            assert_eq!(
                resolve_scoped_writable_root(alias.to_str().unwrap(), workspace.path()).unwrap(),
                permitted.path().canonicalize().unwrap()
            );
        }
    }

    let workspace_child = workspace.path().join("child");
    std::fs::create_dir(&workspace_child).unwrap();
    assert!(
        resolve_scoped_writable_root(workspace_child.to_str().unwrap(), workspace.path(),).is_err()
    );
    assert!(
        resolve_scoped_writable_root(
            workspace.path().parent().unwrap().to_str().unwrap(),
            workspace.path(),
        )
        .is_err()
    );
    assert!(resolve_scoped_writable_root("/", workspace.path()).is_err());
    assert!(resolve_scoped_writable_root("relative/path", workspace.path()).is_err());
}

#[cfg(unix)]
#[test]
fn scoped_writable_root_rejects_symlink_alias_into_workspace() {
    let workspace = tempfile::tempdir().unwrap();
    let child = workspace.path().join("child");
    std::fs::create_dir(&child).unwrap();
    let outside = tempfile::tempdir().unwrap();
    let alias = outside.path().join("workspace-child");
    if std::os::unix::fs::symlink(&child, &alias).is_err() {
        return;
    }
    let error =
        resolve_scoped_writable_root(alias.to_str().unwrap(), workspace.path()).unwrap_err();
    assert!(error.contains("must not overlap"), "{error}");
}

#[cfg(target_os = "macos")]
fn macos_policy<'a>(
    workspace: &'a Path,
    writable_roots: &'a [PathBuf],
    session_scratch_roots: &'a [PathBuf],
    command_cwd: Option<&'a Path>,
) -> SandboxPolicy<'a> {
    SandboxPolicy {
        command_cwd,
        workspace_root: Some(workspace),
        writable_roots,
        session_scratch_roots,
        one_shot_writable_roots: &[],
        write_access: true,
        network_access: false,
    }
}

#[cfg(target_os = "macos")]
#[test]
fn seatbelt_command_keeps_paths_out_of_profile_and_quotes_shell_arguments() {
    let workspace = tempfile::Builder::new()
        .prefix("rustcode workspace's ")
        .tempdir()
        .unwrap();
    let roots = vec![workspace.path().to_path_buf()];
    let prepared = command(
        "printf '%s' \"a b\"",
        macos_policy(workspace.path(), &roots, &[], Some(workspace.path())),
    )
    .unwrap();

    assert!(prepared.command.contains("/usr/bin/sandbox-exec"));
    assert!(prepared.command.contains("deny default"));
    assert!(prepared.command.contains("WRITABLE_ROOT_0"));
    assert!(prepared.command.contains("printf"));
    assert!(prepared.command.contains("a b"));
    assert!(prepared.command.contains("'\\''"));
    assert!(!prepared.command.contains("rustcode workspace's "));
    assert!(prepared.inherited_fds.is_empty());

    let profile = seatbelt_profile(1, false);
    assert!(profile.contains("(deny default)"));
    assert!(profile.contains("WRITABLE_ROOT_0"));
    assert!(!profile.contains(&workspace.path().to_string_lossy().to_string()));
    assert!(!profile.contains("network-outbound"));
    assert!(seatbelt_profile(1, true).contains("(allow network-outbound)"));
}

#[cfg(target_os = "macos")]
#[test]
fn seatbelt_command_fails_closed_without_sandbox_exec() {
    let workspace = tempfile::tempdir().unwrap();
    let roots = vec![workspace.path().to_path_buf()];
    let error = command_with_seatbelt_path(
        "touch must-not-run",
        macos_policy(workspace.path(), &roots, &[], Some(workspace.path())),
        Path::new("/definitely/missing/sandbox-exec"),
    )
    .unwrap_err();

    assert!(error.contains("sandbox-exec"));
    assert!(error.contains("command was not run"));
}

#[cfg(target_os = "macos")]
#[test]
fn macos_requires_workspace_and_rejects_cwd_outside_writable_roots() {
    let workspace = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let roots = vec![workspace.path().to_path_buf()];

    let missing_workspace = command(
        "id",
        SandboxPolicy {
            command_cwd: None,
            workspace_root: None,
            writable_roots: &[],
            session_scratch_roots: &[],
            one_shot_writable_roots: &[],
            write_access: true,
            network_access: false,
        },
    )
    .unwrap_err();
    assert!(missing_workspace.contains("active workspace"));
    assert!(missing_workspace.contains("command was not run"));

    let outside_cwd = command(
        "id",
        macos_policy(workspace.path(), &roots, &[], Some(outside.path())),
    )
    .unwrap_err();
    assert!(outside_cwd.contains("outside its writable roots"));
    assert!(outside_cwd.contains("command was not run"));
}

#[cfg(target_os = "macos")]
#[test]
fn macos_rejects_a_session_scratch_symlink() {
    use std::os::unix::fs::symlink;

    let workspace = tempfile::tempdir().unwrap();
    let session = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let scratch = session.path().join("sandbox");
    symlink(outside.path(), &scratch).unwrap();
    let roots = vec![workspace.path().to_path_buf(), scratch.clone()];
    let scratch_roots = vec![scratch];

    let error = command(
        "id",
        macos_policy(
            workspace.path(),
            &roots,
            &scratch_roots,
            Some(workspace.path()),
        ),
    )
    .unwrap_err();

    assert!(error.contains("invalid session scratch directory"));
    assert!(error.contains("command was not run"));
}

#[cfg(target_os = "macos")]
#[test]
fn seatbelt_allows_workspace_and_session_writes_but_denies_outside_and_network() {
    let workspace = tempfile::tempdir().unwrap();
    let session = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let scratch = session.path().join("sandbox");
    std::fs::create_dir(&scratch).unwrap();
    let workspace_file = workspace.path().join("workspace-write");
    let scratch_file = scratch.join("session-write");
    let outside_file = outside.path().join("outside-write");
    let roots = vec![workspace.path().to_path_buf(), scratch.clone()];
    let scratch_roots = vec![scratch.clone()];
    let write_command = format!(
        "printf w > {}; printf s > {}; printf o > {}",
        shell_quote(&workspace_file.to_string_lossy()),
        shell_quote(&scratch_file.to_string_lossy()),
        shell_quote(&outside_file.to_string_lossy()),
    );
    let prepared = command(
        &write_command,
        macos_policy(
            workspace.path(),
            &roots,
            &scratch_roots,
            Some(workspace.path()),
        ),
    )
    .unwrap();
    let output = run_sandboxed(prepared, workspace.path());
    if seatbelt_is_unavailable(&output) {
        eprintln!("skipping Seatbelt enforcement assertions: nested Seatbelt is unavailable");
        return;
    }
    assert!(
        !output.success,
        "outside write should be denied: {}",
        String::from_utf8_lossy(output.stderr.bytes())
    );
    assert_eq!(std::fs::read_to_string(workspace_file).unwrap(), "w");
    assert_eq!(std::fs::read_to_string(scratch_file).unwrap(), "s");
    assert!(!outside_file.exists());

    let ipv4_listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let ipv4_port = ipv4_listener.local_addr().unwrap().port();
    let ipv6_listener = std::net::TcpListener::bind(("::1", 0)).unwrap();
    let ipv6_port = ipv6_listener.local_addr().unwrap().port();
    for (family, host, port) in [
        ("AF_INET", "127.0.0.1", ipv4_port),
        ("AF_INET6", "::1", ipv6_port),
    ] {
        let script = format!(
            "import errno,socket;\ns=socket.socket(socket.{family}, socket.SOCK_STREAM)\ntry: s.connect(({host:?}, {port}))\nexcept OSError as e: assert e.errno in (errno.EPERM, errno.EACCES), e\nelse: raise AssertionError('{family} connection was allowed')"
        );
        let network_command = format!("python3 -c {}", shell_quote(&script));
        let prepared = command(
            &network_command,
            macos_policy(
                workspace.path(),
                &roots,
                &scratch_roots,
                Some(workspace.path()),
            ),
        )
        .unwrap();
        let output = run_sandboxed(prepared, workspace.path());
        assert!(
            output.success,
            "{family} socket was not denied: {}",
            String::from_utf8_lossy(output.stderr.bytes())
        );
    }
}

#[cfg(target_os = "macos")]
#[test]
fn seatbelt_denies_writes_through_workspace_symlinks() {
    use std::os::unix::fs::symlink;

    let workspace = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let outside_file = outside.path().join("symlink-escape");
    let link = workspace.path().join("outside-link");
    symlink(outside.path(), &link).unwrap();
    let roots = vec![workspace.path().to_path_buf()];
    let command_text = format!(
        "printf x > {}",
        shell_quote(&link.join("symlink-escape").to_string_lossy())
    );
    let prepared = command(
        &command_text,
        macos_policy(workspace.path(), &roots, &[], Some(workspace.path())),
    )
    .unwrap();
    let output = run_sandboxed(prepared, workspace.path());
    if seatbelt_is_unavailable(&output) {
        eprintln!("skipping Seatbelt enforcement assertions: nested Seatbelt is unavailable");
        return;
    }

    assert!(!output.success, "symlink escape should fail");
    assert!(!outside_file.exists(), "symlink escaped the writable root");
}

#[test]
fn shell_quote_keeps_metacharacters_as_data() {
    assert_eq!(
        shell_quote("a'b; $(touch nope)"),
        "'a'\\''b; $(touch nope)'"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn network_filter_restricts_socket_families_and_io_uring() {
    let instructions = network_filter_instructions().unwrap();
    let compared_values = instructions
        .iter()
        .filter(|instruction| instruction.code == 0x15)
        .map(|instruction| instruction.k)
        .collect::<Vec<_>>();
    #[cfg(target_arch = "x86_64")]
    assert_eq!(compared_values.first(), Some(&0xc000_003e));
    #[cfg(target_arch = "aarch64")]
    assert_eq!(compared_values.first(), Some(&0xc000_00b7));
    for syscall in [
        libc::SYS_socket,
        libc::SYS_socketpair,
        libc::SYS_connect,
        libc::SYS_io_uring_setup,
        libc::SYS_io_uring_enter,
        libc::SYS_io_uring_register,
    ] {
        assert!(compared_values.contains(&(syscall as u32)));
    }
    assert!(compared_values.contains(&(libc::AF_UNIX as u32)));
    assert!(instructions.iter().any(|instruction| {
        instruction.code == 0x06 && instruction.k == (0x0005_0000 | libc::EPERM as u32)
    }));
}

#[cfg(target_os = "linux")]
#[test]
fn seccomp_filter_fd_rewinds_after_consumption() {
    use std::io::{Seek, SeekFrom};
    use std::os::fd::AsRawFd;

    let mut filter = create_network_filter().unwrap();
    filter.seek(SeekFrom::End(0)).unwrap();
    assert!(filter.stream_position().unwrap() > 0);
    rewind_filter_fd(filter.as_raw_fd()).unwrap();
    assert_eq!(filter.stream_position().unwrap(), 0);
}

#[cfg(target_os = "linux")]
#[test]
fn missing_workspace_fails_closed() {
    let error = command(
        "id",
        SandboxPolicy {
            command_cwd: None,
            workspace_root: None,
            writable_roots: &[],
            session_scratch_roots: &[],
            one_shot_writable_roots: &[],
            write_access: true,
            network_access: false,
        },
    )
    .unwrap_err();
    assert!(error.contains("needs an active workspace"));
    assert!(error.contains("command was not run"));
}

#[cfg(target_os = "linux")]
#[test]
fn working_directory_outside_writable_roots_fails_closed() {
    let workspace = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let roots = vec![workspace.path().to_path_buf()];
    let error = command(
        "id",
        SandboxPolicy {
            command_cwd: Some(outside.path()),
            workspace_root: Some(workspace.path()),
            writable_roots: &roots,
            session_scratch_roots: &[],
            one_shot_writable_roots: &[],
            write_access: true,
            network_access: false,
        },
    )
    .unwrap_err();
    assert!(error.contains("outside its writable roots"));
    assert!(error.contains("command was not run"));
}

#[cfg(target_os = "linux")]
#[test]
fn working_directory_symlink_cannot_escape_workspace() {
    use std::os::unix::fs::symlink;

    let workspace = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let cwd_link = workspace.path().join("outside-link");
    symlink(outside.path(), &cwd_link).unwrap();
    let roots = vec![workspace.path().to_path_buf()];
    let error = command(
        "id",
        SandboxPolicy {
            command_cwd: Some(&cwd_link),
            workspace_root: Some(workspace.path()),
            writable_roots: &roots,
            session_scratch_roots: &[],
            one_shot_writable_roots: &[],
            write_access: true,
            network_access: false,
        },
    )
    .unwrap_err();
    assert!(error.contains("outside its writable roots"));
    assert!(error.contains("command was not run"));
}

#[cfg(target_os = "linux")]
#[test]
fn session_scratch_symlink_redirection_fails_closed() {
    use std::os::unix::fs::symlink;

    let workspace = tempfile::tempdir().unwrap();
    let session = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let scratch_link = session.path().join("sandbox");
    symlink(outside.path(), &scratch_link).unwrap();
    let roots = vec![workspace.path().to_path_buf(), scratch_link.clone()];
    let scratch_roots = vec![scratch_link];
    let error = command(
        "id",
        SandboxPolicy {
            command_cwd: Some(workspace.path()),
            workspace_root: Some(workspace.path()),
            writable_roots: &roots,
            session_scratch_roots: &scratch_roots,
            one_shot_writable_roots: &[],
            write_access: true,
            network_access: false,
        },
    )
    .unwrap_err();
    assert!(error.contains("invalid session scratch directory"));
    assert!(error.contains("command was not run"));
}

#[cfg(target_os = "linux")]
#[test]
fn missing_unused_session_scratch_root_is_omitted() {
    let workspace = tempfile::tempdir().unwrap();
    let session = tempfile::tempdir().unwrap();
    let scratch = session.path().join("sandbox");
    let roots = vec![workspace.path().to_path_buf(), scratch.clone()];
    let scratch_roots = vec![scratch.clone()];
    let prepared = command(
        "true",
        SandboxPolicy {
            command_cwd: Some(workspace.path()),
            workspace_root: Some(workspace.path()),
            writable_roots: &roots,
            session_scratch_roots: &scratch_roots,
            one_shot_writable_roots: &[],
            write_access: true,
            network_access: true,
        },
    )
    .unwrap();
    assert!(!prepared.command.contains(&scratch.display().to_string()));
}

#[cfg(target_os = "linux")]
#[test]
fn sandbox_command_contains_filesystem_mounts_without_a_runtime_probe() {
    let workspace = tempfile::tempdir().unwrap();
    let roots = vec![workspace.path().to_path_buf()];
    let output = command(
        "printf '%s' \"a b\"",
        SandboxPolicy {
            command_cwd: Some(workspace.path()),
            workspace_root: Some(workspace.path()),
            writable_roots: &roots,
            session_scratch_roots: &[],
            one_shot_writable_roots: &[],
            write_access: true,
            network_access: true,
        },
    );
    if find_bubblewrap().is_some() {
        let wrapped = output.unwrap();
        assert!(wrapped.command.contains("--ro-bind"));
        assert!(wrapped.command.contains("--bind"));
        assert!(wrapped.command.contains("printf"));
        assert!(wrapped.command.contains("a b"));
        assert!(wrapped.inherited_fds.is_empty());
    } else {
        eprintln!("skipping bwrap argv assertions: bubblewrap is unavailable");
        assert!(output.unwrap_err().contains("install bubblewrap"));
    }
}

#[cfg(target_os = "linux")]
#[test]
fn bubblewrap_blocks_host_writes_and_network_when_available() {
    if !runtime_tests_available() {
        let workspace = tempfile::tempdir().unwrap();
        let marker = workspace.path().join("command-must-not-run");
        let roots = vec![workspace.path().to_path_buf()];
        let result = command(
            &format!("touch {}", shell_quote(&marker.to_string_lossy())),
            SandboxPolicy {
                command_cwd: Some(workspace.path()),
                workspace_root: Some(workspace.path()),
                writable_roots: &roots,
                session_scratch_roots: &[],
                one_shot_writable_roots: &[],
                write_access: true,
                network_access: false,
            },
        );
        match result {
            Ok(prepared) => {
                let output = run_sandboxed(prepared, workspace.path());
                assert!(
                    !output.success,
                    "sandbox setup unexpectedly succeeded on this runner"
                );
                let error = String::from_utf8_lossy(output.stderr.bytes());
                assert!(
                    error.contains("setting up uid map: Permission denied"),
                    "unexpected sandbox setup failure: {error}"
                );
            }
            Err(error) => {
                assert!(error.contains("command was not run"), "{error}");
            }
        }
        assert!(!marker.exists(), "command ran after sandbox setup failed");
        return;
    }
    let workspace = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let outside_file = outside.path().join("should-not-exist");
    let workspace_file = workspace.path().join("allowed-write");
    let command_text = format!(
        "printf x > {}; printf y > {}",
        shell_quote(&outside_file.to_string_lossy()),
        shell_quote(&workspace_file.to_string_lossy())
    );
    let roots = vec![workspace.path().to_path_buf()];
    let make_policy = || SandboxPolicy {
        command_cwd: Some(workspace.path()),
        workspace_root: Some(workspace.path()),
        writable_roots: &roots,
        session_scratch_roots: &[],
        one_shot_writable_roots: &[],
        write_access: true,
        network_access: false,
    };
    let wrapped = command(&command_text, make_policy()).unwrap();
    use std::os::fd::AsRawFd;
    assert_eq!(
        unsafe { libc::lseek(wrapped.inherited_fds[0].as_raw_fd(), 0, libc::SEEK_CUR,) },
        0,
        "seccomp filter must be rewound after the bwrap probe"
    );
    let output = run_sandboxed(wrapped, workspace.path());
    assert!(
        output.success,
        "{}",
        String::from_utf8_lossy(output.stderr.bytes())
    );
    assert!(
        !outside_file.exists(),
        "sandbox wrote outside the workspace"
    );
    assert_eq!(std::fs::read_to_string(workspace_file).unwrap(), "y");

    let git = command("git init -q", make_policy()).unwrap();
    let output = run_sandboxed(git, workspace.path());
    assert!(
        output.success,
        "git init failed: {}",
        String::from_utf8_lossy(output.stderr.bytes())
    );
    assert!(workspace.path().join(".git").is_dir());

    for family in ["AF_INET", "AF_INET6"] {
        let script = format!(
            "import errno,socket;\ntry: socket.socket(socket.{family}, socket.SOCK_STREAM)\nexcept OSError as e: assert e.errno == errno.EPERM, e\nelse: raise AssertionError('{family} socket was allowed')"
        );
        let network_command = format!("python3 -c {}", shell_quote(&script));
        let output = run_sandboxed(
            command(&network_command, make_policy()).unwrap(),
            workspace.path(),
        );
        assert!(
            output.success,
            "{family} was not denied: {}",
            String::from_utf8_lossy(output.stderr.bytes())
        );
    }
    let unix_script = "import socket; a,b=socket.socketpair(socket.AF_UNIX); a.send(b'x'); assert b.recv(1)==b'x'";
    let unix_command = format!("python3 -c {}", shell_quote(unix_script));
    let output = run_sandboxed(
        command(&unix_command, make_policy()).unwrap(),
        workspace.path(),
    );
    assert!(
        output.success,
        "AF_UNIX socketpair failed: {}",
        String::from_utf8_lossy(output.stderr.bytes())
    );
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn read_only_mode_denies_writes_inside_workspace() {
    if !runtime_tests_available() {
        return;
    }
    let workspace = tempfile::tempdir().unwrap();
    let marker = workspace.path().join("must-not-be-created");
    let roots = vec![workspace.path().to_path_buf()];
    let prepared = command(
        &format!("printf x > {}", shell_quote(&marker.to_string_lossy())),
        SandboxPolicy {
            command_cwd: Some(workspace.path()),
            workspace_root: Some(workspace.path()),
            writable_roots: &roots,
            session_scratch_roots: &[],
            one_shot_writable_roots: &[],
            write_access: false,
            network_access: false,
        },
    )
    .unwrap();
    let output = run_sandboxed(prepared, workspace.path());
    assert!(
        !output.success,
        "read-only sandbox accepted a workspace write"
    );
    assert!(
        !marker.exists(),
        "read-only sandbox created a workspace file"
    );
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn one_shot_directory_is_writable_without_widening_other_paths() {
    if !runtime_tests_available() {
        return;
    }
    let workspace = tempfile::tempdir().unwrap();
    let approved = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let approved_path = approved.path().canonicalize().unwrap();
    let approved_root =
        resolve_scoped_writable_root(approved_path.to_str().unwrap(), workspace.path()).unwrap();
    let prepared = command(
        &format!(
            "printf ok > {}",
            shell_quote(&approved_path.join("allowed").to_string_lossy())
        ),
        SandboxPolicy {
            command_cwd: Some(workspace.path()),
            workspace_root: Some(workspace.path()),
            writable_roots: &[workspace.path().to_path_buf()],
            session_scratch_roots: &[],
            one_shot_writable_roots: &[approved_root],
            write_access: false,
            network_access: false,
        },
    )
    .unwrap();
    let output = run_sandboxed(prepared, workspace.path());
    assert!(
        output.success,
        "approved directory write failed: {}",
        String::from_utf8_lossy(output.stderr.bytes())
    );
    assert_eq!(std::fs::read(approved_path.join("allowed")).unwrap(), b"ok");

    let denied = command(
        &format!(
            "printf no > {}",
            shell_quote(&other.path().join("denied").to_string_lossy())
        ),
        SandboxPolicy {
            command_cwd: Some(workspace.path()),
            workspace_root: Some(workspace.path()),
            writable_roots: &[workspace.path().to_path_buf()],
            session_scratch_roots: &[],
            one_shot_writable_roots: &[],
            write_access: false,
            network_access: false,
        },
    )
    .unwrap();
    let output = run_sandboxed(denied, workspace.path());
    assert!(
        !output.success,
        "unapproved external directory write succeeded"
    );
    assert!(!other.path().join("denied").exists());
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn run_sandboxed(command: SandboxedCommand, cwd: &Path) -> rustcode_command::CommandOutput {
    rustcode_command::run_with_timeout(
        &rustcode_command::CommandRequest {
            command: command.command,
            status_command: None,
            sandboxed_shell: true,
            cwd: Some(cwd.to_path_buf()),
            env: Vec::new(),
            timeout: std::time::Duration::from_secs(10),
            process_group: true,
            inherited_fds: command.inherited_fds,
        },
        None,
    )
    .expect("sandboxed command should start")
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn sandbox_wrapper_does_not_run_ambient_bash_env_before_entering_sandbox() {
    const CHILD_MODE: &str = "RUSTCODE_SANDBOX_STARTUP_TEST_CHILD";
    const CHILD_WORKSPACE: &str = "RUSTCODE_SANDBOX_STARTUP_TEST_WORKSPACE";
    const CHILD_MARKER: &str = "RUSTCODE_SANDBOX_STARTUP_TEST_MARKER";

    if std::env::var_os(CHILD_MODE).is_some() {
        let workspace = PathBuf::from(std::env::var_os(CHILD_WORKSPACE).unwrap());
        let marker = PathBuf::from(std::env::var_os(CHILD_MARKER).unwrap());
        let roots = vec![workspace.clone()];
        let prepared = command(
            "true",
            SandboxPolicy {
                command_cwd: Some(&workspace),
                workspace_root: Some(&workspace),
                writable_roots: &roots,
                session_scratch_roots: &[],
                one_shot_writable_roots: &[],
                write_access: true,
                network_access: false,
            },
        )
        .unwrap();
        let output = run_sandboxed(prepared, &workspace);
        #[cfg(target_os = "macos")]
        if seatbelt_is_unavailable(&output) {
            return;
        }
        assert!(
            output.success,
            "sandbox wrapper failed: {}",
            String::from_utf8_lossy(output.stderr.bytes())
        );
        assert!(
            !marker.exists(),
            "ambient BASH_ENV ran before sandbox entry"
        );
        return;
    }

    #[cfg(target_os = "linux")]
    if !runtime_tests_available() {
        eprintln!("skipping startup environment integration: bwrap unavailable");
        return;
    }

    let workspace = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let marker = outside.path().join("outside-marker");
    let startup = outside.path().join("bash-env.sh");
    std::fs::write(
        &startup,
        format!("touch {}\n", shell_quote(&marker.to_string_lossy())),
    )
    .unwrap();

    let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "tools::exec::sandbox::tests::sandbox_wrapper_does_not_run_ambient_bash_env_before_entering_sandbox",
                "--nocapture",
            ])
            .env(CHILD_MODE, "1")
            .env(CHILD_WORKSPACE, workspace.path())
            .env(CHILD_MARKER, &marker)
            .env("BASH_ENV", &startup)
            .status()
            .unwrap();

    assert!(status.success());
    assert!(
        !marker.exists(),
        "ambient BASH_ENV ran before sandbox entry"
    );
}

#[cfg(target_os = "macos")]
fn seatbelt_is_unavailable(output: &rustcode_command::CommandOutput) -> bool {
    String::from_utf8_lossy(output.stderr.bytes())
        .contains("sandbox_apply: Operation not permitted")
}
