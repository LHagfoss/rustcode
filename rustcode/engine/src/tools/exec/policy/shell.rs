//! Shell segment splitting, comment scanning, null-redirect stripping, and token helpers.

/// Short sudo options that consume a value (either attached or following).
pub(super) const SUDO_SHORT_OPTS_WITH_VALUE: &str = "CghpRTtUu";
/// Long sudo options that consume a value unless written as `--opt=value`.
pub(super) const SUDO_LONG_OPTS_WITH_VALUE: &[&str] = &[
    "close-from",
    "group",
    "host",
    "prompt",
    "chroot",
    "command-timeout",
    "type",
    "other-user",
    "user",
    "role",
];

/// Recognizes `#` comments while a splitter walks a command. The shell drops
/// a comment up to the end of its line, quotes included, so a quote opened
/// inside one must not swallow the lines after it: `echo a #'` followed by
/// `touch x #'` is two commands, not one quoted argument.
struct CommentScanner {
    /// The next character would begin a word.
    word_start: bool,
    in_comment: bool,
}

impl Default for CommentScanner {
    fn default() -> Self {
        Self {
            word_start: true,
            in_comment: false,
        }
    }
}

impl CommentScanner {
    /// Whether `character` is comment text the splitter must ignore.
    /// `protected` is true inside quotes or directly after a backslash.
    fn skips(&mut self, character: char, protected: bool) -> bool {
        if self.in_comment {
            // The newline ends the comment and still separates commands.
            self.in_comment = character != '\n';
            self.word_start = !self.in_comment;
            return self.in_comment;
        }
        if protected {
            self.word_start = false;
            return false;
        }
        if character == '#' && self.word_start {
            self.in_comment = true;
            return true;
        }
        // A quote or backslash continues or begins a word, so `a'b'#c` and
        // `\#` are not comments.
        self.word_start = character.is_whitespace()
            || matches!(character, ';' | '|' | '&' | '(' | ')' | '<' | '>');
        false
    }
}

/// Conservatively split shell text at boundaries that may introduce another
/// command. This is intentionally not a complete shell parser; quoted text is
/// kept intact so operators inside read-only query arguments are not mistaken
/// for shell syntax.
pub(super) fn split_command_segments(cmd: &str) -> Vec<String> {
    let mut segments = Vec::new();
    let mut current = String::new();
    let mut quote = None;
    let mut escaped = false;
    let mut comment = CommentScanner::default();
    let mut chars = cmd.chars().peekable();
    while let Some(ch) = chars.next() {
        if comment.skips(ch, escaped || quote.is_some()) {
            continue;
        }
        if escaped {
            current.push(ch);
            escaped = false;
            continue;
        }
        if quote.is_some() {
            current.push(ch);
            if quote == Some(ch) {
                quote = None;
            } else if ch == '\\' && quote == Some('"') {
                escaped = true;
            }
            continue;
        }
        match ch {
            '\'' | '"' => {
                quote = Some(ch);
                current.push(ch);
            }
            '\\' => {
                current.push(ch);
                escaped = true;
            }
            // `{}` is a literal word (the `find -exec` placeholder), not a
            // command group.
            '{' if chars.peek() == Some(&'}') => {
                chars.next();
                current.push_str("{}");
            }
            // `dir/{a,b}` is brace expansion inside one word, not a group.
            '{' if current
                .chars()
                .next_back()
                .is_some_and(|last| !last.is_whitespace())
                && brace_expansion_len(chars.clone()).is_some() =>
            {
                current.push('{');
                for _ in 0..=brace_expansion_len(chars.clone()).unwrap_or_default() {
                    if let Some(inner) = chars.next() {
                        current.push(inner);
                    }
                }
            }
            ';' | '\n' | '|' | '&' | '`' | '(' | ')' | '{' | '}' => {
                segments.push(std::mem::take(&mut current));
            }
            _ => current.push(ch),
        }
    }
    segments.push(current);
    segments
}

/// Length of a brace-expansion body (`a.rs,b.rs` in `{a.rs,b.rs}`) at the
/// start of `rest`, the text after `{`: plain path characters with at least
/// one comma, closed by `}`.
pub(super) fn brace_expansion_len(rest: impl Iterator<Item = char>) -> Option<usize> {
    let mut length = 0;
    let mut has_comma = false;
    for character in rest {
        match character {
            '}' => return has_comma.then_some(length),
            ',' => has_comma = true,
            'a'..='z' | 'A'..='Z' | '0'..='9' | '.' | '_' | '-' | '/' | '+' | '@' | ':' => {}
            _ => return None,
        }
        length += 1;
    }
    None
}

