use std::time::Duration;

use super::*;

#[test]
#[ignore = "manual tool-session frame benchmark"]
fn bench_tool_session_frames() {
    use rustcode::controller::ToolCallRef;
    let mut state = RenderState::new();
    state
        .history
        .push(ChatMessage::new("user", "fix the build"));
    for round in 0..400 {
        let id = format!("call-{round}");
        let prose = if round % 3 == 0 {
            format!(
                "Step {round}: I will read the file and check `main`.\n\n```rust\nfn main() {{ println!(\"{round}\"); }}\n```"
            )
        } else {
            String::new()
        };
        state
            .history
            .push(
                ChatMessage::new("assistant", prose).with_tool_calls(vec![ToolCallRef {
                    id: id.clone(),
                    name: "view_file".to_owned(),
                    arguments: format!("{{\"path\":\"src/file_{round}.rs\"}}"),
                }]),
            );
        let body = (0..40)
            .map(|l| format!("{l}: let value_{l} = {round};"))
            .collect::<Vec<_>>()
            .join("\n");
        state
            .history
            .push(ChatMessage::new("tool", format!("view_file: {body}")).answering(Some(id)));
    }
    state.history.push(ChatMessage::new("assistant", "Done."));
    let mut transcript = crate::ui::history_cell::TranscriptState::default();
    let start = std::time::Instant::now();
    let _ = rendered_transcript_size(&state, &mut transcript, 120, 50);
    eprintln!("first paint: {:?}", start.elapsed());
    let start = std::time::Instant::now();
    for _ in 0..20 {
        let _ = rendered_transcript_size(&state, &mut transcript, 120, 50);
    }
    eprintln!("20 tail frames: {:?}", start.elapsed());
    transcript.scroll_up(2000);
    let _ = rendered_transcript_size(&state, &mut transcript, 120, 50);
    let start = std::time::Instant::now();
    for _ in 0..20 {
        transcript.scroll_down(3);
        let _ = rendered_transcript_size(&state, &mut transcript, 120, 50);
    }
    eprintln!("20 scrolled wheel frames: {:?}", start.elapsed());
    let snapshot = crate::ui::render_snapshot::render_snapshot(&state);
    let start = std::time::Instant::now();
    let mut silent = 0;
    for index in 0..state.history.len() {
        silent += usize::from(crate::ui::tool_step_is_silent(&snapshot, index));
    }
    eprintln!(
        "tool_step_is_silent x{}: {:?} ({silent} silent)",
        state.history.len(),
        start.elapsed()
    );
    let start = std::time::Instant::now();
    for _ in 0..20 {
        let _ = crate::ui::render_snapshot::render_snapshot(&state);
    }
    eprintln!("20 snapshots: {:?}", start.elapsed());
    // P4: one expanded tool output, tail visible.
    let mut transcript = crate::ui::history_cell::TranscriptState::default();
    state.expanded_thoughts.insert(2);
    let _ = rendered_transcript_size(&state, &mut transcript, 120, 50);
    let start = std::time::Instant::now();
    for _ in 0..20 {
        let _ = rendered_transcript_size(&state, &mut transcript, 120, 50);
    }
    eprintln!("20 tail frames with one expansion: {:?}", start.elapsed());
    state.expanded_thoughts.clear();
    // P5: a code block streaming in, one line per frame.
    let mut transcript = crate::ui::history_cell::TranscriptState::default();
    state.status = rustcode::controller::AppStatus::Streaming;
    let mut live = String::from("Here is the file:\n\n```rust\n");
    let start = std::time::Instant::now();
    for line in 0..600 {
        live.push_str(&format!(
            "    let value_{line} = compute({line}, \"text\");\n"
        ));
        state.current_response = std::sync::Arc::new(live.clone());
        let _ = rendered_transcript_size(&state, &mut transcript, 120, 50);
    }
    eprintln!(
        "600 streaming frames of a growing code block: {:?}",
        start.elapsed()
    );
    let start = std::time::Instant::now();
    for _ in 0..20 {
        let _ = rendered_transcript_size(&state, &mut transcript, 120, 50);
    }
    eprintln!("20 unchanged streaming frames: {:?}", start.elapsed());
}

