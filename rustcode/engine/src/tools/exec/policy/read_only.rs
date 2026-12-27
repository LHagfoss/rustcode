//! Classification of read-only and discovery shell commands.

use super::guards::destructive_git_scope;
use super::shell::{brace_expansion_len, git_subcommand, split_command_segments};

fn is_read_only_git(tokens: &[&str]) -> bool {
    let Some((subcommand, subcommand_index)) = git_subcommand(tokens) else {
        return false;
    };
    if !tokens[1..subcommand_index]
        .iter()
        .all(|option| matches!(*option, "--no-pager" | "-P" | "--no-optional-locks"))
    {
        return false;
    }
    if destructive_git_scope(&tokens.join(" ")).is_some() {
        return false;
    }
    let arguments = &tokens[subcommand_index + 1..];
    if arguments.iter().any(|argument| {
        *argument == "-o"
            || *argument == "--output"
            || argument.starts_with("--output=")
            || *argument == "--ext-diff"
    }) {
        return false;
    }
    matches!(
        subcommand,
        "status" | "diff" | "log" | "show" | "rev-parse" | "describe"
    ) || (subcommand == "branch"
        && arguments.iter().all(|argument| {
            matches!(
                *argument,
                "-a" | "--all" | "-r" | "--remotes" | "-v" | "--verbose" | "--show-current"
            )
        }))
}

fn is_read_only_gh(tokens: &[&str]) -> bool {
    let Some(binary) = tokens.first() else {
        return true;
    };
    if binary.rsplit(['/', '\\']).next() != Some("gh") {
        return false;
    }
    matches!(
        tokens.get(1..).unwrap_or_default(),
        ["help", ..]
            | ["--help", ..]
            | ["-h", ..]
            | ["auth", "status", ..]
            | ["auth", "help", ..]
            | ["issue", "list", ..]
            | ["issue", "view", ..]
            | ["pr", "list", ..]
            | ["pr", "view", ..]
            | ["release", "list", ..]
            | ["release", "view", ..]
    ) || is_read_only_gh_api(tokens)
}

/// Parse only the non-mutating `gh api` forms. The CLI defaults to GET only
/// when no request fields or body are supplied, so unknown flags and values
/// fail closed instead of inheriting a possibly POST request.
fn is_read_only_gh_api(tokens: &[&str]) -> bool {
    if tokens.get(1) != Some(&"api") || tokens.len() < 3 {
        return false;
    }

    let mut endpoint = None;
    let mut index = 2;
    while index < tokens.len() {
        let token = tokens[index];
        match token {
            "-X" | "--method" => {
                index += 1;
                if !tokens
                    .get(index)
                    .is_some_and(|method| method.eq_ignore_ascii_case("GET"))
                {
                    return false;
                }
            }
            "-q" | "--jq" | "-t" | "--template" | "--hostname" | "--preview" | "-p" => {
                index += 1;
                if tokens.get(index).is_none() {
                    return false;
                }
            }
            "--paginate" | "--slurp" | "--silent" | "--include" | "--verbose" => {}
            _ if token.starts_with("--method=") => {
                if !token["--method=".len()..].eq_ignore_ascii_case("GET") {
                    return false;
                }
            }
            _ if token.starts_with("-X") => {
                if !token["-X".len()..].eq_ignore_ascii_case("GET") {
                    return false;
                }
            }
            _ if token.starts_with("--jq=") || token.starts_with("--template=") => {}
            _ if token.starts_with("-q=") || token.starts_with("-t=") => {}
            _ if token.starts_with('-') => return false,
            _ if endpoint.is_none() => {
                if token == "graphql" || token.chars().any(char::is_whitespace) {
                    return false;
                }
                endpoint = Some(token);
            }
            _ => return false,
        }
        index += 1;
    }

    endpoint.is_some()
}

