use super::*;
use crate::ui::render_snapshot::set_current_response;

#[test]
fn collapses_image_markers_to_chips() {
    // Plain text is untouched.
    assert_eq!(collapse_image_markers("hello world"), "hello world");

    // A single marker becomes a numbered chip, surrounding text preserved.
    assert_eq!(
        collapse_image_markers("look ![image](file:///tmp/a.png) here"),
        "look [Image #1] here"
    );

    // Multiple markers increment.
    assert_eq!(
        collapse_image_markers("![image](file:///tmp/a.png)![image](file:///tmp/b.png)"),
        "[Image #1][Image #2]"
    );

    // Unclosed marker (mid-paste) is left as-is from the marker onward.
    let unclosed = "text ![image](file:///tmp/a";
    assert_eq!(collapse_image_markers(unclosed), unclosed);
}

#[test]
fn pasted_image_and_text_chips_use_accent_text() {
    let _theme_guard = lock_theme_test();

    let mut state = RenderState::new();
    state.history.push(ChatMessage::new(
        "user",
        "see ![image](file:///tmp/a.png) and <!--PASTE:12:pasted text-->",
    ));

    let block = crate::ui::render_committed_history_block(&state, 0, 100);
    let marker_text = block
        .iter()
        .flat_map(|line| line.spans.iter())
        .filter(|span| span.style.fg == Some(crate::ui::COLOR_PRIMARY()))
        .map(|span| span.content.as_ref())
        .collect::<String>();

    assert!(marker_text.contains("[Image #1]"));
    assert!(marker_text.contains("[Pasted Text #1 (12 chars)]"));
    assert!(
        block
            .iter()
            .flat_map(|line| line.spans.iter())
            .filter(|span| {
                span.style.fg == Some(crate::ui::COLOR_PRIMARY())
                    && span.style.add_modifier.contains(Modifier::BOLD)
            })
            .count()
            > 1
    );
}

