//! Tool result group rendering, run folding, copy text, and expand/collapse progress.

use super::cache::indent_tool_result_body;
use super::entry::{
    ToolTranscriptEntry, ToolTranscriptKind, fold_task_completions, tool_step_is_silent,
    tool_transcript_entry,
};
use super::layout::{
    TOOL_BLOCK_HEADING, append_tool_preview, command_child_lines, edit_entry_is_expandable,
    indent_full_tool_body, indent_generic_tool_body, spans_width, tool_child_line,
    tool_group_header, tool_tree_prefix,
};
use crate::ui::*;
use unicode_width::UnicodeWidthStr;

pub(crate) fn render_committed_tool_result_group_snapshot(
    state: &RenderSnapshot,
    message_indices: &[usize],
    width: u16,
    show_picker: bool,
) -> Vec<Line<'static>> {
    render_tool_result_group_snapshot(state, message_indices, width, show_picker, true)
}

/// [`render_committed_tool_result_group_snapshot`] and, for each of its rows,
/// the call the row belongs to, or the folded run a summary row stands for.
/// The heading and the spacing belong to neither.
pub(crate) fn render_committed_tool_result_group_rows(
    state: &RenderSnapshot,
    message_indices: &[usize],
    width: u16,
    show_picker: bool,
) -> (Vec<Line<'static>>, Vec<Option<ToolBlock>>) {
    render_tool_result_group_detailed(state, message_indices, width, show_picker, true)
}

/// Render a later tool-only round as children of an already committed group.
/// Terminal scrollback cannot revise the first round's heading, so the
/// transcript cursor uses this form when one-tool rounds arrive incrementally.
pub(crate) fn render_committed_tool_result_continuation_snapshot(
    state: &RenderSnapshot,
    message_indices: &[usize],
    width: u16,
    show_picker: bool,
) -> Vec<Line<'static>> {
    render_tool_result_group_snapshot(state, message_indices, width, show_picker, false)
}

fn render_tool_result_group_snapshot(
    state: &RenderSnapshot,
    message_indices: &[usize],
    width: u16,
    show_picker: bool,
    include_header: bool,
) -> Vec<Line<'static>> {
    render_tool_result_group_detailed(state, message_indices, width, show_picker, include_header).0
}

fn render_tool_result_group_detailed(
    state: &RenderSnapshot,
    message_indices: &[usize],
    width: u16,
    show_picker: bool,
    include_header: bool,
) -> (Vec<Line<'static>>, Vec<Option<ToolBlock>>) {
    let entries = fold_task_completions(
        message_indices
            .iter()
            .filter_map(|&index| tool_transcript_entry(state, index, width, show_picker))
            .collect(),
    );
    let mut lines = Vec::new();
    // What each row belongs to, row for row with `lines`: a call, or the run
    // of calls a compact summary row stands for.
    let mut owners: Vec<Option<ToolBlock>> = Vec::new();
    if entries.is_empty() {
        return (lines, owners);
    }
    // `message_indices` represents one provider batch (and may include
    // tool-only assistant turns joined by the scrollback layer). Keep it as
    // one visual group even when the provider mixed command, read, or edit
    // tools. The child rows retain their kind-specific formatting.
    if include_header {
        // What each call was is on its own row, and so is how it ended.
        lines.push(tool_group_header(TOOL_BLOCK_HEADING, show_picker));
    }
    let mut seen = std::collections::HashSet::new();
    // Pre-filter duplicate exploration rows so the last *rendered* child gets
    // the closing `└` connector (#1725).
    let visible: Vec<&ToolTranscriptEntry> = entries
        .iter()
        .filter(|entry| {
            entry.kind != ToolTranscriptKind::Explored
                || seen.insert(format!("{}\0{}", entry.action, entry.target))
        })
        .collect();
    let verbosity = state.verbosity();
    // At low and edits verbosity a run of calls folds into one `N tool calls`
    // row until it is opened; edits verbosity keeps file changes out of the
    // runs, shown as they are.
    let segments = tool_row_segments(&visible, verbosity);
    for segment in segments {
        let run = &visible[segment.clone()];
        let folded = verbosity.compact() && run.len() > 1 && run_is_foldable(run, verbosity);
        if folded {
            let block = (run[0].message_index, run[run.len() - 1].message_index + 1);
            let open = state.tool_run_open(block.0);
            owners.resize(lines.len(), None);
            lines.push(tool_run_summary(run, open, width, show_picker));
            owners.push(Some(block));
            if !open {
                continue;
            }
        }
        for (offset, entry) in run.iter().enumerate() {
            let child_index = segment.start + offset;
            // A continuation batch renders under a heading an earlier frame
            // already committed, so scrollback can never be revised: only
            // `include_header` batches know their last child is final.
            // Continuations keep the downward connector instead of every
            // sibling claiming `└` (#1725).
            let is_last = include_header && child_index + 1 == visible.len();
            owners.resize(lines.len(), None);
            render_tool_row(state, entry, is_last, width, show_picker, &mut lines);
            owners.resize(
                lines.len(),
                Some((entry.message_index, entry.message_index + 1)),
            );
        }
    }
    owners.resize(lines.len(), None);
    (lines, owners)
}