#[test]
#[ignore = "manual transcript scroll benchmark"]
fn bench_long_selection_scroll() {
    let mut state = RenderState::new();
    let text = (0..50_000)
        .map(|row| format!("history row {row:05} with a few words"))
        .collect::<Vec<_>>()
        .join("\n");
    state.history.push(ChatMessage::new("assistant", text));
    let mut transcript = crate::ui::history_cell::TranscriptState::default();
    let start = std::time::Instant::now();
    let painted = rendered_transcript_size(&state, &mut transcript, 100, 40);
    eprintln!("first paint: {:?}", start.elapsed());

    // Baseline: the same scroll with no selection pinned, so the pinned
    // numbers below can be read as the selection's share of a frame.
    transcript.scroll_up(10);
    let start = std::time::Instant::now();
    for _ in 0..10 {
        transcript.scroll_down(1);
        let _ = rendered_transcript_size(&state, &mut transcript, 100, 40);
    }
    eprintln!("10 unselected wheel frames: {:?}", start.elapsed());
    transcript.scroll_up(10);
    let _ = rendered_transcript_size(&state, &mut transcript, 100, 40);

    let area = transcript.selection.area;
    transcript.selection.begin_with_snapshot(
        mouse(
            MouseEventKind::Down(MouseButton::Left),
            area.x + 2,
            area.bottom() - 1,
        ),
        crate::ui::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 2,
        area.y,
    ));
    let start = std::time::Instant::now();
    for _ in 0..10 {
        assert!(transcript.step_selection_scroll());
        let _ = rendered_transcript_size(&state, &mut transcript, 100, 40);
    }
    eprintln!("10 edge frames: {:?}", start.elapsed());
    transcript.selection.queue_scroll(1, 10);
    let start = std::time::Instant::now();
    for _ in 0..10 {
        assert!(transcript.step_selection_scroll());
        let _ = rendered_transcript_size(&state, &mut transcript, 100, 40);
    }
    eprintln!("10 wheel frames: {:?}", start.elapsed());

    transcript.selection.clear();
    transcript.scroll_up(10);
    let _ = rendered_transcript_size(&state, &mut transcript, 100, 40);
    transcript.selection.begin_with_snapshot(
        mouse(MouseEventKind::Down(MouseButton::Left), area.x + 2, area.y),
        crate::ui::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 2,
        area.bottom() - 1,
    ));
    let start = std::time::Instant::now();
    for _ in 0..10 {
        assert!(transcript.step_selection_scroll());
        let _ = rendered_transcript_size(&state, &mut transcript, 100, 40);
    }
    eprintln!("10 downward edge frames: {:?}", start.elapsed());

    bench_selection_frame_cost(painted, area);
    bench_wheel_step_cost(&state);
}

#[test]
#[ignore = "manual persistent-terminal selection frame benchmark"]
fn bench_selection_frame_matrix() {
    selection_frame_matrix(true);
}

#[test]
#[ignore = "manual legacy unpaired-tool selection frame benchmark"]
fn bench_selection_frame_matrix_legacy() {
    selection_frame_matrix(false);
}