#[test]
fn code_blocks_render_as_lightweight_transcript_rows() {
    use crate::ui::{AssistantRenderOptions, render_assistant_message};
    let content = "```text\nWhy Rust Outshines C#\n\nA short line\n```";
    let mut lines = Vec::new();
    let mut copies = Vec::new();
    let width: u16 = 80;
    render_assistant_message(
        content,
        &mut lines,
        &mut copies,
        AssistantRenderOptions {
            token_usage: None,
            response_time_ms: None,
            thought_time_ms: None,
            thought_tokens: None,
            reasoning_summary: false,
            is_generating: false,
            viewport_width: width,
            show_picker: false,
            last_copy_text: None,
        },
    );

    // The body remains copyable without a language/copy header or full-width panel.
    assert_eq!(copies.len(), 1);
    let rendered = lines
        .iter()
        .map(Line::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    assert!(rendered.contains("Why Rust Outshines C#"));
    assert!(rendered.contains("A short line"));
    assert!(!rendered.contains("Copy 📋"));
    assert!(lines.iter().all(|line| line.width() < width as usize));
}

#[test]
fn streamed_markdown_fences_keep_adversarial_content_in_the_code_cell() {
    use crate::ui::{AssistantRenderOptions, render_assistant_message};

    let streaming = concat!(
        "Before\n\n",
        "````rust\n",
        "let marker = \"```\";\n",
        "```\n",
        "let still_code = true;\n"
    );
    let mut lines = Vec::new();
    let mut copies = Vec::new();
    render_assistant_message(
        streaming,
        &mut lines,
        &mut copies,
        AssistantRenderOptions {
            token_usage: None,
            response_time_ms: None,
            thought_time_ms: None,
            thought_tokens: None,
            reasoning_summary: false,
            is_generating: true,
            viewport_width: 80,
            show_picker: false,
            last_copy_text: None,
        },
    );
    let streaming_text: String = lines
        .iter()
        .flat_map(|line| line.spans.iter())
        .map(|span| span.content.as_ref())
        .collect();
    assert!(streaming_text.contains("let marker = \"```\";"));
    assert!(streaming_text.contains("let still_code = true;"));

    let completed = concat!(
        "Before\n\n",
        "~~~text\nfirst\n~~~\n\n",
        "```rust\nsecond\n```\n\n",
        "After"
    );
    lines.clear();
    copies.clear();
    render_assistant_message(
        completed,
        &mut lines,
        &mut copies,
        AssistantRenderOptions {
            token_usage: None,
            response_time_ms: None,
            thought_time_ms: None,
            thought_tokens: None,
            reasoning_summary: false,
            is_generating: false,
            viewport_width: 80,
            show_picker: false,
            last_copy_text: None,
        },
    );
    let completed_text: String = lines
        .iter()
        .flat_map(|line| line.spans.iter())
        .map(|span| span.content.as_ref())
        .collect();
    assert!(completed_text.contains("first"));
    assert!(completed_text.contains("second"));
    assert!(completed_text.contains("After"));
    assert_eq!(copies.len(), 2, "both completed fences need copy targets");
}

#[test]
fn diff_code_blocks_preserve_patch_context_like_codex() {
    use crate::ui::{AssistantRenderOptions, render_assistant_message};

    let content = "```diff\n--- a/src/temp.rs\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-old\n-removed\n```";
    let mut lines = Vec::new();
    let mut copies = Vec::new();
    render_assistant_message(
        content,
        &mut lines,
        &mut copies,
        AssistantRenderOptions {
            token_usage: None,
            response_time_ms: None,
            thought_time_ms: None,
            thought_tokens: None,
            reasoning_summary: false,
            is_generating: false,
            viewport_width: 80,
            show_picker: false,
            last_copy_text: None,
        },
    );

    let rendered: String = lines
        .iter()
        .flat_map(|line| line.spans.iter())
        .map(|span| span.content.as_ref())
        .collect();
    assert!(rendered.contains("a/src/temp.rs"));
    assert!(rendered.contains("/dev/null"));
    assert!(rendered.contains("@@ -1,2"));
    assert!(rendered.contains("removed"));
}

#[test]
fn thinking_with_tool_calls_hides_serialized_tool_blocks() {
    use crate::ui::{AssistantRenderOptions, render_assistant_message};

    let content = concat!(
        "<think>Planning the next command.</think>\n\n",
        "```tool\n",
        r#"{"name":"run_command","arguments":{"command":"git status"}}"#,
        "\n```"
    );
    let mut lines = Vec::new();
    let mut copies = Vec::new();
    render_assistant_message(
        content,
        &mut lines,
        &mut copies,
        AssistantRenderOptions {
            token_usage: None,
            response_time_ms: None,
            thought_time_ms: None,
            thought_tokens: None,
            reasoning_summary: false,
            is_generating: false,
            viewport_width: 80,
            show_picker: false,
            last_copy_text: None,
        },
    );

    let rendered: String = lines
        .iter()
        .flat_map(|line| line.spans.iter())
        .map(|span| span.content.as_ref())
        .collect();
    assert!(rendered.contains("Thought"));
    assert!(rendered.contains("Planning the next command."));
    assert!(!rendered.contains("run_command"));
    assert!(!rendered.contains("git status"));
    assert!(!rendered.contains("Build"));
}

#[test]
fn thought_parser_collapses_multiple_blocks() {
    let (answer, preview) = split_thought_blocks(
        "<think>First useful thought\nmore detail</think>answer\n<think>Second thought</think>",
    );
    assert_eq!(answer, "answer");
    assert_eq!(preview.as_deref(), Some("First useful thought"));
}

#[test]
fn thought_parser_drops_unclosed_block_from_answer() {
    let (answer, preview) = split_thought_blocks("before\n<think>Planning the next action");
    assert_eq!(answer, "before");
    assert_eq!(preview.as_deref(), Some("Planning the next action"));
}

#[test]
fn thought_parser_handles_missing_open_tag() {
    let (answer, preview) =
        split_thought_blocks("Reasoning about user request.\n</think>\n\nFinal response");
    assert_eq!(answer, "Final response");
    assert_eq!(preview.as_deref(), Some("Reasoning about user request."));
}

// #2299: prose before a `<think>` span is the answer however it begins; only
// delimited text is reasoning, so a reply that sounds like a plan is never
// relabelled as thinking.
#[test]
fn thought_parser_keeps_plan_like_prose_as_the_answer() {
    let raw = "Okay, the user is asking hello how are you.\n\nFirst, I must check skills.\n\n<think>\nI will provide a standard friendly response.\n</think>\n\nHello! I am doing well.";
    let (answer, preview) = split_thought_blocks(raw);
    assert!(answer.starts_with("Okay, the user is asking"), "{answer}");
    assert!(answer.contains("First, I must check skills."), "{answer}");
    assert!(answer.ends_with("Hello! I am doing well."), "{answer}");
    assert_eq!(
        preview.as_deref(),
        Some("I will provide a standard friendly response.")
    );

    // Without any span there is no thought at all.
    let (answer, preview) = split_thought_blocks("Let's look at the parser first.");
    assert_eq!(answer, "Let's look at the parser first.");
    assert_eq!(preview, None);
}

// #2299: a provider's reasoning summary is labelled as one, raw reasoning keeps
// "Thought for", and an empty span shows no header at all.
#[test]
fn reasoning_summary_header_is_labelled_as_a_summary() {
    use crate::ui::{AssistantRenderOptions, render_assistant_message};
    let render = |content: &str, reasoning_summary: bool| {
        let mut lines = Vec::new();
        let mut copies = Vec::new();
        render_assistant_message(
            content,
            &mut lines,
            &mut copies,
            AssistantRenderOptions {
                token_usage: None,
                response_time_ms: None,
                thought_time_ms: Some(4000),
                thought_tokens: None,
                reasoning_summary,
                is_generating: false,
                viewport_width: 80,
                show_picker: false,
                last_copy_text: None,
            },
        );
        lines
            .iter()
            .map(|line| line.to_string())
            .collect::<Vec<_>>()
            .join("\n")
    };
    let content = "<think>\n**Inspecting site and GitHub**\n</think>\n\nDone.";

    let summary = render(content, true);
    assert!(summary.contains("Reasoning summary · 4s"), "{summary}");
    assert!(!summary.contains("Thought"), "{summary}");
    assert!(summary.contains("Inspecting site and GitHub"), "{summary}");

    let raw = render(content, false);
    assert!(raw.contains("Thought for 4s"), "{raw}");

    let empty = render("<think>\n\n</think>\n\nDone.", true);
    assert!(!empty.contains("Reasoning summary"), "{empty}");
    assert!(!empty.contains("Thought"), "{empty}");
}

fn thought_preview_text(text: &str, max_width: usize) -> String {
    thought_preview_spans(text, max_width, false)
        .iter()
        .map(|span| span.content.as_ref())
        .collect()
}

#[test]
fn thought_preview_keeps_short_text_unchanged() {
    assert_eq!(
        thought_preview_text("Analyzing Paste Events", 24),
        "Analyzing Paste Events"
    );
}

#[test]
fn thought_preview_truncates_to_one_display_line() {
    assert_eq!(
        thought_preview_text(
            "The user has made a request with contradictory instructions.",
            24
        ),
        "The user has made a req…"
    );
}

#[test]
fn thought_preview_does_not_split_wide_or_multibyte_characters() {
    let result = thought_preview_text("分析しています 🚀", 10);
    assert!(result.width() <= 10);
    assert!(result.is_char_boundary(result.len()));
}

#[test]
fn thought_preview_renders_markdown_instead_of_literal_markers() {
    let spans = thought_preview_spans("**Reading bridge event fields**", 64, false);
    let text = spans
        .iter()
        .map(|span| span.content.as_ref())
        .collect::<String>();
    assert_eq!(text, "Reading bridge event fields");
    assert!(
        spans
            .iter()
            .filter(|span| !span.content.trim().is_empty())
            .all(|span| span.style.add_modifier.contains(Modifier::BOLD)
                && span.style.fg == Some(COLOR_MUTED())),
        "bold stays bold in the muted thinking colour: {spans:?}"
    );

    let text = thought_preview_text("Check `config.rs` and *then* the tests", 64);
    assert_eq!(text, "Check config.rs and then the tests");
}

#[test]
fn thought_preview_truncates_rendered_markdown_text() {
    let text = thought_preview_text("**Reading bridge event fields from the stream**", 16);
    assert_eq!(text, "Reading bridge …");
    assert!(text.width() <= 16);
}

#[test]
fn test_thinking_renders_metadata_and_summary() {
    use crate::ui::{AssistantRenderOptions, render_assistant_message};
    use rustcode::controller::TokenUsage;

    let content =
        "<think>\nUnderstanding the history issue.\nTracing line by line.\n</think>\nDone";
    let mut lines = Vec::new();
    let mut copies = Vec::new();
    render_assistant_message(
        content,
        &mut lines,
        &mut copies,
        AssistantRenderOptions {
            token_usage: Some(TokenUsage {
                prompt_tokens: 1000,
                completion_tokens: 400,
                total_tokens: 1400,
                cached_tokens: None,
                ..Default::default()
            }),
            response_time_ms: Some(3000),
            thought_time_ms: None,
            thought_tokens: None,
            reasoning_summary: false,
            is_generating: false,
            viewport_width: 80,
            show_picker: false,
            last_copy_text: None,
        },
    );

    assert_eq!(lines[0].spans[1].content, "Thought for 3s, 1.4k tokens");
    assert_eq!(lines[0].spans[0].content, "▸ ");
    assert_eq!(
        lines[1]
            .spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect::<String>(),
        "  Understanding the history issue."
    );
    let rendered: String = lines
        .iter()
        .flat_map(|line| line.spans.iter())
        .map(|span| span.content.as_ref())
        .collect();
    assert!(!rendered.contains("Tracing line by line."));
}

#[test]
fn thinking_metadata_uses_thought_stats_not_full_response_stats() {
    use crate::ui::{AssistantRenderOptions, render_assistant_message};
    use rustcode::controller::TokenUsage;

    let mut lines = Vec::new();
    let mut copies = Vec::new();
    render_assistant_message(
        "<think>Planning the answer.</think>Final answer.",
        &mut lines,
        &mut copies,
        AssistantRenderOptions {
            token_usage: Some(TokenUsage {
                prompt_tokens: 1000,
                completion_tokens: 900,
                total_tokens: 1900,
                cached_tokens: None,
                ..Default::default()
            }),
            response_time_ms: Some(9000),
            thought_time_ms: Some(1250),
            thought_tokens: Some(42),
            reasoning_summary: false,
            is_generating: false,
            viewport_width: 80,
            show_picker: false,
            last_copy_text: None,
        },
    );

    assert_eq!(lines[0].spans[1].content, "Thought for 1.2s, 42 tokens");
}

#[test]
fn queued_scheduler_notice_is_clipped_to_available_width() {
    for notice in [
        "Some tool calls were queued; review the other results above.",
        "Some tool calls were not run; review results before retrying.",
    ] {
        let mut lines = Vec::new();
        crate::ui::render_status_panel(notice, 30, false, &mut lines);
        assert_eq!(lines.len(), 1, "{notice}");
        assert!(lines[0].width() <= 30, "{notice}: {:?}", lines[0]);
        assert!(lines[0].spans.last().unwrap().content.ends_with('…'));

        let mut zero_width = Vec::new();
        crate::ui::render_status_panel(notice, 0, false, &mut zero_width);
        assert!(zero_width.is_empty());

        let mut narrow = Vec::new();
        crate::ui::render_status_panel(notice, 1, false, &mut narrow);
        assert_eq!(narrow.len(), 1);
        assert!(narrow[0].width() <= 1);
    }
}

#[test]
fn new_chat_separator_spans_width_and_centers_label() {
    use crate::ui::push_new_chat_separator;
    use unicode_width::UnicodeWidthStr;

    let mut lines = Vec::new();
    push_new_chat_separator(&mut lines, 40, false);

    assert_eq!(lines.len(), 3);
    assert_eq!(lines[0].width(), 0);
    assert_eq!(lines[1].width(), 40);
    assert_eq!(lines[1].spans[1].content, " ✨ NEW CHAT ");
    assert_eq!(lines[2].width(), 0);

    let left = lines[1].spans[0].content.width();
    let right = lines[1].spans[2].content.width();
    assert!((left as isize - right as isize).abs() <= 1);
}

#[test]
fn resumed_session_separator_spans_width_and_centers_label() {
    let _theme_guard = lock_theme_test();

    use unicode_width::UnicodeWidthStr;

    let mut lines = Vec::new();
    crate::ui::render_status_panel("Resumed session \"My Test Session\"", 60, false, &mut lines);

    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0].width(), 0);
    assert_eq!(lines[1].width(), 60);
    assert_eq!(lines[1].spans[1].content, " Resumed Thread ");
    assert!(
        lines[1]
            .spans
            .iter()
            .all(|span| span.style.fg == Some(COLOR_TURN_SEPARATOR()))
    );

    let left = lines[1].spans[0].content.width();
    let right = lines[1].spans[2].content.width();
    assert!((left as isize - right as isize).abs() <= 1);
}