/// The rows of a tool group, split where compact verbosity folds: each range
/// is a run of calls, or at edits verbosity a lone file change between runs.
fn tool_row_segments(
    visible: &[&ToolTranscriptEntry],
    verbosity: &rustcode::controller::Verbosity,
) -> Vec<std::ops::Range<usize>> {
    let stands_alone = |entry: &ToolTranscriptEntry| {
        verbosity.edits_open() && entry.kind == ToolTranscriptKind::Edit
    };
    let mut segments: Vec<std::ops::Range<usize>> = Vec::new();
    for (index, entry) in visible.iter().enumerate() {
        match segments.last_mut() {
            Some(last)
                if !stands_alone(entry)
                    && !stands_alone(visible[last.start])
                    && is_agent_spawn(entry) == is_agent_spawn(visible[last.start]) =>
            {
                last.end = index + 1;
            }
            _ => segments.push(index..index + 1),
        }
    }
    segments
}

/// A `spawn_agent` row: the agents a turn started stay in view, grouped
/// together, at every verbosity (#2327).
fn is_agent_spawn(entry: &ToolTranscriptEntry) -> bool {
    entry.tool_name == "spawn_agent"
}

/// Whether a run folds: a lone file change at edits verbosity stays open,
/// and the agents a turn started never fold.
fn run_is_foldable(
    run: &[&ToolTranscriptEntry],
    verbosity: &rustcode::controller::Verbosity,
) -> bool {
    !(run.iter().all(|entry| is_agent_spawn(entry))
        || verbosity.edits_open()
            && run
                .iter()
                .all(|entry| entry.kind == ToolTranscriptKind::Edit))
}

/// The row a folded run of calls shows: how many there were and how many
/// failed, with a hint that a click opens it.
fn tool_run_summary(
    run: &[&ToolTranscriptEntry],
    open: bool,
    width: u16,
    show_picker: bool,
) -> Line<'static> {
    let failed = run
        .iter()
        .filter(|entry| entry.status != "running" && !entry.success)
        .count();
    let mut text = format!("{} {} tool calls", if open { '▾' } else { '▸' }, run.len());
    if failed > 0 {
        text.push_str(&format!(" · {failed} failed"));
    }
    let prefix = tool_tree_prefix(false, show_picker);
    let text = truncate_to_display_width(
        &text,
        usize::from(width).saturating_sub(prefix.content.width() + 1),
    );
    let mut spans = vec![
        prefix,
        Span::styled(
            text,
            get_themed_style(COLOR_TEXT(), COLOR_BG(), Modifier::empty(), show_picker),
        ),
    ];
    let hint = if open {
        " (click to fold)"
    } else {
        " (click to show)"
    };
    if usize::from(width) >= spans_width(&spans) + hint.len() {
        spans.push(Span::styled(
            hint,
            get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::ITALIC, show_picker),
        ));
    }
    Line::from(spans)
}

/// One call's rows: its title and, when open, its whole body.
fn render_tool_row(
    state: &RenderSnapshot,
    entry: &ToolTranscriptEntry,
    is_last: bool,
    width: u16,
    show_picker: bool,
    lines: &mut Vec<Line<'static>>,
) {
    let verbosity = state.verbosity().row_level();
    let is_expanded =
        state.tool_body_expanded(entry.message_index, edit_entry_is_expandable(entry));
    let title = if entry.kind == ToolTranscriptKind::Command {
        command_child_lines(entry, is_last, false, width, show_picker)
    } else {
        tool_child_line(entry, is_last, false, width, show_picker)
    };
    // Command, generic Tool, Explored and Edit-with-diff entries open to their
    // body; a closed one is the row alone.
    let mut body = Vec::new();
    if is_expanded {
        if entry.kind == ToolTranscriptKind::Edit && edit_entry_is_expandable(entry) {
            body.extend(indent_full_tool_body(
                entry.body.clone(),
                width,
                show_picker,
            ));
        } else if entry.kind == ToolTranscriptKind::Command {
            body.extend(indent_tool_result_body(
                entry.body.clone(),
                &entry.tool_name,
                &verbosity,
                width,
                true,
            ));
        } else if matches!(
            entry.kind,
            ToolTranscriptKind::Tool | ToolTranscriptKind::Explored
        ) {
            body.extend(indent_generic_tool_body(
                entry.body.clone(),
                &verbosity,
                width,
                show_picker,
                true,
            ));
        }
    }
    append_tool_preview(lines, title, body, entry, false, width, show_picker);
}

/// What a right-click on a call's rows copies: the call as its row names it,
/// then everything it returned.
pub(crate) fn tool_call_copy_text(state: &RenderSnapshot, message_index: usize) -> Option<String> {
    let entry = tool_transcript_entry(state, message_index, u16::MAX, false)?;
    let title = if entry.kind == ToolTranscriptKind::Command || entry.action.is_empty() {
        entry.target.clone()
    } else {
        format!("{} {}", entry.action, entry.target)
    };
    let output = state.history().get(message_index)?.content.trim();
    let text = [title.trim(), output]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    (!text.is_empty()).then_some(text)
}