/// Split one shell segment into words while honoring simple single and double
/// quotes. Only the quoted `$HOME` expansion is accepted for ordinary
/// inspection commands, and only an escaped space or `;` outside quotes
/// (`Application\ Support`, `find -exec … \;`); other expansions and escapes
/// stay unclassified.
/// Words of a plain shell command, whether it expands `$HOME`, and whether it
/// uses brace expansion (`dir/{a.rs,b.rs}`). A brace group is accepted only
/// inside a word after a prefix that is not an option, so each alternative
/// stays a positional argument (never a flag or the command name).
fn read_only_shell_words(command: &str) -> Option<(Vec<String>, bool, bool)> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut quote = None;
    let mut started = false;
    let mut has_environment_expansion = false;
    let mut has_brace_expansion = false;
    let mut word_has_brace = false;
    let mut chars = command.chars().peekable();

    while let Some(ch) = chars.next() {
        if let Some(active_quote) = quote {
            if ch == active_quote {
                quote = None;
            } else if active_quote == '"' && ch == '$' {
                // `$HOME` is a common, harmless read-only shell argument. Keep
                // its literal spelling for policy checks; other expansions
                // stay unclassified because they can hide command options.
                for expected in ['H', 'O', 'M', 'E'] {
                    if chars.next() != Some(expected) {
                        return None;
                    }
                }
                if chars
                    .peek()
                    .is_some_and(|next| next.is_ascii_alphanumeric() || *next == '_')
                {
                    return None;
                }
                word.push_str("$HOME");
                has_environment_expansion = true;
            } else if active_quote == '"' && matches!(ch, '`' | '\\') {
                return None;
            } else {
                word.push(ch);
            }
            continue;
        }

        match ch {
            '\'' | '"' => {
                quote = Some(ch);
                started = true;
            }
            ch if ch.is_whitespace() => {
                if started {
                    words.push(std::mem::take(&mut word));
                    started = false;
                    word_has_brace = false;
                }
            }
            '\\' => match chars.next() {
                Some(escaped @ (' ' | ';')) => {
                    word.push(escaped);
                    started = true;
                }
                _ => return None,
            },
            '{' if chars.peek() == Some(&'}') => {
                chars.next();
                word.push_str("{}");
                started = true;
            }
            '{' if !word.is_empty() && !word.starts_with('-') && !word_has_brace => {
                let length = brace_expansion_len(chars.clone())?;
                word.push('{');
                for _ in 0..=length {
                    word.push(chars.next()?);
                }
                word_has_brace = true;
                has_brace_expansion = true;
            }
            '$' | '`' | ';' | '|' | '&' | '<' | '>' | '(' | ')' | '{' | '}' => {
                return None;
            }
            _ => {
                word.push(ch);
                started = true;
            }
        }
    }

    if quote.is_some() {
        return None;
    }
    if started {
        words.push(word);
    }
    Some((words, has_environment_expansion, has_brace_expansion))
}

/// `find` only inspects unless an action writes or runs something. `-exec`
/// and `-execdir` are accepted when what they run is itself a plain inspection
/// command (`-exec du -sh {} +`).
fn is_read_only_find(arguments: &[&str]) -> bool {
    let mut index = 0;
    while index < arguments.len() {
        match arguments[index] {
            "-delete" | "-ok" | "-okdir" | "-fprint" | "-fprint0" | "-fprintf" | "-fls" => {
                return false;
            }
            "-exec" | "-execdir" => {
                let rest = &arguments[index + 1..];
                let Some(end) = rest.iter().position(|word| matches!(*word, ";" | "+")) else {
                    return false;
                };
                if !matches!(
                    rest[..end].first(),
                    Some(
                        &("basename"
                            | "cat"
                            | "dirname"
                            | "du"
                            | "echo"
                            | "file"
                            | "grep"
                            | "head"
                            | "ls"
                            | "readlink"
                            | "realpath"
                            | "stat"
                            | "tail"
                            | "wc")
                    )
                ) {
                    return false;
                }
                index += end + 2;
            }
            _ => index += 1,
        }
    }
    true
}

/// Commands that only read, whatever arguments they get.
fn is_plain_inspection_binary(binary: &str) -> bool {
    matches!(
        binary,
        "arch"
            | "basename"
            | "blkid"
            | "cat"
            | "column"
            | "cut"
            | "date"
            | "df"
            | "dirname"
            | "du"
            | "echo"
            | "false"
            | "file"
            | "free"
            | "getent"
            | "grep"
            | "groups"
            | "head"
            | "hexdump"
            | "id"
            | "jq"
            | "less"
            | "logname"
            | "ls"
            | "lsblk"
            | "lscpu"
            | "lsmod"
            | "lspci"
            | "lsusb"
            | "modinfo"
            | "more"
            | "netstat"
            | "nl"
            | "nproc"
            | "od"
            | "printf"
            | "ps"
            | "pwd"
            | "readlink"
            | "realpath"
            | "rg"
            | "sort"
            | "ss"
            | "stat"
            | "strings"
            | "tac"
            | "tail"
            | "test"
            | "tr"
            | "true"
            | "type"
            | "uname"
            | "uniq"
            | "uptime"
            | "w"
            | "wc"
            | "which"
            | "who"
            | "whoami"
            | "xxd"
    )
}