fn selection_frame_matrix(paired: bool) {
    use crate::inline_terminal::InlineTerminal;
    use ratatui::backend::TestBackend;

    let _theme_guard = crate::ui::tests::lock_theme_test();
    for entries in [5_000, 50_000] {
        for width in [132, 240] {
            let mut state = RenderState::new();
            state.verbosity = rustcode::controller::Verbosity::High;
            for index in 0..entries {
                let message = if index % 20 == 19 {
                    ChatMessage::new(
                        "tool",
                        format!(
                            "run_command: exit code: 0\nfixture output {index}\n日本語 👩‍💻 e\u{301}"
                        ),
                    )
                    .answering(paired.then(|| format!("fixture-{}", index - 1)))
                    .with_tool_result(rustcode::controller::ToolResultRecord {
                        workspace_generation: None,
                        workspace_epoch: None,
                        evidence_hash: None,
                        tool_name: "run_command".into(),
                        command: Some("printf fixture".into()),
                        success: true,
                        exit_code: Some(0),
                        ..Default::default()
                    })
                } else if paired && index % 20 == 18 {
                    ChatMessage::new("assistant", "").with_tool_calls(vec![
                        rustcode::controller::ToolCallRef {
                            id: format!("fixture-{index}"),
                            name: "run_command".into(),
                            arguments: r#"{"command":"printf fixture"}"#.into(),
                        },
                    ])
                } else {
                    ChatMessage::new(
                        if index % 2 == 0 { "user" } else { "assistant" },
                        format!(
                            "history {index:05}: Unicode 日本語 👩‍💻 e\u{301}; **read** this line"
                        ),
                    )
                };
                state.history.push(message);
            }
            let mut transcript = crate::ui::history_cell::TranscriptState::default();
            let mut terminal = InlineTerminal::new(TestBackend::new(width, 48)).unwrap();
            let paint = |state: &RenderState,
                         transcript: &mut crate::ui::history_cell::TranscriptState,
                         terminal: &mut InlineTerminal<TestBackend>| {
                let snapshot = crate::ui::render_snapshot::render_snapshot(state);
                terminal
                    .draw(|frame| {
                        crate::ui::render_with_transcript_snapshot(frame, &snapshot, transcript);
                    })
                    .unwrap();
            };
            paint(&state, &mut transcript, &mut terminal);
            transcript.scroll_up(2_000);
            paint(&state, &mut transcript, &mut terminal);
            let area = transcript.selection.area;
            transcript.selection.begin_with_snapshot(
                mouse(
                    MouseEventKind::Down(MouseButton::Left),
                    area.x + 2,
                    area.bottom() - 1,
                ),
                crate::ui::render_snapshot::render_snapshot(&state),
                transcript.scroll_rows(),
            );
            let mut frames = Vec::with_capacity(201);
            let mut allocations = Vec::with_capacity(201);
            let mut bytes = Vec::with_capacity(201);
            for frame in 0..201 {
                // Canonical streaming advances while the selected revision stays pinned.
                crate::ui::render_snapshot::set_current_response(
                    &mut state,
                    format!("streaming revision {frame}: 日本語"),
                );
                let before = ALLOCATIONS.load(Ordering::Relaxed);
                let before_bytes = ALLOCATED_BYTES.load(Ordering::Relaxed);
                let started = Instant::now();
                transcript.selection.queue_scroll(-1, 3);
                assert!(transcript.step_selection_scroll());
                transcript.selection.mouse(mouse(
                    MouseEventKind::Drag(MouseButton::Left),
                    area.x + 2,
                    area.y,
                ));
                paint(&state, &mut transcript, &mut terminal);
                frames.push(started.elapsed());
                allocations.push(ALLOCATIONS.load(Ordering::Relaxed) - before);
                bytes.push(ALLOCATED_BYTES.load(Ordering::Relaxed) - before_bytes);
            }
            assert!(transcript.selection.selected_text().is_some());
            let cold = frames.remove(0);
            allocations.remove(0);
            bytes.remove(0);
            frames.sort_unstable();
            allocations.sort_unstable();
            bytes.sort_unstable();
            let p = |percent: usize| (frames.len() * percent).div_ceil(100) - 1;
            eprintln!(
                "persistent selection: paired={paired} entries={entries} size={width}x48 cold={cold:?} warm_frames=200 p50/p95/p99={:?}/{:?}/{:?} allocations={}/{}/{} requested_bytes={}/{}/{} budget_p95_16.7ms={}",
                frames[p(50)],
                frames[p(95)],
                frames[p(99)],
                allocations[p(50)],
                allocations[p(95)],
                allocations[p(99)],
                bytes[p(50)],
                bytes[p(95)],
                bytes[p(99)],
                frames[p(95)] <= Duration::from_micros(16_700)
            );
        }
    }
}

