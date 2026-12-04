//! Tool transcript row layout, clipping, preview windows, expand hints, and body indentation.

use super::cache::spine_body_spans;
use super::entry::{
    ToolTranscriptEntry, ToolTranscriptKind, earlier_completions_suffix, target_is_missing,
};
use crate::ui::*;
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

/// The heading of a tool block. It never changes: calls in flight, finished
/// and failed all sit under the same heading, and each row carries its own
/// state (#1850).
pub(in crate::ui) fn tool_group_header(title: &str, show_picker: bool) -> Line<'static> {
    Line::from(vec![
        Span::styled(
            "• ",
            get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::BOLD, show_picker),
        ),
        Span::styled(
            title.to_owned(),
            get_themed_style(COLOR_TEXT(), COLOR_BG(), Modifier::BOLD, show_picker),
        ),
    ])
}

/// The heading every tool block carries.
pub(in crate::ui) const TOOL_BLOCK_HEADING: &str = "Ran";

/// Expand affordance appended to a collapsed body row. Reserved out of the
/// wrap width so it always lands on the entry's own first row (#1541).
/// Ctrl+O toggles every collapsible entry while Ctrl+Shift+O steps a single
/// entry, so the hint names both (#1601).
pub(in crate::ui) const EXPAND_HINT: &str = " (ctrl+o all · shift+o one)";
const COMPACT_EXPAND_HINT: &str = " (ctrl+o all)";
const SHORT_EXPAND_HINT: &str = " (o)";

/// Maximum terminal rows in a collapsed tool-result preview, including the
/// omission marker (#1602).
pub(in crate::ui) const COLLAPSED_TOOL_BODY_MAX_LINES: usize = 5;

/// Row window shared by committed and live tool previews. Callers supply their
/// own marker text so live output can retain its omitted-byte note.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::ui) struct ToolPreviewWindow {
    pub(in crate::ui) head_rows: usize,
    pub(in crate::ui) tail_rows: usize,
    pub(in crate::ui) omitted_rows: usize,
}

pub(in crate::ui) fn tool_preview_window(
    row_count: usize,
    force_marker: bool,
) -> Option<ToolPreviewWindow> {
    if row_count <= COLLAPSED_TOOL_BODY_MAX_LINES && !force_marker {
        return None;
    }
    if row_count.saturating_add(1) <= COLLAPSED_TOOL_BODY_MAX_LINES {
        return Some(ToolPreviewWindow {
            head_rows: row_count,
            tail_rows: 0,
            omitted_rows: 0,
        });
    }

    let head_rows = (COLLAPSED_TOOL_BODY_MAX_LINES - 1) / 2;
    let tail_rows = COLLAPSED_TOOL_BODY_MAX_LINES - head_rows - 1;
    Some(ToolPreviewWindow {
        head_rows,
        tail_rows,
        omitted_rows: row_count.saturating_sub(head_rows + tail_rows),
    })
}

/// Keep the beginning and end of an already wrapped tool body within the
/// collapsed visual-row budget. The marker occupies one of the five rows.
pub(super) fn cap_collapsed_tool_body(
    mut lines: Vec<Line<'static>>,
    show_picker: bool,
) -> Vec<Line<'static>> {
    let Some(window) = tool_preview_window(lines.len(), false) else {
        return lines;
    };
    let mut preview = Vec::with_capacity(COLLAPSED_TOOL_BODY_MAX_LINES);
    let tail_start = lines.len().saturating_sub(window.tail_rows);
    let tail = lines.split_off(tail_start);
    lines.truncate(window.head_rows);
    preview.extend(lines);
    preview.push(Line::from(vec![
        tool_body_spine(show_picker),
        Span::styled(
            format!("… +{} lines", window.omitted_rows),
            get_themed_style(
                COLOR_MUTED(),
                COLOR_BG(),
                Modifier::ITALIC | Modifier::DIM,
                show_picker,
            ),
        ),
    ]));
    preview.extend(tail);
    preview
}

fn expand_hint_span(width: u16, show_picker: bool) -> Span<'static> {
    let hint = if width >= 29 {
        EXPAND_HINT
    } else if width >= 19 {
        COMPACT_EXPAND_HINT
    } else {
        SHORT_EXPAND_HINT
    };
    Span::styled(
        hint,
        get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::ITALIC, show_picker),
    )
}