pub(super) fn split_deny_command_segments(command: &str) -> Vec<(String, bool)> {
    let mut segments = Vec::new();
    let mut current = String::new();
    let mut quote = None;
    let mut escaped = false;
    let mut follows_pipe = false;
    let mut comment = CommentScanner::default();
    for character in command.chars() {
        if comment.skips(character, escaped || quote.is_some()) {
            continue;
        }
        if escaped {
            current.push(character);
            escaped = false;
            continue;
        }
        if quote.is_some() {
            current.push(character);
            if quote == Some(character) {
                quote = None;
            } else if character == '\\' && quote == Some('"') {
                escaped = true;
            }
            continue;
        }
        match character {
            '\'' | '"' => {
                quote = Some(character);
                current.push(character);
            }
            '\\' => {
                escaped = true;
                current.push(character);
            }
            ';' | '\n' | '\r' | '|' | '&' => {
                segments.push((std::mem::take(&mut current), follows_pipe));
                follows_pipe = character == '|';
            }
            _ => current.push(character),
        }
    }
    segments.push((current, follows_pipe));
    segments
}

pub(super) fn git_subcommand<'a>(tokens: &'a [&'a str]) -> Option<(&'a str, usize)> {
    let first = tokens.first()?.rsplit(['/', '\\']).next()?;
    if first != "git" {
        return None;
    }
    let mut index = 1;
    while index < tokens.len() {
        let token = tokens[index];
        if token == "--" {
            return tokens
                .get(index + 1)
                .copied()
                .map(|subcommand| (subcommand, index + 1));
        }
        if !token.starts_with('-') {
            return Some((token, index));
        }
        if matches!(
            token,
            "-C" | "-c"
                | "--git-dir"
                | "--work-tree"
                | "--namespace"
                | "--exec-path"
                | "--config"
                | "--super-prefix"
        ) && !token.contains('=')
        {
            index += 2;
        } else {
            index += 1;
        }
    }
    None
}

pub(super) fn command_basename(command: &str) -> &str {
    let basename = command.rsplit(['/', '\\']).next().unwrap_or(command);
    basename
        .rsplit_once('.')
        .filter(|(_, extension)| {
            ["exe", "cmd", "bat", "com"]
                .iter()
                .any(|known| extension.eq_ignore_ascii_case(known))
        })
        .map(|(stem, _)| stem)
        .unwrap_or(basename)
}

/// Match a redirection that cannot clobber files at the start of `segment`,
/// returning its byte length: sinks into `/dev/null` (`>/dev/null`,
/// `2>>/dev/null`, `&>/dev/null`, `< /dev/null`) and fd duplications
/// (`2>&1`, `>&2`, `2>&-`). Anything else — including `> file`, `>> log`,
/// and heredocs (`<<EOF`) — returns `None` so the caller stays conservative.
fn match_null_redirect(segment: &str) -> Option<usize> {
    let bytes = segment.as_bytes();
    let mut index = 0;
    let amp_prefix = bytes.first() == Some(&b'&');
    if amp_prefix {
        index += 1;
    } else {
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
    }
    if segment[index..].starts_with(">>") {
        index += 2;
    } else if segment[index..].starts_with('>') || segment[index..].starts_with('<') {
        index += 1;
    } else {
        return None;
    }
    while segment[index..].starts_with(' ') || segment[index..].starts_with('\t') {
        index += 1;
    }
    let target = &segment[index..];
    if target.starts_with("/dev/null")
        && target["/dev/null".len()..]
            .chars()
            .next()
            .map_or(true, |c| {
                !(c.is_alphanumeric() || c == '_' || c == '-' || c == '.' || c == '/')
            })
    {
        return Some(index + "/dev/null".len());
    }
    // `2>&1` / `>&2` duplicate one fd onto another; `2>&-` closes one.
    // No path is involved, so no file can be clobbered.
    if target.starts_with('&') {
        let after_amp = &target[1..];
        if after_amp.starts_with('-') {
            return Some(index + 2);
        }
        if let Some(digit) = after_amp.chars().next()
            && digit.is_ascii_digit()
        {
            return Some(index + 1 + digit.len_utf8());
        }
    }
    if amp_prefix
        && let Some(first) = target.chars().next()
        && first.is_ascii_digit()
    {
        let digit_len = first.len_utf8();
        return Some(index + digit_len);
    }
    None
}

/// Strip redirections that cannot clobber files (see [`match_null_redirect`])
/// so `lscpu 2>/dev/null | head` classifies by its commands, not its sink.
/// Real redirections (`> file`, `<<EOF`) survive, keeping the policy fail-closed.
pub(super) fn without_null_redirects(command: &str) -> String {
    let mut out = String::with_capacity(command.len());
    let mut index = 0;
    while index < command.len() {
        if let Some(len) = match_null_redirect(&command[index..]) {
            out.push_str("  ");
            index += len;
        } else if let Some(next) = command[index..].chars().next() {
            let next_len = next.len_utf8();
            out.push_str(&command[index..index + next_len]);
            index += next_len;
        } else {
            // Byte offset inside a char (cannot happen: index only advances
            // by char boundaries): skip one byte to guarantee progress.
            index += 1;
        }
    }
    out
}
