//! Confirmation scoping, destructive-command checks, sudo/home-traversal guards, and git checks.

use serde_json::Value;

use super::read_only::is_read_only_segment;
use super::shell::{
    SUDO_LONG_OPTS_WITH_VALUE, SUDO_SHORT_OPTS_WITH_VALUE, command_basename, git_subcommand,
    split_command_segments, without_null_redirects,
};

pub(super) fn destructive_git_scope(segment: &str) -> Option<String> {
    let tokens = segment.split_whitespace().collect::<Vec<_>>();
    let (subcommand, subcommand_index) = git_subcommand(&tokens)?;
    let arguments = &tokens[subcommand_index + 1..];
    if arguments.iter().any(|token| {
        *token == "-f" || *token == "-ff" || *token == "-D" || token.starts_with("--force")
    }) {
        return Some(format!("git {subcommand} force operation"));
    }
    let scope = match subcommand {
        "restore" => "working-tree or index paths",
        "checkout" => "checked-out paths or branch state",
        "reset" => "HEAD, index, and possibly working-tree paths",
        "clean" => "untracked files and directories",
        "branch"
            if arguments
                .iter()
                .any(|arg| *arg == "-d" || *arg == "--delete") =>
        {
            "deleted local branch"
        }
        _ => return None,
    };
    Some(format!("git {subcommand}: {scope}"))
}

/// Why a command is too destructive to ever be remembered as a reusable
/// approval, if it is: it deletes a tree, rewrites git state, runs as root,
/// writes a disk, drops data, or runs a downloaded script. The desktop also
/// hides the timed and standing grants for these, so neither side can turn one
/// into a held-down "Allow".
pub(crate) fn destructive_command_reason(command: &str) -> Option<&'static str> {
    let lowered = command.to_ascii_lowercase();
    if ["drop table", "drop database", "drop schema"]
        .iter()
        .any(|drop| lowered.contains(drop))
    {
        return Some("drops data");
    }
    let downloaded_pipe = lowered.split('|').next().is_some_and(|head| {
        (head.contains("curl") || head.contains("wget"))
            && lowered
                .split('|')
                .nth(1)
                .and_then(|rest| rest.split_whitespace().next())
                .is_some_and(|first| {
                    matches!(
                        command_basename(first).to_ascii_lowercase().as_str(),
                        "sh" | "bash" | "zsh" | "python" | "python3"
                    )
                })
    });
    if downloaded_pipe {
        return Some("runs a downloaded script");
    }
    for segment in split_command_segments(&without_null_redirects(command)) {
        let tokens = segment.split_whitespace().collect::<Vec<_>>();
        let Some(first) = tokens.first() else {
            continue;
        };
        let binary = command_basename(first).to_ascii_lowercase();
        match binary.as_str() {
            "sudo" | "doas" | "mkfs" | "dd" | "shred" | "wipefs" | "fdisk" | "sfdisk"
            | "parted" | "diskutil" | "killall" | "truncate" => return Some("changes the machine"),
            "rm" => {
                let recursive = tokens.iter().skip(1).any(|token| {
                    *token == "--recursive"
                        || (token.starts_with('-') && (token.contains('r') || token.contains('R')))
                });
                if recursive {
                    return Some("deletes a tree");
                }
            }
            "git" => {
                if destructive_git_scope(&segment).is_some() {
                    return Some("rewrites git state");
                }
            }
            _ => {}
        }
    }
    None
}

pub(crate) fn command_confirmation_scope(command: &str) -> Option<String> {
    command_confirmation_scope_in(rustcode_command::host_shell(), command)
}

/// The classification below reads `command` as POSIX sh. A shell that
/// tokenizes it differently can run something the parser took for quoted text
/// (PowerShell also accepts typographic quotes, `cmd.exe` ignores single
/// quotes), so there a command is read-only only when it also contains nothing
/// the two shells could disagree on.
pub(super) fn command_confirmation_scope_in(
    shell: rustcode_command::ShellKind,
    command: &str,
) -> Option<String> {
    let scope = posix_command_confirmation_scope(command);
    if scope.is_none() && !shell_reads_command_like_posix(shell, command) {
        return Some("command not verifiable as read-only in this shell".to_string());
    }
    scope
}

fn shell_reads_command_like_posix(shell: rustcode_command::ShellKind, command: &str) -> bool {
    match shell {
        rustcode_command::ShellKind::Posix => true,
        // Bare words, switches, forward-slash paths and command separators
        // mean the same in PowerShell; quotes, escapes, expansions and any
        // non-ASCII character do not.
        rustcode_command::ShellKind::Pwsh | rustcode_command::ShellKind::WindowsPowerShell => {
            command.chars().all(|character| {
                character.is_ascii_alphanumeric()
                    || matches!(
                        character,
                        ' ' | '\n' | '-' | '_' | '.' | '/' | ':' | '=' | '|' | ';' | '&'
                    )
            })
        }
        // `cmd.exe` runs programs from the working directory first and gives
        // several inspection names (`date`, `sort /o`) a mutating meaning.
        rustcode_command::ShellKind::Cmd => false,
    }
}