#[test]
fn new_chat_started_separator_spans_width_without_emoji() {
    use unicode_width::UnicodeWidthStr;

    let mut lines = Vec::new();
    crate::ui::render_status_panel("New chat started", 60, false, &mut lines);

    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0].width(), 0);
    assert_eq!(lines[1].width(), 60);
    assert_eq!(lines[1].spans[1].content, " New Chat Started ");

    let left = lines[1].spans[0].content.width();
    let right = lines[1].spans[2].content.width();
    assert!((left as isize - right as isize).abs() <= 1);
}

#[test]
fn resumed_session_committed_block_has_top_and_bottom_padding() {
    let mut state = RenderState::new();
    state.history.push(rustcode::controller::ChatMessage::new(
        "system",
        "Resumed session \"My Test Session\"",
    ));

    let block = crate::ui::render_committed_history_block(&state, 0, 60);
    assert_eq!(block.len(), 3);
    assert!(block[0].to_string().is_empty());
    assert!(block[1].to_string().contains("Resumed Thread"));
    assert!(block[2].to_string().is_empty());
}

#[test]
fn harness_recovery_notices_are_hidden_from_transcript() {
    assert!(crate::ui::is_hidden_system_notice(
        "[harness: stopped after 10 tool round(s) — 4 consecutive malformed tool-call blocks the harness could not parse. The task is NOT complete. Review the transcript above; if the remaining work is still valid, resume it in a new turn.]"
    ));
    assert!(crate::ui::is_hidden_system_notice(
        "[harness: stopped — token budget reached (~5.1M of 5.0M budget tokens; cached prompt reads count at 1/10), after 43 tool round(s). This was the turn token budget, not a tool-round limit. The task is NOT complete. Review the transcript above; if the remaining work is still valid, resume it in a new turn.]"
    ));
    assert!(crate::ui::is_hidden_system_notice(
        "[Oversized response: only the first 1 tool calls were kept (use_skill); 1 more were dropped. Anything the response claimed about their results was imagined — continue from the real results below.]"
    ));
    assert!(!crate::ui::is_hidden_system_notice(
        "Notice: background task finished"
    ));
    assert!(crate::ui::is_hidden_system_notice(
        "[harness: turn stopped — cancelled]"
    ));
}