/// Message indices the expand key can act on, oldest first.
///
/// Derived from the same rules the renderer applies, so the hint and the key
/// can never disagree about what is expandable (#1541, #1563):
/// - generic Tool entries with a non-empty body;
/// - Command entries with a non-empty body, whether their provider batch is
///   homogeneous or mixed;
/// - Edit entries with an expandable diff body (successful changes with
///   changed lines; no-op/failed keep truthful status, #1567).
/// Already expanded entries stay in the list: they are what the next press
/// collapses, so dropping them would make a second press skip past the entry
/// it expanded.
pub(crate) fn collapsible_tool_indices(state: &RenderSnapshot, width: u16) -> Vec<usize> {
    collapsible_tool_entries(state, width)
        .into_iter()
        .map(|(index, _)| index)
        .collect()
}

/// The collapsible file edits, oldest first: what ctrl+d toggles, and what
/// `edits` verbosity opens by default.
pub(crate) fn collapsible_edit_indices(state: &RenderSnapshot, width: u16) -> Vec<usize> {
    collapsible_tool_entries(state, width)
        .into_iter()
        .filter_map(|(index, is_edit)| is_edit.then_some(index))
        .collect()
}

/// [`collapsible_tool_indices`], each paired with whether it is a file edit.
fn collapsible_tool_entries(state: &RenderSnapshot, width: u16) -> Vec<(usize, bool)> {
    let history = state.active_history();
    // Group consecutive tool messages the way the transcript does, joining
    // across tool-only assistant turns (one-tool-per-round orchestration).
    // A batch's homogeneity decides its grouping, while each command result
    // keeps an independent expansion target.
    let mut batches: Vec<Vec<usize>> = Vec::new();
    let mut current: Vec<usize> = Vec::new();
    let mut idx = 0;
    while idx < history.len() {
        let Some(msg) = history.get(idx) else {
            break;
        };
        if msg.role == "tool" {
            current.push(idx);
            idx += 1;
            continue;
        }
        if msg.role == "assistant" && !current.is_empty() {
            let has_calls = !msg.tool_calls.is_empty()
                || !rustcode_tool_protocol::resolve_tool_calls(msg, state.active_tool_protocol())
                    .is_empty();
            let next_is_tool = history.get(idx + 1).is_some_and(|next| next.role == "tool");
            if has_calls && tool_step_is_silent(state, idx) && next_is_tool {
                idx += 1;
                continue;
            }
        }
        if !current.is_empty() {
            batches.push(std::mem::take(&mut current));
        }
        idx += 1;
    }
    if !current.is_empty() {
        batches.push(current);
    }

    let mut out = Vec::new();
    for batch in batches {
        let mut seen_explorations: std::collections::HashSet<String> =
            std::collections::HashSet::new();
        // Fold task completions exactly as the renderer does, so a row the
        // transcript does not draw is never a candidate.
        let entries = fold_task_completions(
            batch
                .iter()
                .filter_map(|&i| tool_transcript_entry(state, i, width, false))
                .collect(),
        );
        for entry in entries {
            let i = entry.message_index;
            // The renderer folds repeated identical `Explored` rows into a
            // single child, so the walk must not offer a candidate for a row
            // the transcript does not draw: a press would report expanding
            // something that stayed collapsed (#1594).
            if entry.kind == ToolTranscriptKind::Explored
                && !seen_explorations.insert(format!("{}\0{}", entry.action, entry.target))
            {
                continue;
            }
            match entry.kind {
                ToolTranscriptKind::Tool
                | ToolTranscriptKind::Command
                | ToolTranscriptKind::Explored => {
                    if !entry.body.is_empty() {
                        out.push((i, false));
                    }
                }
                ToolTranscriptKind::Edit => {
                    if edit_entry_is_expandable(&entry) {
                        out.push((i, true));
                    }
                }
            }
        }
    }
    out
}

/// How much of the transcript is expanded, as `(expanded, collapsible)`.
///
/// The transcript-level readout, so the whole-session state is visible while
/// scrolling instead of only inferable from per-row hints (#1594).
pub(crate) fn expand_progress(state: &RenderSnapshot, width: u16) -> (usize, usize) {
    let candidates = collapsible_tool_entries(state, width);
    let expanded = candidates
        .iter()
        .filter(|&&(index, is_edit)| state.tool_body_expanded(index, is_edit))
        .count();
    (expanded, candidates.len())
}

pub(in crate::ui) fn render_committed_tool_result(
    state: &RenderSnapshot,
    message_index: usize,
    _tool_name: &str,
    _result: &str,
    width: u16,
    show_picker: bool,
) -> Vec<Line<'static>> {
    render_committed_tool_result_group_snapshot(state, &[message_index], width, show_picker)
}