pub(super) fn posix_command_confirmation_scope(command: &str) -> Option<String> {
    // Strip `/dev/null` sinks and fd duplications first so `|`/`&` inside
    // them (`2>&1`) don't split phantom segments below.
    let scannable = without_null_redirects(command);
    let segments = split_command_segments(&scannable);
    let git_scopes = segments
        .iter()
        .filter_map(|segment| destructive_git_scope(segment))
        .collect::<Vec<_>>();
    if !git_scopes.is_empty() {
        return Some(git_scopes.join("; "));
    }
    // Redirections into `/dev/null` and fd duplications (`2>&1`) cannot
    // clobber files, so they don't force confirmation on their own.
    if scannable
        .chars()
        .any(|character| matches!(character, '<' | '>'))
    {
        return Some("shell redirection".to_string());
    }
    if segments.iter().all(|segment| is_read_only_segment(segment)) {
        None
    } else {
        Some("unclassified or potentially mutating shell command".to_string())
    }
}

pub(crate) fn command_requires_confirmation(args: &Value) -> bool {
    args.get("network_access").and_then(Value::as_bool) == Some(true)
        || args.get("filesystem_write_path").is_some()
        || args
            .get("command")
            .and_then(Value::as_str)
            .map(|command| command_confirmation_scope(command).is_some())
            .unwrap_or(true)
}

pub(crate) fn command_confirmation_preview(
    command: &str,
    mode: crate::config::SandboxMode,
    one_shot_network_access: bool,
    one_shot_filesystem_write_path: Option<&str>,
) -> String {
    let scope = command_confirmation_scope(command).unwrap_or("command execution".to_string());
    let mut preview = format!(
        "resolved command: {command}\nscope: {scope}\neffective OS permissions: {}",
        mode.effective_description()
    );
    if one_shot_network_access {
        preview.push_str("\nrequested for this command: network access (one time)");
    }
    if let Some(path) = one_shot_filesystem_write_path {
        preview.push_str(&format!(
            "\nrequested for this command: write access to '{path}' (one time)"
        ));
    }
    preview
}

/// Return the explicitly requested base branch from a `gh pr create` command.
///
/// The command is still executed by the normal shell path; this narrow parser
/// only gives the harness enough information to avoid asking GitHub to create
/// a PR when the local repository has no corresponding remote base.
pub(crate) fn pull_request_base(command: &str) -> Option<String> {
    split_command_segments(command)
        .into_iter()
        .find_map(|segment| {
            let tokens = segment.split_whitespace().collect::<Vec<_>>();
            let binary = tokens.first()?.rsplit(['/', '\\']).next()?;
            if binary != "gh"
                || tokens.get(1).copied() != Some("pr")
                || tokens.get(2).copied() != Some("create")
            {
                return None;
            }

            tokens[3..]
                .windows(2)
                .find_map(|pair| {
                    (pair[0] == "--base").then(|| pair[1].trim_matches(['\'', '"']).to_string())
                })
                .or_else(|| {
                    tokens[3..].iter().find_map(|token| {
                        token
                            .strip_prefix("--base=")
                            .map(|base| base.trim_matches(['\'', '"']).to_string())
                    })
                })
                .filter(|base| !base.is_empty())
        })
}

fn segment_is_interactive_sudo(segment: &str) -> bool {
    let mut tokens = segment.split_whitespace();
    let Some(first) = tokens.next() else {
        return false;
    };
    if first.rsplit(['/', '\\']).next() != Some("sudo") {
        return false;
    }
    let mut non_interactive = false;
    let mut reads_stdin = false;
    while let Some(token) = tokens.next() {
        if token == "--" {
            break;
        }
        if let Some(long) = token.strip_prefix("--") {
            let name = long.split('=').next().unwrap_or(long);
            match name {
                "non-interactive" => non_interactive = true,
                "stdin" => reads_stdin = true,
                _ => {
                    if SUDO_LONG_OPTS_WITH_VALUE.contains(&name) && !long.contains('=') {
                        tokens.next();
                    }
                }
            }
            continue;
        }
        if let Some(short) = token.strip_prefix('-')
            && !short.is_empty()
        {
            let mut chars = short.chars();
            while let Some(ch) = chars.next() {
                match ch {
                    'n' => non_interactive = true,
                    'S' => reads_stdin = true,
                    c if SUDO_SHORT_OPTS_WITH_VALUE.contains(c) => {
                        if chars.next().is_none() {
                            tokens.next();
                        }
                        break;
                    }
                    _ => {}
                }
            }
            continue;
        }
        break;
    }
    reads_stdin || !non_interactive
}