#[test]
#[ignore = "manual end-to-end deep selection scroll benchmark"]
fn bench_deep_selection_scroll_many_history_entries() {
    let _theme_guard = crate::ui::tests::lock_theme_test();
    let mut state = RenderState::new();
    for index in 0..50_000 {
        state.history.push(ChatMessage::new(
            if index % 2 == 0 { "user" } else { "assistant" },
            format!("history entry {index:04}: read this line and keep scrolling"),
        ));
    }

    let mut transcript = crate::ui::history_cell::TranscriptState::default();
    let area = {
        let _ = rendered_transcript_size(&state, &mut transcript, 132, 48);
        transcript.selection.area
    };
    transcript.scroll_up(5_000);
    let _ = rendered_transcript_size(&state, &mut transcript, 132, 48);
    transcript.selection.begin_with_snapshot(
        mouse(
            MouseEventKind::Down(MouseButton::Left),
            area.x + 2,
            area.bottom() - 1,
        ),
        crate::ui::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 2,
        area.y,
    ));

    // Include actual wheel deltas and pointer extension in every sample,
    // so gap recovery cost is represented in the interaction benchmark.
    let mut frames = Vec::with_capacity(101);
    let mut allocation_counts = Vec::with_capacity(101);
    let mut allocated_bytes = Vec::with_capacity(101);
    for _ in 0..101 {
        let before_allocations = ALLOCATIONS.load(Ordering::Relaxed);
        let before_bytes = ALLOCATED_BYTES.load(Ordering::Relaxed);
        let started = Instant::now();
        transcript.selection.queue_scroll(-1, 30);
        assert!(transcript.step_selection_scroll());
        let _ = rendered_transcript_size(&state, &mut transcript, 132, 48);
        transcript.selection.mouse(mouse(
            MouseEventKind::Drag(MouseButton::Left),
            area.x + 2,
            area.y,
        ));
        frames.push(started.elapsed());
        allocation_counts.push(ALLOCATIONS.load(Ordering::Relaxed) - before_allocations);
        allocated_bytes.push(ALLOCATED_BYTES.load(Ordering::Relaxed) - before_bytes);
    }

    let first_frame = frames[0];
    let mut warm_frames = frames[1..].to_vec();
    let mut warm_allocations = allocation_counts[1..].to_vec();
    let mut warm_bytes = allocated_bytes[1..].to_vec();
    warm_frames.sort_unstable();
    warm_allocations.sort_unstable();
    warm_bytes.sort_unstable();
    let percentile_index = |len: usize, p: usize| len.saturating_mul(p).div_ceil(100) - 1;
    let percentile = |sorted: &[Duration], p: usize| sorted[percentile_index(sorted.len(), p)];
    eprintln!(
        "deep many-entry selection wheel+drag frames (50,000 history entries, 5,000-row initial offset, 132x48, TestBackend + buffer clone): cold={first_frame:?}; 100 warm frames p50/p95/p99={:?}/{:?}/{:?}; warm allocations/frame p50/p95/p99={}/{}/{}, requested bytes/frame p50/p95/p99={}/{}/{}",
        percentile(&warm_frames, 50),
        percentile(&warm_frames, 95),
        percentile(&warm_frames, 99),
        warm_allocations[percentile_index(warm_allocations.len(), 50)],
        warm_allocations[percentile_index(warm_allocations.len(), 95)],
        warm_allocations[percentile_index(warm_allocations.len(), 99)],
        warm_bytes[percentile_index(warm_bytes.len(), 50)],
        warm_bytes[percentile_index(warm_bytes.len(), 95)],
        warm_bytes[percentile_index(warm_bytes.len(), 99)],
    );
}

