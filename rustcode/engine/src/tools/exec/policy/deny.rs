//! Persistent deny-prefix rules, shell compound parsing, and wrapper unwrapping.

use serde_json::Value;

use super::shell::{
    SUDO_LONG_OPTS_WITH_VALUE, SUDO_SHORT_OPTS_WITH_VALUE, command_basename, git_subcommand,
    split_deny_command_segments,
};

fn normalized_deny_executable(command: &str) -> String {
    let basename = command.rsplit(['/', '\\']).next().unwrap_or(command);
    let is_windows_shim = basename.rsplit_once('.').is_some_and(|(_, extension)| {
        ["exe", "cmd", "bat", "com"]
            .iter()
            .any(|known| extension.eq_ignore_ascii_case(known))
    });
    let basename = command_basename(command);
    if is_windows_shim {
        return basename.to_ascii_lowercase();
    }
    match basename.to_ascii_lowercase().as_str() {
        "cargo" => "cargo".to_owned(),
        "git" => "git".to_owned(),
        _ => basename.to_owned(),
    }
}

/// Canonicalize command invocation prefixes for deny matching. Git and Cargo
/// accept global options before their subcommand, and executable paths can
/// hide the same command behind a directory or Windows `.exe` suffix.
fn normalized_deny_command(tokens: &[String]) -> Vec<String> {
    let Some(executable) = tokens.first() else {
        return Vec::new();
    };
    let executable = normalized_deny_executable(executable);
    let args = &tokens[1..];
    let mut normalized = vec![executable.clone()];

    if executable == "git" {
        let mut git_tokens = Vec::with_capacity(args.len() + 1);
        git_tokens.push("git");
        git_tokens.extend(args.iter().map(String::as_str));
        if let Some((subcommand, index)) = git_subcommand(&git_tokens) {
            normalized.push(subcommand.to_owned());
            normalized.extend(
                git_tokens[index + 1..]
                    .iter()
                    .map(|token| (*token).to_owned()),
            );
        } else {
            return normalized;
        }
        return normalized;
    }

    if executable == "cargo" {
        let mut index = 0;
        while index < args.len() {
            let argument = args[index].as_str();
            if argument.starts_with('+') && argument.len() > 1 {
                index += 1;
                continue;
            }
            if matches!(argument, "--color" | "--config" | "-Z" | "-C") {
                index = (index + 2).min(args.len());
                continue;
            }
            if matches!(
                argument,
                "--verbose" | "-v" | "--quiet" | "-q" | "--frozen" | "--locked" | "--offline"
            ) || argument.starts_with("--color=")
                || argument.starts_with("--config=")
                || argument.starts_with("-Z")
            {
                index += 1;
                continue;
            }
            break;
        }
        normalized.extend(args[index..].iter().cloned());
        return normalized;
    }

    if executable == "make" || executable == "gmake" {
        let mut index = 0;
        while index < args.len() {
            let argument = args[index].as_str();
            if matches!(
                argument,
                "-C" | "-f"
                    | "-I"
                    | "-o"
                    | "-W"
                    | "--directory"
                    | "--file"
                    | "--include-dir"
                    | "--old-file"
                    | "--what-if"
            ) {
                index = (index + 2).min(args.len());
            } else if argument.starts_with("--directory=")
                || argument.starts_with("--file=")
                || argument.starts_with("--include-dir=")
                || argument.starts_with("--old-file=")
                || argument.starts_with("--what-if=")
            {
                index += 1;
            } else if argument.starts_with('-') || argument.contains('=') {
                // Skip make options and variable assignments before the goal.
                // Unknown options may hide an action, so treating their next
                // plain token as a goal is conservative for deny matching.
                index += 1;
            } else {
                break;
            }
        }
        normalized.extend(args[index..].iter().cloned());
        return normalized;
    }

    normalized.extend(args.iter().cloned());
    normalized
}

pub(super) fn rememberable_command_forbid_prefix(command: &str) -> Option<String> {
    let tokens = plain_deny_rule_tokens(command)?;
    Some(normalized_deny_command(&tokens).join(" "))
}