pub(crate) fn has_interactive_sudo(cmd: &str) -> bool {
    split_command_segments(cmd)
        .iter()
        .any(|segment| segment_is_interactive_sudo(segment))
}

/// Whether a command walks the whole home directory (or `/`): a recursive
/// tool such as `find ~` or `du -sh /`, or a glob that descends into home's
/// children such as `~/*/name`. On macOS such a walk enters privacy-protected
/// folders (Desktop, Documents, Downloads, iCloud and cloud-storage mounts),
/// where a background session owner can block indefinitely instead of being
/// refused (#2022). A scoped path like `find ~/code` is not a home-wide walk.
pub(crate) fn is_home_wide_traversal(cmd: &str) -> bool {
    split_command_segments(cmd).iter().any(|segment| {
        let tokens = segment
            .split_whitespace()
            .map(unquote_word)
            .collect::<Vec<_>>();
        let Some((program, arguments)) = tokens.split_first() else {
            return false;
        };
        if arguments
            .iter()
            .any(|token| descends_into_home_children(token))
        {
            return true;
        }
        let recursive = match command_basename(program) {
            "find" | "fd" | "fdfind" | "du" | "tree" | "rg" | "ag" => true,
            "grep" | "egrep" | "fgrep" => arguments.iter().any(|token| {
                matches!(*token, "--recursive" | "--dereference-recursive")
                    || is_short_flag_with(token, &['r', 'R'])
            }),
            "ls" => arguments
                .iter()
                .any(|token| *token == "--recursive" || is_short_flag_with(token, &['R'])),
            _ => false,
        };
        recursive && arguments.iter().any(|token| is_home_or_root(token))
    })
}

fn unquote_word(word: &str) -> &str {
    for quote in ['\'', '"'] {
        if let Some(inner) = word
            .strip_prefix(quote)
            .and_then(|rest| rest.strip_suffix(quote))
        {
            return inner;
        }
    }
    word
}

fn is_short_flag_with(token: &str, flags: &[char]) -> bool {
    token.len() > 1
        && token.starts_with('-')
        && !token.starts_with("--")
        && token[1..].chars().any(|flag| flags.contains(&flag))
}

/// The part of `path` after a home-directory prefix (`~/`, `$HOME/`,
/// `/Users/<name>/`, `/home/<name>/`), or `None` when it is not under home.
/// The bare home directory yields `Some("")`.
fn home_relative(path: &str) -> Option<&str> {
    for home in ["~", "$HOME"] {
        if let Some(rest) = path.strip_prefix(home) {
            if rest.is_empty() {
                return Some("");
            }
            if let Some(rest) = rest.strip_prefix('/') {
                return Some(rest);
            }
        }
    }
    for base in ["/Users/", "/home/"] {
        if let Some(rest) = path.strip_prefix(base) {
            let (user, rest) = rest.split_once('/').unwrap_or((rest, ""));
            if !user.is_empty() && !user.contains(['*', '?', '[']) {
                return Some(rest);
            }
        }
    }
    None
}

fn is_home_or_root(path: &str) -> bool {
    path == "/" || home_relative(path).is_some_and(|rest| rest.trim_matches('/').is_empty())
}

fn descends_into_home_children(path: &str) -> bool {
    home_relative(path)
        .and_then(|rest| rest.split_once('/'))
        .is_some_and(|(child, _)| child.contains(['*', '?', '[']))
}

pub(crate) fn reject_broad_git_stage(cmd: &str) -> Option<&'static str> {
    for segment in split_command_segments(cmd) {
        let tokens = segment.split_whitespace().collect::<Vec<_>>();
        if tokens.len() >= 3
            && tokens[0] == "git"
            && tokens[1] == "commit"
            && tokens[2..]
                .iter()
                .any(|token| *token == "-a" || *token == "--all")
        {
            return Some(
                "Refusing `git commit -a/--all`. Stage explicit feature paths first so unrelated user changes cannot enter the commit.",
            );
        }
        if tokens.len() >= 3
            && tokens[0] == "git"
            && tokens[1] == "add"
            && (tokens[2] == "."
                || tokens[2] == "-A"
                || tokens[2] == "--all"
                || (tokens[2] == "--" && tokens.get(3) == Some(&".")))
        {
            return Some(
                "Refusing broad git staging. Stage explicit feature paths (for example, `git add src/network.rs`) so unrelated user changes cannot enter the commit.",
            );
        }
    }
    None
}