/// Times the same number of scrolled *lines* at several wheel step sizes.
///
/// A bigger step is only cheaper per line if the frame cost is flat in the row
/// count, so this walks a fixed line budget at 1, 3 and 6 rows per tick and
/// prints the per-frame and per-line cost of each. With a selection pinned the
/// selected scrolling now applies the complete wheel delta per frame too.
fn bench_wheel_step_cost(state: &RenderState) {
    const LINES: usize = 60;
    for step in [1usize, 3, 6] {
        let ticks = LINES / step;
        let mut transcript = crate::ui::history_cell::TranscriptState::default();
        let _ = rendered_transcript_size(state, &mut transcript, 100, 40);
        transcript.scroll_up(LINES * 2);
        let _ = rendered_transcript_size(state, &mut transcript, 100, 40);
        let start = std::time::Instant::now();
        for _ in 0..ticks {
            transcript.scroll_down(step);
            let _ = rendered_transcript_size(state, &mut transcript, 100, 40);
        }
        let elapsed = start.elapsed();
        eprintln!(
            "{LINES} lines at {step} row(s)/tick: {elapsed:?} ({} ticks, {:?}/frame, {:?}/line)",
            ticks,
            elapsed / ticks as u32,
            elapsed / LINES as u32,
        );

        let mut pinned = crate::ui::history_cell::TranscriptState::default();
        let _ = rendered_transcript_size(state, &mut pinned, 100, 40);
        let area = pinned.selection.area;
        pinned.selection.begin_with_snapshot(
            mouse(
                MouseEventKind::Down(MouseButton::Left),
                area.x + 2,
                area.bottom() - 1,
            ),
            crate::ui::render_snapshot::render_snapshot(state),
            pinned.scroll_rows(),
        );
        pinned.selection.mouse(mouse(
            MouseEventKind::Drag(MouseButton::Left),
            area.x + 2,
            area.y,
        ));
        pinned.scroll_up(LINES);
        let _ = rendered_transcript_size(state, &mut pinned, 100, 40);
        let start = std::time::Instant::now();
        for _ in 0..ticks {
            pinned.selection.queue_scroll(1, step);
            for _ in 0..step {
                assert!(pinned.step_selection_scroll());
                let _ = rendered_transcript_size(state, &mut pinned, 100, 40);
            }
        }
        let elapsed = start.elapsed();
        eprintln!(
            "{LINES} lines at {step} row(s)/tick, selection pinned: {elapsed:?} ({} ticks, {:?}/line)",
            ticks,
            elapsed / LINES as u32,
        );
    }
}

/// Times the selection-only part of a frame: capturing the rows a scrolled
/// frame adds and painting the highlight.
fn bench_selection_frame_cost(painted: Buffer, area: Rect) {
    let mut selection = TranscriptSelection::default();
    let soft_wrap_before = vec![false; usize::from(area.height)];
    selection.refresh(area, &painted, &soft_wrap_before);
    selection.begin_with_snapshot(
        mouse(
            MouseEventKind::Down(MouseButton::Left),
            area.x + 2,
            area.bottom() - 1,
        ),
        crate::ui::render_snapshot::render_snapshot(&RenderState::new()),
        0,
    );
    selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 2,
        area.y,
    ));
    let mut highlighted = painted.clone();
    let start = std::time::Instant::now();
    for scroll in 0..200 {
        selection.refresh_view(area, &painted, &soft_wrap_before, scroll);
        selection.highlight(&mut highlighted);
    }
    eprintln!("200 pinned capture+highlight frames: {:?}", start.elapsed());

    let mut unpinned = TranscriptSelection::default();
    unpinned.refresh(area, &painted, &soft_wrap_before);
    let start = std::time::Instant::now();
    for _ in 0..200 {
        unpinned.refresh(area, &painted, &soft_wrap_before);
    }
    eprintln!("200 unpinned capture frames: {:?}", start.elapsed());
    eprintln!("captured rows: {}", selection.captured.len());
}