pub(crate) fn rememberable_command_forbid_prefix_for_call(args: &Value) -> Option<String> {
    rememberable_command_forbid_prefix(args.get("command")?.as_str()?)
}

/// Normalize a plain command for a persistent deny rule. Quoted words are
/// accepted and normalized because deny rules only block matching calls.
/// Shell composition and expansion syntax cannot form a stored rule.
fn plain_deny_rule_tokens(command: &str) -> Option<Vec<String>> {
    parse_deny_tokens(command, false)
}

fn deny_invocation_tokens(command: &str) -> Option<Vec<String>> {
    parse_deny_tokens(command, true)
}

fn parse_deny_tokens(command: &str, allow_simple_variables: bool) -> Option<Vec<String>> {
    let trimmed = command.trim_start();
    let command_start = trimmed
        .strip_prefix('"')
        .or_else(|| trimmed.strip_prefix('\''))
        .unwrap_or(trimmed);
    let windows_executable_path = command_start.as_bytes().get(0..3).is_some_and(|prefix| {
        prefix[0].is_ascii_alphabetic() && prefix[1] == b':' && prefix[2] == b'\\'
    });
    if command.is_empty() {
        return None;
    }
    let mut tokens = Vec::new();
    let mut token = String::new();
    let mut quote = None;
    let mut started = false;
    let mut characters = command.chars().peekable();
    while let Some(character) = characters.next() {
        match (quote, character) {
            (Some(active), ch) if active == ch => quote = None,
            (Some('\''), ch) => token.push(ch),
            (Some('"'), '\\')
                if characters
                    .peek()
                    .is_some_and(|next| matches!(next, '$' | '`' | '"' | '\\')) =>
            {
                if let Some(escaped) = characters.next() {
                    token.push(escaped);
                } else {
                    // Peek promised a char; a None here means the iterator
                    // was mutated concurrently, which cannot happen on a
                    // single-threaded chars stream: end tokenization safely.
                    return None;
                }
            }
            (Some('"'), ch) => {
                let assignment_value = is_leading_assignment_value(&tokens, &token);
                if ch == '`'
                    || ch == '$' && characters.peek() == Some(&'(')
                    || ch == '$' && !assignment_value && !allow_simple_variables
                    || ch == '^' && !assignment_value
                    || is_paired_expansion_marker(command, ch, '!') && !assignment_value
                    || is_paired_expansion_marker(command, ch, '%') && !assignment_value
                {
                    return None;
                }
                token.push(ch);
            }
            (Some(_), ch) => token.push(ch),
            (None, '\'' | '"') => {
                quote = Some(character);
                started = true;
            }
            (None, ch) if ch.is_whitespace() => {
                if started {
                    tokens.push(std::mem::take(&mut token));
                    started = false;
                }
            }
            (None, ch)
                if ch == '`'
                    || ch == '$' && characters.peek() == Some(&'(')
                    || matches!(ch, '(' | ')')
                    || ch == '$'
                        && !is_leading_assignment_value(&tokens, &token)
                        && !allow_simple_variables
                    || (matches!(ch, ';' | '|' | '&' | '<' | '>' | '{' | '}')
                        || matches!(ch, '*' | '?' | '[' | ']' | '~' | '^'))
                        && !is_leading_assignment_value(&tokens, &token)
                    || ch == '\\' && !windows_executable_path
                    || is_paired_expansion_marker(command, ch, '!')
                        && !is_leading_assignment_value(&tokens, &token)
                    || is_paired_expansion_marker(command, ch, '%')
                        && !is_leading_assignment_value(&tokens, &token) =>
            {
                return None;
            }
            (None, ch) => {
                token.push(ch);
                started = true;
            }
        }
    }
    if quote.is_some() || !started && tokens.is_empty() {
        return None;
    }
    if started {
        tokens.push(token);
    }
    (!tokens.is_empty()).then_some(tokens)
}

fn is_leading_assignment_value(tokens: &[String], token: &str) -> bool {
    !token.is_empty()
        && tokens
            .iter()
            .all(|token| is_posix_environment_assignment(token))
        && token
            .split_once('=')
            .is_some_and(|(name, _)| is_valid_environment_name(name))
}