/// Every sibling owns a status marker; wrapped body rows use hanging spaces.
/// The tree connector (`├`/`└`) restores the inward side lines that point at
/// each child, while the marker keeps the execution state (#1725). Both are
/// 4 columns wide combined, matching the previous flat indent.
/// Models write chat-style shortcodes into option labels, and a terminal shows
/// them as `:white_check_mark:`. The few that mark a choice become the glyph
/// they stand for; anything else is left as written.
pub(in crate::ui) fn replace_emoji_shortcodes(text: &str) -> String {
    const SHORTCODES: &[(&str, &str)] = &[
        (":white_check_mark:", "✓"),
        (":heavy_check_mark:", "✓"),
        (":check:", "✓"),
        (":x:", "✗"),
        (":no_entry:", "✗"),
        (":warning:", "!"),
    ];
    if !text.contains(':') {
        return text.to_owned();
    }
    let mut text = text.to_owned();
    for (code, glyph) in SHORTCODES {
        text = text.replace(code, glyph);
    }
    text
}

/// A call that has not finished, whether it is running or waiting its turn.
pub(in crate::ui) const LIVE_ROW_GLYPH: char = '○';

pub(super) fn tool_status_glyph(entry: &ToolTranscriptEntry) -> char {
    match entry.status.as_str() {
        "running" => LIVE_ROW_GLYPH,
        _ if entry.success => '✓',
        // Failed, stopped and cancelled all read the same: it did not finish.
        _ => '✗',
    }
}

pub(in crate::ui) fn tool_tree_prefix(is_last: bool, show_picker: bool) -> Span<'static> {
    Span::styled(
        {
            // Rows are indented under their heading; a tree would have to be
            // redrawn whenever a block gained a row.
            let _ = is_last;
            "  "
        },
        get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::empty(), show_picker),
    )
}

fn tool_title_continuation(is_last: bool, show_picker: bool) -> Span<'static> {
    Span::styled(
        {
            let _ = is_last;
            "    "
        },
        get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::empty(), show_picker),
    )
}

/// Continuous side spine for tool body rows. Bodies used to indent with plain
/// spaces (and command payloads carried their own gutter), so a wrapped body
/// showed a dangling `│` stub on its first row and nothing below it (#1725).
/// Every body row — first, wrapped continuation, omission marker — hangs under
/// the same spine instead.
pub(in crate::ui) fn tool_body_spine(show_picker: bool) -> Span<'static> {
    Span::styled(
        "  │ ",
        get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::DIM, show_picker),
    )
}

fn tool_status_marker(entry: &ToolTranscriptEntry) -> String {
    format!("{} ", tool_status_glyph(entry))
}

/// Which end of a target survives when it is too long for its row.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::ui) enum TargetKeep {
    /// A command or a query is recognised by how it starts.
    Head,
    /// A path is recognised by how it ends.
    Tail,
}

/// One piece of the state behind a row, and whether the row may drop it when
/// the terminal is too narrow to hold everything.
pub(in crate::ui) struct RowState {
    pub(in crate::ui) span: Span<'static>,
    pub(in crate::ui) required: bool,
}

impl RowState {
    pub(in crate::ui) fn required(span: Span<'static>) -> Self {
        Self {
            span,
            required: true,
        }
    }

    pub(in crate::ui) fn optional(span: Span<'static>) -> Self {
        Self {
            span,
            required: false,
        }
    }
}

