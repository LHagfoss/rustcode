//! Model ids a harness takes even when it does not list them.

/// Whether `harness` runs `asked` as given although its model list names only
/// aliases: Claude Code lists `opus`, `sonnet`, `haiku`, `fable` but its
/// `--model` takes a full id such as `claude-opus-5-5`, the id its turns
/// report back.
pub(super) fn takes_full_id(harness: &str, asked: &str) -> bool {
    harness == "claude-code"
        && asked.len() > "claude-".len()
        && asked.starts_with("claude-")
        && asked.chars().all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '.' | '[' | ']')
        })
}

#[cfg(test)]
mod tests {
    use super::takes_full_id;

    #[test]
    fn claude_code_takes_a_full_claude_id() {
        assert!(takes_full_id("claude-code", "claude-opus-5-5"));
        assert!(takes_full_id("claude-code", "claude-sonnet-5-5[1m]"));
        assert!(!takes_full_id("claude-code", "claude-"));
        assert!(!takes_full_id("claude-code", "gpt-6.2-sol"));
        assert!(!takes_full_id("claude-code", "claude opus; rm"));
        assert!(!takes_full_id("codex", "claude-opus-5-5"));
    }
}