fn is_valid_environment_name(name: &str) -> bool {
    !name.is_empty()
        && name.chars().enumerate().all(|(index, ch)| {
            ch == '_' || ch.is_ascii_alphanumeric() && (index > 0 || !ch.is_ascii_digit())
        })
}

fn is_paired_expansion_marker(command: &str, current: char, marker: char) -> bool {
    current == marker && command.matches(marker).count() > 1
}

/// Remove simple file redirects before tokenizing a command. This keeps paths
/// and descriptors from looking like command arguments while leaving compound
/// or expandable redirect forms fail-closed.
fn strip_simple_redirects(command: &str) -> Option<String> {
    let characters = command.chars().collect::<Vec<_>>();
    let mut output = String::new();
    let mut index = 0;
    let mut quote = None;
    while index < characters.len() {
        let character = characters[index];
        if let Some(active_quote) = quote {
            output.push(character);
            if character == active_quote {
                quote = None;
            } else if character == '\\' && active_quote == '"' {
                index += 1;
                if index < characters.len() {
                    output.push(characters[index]);
                }
            }
            index += 1;
            continue;
        }
        if matches!(character, '\'' | '"') {
            quote = Some(character);
            output.push(character);
            index += 1;
            continue;
        }
        if !matches!(character, '<' | '>') {
            output.push(character);
            index += 1;
            continue;
        }

        let fd_suffix_start = output
            .char_indices()
            .rev()
            .take_while(|(_, ch)| ch.is_ascii_digit())
            .map(|(index, _)| index)
            .last();
        let has_separate_fd = fd_suffix_start.is_some_and(|start| {
            start == 0
                || output[..start]
                    .chars()
                    .last()
                    .is_some_and(char::is_whitespace)
        });
        if has_separate_fd {
            while output.chars().last().is_some_and(|ch| ch.is_ascii_digit()) {
                output.pop();
            }
        }
        let operator = character;
        index += 1;
        if characters.get(index) == Some(&operator) {
            // Here-documents and here-strings have their own parsing rules.
            return None;
        }
        if operator == '>' && characters.get(index) == Some(&'|') {
            return None;
        }
        while characters.get(index).is_some_and(|ch| ch.is_whitespace()) {
            index += 1;
        }
        if characters.get(index) == Some(&'&') {
            index += 1;
            if characters
                .get(index)
                .is_none_or(|ch| !ch.is_ascii_digit() && *ch != '-')
            {
                return None;
            }
            while characters
                .get(index)
                .is_some_and(|ch| ch.is_ascii_digit() || *ch == '-')
            {
                index += 1;
            }
            continue;
        }
        let Some(&first) = characters.get(index) else {
            return None;
        };
        if first == '\'' || first == '"' {
            let target_quote = first;
            index += 1;
            let target_start = index;
            while index < characters.len() && characters[index] != target_quote {
                if matches!(characters[index], '$' | '`' | '<' | '>') {
                    return None;
                }
                index += 1;
            }
            if index >= characters.len() {
                return None;
            }
            index += 1;
            if index == target_start {
                return None;
            }
        } else {
            let target_start = index;
            while index < characters.len() && !characters[index].is_whitespace() {
                if matches!(characters[index], '$' | '`' | '<' | '>') {
                    return None;
                }
                index += 1;
            }
            if index == target_start {
                return None;
            }
        }
    }
    quote.is_none().then_some(output)
}

/// Match a persistent deny prefix before regular command approval. Known
/// command paths and global options are normalized, and composed segments and
/// nested wrapper payloads are checked so they cannot hide a saved rule.
pub(crate) fn denied_command_prefix_covers_call(
    name: &str,
    args: &Value,
    prefixes: &[String],
) -> bool {
    if name != "run_command" || prefixes.is_empty() {
        return false;
    }
    let Some(command) = args.get("command").and_then(Value::as_str) else {
        return false;
    };
    let rule_tokens = prefixes
        .iter()
        .filter_map(|prefix| plain_deny_rule_tokens(prefix))
        .map(|tokens| normalized_deny_command(&tokens))
        .collect::<Vec<_>>();
    if rule_tokens.is_empty() {
        return false;
    }
    denied_command_contains_rule(command, &rule_tokens, 0)
}

