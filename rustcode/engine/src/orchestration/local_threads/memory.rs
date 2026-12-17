//! Loop memory: a fresh-thread run ends with a "Loop note:" line, and the next
//! run's prompt carries the newest notes so it skips what earlier runs covered.

/// The line a run ends with to tell later runs what it covered.
pub(crate) const LOOP_NOTE_PREFIX: &str = "Loop note:";

/// How many past notes a run's prompt carries, newest first.
pub(crate) const MEMORY_NOTES: usize = 20;

/// How many past runs are scanned for those notes: failed, skipped and
/// note-less runs do not push older notes out.
pub(crate) const MEMORY_SCAN_RUNS: usize = MEMORY_NOTES * 5;

const NOTE_CHARS: usize = 1_000;
const MEMORY_BYTES: usize = 10_000;

/// The last "Loop note:" line in a run's reply, bounded to 1,000 characters.
/// A placeholder such as `Loop note: <what you covered>` is not a note.
pub(crate) fn last_note(reply: &str) -> Option<String> {
    last_field(reply, LOOP_NOTE_PREFIX)
}
pub(crate) fn last_suggestion(reply: &str) -> Option<String> {
    last_field(reply, "Runbook suggestion:")
}
fn last_field(reply: &str, prefix: &str) -> Option<String> {
    let mut in_fence = false;
    let mut last = None;
    for raw in reply.lines() {
        let line = raw.trim();
        if line.starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        let line = line.trim_start_matches(['>', '-', '*', '_', ' ']);
        let Some(rest) = strip_prefix_ci(line, prefix) else {
            continue;
        };
        let note = super::verdict::strip_inline_markdown(rest.trim_start_matches(['*', '_']));
        if note.chars().count() >= 3 && !note.starts_with('<') {
            last = Some(clip(&note));
        }
    }
    last
}

fn strip_prefix_ci<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    let head = text.get(..prefix.len())?;
    head.eq_ignore_ascii_case(prefix)
        .then(|| &text[prefix.len()..])
}

fn clip(note: &str) -> String {
    if note.chars().count() <= NOTE_CHARS {
        return note.to_owned();
    }
    let cut: String = note.chars().take(NOTE_CHARS).collect();
    let word = match cut.rfind(char::is_whitespace) {
        Some(at) if at * 5 >= cut.len() * 4 => &cut[..at],
        _ => cut.as_str(),
    };
    format!("{}…", word.trim_end())
}

/// The notes recorded in a Loop's past run outputs (`{"note": …}`), newest
/// first, given its runs newest first.
pub(crate) fn notes_from_outputs<'a>(outputs: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    outputs
        .into_iter()
        .filter_map(|output| {
            let value: serde_json::Value = serde_json::from_str(output).ok()?;
            let note = value.get("note")?.as_str()?.trim();
            (!note.is_empty()).then(|| note.to_owned())
        })
        .take(MEMORY_NOTES)
        .collect()
}

/// What a fresh-thread run is told about its Loop's past runs, and the ask
/// for its own note. Notes are kept newest first until 10,000 bytes.
pub(crate) fn memory_text(notes: &[String]) -> String {
    let mut room = MEMORY_BYTES;
    let kept: Vec<&String> = notes
        .iter()
        .take_while(|note| match room.checked_sub(note.len() + 3) {
            Some(left) => {
                room = left;
                true
            }
            None => false,
        })
        .collect();
    let mut text = String::new();
    if !kept.is_empty() {
        text.push_str("\n\nPast runs of this loop, newest first (their Loop notes):");
        for note in kept {
            text.push_str("\n- ");
            text.push_str(note);
        }
        text.push_str("\nSkip anything these notes already cover unless it changed.");
    }
    text.push_str(&format!(
        "\n\nLoop memory: end your final message with one line that starts with \
         “{LOOP_NOTE_PREFIX}” and says what you covered and the result, so later runs skip repeats."
    ));
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_last_note_outside_code_fences() {
        let reply = "All clear: CI is green.\n\nLoop note: checked PRs 1-3\n\
                     ```\nLoop note: inside a fence\n```\n**Loop note:** checked PRs 4-9, all green";
        assert_eq!(
            last_note(reply).as_deref(),
            Some("checked PRs 4-9, all green")
        );
    }

    #[test]
    fn skips_placeholders_and_missing_notes() {
        assert_eq!(last_note("Loop note: <what you covered>"), None);
        assert_eq!(last_note("Nothing to report."), None);
        let reply = "Runbook suggestion: Skip retries\nLoop note: Checked CI";
        assert_eq!(last_note(reply).as_deref(), Some("Checked CI"));
        assert_eq!(
            super::last_suggestion(reply).as_deref(),
            Some("Skip retries")
        );
        assert_eq!(last_note("loop NOTE: ok"), None);
        assert_eq!(last_note("loop NOTE: fine").as_deref(), Some("fine"));
    }

    #[test]
    fn clips_long_notes_at_a_word() {
        let long = format!("Loop note: {}", "word ".repeat(400));
        let note = last_note(&long).unwrap();
        assert!(note.ends_with('…'));
        assert!(note.chars().count() <= NOTE_CHARS + 1);
        assert!(!note.ends_with(" …"));
    }

    #[test]
    fn collects_notes_newest_first_skipping_runs_without_one() {
        let outputs = [
            r#"{"thread_id":"a","note":"third"}"#,
            r#"{"skipped":"busy"}"#,
            "not json",
            r#"{"thread_id":"b","note":"second"}"#,
            r#"{"thread_id":"c","note":"  "}"#,
            r#"{"thread_id":"d","note":"first"}"#,
        ];
        assert_eq!(notes_from_outputs(outputs), ["third", "second", "first"]);
        let many: Vec<String> = (0..30).map(|i| format!(r#"{{"note":"n{i}"}}"#)).collect();
        assert_eq!(
            notes_from_outputs(many.iter().map(String::as_str)).len(),
            MEMORY_NOTES
        );
    }

    #[test]
    fn memory_lists_notes_within_budget_and_always_asks_for_one() {
        let first = memory_text(&[]);
        assert!(!first.contains("Past runs"));
        assert!(first.contains("“Loop note:”"));
        let text = memory_text(&["checked A".into(), "checked B".into()]);
        assert!(text.contains("newest first (their Loop notes):\n- checked A\n- checked B"));
        let big: Vec<String> = (0..20).map(|_| "x".repeat(900)).collect();
        let text = memory_text(&big);
        assert_eq!(text.matches("\n- ").count(), 11);
    }
}
