//! Discover configured `Host` aliases from `~/.ssh/config` (and its `Include`
//! files) so users can pick an SSH machine without memorizing aliases.
//!
//! Adapted from t3code's `@t3tools/ssh/config` (MIT).

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

/// One concrete `Host` entry found in `~/.ssh/config`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigHost {
    pub alias: String,
    pub hostname: Option<String>,
    pub user: Option<String>,
    pub port: Option<u16>,
}

/// Discover SSH host aliases from the current user's `~/.ssh/config`.
pub fn discover_ssh_hosts() -> Vec<SshConfigHost> {
    let Some(home) = home_dir() else {
        return Vec::new();
    };
    discover_ssh_hosts_in(&home.join(".ssh"))
}

/// Discover SSH host aliases starting at `<ssh_dir>/config`.
pub fn discover_ssh_hosts_in(ssh_dir: &Path) -> Vec<SshConfigHost> {
    let config = ssh_dir.join("config");
    let mut visited = HashSet::new();
    let mut order = Vec::new();
    let mut hosts = HashMap::new();
    collect_file(&config, ssh_dir, &mut visited, &mut order, &mut hosts);
    order
        .into_iter()
        .filter_map(|alias| hosts.remove(&alias))
        .collect()
}

/// Parse a single SSH config text (ignoring `Include` directives).
pub fn parse_ssh_config(content: &str) -> Vec<SshConfigHost> {
    let mut order = Vec::new();
    let mut hosts = HashMap::new();
    parse_lines(content, None, &mut HashSet::new(), &mut order, &mut hosts);
    order
        .into_iter()
        .filter_map(|alias| hosts.remove(&alias))
        .collect()
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn collect_file(
    path: &Path,
    ssh_dir: &Path,
    visited: &mut HashSet<PathBuf>,
    order: &mut Vec<String>,
    hosts: &mut HashMap<String, SshConfigHost>,
) {
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if !visited.insert(canonical) {
        return;
    }
    let Ok(content) = fs::read_to_string(path) else {
        return;
    };
    parse_lines(&content, Some(ssh_dir), visited, order, hosts);
}

fn parse_lines(
    content: &str,
    ssh_dir: Option<&Path>,
    visited: &mut HashSet<PathBuf>,
    order: &mut Vec<String>,
    hosts: &mut HashMap<String, SshConfigHost>,
) {
    let mut active_aliases: Vec<String> = Vec::new();
    let mut in_match = false;

    for raw_line in content.lines() {
        let Some((keyword, args)) = parse_directive(raw_line) else {
            continue;
        };
        match keyword.as_str() {
            "include" => {
                if let Some(dir) = ssh_dir {
                    for pattern in args {
                        for included in expand_include(&pattern, dir) {
                            collect_file(&included, dir, visited, order, hosts);
                        }
                    }
                }
            }
            "host" => {
                in_match = false;
                active_aliases.clear();
                for token in args {
                    if is_concrete_alias(&token) {
                        if !hosts.contains_key(&token) {
                            order.push(token.clone());
                            hosts.insert(
                                token.clone(),
                                SshConfigHost {
                                    alias: token.clone(),
                                    hostname: None,
                                    user: None,
                                    port: None,
                                },
                            );
                        }
                        active_aliases.push(token);
                    }
                }
            }
            "match" => {
                in_match = true;
                active_aliases.clear();
            }
            "hostname" if !in_match => {
                if let Some(value) = args.first() {
                    for alias in &active_aliases {
                        if let Some(entry) = hosts.get_mut(alias)
                            && entry.hostname.is_none()
                        {
                            entry.hostname = Some(value.replace("%h", alias));
                        }
                    }
                }
            }
            "user" if !in_match => {
                if let Some(value) = args.first() {
                    for alias in &active_aliases {
                        if let Some(entry) = hosts.get_mut(alias)
                            && entry.user.is_none()
                        {
                            entry.user = Some(value.clone());
                        }
                    }
                }
            }
            "port" if !in_match => {
                if let Some(port) = args.first().and_then(|v| v.parse::<u16>().ok())
                    && port > 0
                {
                    for alias in &active_aliases {
                        if let Some(entry) = hosts.get_mut(alias)
                            && entry.port.is_none()
                        {
                            entry.port = Some(port);
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

fn is_concrete_alias(token: &str) -> bool {
    !token.is_empty()
        && !token.starts_with('!')
        && !token.contains('*')
        && !token.contains('?')
        && !token.starts_with('-')
}

fn parse_directive(line: &str) -> Option<(String, Vec<String>)> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }
    let mut tokens = split_tokens(trimmed);
    if tokens.is_empty() {
        return None;
    }
    let first = tokens.remove(0);
    if let Some((key, rest)) = first.split_once('=') {
        let mut args = Vec::new();
        if !rest.is_empty() {
            args.push(rest.to_owned());
        }
        args.extend(tokens);
        return Some((key.to_ascii_lowercase(), args));
    }
    if tokens.first().is_some_and(|t| t == "=") {
        tokens.remove(0);
    }
    Some((first.to_ascii_lowercase(), tokens))
}

fn split_tokens(input: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut in_token = false;
    let mut quote: Option<char> = None;
    let mut chars = input.chars().peekable();

    while let Some(ch) = chars.next() {
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            } else if ch == '\\' && chars.peek().is_some_and(|&n| n == q || n == '\\') {
                if let Some(escaped) = chars.next() {
                    current.push(escaped);
                }
            } else {
                current.push(ch);
            }
            continue;
        }
        match ch {
            '"' | '\'' => {
                quote = Some(ch);
                in_token = true;
            }
            '#' if !in_token => break,
            c if c.is_ascii_whitespace() => {
                if in_token {
                    out.push(std::mem::take(&mut current));
                    in_token = false;
                }
            }
            _ => {
                current.push(ch);
                in_token = true;
            }
        }
    }
    if in_token {
        out.push(current);
    }
    out
}

fn expand_include(pattern: &str, ssh_dir: &Path) -> Vec<PathBuf> {
    let expanded = if let Some(rest) = pattern
        .strip_prefix("~/")
        .or_else(|| pattern.strip_prefix("~\\"))
    {
        ssh_dir
            .parent()
            .map(|home| home.join(rest))
            .unwrap_or_else(|| ssh_dir.join(rest))
    } else {
        let candidate = PathBuf::from(pattern);
        if candidate.is_absolute() {
            candidate
        } else {
            ssh_dir.join(candidate)
        }
    };

    let Some(file_name) = expanded.file_name().and_then(|n| n.to_str()) else {
        return Vec::new();
    };
    if !file_name.contains('*') && !file_name.contains('?') {
        return if expanded.is_file() {
            vec![expanded]
        } else {
            Vec::new()
        };
    }

    let Some(parent) = expanded.parent() else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(parent) else {
        return Vec::new();
    };
    let mut matched: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.is_file()
                && path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|name| {
                        (!name.starts_with('.') || file_name.starts_with('.'))
                            && glob_matches(file_name, name)
                    })
        })
        .collect();
    matched.sort();
    matched
}

fn glob_matches(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti = 0usize;

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            star_ti = ti;
            pi += 1;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_concrete_hosts_and_skips_wildcards_and_match() {
        let raw = r#"
# Global defaults
Host *
    ServerAliveInterval 60

Host studio prod-vps
    HostName 100.64.0.10
    User lucas
    Port 2222

Host *.internal !bastion
    User ops

Match host dev-*
    User ignored

Host gpu-box
    HostName=gpu.tailnet.ts.net
    User=root
"#;
        let hosts = parse_ssh_config(raw);
        assert_eq!(
            hosts,
            vec![
                SshConfigHost {
                    alias: "studio".into(),
                    hostname: Some("100.64.0.10".into()),
                    user: Some("lucas".into()),
                    port: Some(2222),
                },
                SshConfigHost {
                    alias: "prod-vps".into(),
                    hostname: Some("100.64.0.10".into()),
                    user: Some("lucas".into()),
                    port: Some(2222),
                },
                SshConfigHost {
                    alias: "gpu-box".into(),
                    hostname: Some("gpu.tailnet.ts.net".into()),
                    user: Some("root".into()),
                    port: None,
                },
            ]
        );
    }

    #[test]
    fn first_value_wins_per_openssh_rules() {
        let raw = r#"
Host vps
    HostName first.example.com
    User first
    Port 2200

Host vps
    HostName second.example.com
    User second
    Port 2201
"#;
        let hosts = parse_ssh_config(raw);
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].hostname.as_deref(), Some("first.example.com"));
        assert_eq!(hosts[0].user.as_deref(), Some("first"));
        assert_eq!(hosts[0].port, Some(2200));
    }

    #[test]
    fn follows_include_globs_without_cycles() {
        let dir = tempfile::tempdir().unwrap();
        let ssh = dir.path().join(".ssh");
        let conf_d = ssh.join("config.d");
        fs::create_dir_all(&conf_d).unwrap();
        fs::write(
            ssh.join("config"),
            "Include config.d/*.conf\nHost main-box\n  HostName 10.0.0.2\n",
        )
        .unwrap();
        fs::write(
            conf_d.join("work.conf"),
            "Include ../config\nHost build-server\n  HostName 10.0.0.9\n  User ci\n",
        )
        .unwrap();

        let hosts = discover_ssh_hosts_in(&ssh);
        let aliases: Vec<&str> = hosts.iter().map(|h| h.alias.as_str()).collect();
        assert_eq!(aliases, vec!["build-server", "main-box"]);
        assert_eq!(hosts[0].user.as_deref(), Some("ci"));
    }
}