fn denied_command_contains_rule(command: &str, rules: &[Vec<String>], depth: usize) -> bool {
    if depth > 4 {
        return true;
    }
    if let Some(case_result) = parse_case_compound(command) {
        let Ok((bodies, remainder)) = case_result else {
            return true;
        };
        return bodies
            .iter()
            .any(|body| denied_command_contains_rule(body, rules, depth + 1))
            || denied_command_contains_rule(&remainder, rules, depth + 1);
    }
    // Split shell operators only outside quotes so punctuation in search
    // patterns, messages, and other literal arguments stays literal.
    let mut previous_pipeline_segment: Option<String> = None;
    for (segment, follows_pipe) in split_deny_command_segments(command) {
        let Some(scannable_segment) = strip_simple_redirects(&segment) else {
            if segment.chars().any(|ch| !ch.is_whitespace()) {
                return true;
            }
            previous_pipeline_segment = None;
            continue;
        };
        let Some(tokens) = deny_invocation_tokens(&scannable_segment) else {
            // We cannot safely understand shell syntax with active deny rules;
            // fail closed so wrappers/redirections cannot hide a denied argv.
            if segment.chars().any(|ch| !ch.is_whitespace()) {
                return true;
            }
            previous_pipeline_segment = None;
            continue;
        };
        let mut resolved_xargs_input = false;
        if follows_pipe
            && let Some(input) = previous_pipeline_segment
            && let Some(expanded) = xargs_with_literal_input(&tokens, &input)
        {
            resolved_xargs_input = true;
            if denied_command_tokens_cover(&expanded, rules, depth + 1) {
                return true;
            }
        }
        if !resolved_xargs_input && denied_command_tokens_cover(&tokens, rules, depth + 1) {
            return true;
        }
        previous_pipeline_segment = Some(segment);
    }
    false
}

fn parse_case_compound(command: &str) -> Option<Result<(Vec<String>, String), ()>> {
    let leading = command.len() - command.trim_start().len();
    let command = &command[leading..];
    if !command.starts_with("case")
        || command
            .as_bytes()
            .get(4)
            .is_some_and(|byte| !byte.is_ascii_whitespace())
    {
        return None;
    }
    let Some(in_index) = find_shell_keyword(command, 4, "in") else {
        return Some(Err(()));
    };
    if deny_invocation_tokens(command[..in_index].trim()).is_none() {
        return Some(Err(()));
    }
    let mut bodies = Vec::new();
    let mut index = in_index + 2;
    loop {
        while command
            .as_bytes()
            .get(index)
            .is_some_and(|byte| byte.is_ascii_whitespace() || *byte == b';')
        {
            index += 1;
        }
        if command[index..].starts_with("esac")
            && command
                .as_bytes()
                .get(index + 4)
                .is_none_or(|byte| byte.is_ascii_whitespace() || *byte == b';' || *byte == b'|')
        {
            index += 4;
            return Some(Ok((bodies, command[index..].to_owned())));
        }
        if command.as_bytes().get(index) == Some(&b'(') {
            index += 1;
        }
        let Some(pattern_end) = find_unquoted_character(command, index, b')') else {
            return Some(Err(()));
        };
        let body_start = pattern_end + 1;
        let Some((body_end, terminator_end)) = find_case_arm_end(command, body_start) else {
            return Some(Err(()));
        };
        bodies.push(command[body_start..body_end].to_owned());
        index = terminator_end;
    }
}