#[test]
fn deterministic_compaction_record_is_hidden_from_transcript() {
    assert!(crate::ui::is_hidden_system_notice(
        "[Deterministic context record]\nGoal: restructure the repos\nCurrent follow-up: continue"
    ));
}

#[test]
fn deferred_tool_batch_notice_explains_scheduling_without_a_failure_warning() {
    let mut state = RenderState::new();
    state.history.push(rustcode::controller::ChatMessage::new(
        "system",
        "[The model emitted 5 tool calls. 4 were executed this round; the remaining calls (get_status (call_123)) were not executed or scheduled. Reissue deferred calls only after reviewing the real results.]",
    ));

    let rendered = crate::ui::render_committed_history_block(&state, 0, 80)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();

    assert!(
        rendered
            .iter()
            .any(|line| line.contains("deferred by the scheduler")),
        "rendered: {rendered:?}"
    );
    assert!(rendered.iter().all(|line| !line.starts_with("! ")));
    assert!(rendered.iter().all(|line| !line.contains("call_123")));
}

#[test]
fn cancelled_turn_status_stays_out_of_the_chat() {
    let mut state = RenderState::new();
    state.history.push(rustcode::controller::ChatMessage::new(
        "system",
        "[harness: turn stopped — cancelled]",
    ));

    let rendered = crate::ui::render_committed_history_block(&state, 0, 80)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();

    assert!(rendered.is_empty());
}