pub(super) fn spans_width(spans: &[Span<'static>]) -> usize {
    spans.iter().map(|span| span.content.width()).sum()
}

/// The `summary` a call's arguments carry: one line, at most 120 columns.
pub(in crate::ui) fn call_summary(arguments: &serde_json::Value) -> Option<String> {
    let line = arguments
        .get("summary")?
        .as_str()?
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    Some(
        clip_spans(vec![Span::raw(line.to_owned())], 120, TargetKeep::Head)
            .into_iter()
            .map(|span| span.content.into_owned())
            .collect(),
    )
}

/// Put what the model said a call does behind its target, muted, when the
/// whole summary fits beside the label, target and state. It never squeezes
/// them: a narrow row keeps naming what the call acts on.
pub(in crate::ui) fn push_call_summary(
    lead: &[Span<'static>],
    label: &[Span<'static>],
    target: &mut Vec<Span<'static>>,
    state: &[RowState],
    summary: Option<&str>,
    width: usize,
    show_picker: bool,
) {
    let Some(summary) = summary else {
        return;
    };
    let text = if target.is_empty() {
        summary.to_owned()
    } else {
        format!(" · {summary}")
    };
    let used = spans_width(lead)
        + spans_width(label)
        + 1
        + spans_width(target)
        + state
            .iter()
            .map(|part| part.span.content.width())
            .sum::<usize>();
    if used + text.width() <= width {
        target.push(Span::styled(
            text,
            get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::empty(), show_picker),
        ));
    }
}

/// Shorten styled spans to `max_width` columns, marking the cut with `…`.
pub(in crate::ui) fn clip_spans(
    spans: Vec<Span<'static>>,
    max_width: usize,
    keep: TargetKeep,
) -> Vec<Span<'static>> {
    if spans_width(&spans) <= max_width {
        return spans;
    }
    if max_width == 0 {
        return Vec::new();
    }
    let mut remaining = max_width - 1;
    let mut kept: Vec<Span<'static>> = Vec::new();
    let mut cut_style = spans.first().map(|span| span.style).unwrap_or_default();
    match keep {
        TargetKeep::Head => {
            'spans: for span in spans {
                cut_style = span.style;
                let mut text = String::new();
                for grapheme in span.content.graphemes(true) {
                    let grapheme_width = grapheme.width();
                    if grapheme_width > remaining {
                        if !text.is_empty() {
                            kept.push(Span::styled(text, span.style));
                        }
                        break 'spans;
                    }
                    remaining -= grapheme_width;
                    text.push_str(grapheme);
                }
                if !text.is_empty() {
                    kept.push(Span::styled(text, span.style));
                }
            }
            // The cut never follows a space: `cargo …` reads as a word lost.
            while let Some(last) = kept.last_mut() {
                let trimmed = last.content.trim_end().to_owned();
                if trimmed.is_empty() {
                    kept.pop();
                } else {
                    last.content = trimmed.into();
                    break;
                }
            }
            kept.push(Span::styled("…", cut_style));
        }
        TargetKeep::Tail => {
            'spans: for span in spans.into_iter().rev() {
                cut_style = span.style;
                let mut graphemes: Vec<&str> = Vec::new();
                let mut complete = true;
                for grapheme in span.content.graphemes(true).rev() {
                    let grapheme_width = grapheme.width();
                    if grapheme_width > remaining {
                        complete = false;
                        break;
                    }
                    remaining -= grapheme_width;
                    graphemes.push(grapheme);
                }
                if !graphemes.is_empty() {
                    let text = graphemes.into_iter().rev().collect::<String>();
                    kept.push(Span::styled(text, span.style));
                }
                if !complete {
                    break 'spans;
                }
            }
            kept.push(Span::styled("…", cut_style));
            kept.reverse();
        }
    }
    kept
}

/// The fewest columns a shortened target may take; below this it says nothing
/// and the row drops it.
const MIN_TARGET_WIDTH: usize = 4;

/// The fewest columns a shortened label may take.
const MIN_LABEL_WIDTH: usize = 3;