fn find_shell_keyword(command: &str, start: usize, keyword: &str) -> Option<usize> {
    let bytes = command.as_bytes();
    let mut quote = None;
    let mut escaped = false;
    let mut index = start;
    while index + keyword.len() <= bytes.len() {
        let byte = bytes[index];
        if escaped {
            escaped = false;
            index += 1;
            continue;
        }
        if quote == Some(b'"') && byte == b'\\' {
            escaped = true;
            index += 1;
            continue;
        }
        if quote.is_none() && byte == b'\\' {
            escaped = true;
            index += 1;
            continue;
        }
        if quote.is_some() {
            if quote == Some(byte) {
                quote = None;
            }
            index += 1;
            continue;
        }
        if byte == b'\'' || byte == b'"' {
            quote = Some(byte);
            index += 1;
            continue;
        }
        let before_boundary = index == 0 || bytes[index - 1].is_ascii_whitespace();
        let after = index + keyword.len();
        let after_boundary = after == bytes.len() || bytes[after].is_ascii_whitespace();
        if before_boundary && after_boundary && &command[index..after] == keyword {
            return Some(index);
        }
        index += 1;
    }
    None
}

fn find_unquoted_character(command: &str, start: usize, target: u8) -> Option<usize> {
    let bytes = command.as_bytes();
    let mut quote = None;
    let mut escaped = false;
    for (index, byte) in bytes.iter().copied().enumerate().skip(start) {
        if escaped {
            escaped = false;
            continue;
        }
        if quote == Some(b'"') && byte == b'\\' {
            escaped = true;
            continue;
        }
        if quote.is_none() && byte == b'\\' {
            escaped = true;
            continue;
        }
        if quote.is_some() {
            if quote == Some(byte) {
                quote = None;
            }
        } else if byte == b'\'' || byte == b'"' {
            quote = Some(byte);
        } else if byte == target {
            return Some(index);
        }
    }
    None
}

fn find_case_arm_end(command: &str, start: usize) -> Option<(usize, usize)> {
    let bytes = command.as_bytes();
    let mut quote = None;
    let mut escaped = false;
    let mut index = start;
    while index < bytes.len() {
        let byte = bytes[index];
        if escaped {
            escaped = false;
            index += 1;
            continue;
        }
        if quote == Some(b'"') && byte == b'\\' {
            escaped = true;
            index += 1;
            continue;
        }
        if quote.is_none() && byte == b'\\' {
            escaped = true;
            index += 1;
            continue;
        }
        if quote.is_some() {
            if quote == Some(byte) {
                quote = None;
            }
            index += 1;
            continue;
        }
        if byte == b'\'' || byte == b'"' {
            quote = Some(byte);
            index += 1;
            continue;
        }
        if byte == b';' && matches!(bytes.get(index + 1), Some(b';' | b'&')) {
            let terminator_end =
                if bytes.get(index + 1) == Some(&b';') && bytes.get(index + 2) == Some(&b'&') {
                    index + 3
                } else {
                    index + 2
                };
            return Some((index, terminator_end));
        }
        index += 1;
    }
    None
}

fn denied_command_tokens_cover(tokens: &[String], rules: &[Vec<String>], depth: usize) -> bool {
    if depth > 4 {
        return true;
    }
    let command_index = tokens
        .iter()
        .position(|token| !is_posix_environment_assignment(token))
        .unwrap_or(tokens.len());
    if command_index > 0 {
        return denied_command_tokens_cover(&tokens[command_index..], rules, depth + 1);
    }
    match tokens.first().map(String::as_str) {
        Some("if" | "then" | "elif" | "else" | "while" | "until" | "do" | "!") => {
            return if tokens.len() > 1 {
                denied_command_tokens_cover(&tokens[1..], rules, depth + 1)
            } else {
                false
            };
        }
        Some("fi" | "done" | "esac" | "for" | "select") => return false,
        Some("case" | "function" | "coproc") => return true,
        _ => {}
    }
    if tokens.first().is_some_and(|executable| {
        executable
            .chars()
            .any(|character| matches!(character, '$' | '`' | '^' | '%' | '!'))
    }) {
        return true;
    }
    if git_command_sets_inline_alias(tokens)
        && rules
            .iter()
            .any(|rule| rule.first().is_some_and(|token| token == "git"))
    {
        return true;
    }
    let normalized = normalized_deny_command(tokens);
    if rules.iter().any(|rule| {
        !rule.is_empty()
            && normalized.first() == rule.first()
            && normalized
                .iter()
                .take(rule.len())
                .skip(1)
                .any(|token| token.contains('$'))
    }) {
        return true;
    }
    if rules
        .iter()
        .any(|rule| !rule.is_empty() && normalized.starts_with(rule))
    {
        return true;
    }
    match wrapped_command_payload(tokens) {
        Some(WrappedCommandPayload::Shell(payload)) => {
            denied_command_contains_rule(&payload, rules, depth + 1)
        }
        Some(WrappedCommandPayload::Arguments(payload)) => {
            denied_command_tokens_cover(&payload, rules, depth + 1)
        }
        Some(WrappedCommandPayload::DynamicArguments(payload, placeholder)) => {
            denied_command_tokens_cover(&payload, rules, depth + 1)
                || dynamic_target_may_match_rule(&payload, rules, placeholder.as_deref(), depth + 1)
        }
        Some(WrappedCommandPayload::Ambiguous) => true,
        None => false,
    }
}

