//! Here-document bodies, which are data for a command rather than commands.
//!
//! `cat > README.md <<'EOF'` followed by a line that mentions `cargo check`
//! writes a file; it does not run cargo. The guard read every body line as a
//! command and refused such edits under `cargo-low-priority`. A body a shell
//! reads (`bash <<EOF`, `ssh host sh <<EOF`) is a script, so it stays.

const SHELLS: &[&str] = &["sh", "bash", "zsh", "dash", "ksh", "fish"];

struct Heredoc {
    delimiter: String,
    strip_tabs: bool,
    script: bool,
}

/// `text` with each here-document body that no shell reads, and its closing
/// delimiter line, blanked to spaces. Byte offsets and newlines are kept, so
/// what the guard finds still points into the original command.
pub(super) fn blank_bodies(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pending: Vec<Heredoc> = Vec::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut segment_start = 0;
    let mut index = 0;
    while let Some(ch) = text[index..].chars().next() {
        let next_index = index + ch.len_utf8();
        out.push(ch);
        if escaped {
            escaped = false;
        } else if let Some(open) = quote {
            if ch == open {
                quote = None;
            } else if ch == '\\' && open == '"' {
                escaped = true;
            }
        } else {
            match ch {
                '\'' | '"' => quote = Some(ch),
                '\\' => escaped = true,
                ';' | '&' | '|' | '(' | ')' => segment_start = next_index,
                '<' if text[next_index..].starts_with('<')
                    && !text[..index].ends_with('<')
                    && !text[next_index + 1..].starts_with('<') =>
                {
                    if let Some(heredoc) =
                        opened(&text[segment_start..index], &text[next_index + 1..])
                    {
                        pending.push(heredoc);
                    }
                }
                '\n' => {
                    segment_start = next_index;
                    let consumed = bodies(&text[next_index..], &pending, &mut out);
                    pending.clear();
                    segment_start += consumed;
                    index = next_index + consumed;
                    continue;
                }
                _ => {}
            }
        }
        index = next_index;
    }
    out
}

pub(super) fn body_at(command: &str) -> Option<&str> {
    let (line, body) = command.split_once('\n')?;
    let (before, after) = line.split_once("<<")?;
    let heredoc = opened(before, after)?;
    let mut end = 0;
    for line in body.split_inclusive('\n') {
        if line.trim() == heredoc.delimiter {
            break;
        }
        end += line.len();
    }
    Some(&body[..end])
}

/// The here-document whose operator `<<` follows `before` (the command so far)
/// and precedes `after`, when `after` starts with a delimiter.
fn opened(before: &str, after: &str) -> Option<Heredoc> {
    let strip_tabs = after.starts_with('-');
    let after = after
        .strip_prefix('-')
        .unwrap_or(after)
        .trim_start_matches([' ', '\t']);
    let delimiter = match after.chars().next()? {
        open @ ('\'' | '"') => after[1..].split(open).next()?.to_owned(),
        first if first.is_ascii_alphabetic() || first == '_' => after
            .split(|ch: char| ch.is_whitespace() || ";&|<>()".contains(ch))
            .next()?
            .to_owned(),
        _ => return None,
    };
    if delimiter.is_empty() {
        return None;
    }
    let script = before.split_whitespace().any(|word| {
        let name = word.rsplit(['/', '\\']).next().unwrap_or(word);
        SHELLS.contains(&name)
    });
    Some(Heredoc {
        delimiter,
        strip_tabs,
        script,
    })
}

/// Appends the bodies of `pending`, read in order from `rest`, to `out`, and
/// returns how many bytes of `rest` they took.
fn bodies(rest: &str, pending: &[Heredoc], out: &mut String) -> usize {
    let mut lines = rest.split_inclusive('\n');
    let mut consumed = 0;
    for heredoc in pending {
        for line in lines.by_ref() {
            consumed += line.len();
            let content = line.trim_end_matches(['\n', '\r']);
            let content = if heredoc.strip_tabs {
                content.trim_start_matches('\t')
            } else {
                content
            };
            if heredoc.script {
                out.push_str(line);
            } else {
                for ch in line.chars() {
                    if ch == '\n' {
                        out.push('\n');
                    } else {
                        out.extend(std::iter::repeat_n(' ', ch.len_utf8()));
                    }
                }
            }
            if content == heredoc.delimiter {
                break;
            }
        }
    }
    consumed
}

#[cfg(test)]
mod tests {
    use super::blank_bodies;

    #[test]
    fn a_body_written_to_a_file_is_blanked_in_place() {
        let text = "cat > a.md <<'EOF'\ncargo check runs — fast\nEOF\ncargo build";
        let blanked = blank_bodies(text);
        assert_eq!(blanked.len(), text.len());
        assert!(!blanked.contains("cargo check"));
        assert!(blanked.ends_with("\ncargo build"));
        assert_eq!(blanked.find("cargo build"), text.find("cargo build"));
    }

    #[test]
    fn a_body_a_shell_reads_is_kept() {
        let text = "bash <<EOF\ncargo test\nEOF";
        assert_eq!(blank_bodies(text), text);
        let text = "ssh host sh -s <<'EOF'\ncargo test\nEOF";
        assert_eq!(blank_bodies(text), text);
    }

    #[test]
    fn here_strings_quotes_and_shifts_are_not_heredocs() {
        for text in [
            "grep x <<< \"cargo test\"\ncargo test",
            "echo 'a << b'\ncargo test",
            "echo $((1 << 2))\ncargo test",
        ] {
            assert_eq!(blank_bodies(text), text);
        }
    }

    #[test]
    fn tab_stripped_and_several_bodies_end_at_their_delimiters() {
        let text = "cat <<-A <<\"B\"\n\tcargo test\n\tA\ncargo run\nB\ncargo build";
        let blanked = blank_bodies(text);
        assert!(!blanked.contains("cargo test"));
        assert!(!blanked.contains("cargo run"));
        assert!(blanked.ends_with("\ncargo build"));
    }
}