/// Whether every command in `command` only asks a program for its help or
/// version text: `tool --help`, `tool sub --help`, `tool --version`. The
/// program is unknown, so this is no general read-only verdict; it backs the
/// read-only subagent gate, whose calls still go through command approval.
/// `-h` is left out on purpose: `shutdown -h` halts.
pub(crate) fn is_help_or_version_command(command: &str) -> bool {
    // BSD getopt stops at the first operand, so `touch name --help` creates
    // `name` (and `--help`) instead of printing help.
    const MUTATING: &[&str] = &[
        "chmod", "chown", "cp", "dd", "halt", "install", "kill", "killall", "ln", "mkdir", "mv",
        "pkill", "reboot", "rm", "rmdir", "shutdown", "tee", "touch", "truncate",
    ];
    let plain = |word: &str| {
        !word.is_empty()
            && !word.starts_with('-')
            && word
                .chars()
                .all(|character| character.is_ascii_alphanumeric() || "._-:".contains(character))
    };
    if command.contains(['<', '>']) {
        return false;
    }
    let segments = split_command_segments(command)
        .into_iter()
        .filter(|segment| !segment.trim().is_empty())
        .collect::<Vec<_>>();
    !segments.is_empty()
        && segments.iter().all(|segment| {
            let Some((words, false, false)) = read_only_shell_words(segment) else {
                return false;
            };
            let [binary, middle @ .., flag] = words.as_slice() else {
                return false;
            };
            matches!(flag.as_str(), "--help" | "--version")
                && plain(binary)
                && middle.len() <= 1
                && middle.iter().all(|word| plain(word))
                && (middle.is_empty() || !MUTATING.contains(&binary.as_str()))
        })
}