/// Lay a row out on exactly one terminal line: `lead label target state`.
///
/// The state is what the reader scans the block for, so its width is taken
/// out of the row first and the target gets what is left. On a terminal too
/// narrow for that the row gives up, in order, its optional state (from the
/// end), its target, and then the end of its label. The required state is only
/// cut, at the right edge, when no stub of the label would fit beside it.
///
/// The row used to be wrapped after the target had been cut to a guessed
/// width, which sent the state, or half of it, to a line of its own (#1828).
pub(in crate::ui) fn fit_tool_row(
    lead: Vec<Span<'static>>,
    label: Vec<Span<'static>>,
    target: Vec<Span<'static>>,
    keep: TargetKeep,
    mut state: Vec<RowState>,
    width: usize,
) -> Line<'static> {
    let lead_width = spans_width(&lead);
    let label_width = spans_width(&label);
    let state_width =
        |state: &[RowState]| -> usize { state.iter().map(|part| part.span.content.width()).sum() };
    while lead_width + label_width + state_width(&state) > width {
        let Some(droppable) = state.iter().rposition(|part| !part.required) else {
            break;
        };
        state.remove(droppable);
    }
    let fixed = lead_width + state_width(&state);
    let mut spans = lead;
    if fixed + MIN_LABEL_WIDTH > width {
        // Not even a stub of the label fits beside the state: a row that
        // names nothing is worse than a state cut short at the edge.
        spans.extend(label);
    } else if fixed + label_width > width {
        spans.extend(clip_spans(label, width - fixed, TargetKeep::Head));
    } else {
        spans.extend(label);
        let room = width - fixed - label_width;
        if !target.is_empty() && room > MIN_TARGET_WIDTH {
            let gap_style = target[0].style;
            spans.push(Span::styled(" ", gap_style));
            spans.extend(clip_spans(target, room - 1, keep));
        }
    }
    spans.extend(state.into_iter().map(|part| part.span));
    Line::from(clip_spans(spans, width, TargetKeep::Head))
}

/// Whether a row's target is a path, which keeps its end when shortened.
fn target_keep(entry: &ToolTranscriptEntry) -> TargetKeep {
    if entry.kind == ToolTranscriptKind::Edit
        || matches!(
            entry.action.as_str(),
            "Read" | "Edit" | "Write" | "Delete" | "List" | "ListDir"
        )
    {
        TargetKeep::Tail
    } else {
        TargetKeep::Head
    }
}

/// The state a finished row carries behind it, most important first.
fn entry_row_state(
    entry: &ToolTranscriptEntry,
    show_hint: bool,
    width: u16,
    show_picker: bool,
) -> Vec<RowState> {
    let muted = get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::empty(), show_picker);
    let mut state = Vec::new();
    if let Some((added, removed)) = entry.diff_counts {
        state.push(RowState::optional(Span::styled(
            format!(" (+{added} -{removed})"),
            muted,
        )));
    }
    if !entry.success || entry.status == "background" || entry.status == "no changes" {
        state.push(RowState::required(Span::styled(
            format!(" · {}", entry.status),
            muted,
        )));
    }
    if let Some(earlier) = earlier_completions_suffix(entry) {
        state.push(RowState::optional(Span::styled(
            earlier,
            get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::DIM, show_picker),
        )));
    }
    if show_hint {
        state.push(RowState::optional(expand_hint_span(width, show_picker)));
    }
    state
}

fn entry_row_lead(
    entry: &ToolTranscriptEntry,
    is_last: bool,
    show_picker: bool,
) -> Vec<Span<'static>> {
    vec![
        tool_tree_prefix(is_last, show_picker),
        Span::styled(
            tool_status_marker(entry),
            get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::empty(), show_picker),
        ),
    ]
}

fn note_style(show_picker: bool) -> Style {
    get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::ITALIC, show_picker)
}

