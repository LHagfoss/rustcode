//! Reusable allow-prefix rules and timed command approvals.

use serde_json::Value;

use super::shell::command_basename;

const APPROVED_COMMAND_PREFIX_MARKER: &str = "prefix-v1:";

/// Parse the narrow, plain-token subset used by reusable allow and deny rules.
/// The command still runs through the normal shell, so shell syntax and
/// commands with obvious external or destructive effects stay one-time only.
fn reusable_rule_tokens(command: &str, allow: bool) -> Option<Vec<String>> {
    if command.is_empty()
        || command.chars().any(|ch| {
            matches!(
                ch,
                '\n' | '\r'
                    | ';'
                    | '|'
                    | '&'
                    | '<'
                    | '>'
                    | '`'
                    | '$'
                    | '('
                    | ')'
                    | '{'
                    | '}'
                    | '\\'
                    | '\''
                    | '"'
                    | '*'
                    | '?'
                    | '['
                    | ']'
                    | '!'
                    | '~'
                    | '^'
                    | '%'
            )
        })
    {
        return None;
    }
    let tokens = command
        .split_whitespace()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    if tokens.is_empty()
        || (allow && tokens.len() < 2)
        || tokens.iter().any(|token| token.is_empty())
    {
        return None;
    }
    // Use the same Windows executable normalization as deny rules so `.exe`,
    // `.cmd`, `.bat`, and `.com` shims cannot bypass risky-command checks.
    let binary = command_basename(&tokens[0]).to_ascii_lowercase();
    if !allow {
        return Some(tokens);
    }
    if matches!(
        binary.as_str(),
        "sudo"
            | "doas"
            | "env"
            | "command"
            | "exec"
            | "sh"
            | "bash"
            | "zsh"
            | "fish"
            | "curl"
            | "wget"
            | "ssh"
            | "scp"
            | "sftp"
            | "rsync"
            | "nc"
            | "ncat"
            | "telnet"
            | "ftp"
            | "ping"
            | "dig"
            | "nslookup"
            | "nmap"
            | "gh"
            | "aws"
            | "gcloud"
            | "az"
            | "docker"
            | "podman"
            | "kubectl"
            | "terraform"
            | "rm"
            | "mv"
            | "cp"
            | "touch"
            | "mkdir"
            | "rmdir"
            | "install"
            | "chmod"
            | "chown"
            | "truncate"
            | "tee"
            | "sed"
            | "yq"
            | "tar"
            | "unzip"
            | "7z"
            | "zip"
            | "kill"
            | "pkill"
            | "killall"
            | "service"
            | "systemctl"
            | "launchctl"
            | "nohup"
            | "dd"
            | "shred"
            | "wipefs"
            | "fdisk"
            | "sfdisk"
            | "parted"
            | "mkfs"
            | "diskutil"
            | "mount"
            | "umount"
    ) {
        return None;
    }
    if tokens
        .iter()
        .map(|token| token.to_ascii_lowercase())
        .any(|token| {
            matches!(
                token.as_str(),
                "clean"
                    | "destroy"
                    | "delete"
                    | "wipe"
                    | "purge"
                    | "prune"
                    | "reset"
                    | "push"
                    | "publish"
                    | "deploy"
                    | "release"
            )
        })
    {
        return None;
    }
    let normalized_tokens = tokens
        .iter()
        .map(|token| token.to_ascii_lowercase())
        .collect::<Vec<_>>();
    let is_pip = binary == "pip"
        || binary.strip_prefix("pip").is_some_and(|version| {
            version
                .chars()
                .next()
                .is_some_and(|character| character.is_ascii_digit())
                && version
                    .chars()
                    .all(|character| character.is_ascii_digit() || character == '.')
        });
    if is_pip
        || matches!(binary.as_str(), "npm" | "pnpm" | "yarn" | "bun")
            && normalized_tokens
                .iter()
                .any(|token| matches!(token.as_str(), "install" | "add" | "publish" | "link"))
        || binary == "cargo"
            && normalized_tokens
                .iter()
                .any(|token| matches!(token.as_str(), "install" | "publish" | "login" | "owner"))
    {
        return None;
    }
    if tokens[0].contains('=')
        || tokens
            .get(1)
            .is_some_and(|arg| arg == "-c" || arg == "--command")
    {
        return None;
    }
    // Do not turn an interpreter/module prefix into a broad reusable rule.
    if matches!(binary.as_str(), "python" | "python3") {
        if tokens
            .get(1)
            .is_some_and(|arg| matches!(arg.as_str(), "-c" | "-e"))
            || tokens.len() == 1
        {
            return None;
        }
        if tokens.get(1).is_some_and(|arg| arg == "-m")
            && !tokens
                .get(2)
                .is_some_and(|module| matches!(module.as_str(), "pytest" | "unittest"))
        {
            return None;
        }
    } else if matches!(binary.as_str(), "node" | "ruby" | "perl")
        && (tokens
            .get(1)
            .is_some_and(|arg| matches!(arg.as_str(), "-c" | "-m" | "-e"))
            || tokens.len() == 1)
    {
        return None;
    }
    // Shell flags that redirect output, affect global state, or force
    // destructive behavior must always be reviewed again.
    if tokens.iter().any(|token| {
        let lower = token.to_ascii_lowercase();
        matches!(
            lower.as_str(),
            "-f" | "--force" | "--global" | "-g" | "--output" | "-o"
        ) || lower.starts_with("--output=")
            || lower.starts_with("--prefix=")
            || lower.starts_with("--registry=")
    }) {
        return None;
    }
    Some(tokens)
}