pub(super) fn is_read_only_segment(segment: &str) -> bool {
    let Some((words, has_environment_expansion, has_brace_expansion)) =
        read_only_shell_words(segment)
    else {
        return false;
    };
    let tokens = words.iter().map(String::as_str).collect::<Vec<_>>();
    // An arbitrary executable named ./cat or /tmp/gh is not the inspection
    // command advertised by its basename. Keep qualified paths unclassified.
    if tokens
        .first()
        .is_some_and(|binary| binary.contains(['/', '\\']))
    {
        return false;
    }
    let Some(binary) = tokens.first().map(|token| token.rsplit(['/', '\\']).next()) else {
        return true;
    };
    // A dynamic argument could expand into a gh flag such as --method=POST.
    // Keep the `$HOME` allowance for ordinary inspection commands only.
    if binary == Some("gh") && has_environment_expansion {
        return false;
    }
    // Brace alternatives are extra positional arguments; only commands that
    // read whatever paths they are given stay read-only with them.
    if has_brace_expansion && !binary.is_some_and(is_plain_inspection_binary) {
        return false;
    }
    match binary {
        Some("git") => is_read_only_git(&tokens),
        Some("gh") => is_read_only_gh(&tokens),
        Some("command") => tokens.get(1) == Some(&"-v"),
        Some("find") => is_read_only_find(&tokens[1..]),
        Some(binary) if is_plain_inspection_binary(binary) => true,
        Some("dmesg") => {
            // Reads the kernel ring buffer; `-C`/`--clear`/`--read-clear`
            // discard it.
            !tokens[1..].iter().any(|argument| {
                matches!(
                    *argument,
                    "-C" | "--clear" | "--read-clear" | "-c" | "--console-off"
                )
            })
        }
        Some("hostname") => {
            // Bare `hostname` prints the name; `hostname <name>` sets it.
            let rest = tokens.get(1..).unwrap_or_default();
            rest.is_empty() || rest.iter().all(|argument| argument.starts_with('-'))
        }
        Some("flatpak") => {
            matches!(
                tokens.get(1..).unwrap_or_default(),
                ["list", ..] | ["info", ..] | ["--version", ..] | ["--help", ..] | ["-h", ..]
            )
        }
        Some("hostnamectl") => {
            // `hostnamectl` with no subcommand prints status; `set-hostname`
            // and friends mutate. Only the status form is inspection.
            let rest = tokens.get(1..).unwrap_or_default();
            rest.is_empty()
                || rest.iter().all(|argument| argument.starts_with('-'))
                || matches!(rest.first(), Some(first) if *first == "status")
        }
        Some("pacman") | Some("paru") => {
            // Package queries (`-Q*`, optionally with package names) are
            // local inspection; `-S`/`-R`/`-U` sync, install, or remove.
            // Help/version flags are also safe.
            let rest = tokens.get(1..).unwrap_or_default();
            rest.iter().any(|argument| argument.starts_with("-Q"))
                && rest.iter().all(|argument| {
                    argument.starts_with("-Q")
                        || !argument.starts_with('-')
                        || matches!(
                            *argument,
                            "-h" | "--help" | "-V" | "--version" | "-v" | "--verbose"
                        )
                })
        }
        Some("sysctl") => {
            // Reads kernel state; `-w`/`--write` and `key=value` assignments
            // change it.
            !tokens[1..].iter().any(|argument| {
                *argument == "-w"
                    || *argument == "--write"
                    || (argument.contains('=') && !argument.starts_with('-'))
            })
        }
        Some("systemctl") => {
            matches!(
                tokens.get(1..).unwrap_or_default(),
                ["status", ..]
                    | ["show", ..]
                    | ["cat", ..]
                    | ["is-active", ..]
                    | ["is-enabled", ..]
                    | ["is-failed", ..]
                    | ["list-units", ..]
                    | ["list-unit-files", ..]
                    | ["list-sockets", ..]
                    | ["list-timers", ..]
                    | ["help", ..]
                    | ["--version", ..]
                    | ["--help", ..]
            )
        }
        Some("timedatectl") => {
            // Bare `timedatectl` prints status; `set-time`/`set-timezone`
            // mutate. Only the status form is inspection.
            let rest = tokens.get(1..).unwrap_or_default();
            rest.is_empty()
                || rest.iter().all(|argument| argument.starts_with('-'))
                || matches!(
                    rest.first(),
                    Some(first) if *first == "status" || *first == "show" || *first == "show-timesync"
                )
        }
        Some("yq") => {
            // Like sed: reads unless editing in place.
            !tokens[1..]
                .iter()
                .any(|argument| *argument == "-i" || *argument == "--in-place")
        }
        Some("sed") => is_read_only_sed(segment),
        Some("npm") => {
            matches!(tokens.get(1..).unwrap_or_default(), ["config", "get", key] if !key.starts_with('-'))
        }
        _ => false,
    }
}

fn is_read_only_sed(segment: &str) -> bool {
    let tokens = segment.split_whitespace().collect::<Vec<_>>();
    let arguments = tokens.get(1..).unwrap_or_default();
    let Some(script_index) = arguments
        .iter()
        .position(|argument| !argument.starts_with('-'))
    else {
        return false;
    };
    let script = arguments[script_index];
    let has_file = arguments[script_index + 1..]
        .iter()
        .any(|argument| !argument.starts_with('-') && *argument != "-" && !argument.contains('='));
    let writes = arguments.iter().any(|argument| {
        *argument == "-i" || *argument == "--in-place" || argument.starts_with("-i")
    }) || script.contains('w')
        || script.contains('W')
        || script.contains('e');
    has_file && !writes
}

pub(crate) fn is_short_discovery_command(command: &str) -> bool {
    let command = command.trim();
    if command.is_empty()
        || command
            .chars()
            .any(|character| matches!(character, ';' | '\n' | '|' | '&' | '<' | '>' | '`' | '$'))
    {
        return false;
    }
    let tokens = command.split_whitespace().collect::<Vec<_>>();
    if tokens.is_empty() || tokens.len() > 8 || !is_read_only_segment(command) {
        return false;
    }
    let binary = tokens[0].rsplit(['/', '\\']).next().unwrap_or(tokens[0]);
    let arguments = &tokens[1..];
    match binary {
        "find" => {
            let path = arguments.first().copied().unwrap_or("");
            let bounded_depth = arguments.windows(2).any(|window| {
                window[0] == "-maxdepth" && window[1].parse::<u8>().is_ok_and(|depth| depth <= 3)
            });
            !path.starts_with('/') && (path != "." || bounded_depth)
        }
        "ls" | "rg" | "stat" => !arguments
            .iter()
            .any(|argument| *argument == "/" || argument.starts_with('/')),
        _ => true,
    }
}