pub(in crate::ui) fn tool_child_line(
    entry: &ToolTranscriptEntry,
    is_last: bool,
    show_hint: bool,
    width: u16,
    show_picker: bool,
) -> Vec<Line<'static>> {
    let lead = entry_row_lead(entry, is_last, show_picker);
    // A dotted `server.tool` name alone reads as a broken row, most of all
    // when the call took no arguments. `MCP` leads the row the way `Bash` and
    // `Read` lead theirs, and the tool name joins the target (#1770).
    let is_mcp = entry.kind == ToolTranscriptKind::Tool && entry.action.contains('.');
    let label = vec![Span::styled(
        if is_mcp {
            "Mcp".to_owned()
        } else {
            entry.action.clone()
        },
        get_themed_style(COLOR_TEXT(), COLOR_BG(), Modifier::BOLD, show_picker),
    )];
    let target_style = if entry.target_is_note {
        note_style(show_picker)
    } else {
        get_themed_style(COLOR_TEXT(), COLOR_BG(), Modifier::empty(), show_picker)
    };
    let state = entry_row_state(entry, show_hint, width, show_picker);

    // A question and its answer are part of the conversation, so they are
    // shown whole. They wrap in the width the state leaves, and the state
    // joins the first line.
    if entry.tool_name == "ask_question" && !target_is_missing(&entry.target) {
        let state_width: usize = state.iter().map(|part| part.span.content.width()).sum();
        let mut spans = lead;
        spans.extend(label);
        spans.push(Span::raw(" "));
        spans.push(Span::styled(entry.target.clone(), target_style));
        let mut lines = Vec::new();
        push_wrapped_with_continuation(
            &mut lines,
            spans,
            usize::from(width).saturating_sub(state_width).max(10),
            Some(tool_title_continuation(is_last, show_picker)),
        );
        if let Some(first) = lines.first_mut() {
            first.spans.extend(state.into_iter().map(|part| part.span));
        }
        return lines;
    }

    let mut target = if target_is_missing(&entry.target) {
        Vec::new()
    } else {
        // One row is one line: a target that spans lines is joined.
        vec![Span::styled(
            entry
                .target
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" "),
            target_style,
        )]
    };
    if is_mcp {
        let name = if target.is_empty() {
            entry.action.clone()
        } else {
            format!("{} ", entry.action)
        };
        target.insert(
            0,
            Span::styled(
                name,
                get_themed_style(COLOR_TEXT(), COLOR_BG(), Modifier::empty(), show_picker),
            ),
        );
    }
    push_call_summary(
        &lead,
        &label,
        &mut target,
        &state,
        entry.summary.as_deref(),
        usize::from(width),
        show_picker,
    );
    vec![fit_tool_row(
        lead,
        label,
        target,
        target_keep(entry),
        state,
        usize::from(width),
    )]
}

/// Collapse a shell command to a single-line preview: newlines become spaces
/// and the result is width-truncated with an ellipsis. Width is display
/// columns, not bytes, so CJK/wide glyphs don't overflow the transcript.
pub(in crate::ui) fn collapse_command_preview(target: &str, max_width: usize) -> String {
    if max_width == 0 {
        return String::new();
    }
    let single = target.split_whitespace().collect::<Vec<_>>().join(" ");
    if single.width() <= max_width {
        return single;
    }
    let suffix = '…';
    let budget = max_width.saturating_sub(1);
    let mut output = String::new();
    let mut used = 0;
    for grapheme in single.graphemes(true) {
        let w = grapheme.width();
        if used + w > budget {
            break;
        }
        used += w;
        output.push_str(grapheme);
    }
    output.push(suffix);
    output
}

pub(in crate::ui) fn command_child_lines(
    entry: &ToolTranscriptEntry,
    is_last: bool,
    show_hint: bool,
    width: u16,
    show_picker: bool,
) -> Vec<Line<'static>> {
    let lead = entry_row_lead(entry, is_last, show_picker);
    let label = vec![Span::styled(
        entry.action.clone(),
        get_themed_style(COLOR_TEXT(), COLOR_BG(), Modifier::BOLD, show_picker),
    )];
    let mut target = if target_is_missing(&entry.target) {
        Vec::new()
    } else if entry.target_is_note {
        vec![Span::styled(entry.target.clone(), note_style(show_picker))]
    } else {
        // Join a multi-line or chained command into one line before
        // highlighting, and never highlight more of it than a row can hold.
        let preview = collapse_command_preview(&entry.target, usize::from(width));
        highlight_shell_command(&preview, COLOR_BG(), show_picker)
            .into_iter()
            .flat_map(|line| line.spans)
            .collect()
    };
    let mut state = Vec::new();
    if !entry.success || entry.status == "background" {
        state.push(RowState::required(Span::styled(
            format!(" · {}", entry.status),
            get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::empty(), show_picker),
        )));
    }
    if show_hint {
        state.push(RowState::optional(expand_hint_span(width, show_picker)));
    }
    push_call_summary(
        &lead,
        &label,
        &mut target,
        &state,
        entry.summary.as_deref(),
        usize::from(width),
        show_picker,
    );
    vec![fit_tool_row(
        lead,
        label,
        target,
        TargetKeep::Head,
        state,
        usize::from(width),
    )]
}