#[test]
fn old_yolo_status_stays_out_of_the_chat() {
    let mut state = RenderState::new();
    state.history.push(rustcode::controller::ChatMessage::new(
        "system",
        "YOLO mode enabled",
    ));

    let rendered = crate::ui::render_committed_history_block(&state, 0, 80)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();

    assert!(rendered.is_empty());
}

#[test]
fn assistant_oversized_response_notice_renders_empty_block() {
    let mut state = RenderState::new();
    state.history.push(rustcode::controller::ChatMessage::new(
        "assistant",
        "[Oversized response: only the first 1 tool calls were kept (use_skill); 1 more were dropped. Anything the response claimed about their results was imagined — continue from the real results below.]",
    ));
    let block = crate::ui::render_committed_history_block(&state, 0, 80);
    assert!(block.is_empty());
}

#[test]
fn assistant_messages_use_a_gutter_after_soft_reflow() {
    use crate::ui::{AssistantRenderOptions, render_assistant_message};

    let mut lines = Vec::new();
    let mut copies = Vec::new();
    render_assistant_message(
        "one two three four five six seven",
        &mut lines,
        &mut copies,
        AssistantRenderOptions {
            token_usage: None,
            response_time_ms: None,
            thought_time_ms: None,
            thought_tokens: None,
            reasoning_summary: false,
            is_generating: false,
            viewport_width: 20,
            show_picker: false,
            last_copy_text: None,
        },
    );

    let prose: Vec<_> = lines.iter().filter(|line| !line.spans.is_empty()).collect();
    assert_eq!(prose[0].spans[0].content, "• ");
    let first_line = prose[0]
        .spans
        .iter()
        .map(|span| span.content.as_ref())
        .collect::<String>();
    assert!(first_line.contains("one two"));
    assert_eq!(prose[1].spans[0].content, "  ");
}

#[test]
fn streamed_assistant_chunks_only_bullet_the_first_chunk() {
    let state = RenderState::new();
    let first = crate::ui::render_committed_assistant_chunk(&state, "first line\n", 80, false);
    let continuation =
        crate::ui::render_committed_assistant_chunk(&state, "second line\n", 80, true);

    assert_eq!(first[0].spans[0].content, "• ");
    assert_eq!(continuation[0].spans[0].content, "  ");
}

#[test]
fn assistant_message_uses_one_gutter_across_paragraphs() {
    use crate::ui::{AssistantRenderOptions, render_assistant_message};

    let mut lines = Vec::new();
    let mut copies = Vec::new();
    render_assistant_message(
        "first paragraph\n\n```text\ncode\n```\n\nsecond paragraph",
        &mut lines,
        &mut copies,
        AssistantRenderOptions {
            token_usage: None,
            response_time_ms: None,
            thought_time_ms: None,
            thought_tokens: None,
            reasoning_summary: false,
            is_generating: false,
            viewport_width: 80,
            show_picker: false,
            last_copy_text: None,
        },
    );

    let prefixes = lines
        .iter()
        .filter(|line| !line.spans.is_empty())
        .filter_map(|line| line.spans.first())
        .map(|span| span.content.as_ref())
        .collect::<Vec<_>>();

    assert_eq!(prefixes.first(), Some(&"• "));
    assert!(prefixes.iter().skip(1).all(|prefix| *prefix == "  "));
}