/// The short prefix shown to the user for a persistent reusable approval.
pub(super) fn rememberable_command_prefix(command: &str) -> Option<String> {
    let tokens = reusable_rule_tokens(command, true)?;
    Some(tokens.join(" "))
}

pub(crate) fn rememberable_command_prefix_for_call(args: &Value) -> Option<String> {
    if args.get("network_access").and_then(Value::as_bool) == Some(true)
        || args.get("filesystem_write_path").is_some()
    {
        return None;
    }
    if args
        .get("env")
        .is_some_and(|env| !env.as_object().is_some_and(|values| values.is_empty()))
        || ["background", "detached"].iter().any(|name| {
            args.get(*name)
                .is_some_and(|value| value.as_bool() != Some(false))
        })
    {
        return None;
    }
    rememberable_command_prefix(args.get("command")?.as_str()?)
}

/// Whether a saved reusable rule explicitly covers this plain command call.
/// Keep the argument-shape checks shared between parent and subagent paths.
pub(crate) fn approved_command_prefix_covers_call(
    name: &str,
    args: &Value,
    prefixes: &[String],
) -> bool {
    if name != "run_command" || rememberable_command_prefix_for_call(args).is_none() {
        return false;
    }
    args.get("command")
        .and_then(Value::as_str)
        .is_some_and(|command| {
            prefixes.iter().any(|stored_rule| {
                if let Some(prefix) = stored_rule.strip_prefix(APPROVED_COMMAND_PREFIX_MARKER) {
                    command_prefix_rule_matches(prefix, command)
                } else {
                    exact_command_rule_matches(stored_rule, command)
                }
            })
        })
}

pub(crate) fn persisted_approved_command_prefix(prefix: &str) -> String {
    format!("{APPROVED_COMMAND_PREFIX_MARKER}{prefix}")
}

/// The display form of a stored rule: without the marker that says it is a
/// reusable prefix rule.
pub(crate) fn display_approved_command_prefix(stored: &str) -> &str {
    stored
        .strip_prefix(APPROVED_COMMAND_PREFIX_MARKER)
        .unwrap_or(stored)
}

/// Now, in the seconds a timed approval stores.
pub(crate) fn unix_now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

/// The stored rules of the timed approvals that have not expired, ready for
/// `approved_command_prefix_covers_call`. Expired entries stay in the config
/// until the next grant or revoke rewrites it; they never match here.
fn unexpired_timed_prefixes(
    approvals: &[crate::config::TimedCommandApproval],
    now: u64,
) -> Vec<String> {
    approvals
        .iter()
        .filter(|approval| approval.expires_at > now)
        .map(|approval| approval.prefix.clone())
        .collect()
}

/// Whether a timed approval that has not expired covers this call.
pub(crate) fn timed_approval_covers_call(
    name: &str,
    args: &Value,
    approvals: &[crate::config::TimedCommandApproval],
    now: u64,
) -> bool {
    approved_command_prefix_covers_call(name, args, &unexpired_timed_prefixes(approvals, now))
}

fn exact_command_rule_matches(rule: &str, command: &str) -> bool {
    let Some(rule_tokens) = reusable_rule_tokens(rule, true) else {
        return false;
    };
    let Some(command_tokens) = reusable_rule_tokens(command, true) else {
        return false;
    };
    command_tokens == rule_tokens
}

/// Match a complete token prefix from the normalized argv the user reviewed.
/// Plain-token validation rejects shell composition and known high-risk
/// commands or arguments before a saved rule can cover a call.
pub(super) fn command_prefix_rule_matches(rule: &str, command: &str) -> bool {
    let Some(rule_tokens) = reusable_rule_tokens(rule, true) else {
        return false;
    };
    let Some(command_tokens) = reusable_rule_tokens(command, true) else {
        return false;
    };
    command_tokens.starts_with(&rule_tokens)
}