fn is_posix_environment_assignment(token: &str) -> bool {
    let Some((name, _)) = token.split_once('=') else {
        return false;
    };
    is_valid_environment_name(name)
}

fn xargs_with_literal_input(tokens: &[String], input: &str) -> Option<Vec<String>> {
    let WrappedCommandPayload::DynamicArguments(mut payload, Some(placeholder)) =
        wrapped_command_payload(tokens)?
    else {
        return None;
    };
    let input_tokens = plain_deny_rule_tokens(input)?;
    let values = match normalized_deny_command(&input_tokens)
        .first()
        .map(String::as_str)
    {
        Some("printf") => input_tokens.into_iter().skip(1).collect::<Vec<_>>(),
        Some("echo") => input_tokens.into_iter().skip(1).collect::<Vec<_>>(),
        _ => return None,
    };
    if values.len() != 1 {
        return None;
    }
    for token in &mut payload {
        *token = token.replace(&placeholder, &values[0]);
    }
    Some(payload)
}

fn dynamic_target_may_match_rule(
    tokens: &[String],
    rules: &[Vec<String>],
    placeholder: Option<&str>,
    depth: usize,
) -> bool {
    if depth > 4 {
        return true;
    }
    let normalized = normalized_deny_command(tokens);
    if normalized.len() == 1
        && normalized
            .first()
            .is_some_and(|executable| rules.iter().any(|rule| rule.first() == Some(executable)))
    {
        return true;
    }
    if let Some(placeholder) = placeholder
        && rules.iter().any(|rule| {
            !rule.is_empty()
                && normalized.first() == rule.first()
                && normalized
                    .iter()
                    .take(rule.len())
                    .zip(rule)
                    .all(|(actual, denied)| actual == denied || actual.contains(placeholder))
                && normalized.len() >= rule.len()
        })
    {
        return true;
    }
    match wrapped_command_payload(tokens) {
        Some(WrappedCommandPayload::Arguments(payload))
        | Some(WrappedCommandPayload::DynamicArguments(payload, _)) => {
            dynamic_target_may_match_rule(&payload, rules, placeholder, depth + 1)
        }
        _ => false,
    }
}

fn git_command_sets_inline_alias(tokens: &[String]) -> bool {
    if !tokens
        .first()
        .is_some_and(|executable| normalized_deny_executable(executable) == "git")
    {
        return false;
    }
    let args = &tokens[1..];
    let mut index = 0;
    while index < args.len() {
        let config = if args[index] == "-c" {
            index += 1;
            args.get(index).map(String::as_str)
        } else if args[index].starts_with("-c") && args[index].len() > 2 {
            Some(&args[index][2..])
        } else {
            None
        };
        if config.is_some_and(|value| {
            value
                .split_once('=')
                .is_some_and(|(key, _)| key.starts_with("alias."))
        }) {
            return true;
        }
        index += 1;
    }
    false
}

enum WrappedCommandPayload {
    Shell(String),
    Arguments(Vec<String>),
    DynamicArguments(Vec<String>, Option<String>),
    Ambiguous,
}

