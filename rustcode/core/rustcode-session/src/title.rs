//! Session title extraction and paste-marker unwrapping.

/// Remove composer paste framing from display titles, including old titles
/// truncated before the closing marker. Conversation/input text stays intact.
pub fn unwrap_title_paste_markers(raw: &str) -> std::borrow::Cow<'_, str> {
    const MARKER: &str = "<!--PASTE:";
    if !raw.contains(MARKER) {
        return std::borrow::Cow::Borrowed(raw);
    }
    let mut text = String::new();
    let mut rest = raw;
    while let Some(index) = rest.find(MARKER) {
        text.push_str(&rest[..index]);
        let after = &rest[index + MARKER.len()..];
        let (payload, remaining) = after.split_once("-->").unwrap_or((after, ""));
        if let Some((_, body)) = payload.split_once(':') {
            text.push_str(body);
        } else {
            text.push_str("Pasted text");
        }
        rest = remaining;
    }
    text.push_str(rest);
    std::borrow::Cow::Owned(text)
}

/// Prefix of the system message compaction leaves in place of the first user
/// prompt once that prompt falls inside the summarized range. The text after
/// it is the original prompt verbatim, so it still names the session.
pub const ORIGINAL_TASK_MARKER: &str = "[Original task — do not lose sight of this]";

/// The user prompt a message carries, if any: a real (non-command) user
/// message, or the original task compaction pinned as a system message.
pub(crate) fn prompt_text<'a>(role: &str, content: &'a str) -> Option<&'a str> {
    match role {
        "user" => Some(content),
        "system" => content
            .strip_prefix(ORIGINAL_TASK_MARKER)
            .map(|task| task.trim_start_matches('\n'))
            .filter(|task| !task.trim().is_empty()),
        _ => None,
    }
    .filter(|prompt| !prompt.starts_with('/'))
}

/// Character limit for automatically named threads.
pub const MAX_AUTOMATIC_TITLE_CHARS: usize = 32;

fn title_line(line: &str) -> &str {
    let line = line.trim_end();
    let heading = line.trim_start_matches(' ');
    let body = heading.trim_start_matches('#');
    let markers = heading.len() - body.len();
    if line.len() - heading.len() <= 3
        && (1..=6).contains(&markers)
        && (body.is_empty() || body.starts_with([' ', '\t']))
    {
        let closing = body.trim_end_matches('#');
        if closing.len() < body.len() && closing.ends_with([' ', '\t']) {
            return closing.trim();
        }
        return body.trim();
    }
    line.trim_start()
}

fn scheduled_job_title(line: &str) -> Option<&str> {
    const PREFIX: &str = "This is a scheduled run of the job ";
    let rest = line.strip_prefix(PREFIX)?;
    let (inner, close) = if let Some(inner) = rest.strip_prefix('“') {
        (inner, '”')
    } else if let Some(inner) = rest.strip_prefix('"') {
        (inner, '"')
    } else {
        return None;
    };
    let end = inner.find(close)?;
    let name = inner[..end].trim();
    (!name.is_empty()).then_some(name)
}

pub(crate) fn title_from_prompt(content: &str) -> String {
    let text = unwrap_title_paste_markers(content);
    let first = text
        .lines()
        .map(title_line)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    let title = scheduled_job_title(first).unwrap_or(first);
    if title.chars().count() > MAX_AUTOMATIC_TITLE_CHARS {
        let prefix: String = title.chars().take(MAX_AUTOMATIC_TITLE_CHARS - 3).collect();
        let prefix = prefix
            .rsplit_once(char::is_whitespace)
            .filter(|(words, _)| !words.is_empty())
            .map_or(prefix.as_str(), |(words, _)| words);
        format!("{}...", prefix.trim_end())
    } else {
        title.to_string()
    }
}