#[test]
fn committed_user_messages_keep_regular_body_text() {
    let _theme_guard = lock_theme_test();

    let mut state = RenderState::new();
    state
        .history
        .push(ChatMessage::new("user", "inspect the parser"));

    let block = crate::ui::render_committed_history_block(&state, 0, 80);

    assert_eq!(block[1].spans[0].content, "› ");
    assert_eq!(block[1].width(), 80);
    assert!(
        block[0]
            .spans
            .iter()
            .all(|span| span.style.bg == Some(crate::ui::COLOR_PANEL()))
    );
    assert!(
        block[1]
            .spans
            .iter()
            .all(|span| span.style.bg == Some(crate::ui::COLOR_PANEL()))
    );
    assert!(
        block[2]
            .spans
            .iter()
            .all(|span| span.style.bg == Some(crate::ui::COLOR_PANEL()))
    );
    assert!(
        !block[1].spans[1]
            .style
            .add_modifier
            .contains(Modifier::BOLD)
    );
}

#[test]
fn committed_user_message_has_trailing_blank_line() {
    let mut state = RenderState::new();
    state
        .history
        .push(ChatMessage::new("user", "check latest 10 commits"));

    let block = crate::ui::render_committed_history_block(&state, 0, 80);

    assert_eq!(block.len(), 4);
    assert_eq!(block[0].width(), 80);
    assert_eq!(block[2].width(), 80);
    assert_eq!(
        block[0]
            .spans
            .iter()
            .skip(1)
            .map(|span| span.content.as_ref())
            .collect::<String>(),
        ""
    );
    assert_eq!(
        block[1]
            .spans
            .iter()
            .skip(1)
            .map(|span| span.content.as_ref())
            .collect::<String>(),
        format!("{:<78}", "check latest 10 commits")
    );
    assert!(block[3].spans.is_empty());
}

#[test]
fn committed_assistant_message_has_one_trailing_separator() {
    let state = RenderState::new();

    let block = crate::ui::render_committed_assistant_text(&state, "Finished.", 80);

    assert_eq!(block.len(), 2);
    assert_eq!(block[0].spans[0].content, "• ");
    assert!(block[1].spans.is_empty());
}

#[test]
fn conversation_recap_renders_as_compact_labeled_block() {
    let _theme_guard = lock_theme_test();

    let mut state = RenderState::new();
    state.history.push(
        ChatMessage::new(
            "assistant",
            "The implementation is complete; cargo test passes and the next step is review.",
        )
        .as_conversation_recap(),
    );

    let rendered = crate::ui::render_committed_history_block(&state, 0, 80);
    let text = rendered
        .iter()
        .map(ratatui::text::Line::to_string)
        .collect::<Vec<_>>();

    assert!(text[0].starts_with("  ↳ Recap: "), "{text:?}");
    assert!(!text.iter().any(|line| line.contains("─")));
    assert!(
        rendered
            .iter()
            .flat_map(|line| &line.spans)
            .all(|span| span.style.add_modifier.contains(Modifier::ITALIC))
    );
    assert!(text.concat().contains("implementation is complete"));
}

#[test]
fn conversation_recap_renders_sanitized_plain_text() {
    let mut state = RenderState::new();
    state.history.push(
        ChatMessage::new(
            "assistant",
            "### 1. Done\n- **Fixed** `src/main.rs`\n\n### 2. Next\n- Run tests",
        )
        .as_conversation_recap(),
    );

    let rendered = crate::ui::render_committed_history_block(&state, 0, 80);
    let text = rendered
        .iter()
        .map(ratatui::text::Line::to_string)
        .collect::<Vec<_>>()
        .join("\n");

    assert!(text.contains("Fixed src/main.rs Run tests"), "{text}");
    assert!(!text.contains("###"), "{text}");
    assert!(!text.contains("**"), "{text}");
    assert!(!text.contains('`'), "{text}");
}

#[test]
fn conversation_recap_wraps_inside_its_message_gutter() {
    let mut state = RenderState::new();
    state.history.push(
        ChatMessage::new(
            "assistant",
            "The recap remains aligned while its long message wraps across multiple lines.",
        )
        .as_conversation_recap(),
    );

    let rendered = crate::ui::render_committed_history_block(&state, 0, 32);
    let text = rendered
        .iter()
        .map(ratatui::text::Line::to_string)
        .collect::<Vec<_>>();

    assert!(text.len() > 2, "recap fixture must wrap: {text:?}");
    assert!(text[0].starts_with("  ↳ Recap: "));
    // The recap closes with the blank row that separates it from what follows.
    assert_eq!(text.last().map(String::as_str), Some(""));
    assert!(
        text[..text.len() - 1]
            .iter()
            .skip(1)
            .all(|line| line.starts_with("           "))
    );
    assert!(rendered.iter().all(|line| line.width() <= 30));
}