fn wrapped_command_payload(tokens: &[String]) -> Option<WrappedCommandPayload> {
    let executable = normalized_deny_executable(tokens.first()?);
    let args = &tokens[1..];
    let args_from = |index: usize| {
        let payload = args.get(index..)?.to_vec();
        (!payload.is_empty()).then_some(payload)
    };
    let shell_from = |index: usize| {
        let payload = args.get(index..)?.join(" ");
        (!payload.is_empty()).then_some(WrappedCommandPayload::Shell(payload))
    };

    match executable.to_ascii_lowercase().as_str() {
        "git" => {
            let normalized = normalized_deny_command(tokens);
            if normalized.get(1).is_some_and(|token| token == "submodule")
                && normalized.get(2).is_some_and(|token| token == "foreach")
            {
                let mut index = 3;
                while index < normalized.len() && normalized[index].starts_with('-') {
                    if normalized[index] == "--jobs" {
                        index = (index + 2).min(normalized.len());
                    } else {
                        index += 1;
                    }
                }
                return normalized
                    .get(index)
                    .cloned()
                    .map(WrappedCommandPayload::Shell);
            }
            None
        }
        "sh" | "bash" | "zsh" | "fish" | "dash" | "ksh" => {
            let command_flag = args.iter().position(|arg| {
                arg == "-c"
                    || arg.starts_with('-')
                        && !arg.starts_with("--")
                        && arg.chars().skip(1).any(|flag| flag == 'c')
            })?;
            args.get(command_flag + 1)
                .cloned()
                .map(WrappedCommandPayload::Shell)
        }
        "cmd" => args
            .iter()
            .position(|arg| matches!(arg.to_ascii_lowercase().as_str(), "/c" | "/k"))
            .and_then(|index| shell_from(index + 1)),
        "powershell" | "pwsh" => args
            .iter()
            .position(|arg| matches!(arg.to_ascii_lowercase().as_str(), "-command" | "-c" | "/c"))
            .and_then(|index| shell_from(index + 1)),
        "python" | "python3" | "node" | "ruby" | "perl" => args
            .iter()
            .position(|arg| matches!(arg.as_str(), "-c" | "-e"))
            .and_then(|index| shell_from(index + 1)),
        "source" | "." => Some(WrappedCommandPayload::Ambiguous),
        "trap" => match args.first().map(String::as_str) {
            Some("-p" | "-l") => None,
            Some("--") => args.get(1).cloned().map(WrappedCommandPayload::Shell),
            Some("") => None,
            Some(action) if action.starts_with('-') => Some(WrappedCommandPayload::Ambiguous),
            Some(action) => Some(WrappedCommandPayload::Shell(action.to_owned())),
            None => None,
        },
        "env" => {
            let mut index = 0;
            while index < args.len() {
                match args[index].as_str() {
                    "--" => {
                        index += 1;
                        break;
                    }
                    "-i" | "--ignore-environment" => index += 1,
                    "-u" | "--unset" | "-C" | "--chdir" => index += 2,
                    "-S" | "--split-string" => return Some(WrappedCommandPayload::Ambiguous),
                    argument if argument.starts_with('-') => index += 1,
                    argument if argument.contains('=') => index += 1,
                    _ => break,
                }
            }
            args_from(index).map(WrappedCommandPayload::Arguments)
        }
        "sudo" | "doas" => {
            let mut index = 0;
            while index < args.len() && args[index].starts_with('-') {
                let argument = args[index].as_str();
                if argument == "--" {
                    index += 1;
                    break;
                }
                if let Some(long) = argument.strip_prefix("--") {
                    let name = long.split('=').next().unwrap_or(long);
                    if SUDO_LONG_OPTS_WITH_VALUE.contains(&name) {
                        index += if long.contains('=') { 1 } else { 2 };
                    } else if matches!(
                        name,
                        "non-interactive"
                            | "stdin"
                            | "preserve-env"
                            | "login"
                            | "set-home"
                            | "shell"
                            | "bell"
                            | "close-from"
                    ) {
                        index += 1;
                    } else {
                        return Some(WrappedCommandPayload::Ambiguous);
                    }
                } else if let Some(short) = argument.strip_prefix('-') {
                    if short.is_empty() {
                        return Some(WrappedCommandPayload::Ambiguous);
                    }
                    let mut consumes_value = false;
                    for (position, option) in short.chars().enumerate() {
                        if SUDO_SHORT_OPTS_WITH_VALUE.contains(option) {
                            consumes_value = position + option.len_utf8() == short.len();
                            break;
                        }
                        if !matches!(
                            option,
                            'n' | 'S' | 'b' | 'E' | 'H' | 'K' | 'k' | 'V' | 'v' | 'l' | 'N' | 'P'
                        ) {
                            return Some(WrappedCommandPayload::Ambiguous);
                        }
                    }
                    index += if consumes_value { 2 } else { 1 };
                } else {
                    break;
                }
            }
            if args.get(index).is_some_and(|arg| arg == "--") {
                index += 1;
            }
            args_from(index).map(WrappedCommandPayload::Arguments)
        }
        "command" | "exec" | "time" | "nice" | "nohup" | "setsid" => {
            let mut index = 0;
            while index < args.len() && args[index].starts_with('-') {
                if matches!(args[index].as_str(), "-n" | "-u" | "--adjustment") {
                    index = (index + 2).min(args.len());
                } else {
                    index += 1;
                }
            }
            if args.get(index).is_some_and(|arg| arg == "--") {
                index += 1;
            }
            args_from(index).map(WrappedCommandPayload::Arguments)
        }
        "eval" => {
            let payload = args.join(" ");
            (!payload.is_empty()).then_some(WrappedCommandPayload::Shell(payload))
        }
        "builtin" => match args.first().map(String::as_str) {
            Some("eval") => {
                let payload = args[1..].join(" ");
                (!payload.is_empty()).then_some(WrappedCommandPayload::Shell(payload))
            }
            Some("source") | Some(".") => Some(WrappedCommandPayload::Ambiguous),
            Some("exec") | Some("command") => args_from(1).map(WrappedCommandPayload::Arguments),
            _ => None,
        },
        "xargs" => {
            let mut index = 0;
            let mut placeholder = None;
            while index < args.len() && args[index].starts_with('-') {
                if matches!(args[index].as_str(), "-0" | "-r" | "-t" | "-x") {
                    index += 1;
                } else if matches!(
                    args[index].as_str(),
                    "-I" | "-J" | "-d" | "-n" | "-P" | "-s" | "-a" | "-E" | "-L" | "-l"
                ) {
                    if matches!(args[index].as_str(), "-I" | "-J") {
                        placeholder = args.get(index + 1).cloned();
                    }
                    index = (index + 2).min(args.len());
                } else if args[index].starts_with("-I") || args[index].starts_with("-J") {
                    placeholder = Some(args[index][2..].to_owned());
                    index += 1;
                } else if ["-L", "-l", "-d", "-n", "-P", "-s", "-a", "-E"]
                    .iter()
                    .any(|option| {
                        args[index].starts_with(option) && args[index].len() > option.len()
                    })
                {
                    index += 1;
                } else if args[index].starts_with("--") {
                    let option = args[index].split('=').next().unwrap_or(&args[index]);
                    if matches!(
                        option,
                        "--no-run-if-empty" | "--null" | "--verbose" | "--exit" | "--replace"
                    ) {
                        index += 1;
                    } else if matches!(
                        option,
                        "--delimiter"
                            | "--max-args"
                            | "--max-procs"
                            | "--max-chars"
                            | "--arg-file"
                            | "--eof"
                            | "--max-lines"
                    ) {
                        index += if args[index].contains('=') { 1 } else { 2 };
                    } else {
                        return Some(WrappedCommandPayload::Ambiguous);
                    }
                } else {
                    return Some(WrappedCommandPayload::Ambiguous);
                }
            }
            args_from(index)
                .map(|payload| WrappedCommandPayload::DynamicArguments(payload, placeholder))
        }
        _ => None,
    }
}
