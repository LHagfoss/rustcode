//! Tool transcript formatting, caching, row layout, group rendering, and separators.

mod action;
mod cache;
mod entry;
mod layout;
mod render;
mod separators;
#[cfg(test)]
mod tests;

pub(super) use action::{
    contract_home_path, format_pi_tool_action, own_line, resolve_tool_result_name,
    spawn_receipt_agent_id,
};
#[cfg(test)]
pub(super) use action::{spawn_agent_target, to_pascal_case};

#[cfg(test)]
pub(super) use cache::{
    TOOL_RESULT_CACHE_CAP, cached_tool_result_in, indent_tool_result_body, tool_result_cache_key,
};

#[cfg(test)]
pub(super) use entry::tool_transcript_entry;
pub(crate) use entry::{ToolTranscriptKind, tool_result_group_kind, tool_step_is_silent};

pub(super) use layout::{
    LIVE_ROW_GLYPH, RowState, TOOL_BLOCK_HEADING, TargetKeep, fit_tool_row, push_call_summary,
    tool_body_spine, tool_group_header, tool_preview_window,
};
#[cfg(test)]
pub(super) use layout::{clip_spans, indent_generic_tool_body, replace_emoji_shortcodes};

pub(super) use render::render_committed_tool_result;
pub(crate) use render::{
    collapsible_edit_indices, collapsible_tool_indices, expand_progress,
    render_committed_tool_result_continuation_snapshot, render_committed_tool_result_group_rows,
    render_committed_tool_result_group_snapshot, tool_call_copy_text,
};

#[cfg(test)]
pub(crate) use separators::tool_result_needs_assistant_gap;
pub(super) use separators::{
    fit_to_width, format_elapsed_compact, push_centered_separator, push_left_aligned_separator,
};
pub(crate) use separators::{
    is_hidden_system_notice, render_work_separator_before_assistant_snapshot,
    system_notice_for_display,
};
#[cfg(test)]
pub(super) use separators::{push_new_chat_separator, tool_result_follows};
