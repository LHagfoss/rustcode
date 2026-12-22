use super::{command_confirmation_scope_in, posix_command_confirmation_scope};
use rustcode_command::ShellKind::{Cmd, Posix, Pwsh, WindowsPowerShell};

#[test]
fn posix_classification_is_unchanged() {
    for command in [
        "git status --short",
        "cat 'my file.txt' | head -n 3",
        "rg \"fn main\" src 2>/dev/null",
        "rm -rf build",
        "echo hi > out.txt",
    ] {
        assert_eq!(
            command_confirmation_scope_in(Posix, command),
            posix_command_confirmation_scope(command),
            "{command}"
        );
    }
}

#[test]
fn powershell_auto_approves_only_plain_read_only_commands() {
    for shell in [Pwsh, WindowsPowerShell] {
        for command in [
            "git status --short",
            "git log --oneline -n 5 | sort",
            "git status && git diff --stat",
            "ls src/ui; cat Cargo.toml",
            "rg -n TODO src",
        ] {
            assert_eq!(
                command_confirmation_scope_in(shell, command),
                None,
                "{command}"
            );
        }
    }
}

#[test]
fn powershell_text_that_sh_would_read_differently_needs_confirmation() {
    for command in [
        "echo \u{201c}'\u{201d} ; Remove-Item -Recurse src ; echo \u{201c}'\u{201d}",
        "echo \u{2018}\"\u{2019} ; Remove-Item -Recurse src ; echo \u{2018}\"\u{2019}",
        "cat 'notes.txt'",
        "ls \"C:/Program Files\"",
    ] {
        assert_eq!(posix_command_confirmation_scope(command), None, "{command}");
        for shell in [Pwsh, WindowsPowerShell] {
            assert!(
                command_confirmation_scope_in(shell, command).is_some(),
                "{command}"
            );
        }
    }
}

#[test]
fn mutating_powershell_commands_need_confirmation() {
    for shell in [Pwsh, WindowsPowerShell, Cmd] {
        for command in [
            "Remove-Item -Recurse -Force src",
            "Set-Content -Path a.txt -Value x",
            "git status; Remove-Item a.txt",
            "ls | Out-File listing.txt",
            "del /s /q src",
            "git push",
        ] {
            assert!(
                command_confirmation_scope_in(shell, command).is_some(),
                "{command}"
            );
        }
    }
}

#[test]
fn cmd_never_auto_approves() {
    for command in ["git status", "echo 'a & del /q src'", "date 01-01-2020"] {
        assert!(
            command_confirmation_scope_in(Cmd, command).is_some(),
            "{command}"
        );
    }
}