#[test]
fn committed_assistant_message_uses_saved_thought_metrics() {
    let mut state = RenderState::new();
    let mut message = ChatMessage::new("assistant", "<think>Planning.</think>Finished.");
    message.thought_time_ms = Some(1250);
    message.thought_tokens = Some(42);
    state.history.push(message);

    let block = crate::ui::render_committed_history_block(&state, 0, 80);

    assert_eq!(block[0].spans[1].content, "Thought for 1.2s, 42 tokens");
}

#[test]
fn committed_thought_only_message_has_a_separator_before_tools() {
    let mut state = RenderState::new();
    let mut message = ChatMessage::new(
        "assistant",
        "<think>Find the Rust files before reading them.</think>",
    );
    message.thought_time_ms = Some(718);
    message.thought_tokens = Some(31);
    state.history.push(message);
    state
        .history
        .push(ChatMessage::new("tool", "glob: src/main.rs"));

    let thought = crate::ui::render_committed_history_block(&state, 0, 80);
    let tool = crate::ui::render_committed_history_block(&state, 1, 80);

    assert!(
        thought[0]
            .to_string()
            .contains("Thought for 718ms, 31 tokens")
    );
    assert!(thought.last().is_some_and(|line| line.spans.is_empty()));
    assert!(tool.first().is_some_and(|line| !line.spans.is_empty()));
}

#[test]
fn consecutive_thought_blocks_have_a_blank_line_gap() {
    let mut lines = Vec::new();
    let mut copy_clicks = Vec::new();
    let options = crate::ui::AssistantRenderOptions {
        token_usage: None,
        response_time_ms: None,
        thought_time_ms: Some(1500),
        thought_tokens: Some(100),
        reasoning_summary: false,
        is_generating: false,
        viewport_width: 80,
        show_picker: false,
        last_copy_text: None,
    };

    crate::ui::render_assistant_message(
        "<think>\nFirst thought\n</think>\nFirst response",
        &mut lines,
        &mut copy_clicks,
        options,
    );

    let options2 = crate::ui::AssistantRenderOptions {
        token_usage: None,
        response_time_ms: None,
        thought_time_ms: Some(2000),
        thought_tokens: Some(150),
        reasoning_summary: false,
        is_generating: false,
        viewport_width: 80,
        show_picker: false,
        last_copy_text: None,
    };

    crate::ui::render_assistant_message(
        "<think>\nSecond thought\n</think>\nSecond response",
        &mut lines,
        &mut copy_clicks,
        options2,
    );

    let thought_indices: Vec<usize> = lines
        .iter()
        .enumerate()
        .filter(|(_, line)| line.spans.iter().any(|s| s.content.contains("Thought for")))
        .map(|(i, _)| i)
        .collect();

    assert_eq!(thought_indices.len(), 2);
    assert!(lines[thought_indices[1] - 1].spans.is_empty());
}

#[test]
fn live_streaming_thinking_block_uses_thought_duration_not_total_generation_time() {
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    state.generation_start_time =
        Some(std::time::Instant::now() - std::time::Duration::from_secs(555));
    state.current_thought_started_at =
        Some(std::time::Instant::now() - std::time::Duration::from_millis(2300));
    state.current_thought_tokens = 106;
    set_current_response(&mut state, "<think>\nAnalyzing the project\n");

    let lines = crate::ui::render_live_tail(&state, 80, 24);
    let rendered = lines
        .iter()
        .map(ratatui::text::Line::to_string)
        .collect::<Vec<_>>();
    let thought_header = rendered
        .iter()
        .find(|l| l.contains("Thought"))
        .expect("Thought header must be rendered");

    assert!(
        thought_header.contains("Thought for 2.3s, 106 tokens"),
        "thought header must show live thought stats: {thought_header}"
    );
    assert!(
        !thought_header.contains("555s"),
        "thought header must not show total generation duration: {thought_header}"
    );
}

#[test]
fn live_streaming_completed_thought_preserves_duration_while_rest_of_response_streams() {
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    state.generation_start_time =
        Some(std::time::Instant::now() - std::time::Duration::from_secs(555));
    state.current_thought_started_at = None;
    state.current_thought_time_ms = 43000;
    state.current_thought_tokens = 1400;
    set_current_response(
        &mut state,
        "<think>\nAnalyzing the project\n</think>\nHere is the rest of the stream",
    );

    let lines = crate::ui::render_live_tail(&state, 80, 24);
    let rendered = lines
        .iter()
        .map(ratatui::text::Line::to_string)
        .collect::<Vec<_>>();
    let thought_header = rendered
        .iter()
        .find(|l| l.contains("Thought"))
        .expect("Thought header must be rendered");

    assert!(
        thought_header.contains("Thought for 43s, 1.4k tokens"),
        "thought header must show completed thought stats: {thought_header}"
    );
    assert!(
        !thought_header.contains("555s"),
        "thought header must not show total generation duration: {thought_header}"
    );
}