pub(in crate::ui) fn indent_generic_tool_body(
    lines: Vec<Line<'static>>,
    verbosity: &rustcode::controller::Verbosity,
    width: u16,
    show_picker: bool,
    expanded: bool,
) -> Vec<Line<'static>> {
    if verbosity.closed_by_default() && !expanded {
        return Vec::new();
    }
    // Expanded Tool bodies render in full; collapsed ones are capped after
    // width-aware wrapping so they stay within five terminal rows (#1602).
    if expanded {
        return indent_full_tool_body(lines, width, show_picker);
    }

    let max_w = (width as usize).max(10);
    let mut indented = Vec::new();
    for line in lines {
        if line.spans.is_empty() {
            // A blank payload line still belongs to the body, so it keeps the
            // spine instead of breaking the vertical line (#1725).
            indented.push(Line::from(tool_body_spine(show_picker)));
            continue;
        }
        let (spans, continuation) = spine_body_spans(line, show_picker);
        push_wrapped_with_continuation(&mut indented, spans, max_w, Some(continuation));
    }
    cap_collapsed_tool_body(indented, show_picker)
}

/// Indent a body without truncating it: the expanded form of a tool preview.
///
/// The collapsed preview reuses [`indent_generic_tool_body`] (shared
/// [`COLLAPSED_TOOL_BODY_MAX_LINES`] head/tail window with an omitted count).
/// Once expanded, the full body renders inline so Ctrl+O visibly changes the
/// chosen body (#1567, #1580).
pub(in crate::ui) fn indent_full_tool_body(
    lines: Vec<Line<'static>>,
    width: u16,
    show_picker: bool,
) -> Vec<Line<'static>> {
    let max_w = (width as usize).max(10);
    let mut indented = Vec::new();
    for line in lines {
        if line.spans.is_empty() {
            // A blank payload line still belongs to the body, so it keeps the
            // spine instead of breaking the vertical line (#1725).
            indented.push(Line::from(tool_body_spine(show_picker)));
            continue;
        }
        let (spans, continuation) = spine_body_spans(line, show_picker);
        push_wrapped_with_continuation(&mut indented, spans, max_w, Some(continuation));
    }
    indented
}

/// Whether an edit entry carries an expandable diff body.
///
/// Successful edits with changed lines (embedded or synthesized diffs, #1567)
/// expand; no-op (`already applied`) and failed changes keep their truthful
/// single-line status with no hint.
pub(in crate::ui) fn edit_entry_is_expandable(entry: &ToolTranscriptEntry) -> bool {
    entry.kind == ToolTranscriptKind::Edit && entry.success && !entry.body.is_empty()
}

/// Keep a fitting title's hint inline; otherwise put it after the visible
/// output without shrinking the command or consuming its five-row preview.
pub(super) fn append_tool_preview(
    lines: &mut Vec<Line<'static>>,
    mut title: Vec<Line<'static>>,
    body: Vec<Line<'static>>,
    entry: &ToolTranscriptEntry,
    show_hint: bool,
    width: u16,
    show_picker: bool,
) {
    let hint = expand_hint_span(width, show_picker);
    let raw_command_fits = entry.kind != ToolTranscriptKind::Command
        || (!entry.target.contains(['\n', '\r'])
            && entry.target.width() + entry.status.width() + 14 + hint.content.width()
                <= width as usize);
    let inline = show_hint
        && raw_command_fits
        && title.len() == 1
        && title[0].width() + hint.content.width() <= width as usize;
    if inline {
        title[0].spans.push(hint.clone());
    }
    lines.extend(title);
    lines.extend(body);
    if show_hint && !inline {
        let mut hint_lines = Vec::new();
        let spine = tool_body_spine(show_picker);
        // The spine already sets the hint off; its own leading space would
        // indent it past the output above it.
        let hint = Span::styled(hint.content.trim_start().to_owned(), hint.style);
        push_wrapped_with_continuation(
            &mut hint_lines,
            vec![spine.clone(), hint],
            (width as usize).max(1),
            Some(spine),
        );
        lines.extend(hint_lines);
    }
}