#[test]
fn default_turn_separator_is_lighter_color() {
    let default_palette = crate::ui::theme::get_palette("default");
    assert_eq!(
        default_palette.turn_separator,
        ratatui::style::Color::Rgb(90, 112, 126)
    );
}

#[test]
fn generated_recap_shows_next_action_and_stays_bounded_at_narrow_widths() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.history.push(ChatMessage::new("assistant", r#"{"summary":"The fix is implemented and tested.","next_action":"Install it locally."}"#).as_conversation_recap());
    for width in [8, 16, 32, 80] {
        let rendered = crate::ui::render_committed_history_block(&state, 0, width);
        assert!(
            rendered.iter().all(|line| line.width() <= width as usize),
            "{rendered:?}"
        );
        let text = rendered.iter().map(Line::to_string).collect::<String>();
        if width >= 32 {
            assert!(text.contains("Next:"), "{text}");
        }
        assert!(!text.contains("summary"));
        assert!(
            rendered
                .iter()
                .flat_map(|line| &line.spans)
                .any(|span| span.content.contains("N")
                    && span.style.add_modifier.contains(Modifier::BOLD))
                || width < 10
        );
    }
}

#[test]
fn prompt_improver_notice_shows_the_original_and_the_rewrite() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.history.push(ChatMessage::new(
        "system",
        "Prompt improved by test-model · /pi off to disable\n\nBefore:\nfix teh parser\n\nAfter:\nFix the parser bug.",
    ));
    state
        .history
        .push(ChatMessage::new("user", "Fix the parser bug."));
    let rendered = render_state_to_text(&mut state, 100, 30);
    for expected in [
        "Prompt improved by test-model",
        "Before:",
        "fix teh parser",
        "After:",
    ] {
        assert!(
            rendered.contains(expected),
            "missing {expected:?}: {rendered}"
        );
    }
    assert_eq!(
        rendered.matches("› Fix the parser bug.").count(),
        1,
        "{rendered}"
    );
}

// A long notice wrapped at the left edge, so its second row started under the
// marker instead of under its own text.
#[test]
fn a_wrapped_notice_keeps_its_later_rows_under_its_text() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.history.push(ChatMessage::new(
        "system",
        "Error from LLM Provider: the provider closed the stream before it sent any event at all",
    ));
    let rows = crate::ui::render_committed_history_block(&state, 0, 40)
        .into_iter()
        .map(|line| line.to_string())
        .filter(|row| !row.is_empty())
        .collect::<Vec<_>>();
    assert!(rows.len() > 1, "{rows:#?}");
    assert!(rows[0].starts_with("! the provider closed"), "{rows:#?}");
    for row in &rows {
        assert!(
            unicode_width::UnicodeWidthStr::width(row.as_str()) <= 40,
            "{rows:#?}"
        );
    }
    for row in &rows[1..] {
        assert!(
            row.starts_with("  ") && !row.starts_with("   "),
            "{rows:#?}"
        );
    }
}

// #2584: a provider refusal reads as the provider's own message with its
// status, not as the harness prefix and stream diagnostics. The session here
// was saved before the engine cleaned the message.
#[test]
fn a_provider_refusal_shows_the_providers_message_not_diagnostics() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.history.push(ChatMessage::new(
        "system",
        r#"Error from LLM Provider: stream_failure:provider_error status=507 bytes_received=0 events_received=0 partial_event_bytes=0 detail={"error":{"message":"Model does not fit under the memory ceiling.","type":"server_error"}}"#,
    ));
    state.history.push(ChatMessage::new(
        "system",
        "[harness: turn stopped — provider_error]",
    ));
    let rows = crate::ui::render_committed_history_block(&state, 0, 120)
        .into_iter()
        .map(|line| line.to_string())
        .filter(|row| !row.trim().is_empty())
        .collect::<Vec<_>>();
    assert_eq!(
        rows,
        vec!["! 507: Model does not fit under the memory ceiling.".to_owned()]
    );
}

#[test]
fn choice_shortcodes_become_glyphs_and_other_text_is_left_alone() {
    let replace = crate::ui::tool_transcript::replace_emoji_shortcodes;
    assert_eq!(
        replace(":white_check_mark: Yes, log exactly these blocks"),
        "✓ Yes, log exactly these blocks"
    );
    assert_eq!(replace(":x: No"), "✗ No");
    assert_eq!(
        replace("08:00-08:30 :rocket: ship"),
        "08:00-08:30 :rocket: ship"
    );
}
