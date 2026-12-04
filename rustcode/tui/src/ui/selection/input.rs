//! Mouse drag/click selection, keyboard caret movement, and edge/wheel scroll queuing.

use crossterm::event::{KeyCode, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use std::{sync::Arc, time::Instant};

use crate::ui::RenderSnapshot;

use super::{CellPosition, SelectionUnit, TranscriptSelection};

impl TranscriptSelection {
    pub(crate) fn begin_keyboard_with_snapshot(
        &mut self,
        snapshot: RenderSnapshot,
        scroll_rows: usize,
    ) {
        let old_start = self.range().map(|range| range.0);
        if self.snapshot.is_none() {
            self.snapshot = Some(Arc::new(snapshot));
            self.pinned_width = self.area.width;
            self.pinned_height = self.area.height;
            self.pinned_scroll = scroll_rows;
            self.viewport_scroll = scroll_rows;
            self.viewport_top_key = 0;
            self.capture_painted_rows();
        }
        self.keyboard_mode = true;
        let cursor = old_start.unwrap_or(CellPosition {
            row: self.viewport_top_key,
            column: 0,
        });
        self.keyboard_anchor = Some(cursor);
        self.keyboard_focus = Some(cursor);
        self.pending_keyboard_move = None;
        self.anchor = Some(cursor);
        self.focus = Some(cursor);
        self.semantic_range = None;
        self.origin_range = None;
    }

    fn queue_keyboard_move(&mut self, key: KeyCode, direction: isize, visible_first: i64) {
        if let Some((pending_key, pending_top, count)) = &mut self.pending_keyboard_move
            && *pending_key == key
            && *pending_top == visible_first
        {
            *count = count.saturating_add(1);
            return;
        }
        self.cancel_pending_scroll();
        self.pending_keyboard_move = Some((key, visible_first, 1));
        self.queue_scroll(direction, 1);
    }

    pub(crate) fn move_keyboard(&mut self, key: KeyCode) {
        if !self.keyboard_mode {
            return;
        }
        let Some(mut cursor) = self.keyboard_focus else {
            return;
        };
        let visible_first = self.viewport_top_key;
        let visible_last = visible_first + self.soft_wrap_before.len().saturating_sub(1) as i64;
        match key {
            KeyCode::Right => {
                let cells = self.row_cells(cursor.row);
                if let Some(cells) = cells {
                    let end = self.text_end(cursor.row);
                    if cursor.column < end {
                        cursor.column += 1;
                        while cursor.column < end && cells[cursor.column].is_empty() {
                            cursor.column += 1;
                        }
                    } else if cursor.row >= visible_last {
                        self.queue_keyboard_move(key, 1, visible_first);
                        return;
                    } else if cursor.row < self.last_row() {
                        cursor.row += 1;
                        cursor.column = 0;
                    }
                }
            }
            KeyCode::Left => {
                if cursor.column > 0 {
                    cursor.column -= 1;
                    if let Some(cells) = self.row_cells(cursor.row) {
                        while cursor.column > 0 && cells[cursor.column].is_empty() {
                            cursor.column -= 1;
                        }
                    }
                } else if cursor.row <= visible_first {
                    self.queue_keyboard_move(key, -1, visible_first);
                    return;
                } else if cursor.row > self.first_row() {
                    cursor.row -= 1;
                    cursor.column = self.text_end(cursor.row);
                }
            }
            KeyCode::Up if cursor.row <= visible_first => {
                self.queue_keyboard_move(key, -1, visible_first);
                return;
            }
            KeyCode::Up if cursor.row > self.first_row() => {
                cursor.row -= 1;
                cursor.column = cursor.column.min(self.text_end(cursor.row));
            }
            KeyCode::Down if cursor.row >= visible_last => {
                self.queue_keyboard_move(key, 1, visible_first);
                return;
            }
            KeyCode::Down if cursor.row < self.last_row() => {
                cursor.row += 1;
                cursor.column = cursor.column.min(self.text_end(cursor.row));
            }
            _ => return,
        }
        self.keyboard_focus = Some(cursor);
        let Some(anchor) = self.keyboard_anchor else {
            return;
        };
        let (start, end) = (anchor.min(cursor), anchor.max(cursor));
        if start == end {
            self.semantic_range = None;
            return;
        }
        let last = if end.column > 0 {
            CellPosition {
                row: end.row,
                column: end.column - 1,
            }
        } else if end.row > self.first_row() {
            let row = end.row - 1;
            CellPosition {
                row,
                column: self.text_end(row).saturating_sub(1),
            }
        } else {
            end
        };
        self.semantic_range = Some((start, last.max(start)));
    }

    fn extend_semantic(&mut self, position: CellPosition) {
        let Some(origin) = self.origin_range else {
            return;
        };
        let Some(target) = self.unit_range(position, self.unit) else {
            return;
        };
        self.semantic_range = Some(if target.1 < origin.0 {
            (target.0, origin.1)
        } else if target.0 > origin.1 {
            (origin.0, target.1)
        } else {
            origin
        });
    }

    /// Pinning history is cheap; only visible rows are copied into the selection cache.
    pub(crate) fn begin_with_snapshot(
        &mut self,
        event: MouseEvent,
        snapshot: RenderSnapshot,
        scroll_rows: usize,
    ) {
        self.mouse(event);
        if self.dragging {
            let local_row = usize::from(event.row.saturating_sub(self.area.y));
            if local_row >= self.soft_wrap_before.len() {
                self.clear();
                return;
            }
            self.snapshot = Some(Arc::new(snapshot));
            self.pinned_width = self.area.width;
            self.pinned_height = self.area.height;
            self.pinned_scroll = scroll_rows;
            self.viewport_scroll = scroll_rows;
            self.viewport_top_key = 0;
            self.origin_row = event.row;
            self.anchor = self.position(event.column, event.row);
            self.focus = self.anchor;
            self.capture_painted_rows();
        }
    }

    pub(super) fn extend_from_pointer(&mut self) {
        if let Some((column, row)) = self.pointer {
            self.focus = self.position(column, row);
            if self.unit != SelectionUnit::Character || self.origin_range.is_some() {
                if let Some(position) = self.focus {
                    self.extend_semantic(position);
                }
            }
        }
    }

    pub(crate) fn pause_edge_scroll(&mut self) {
        self.pointer = None;
        self.last_edge_attempt = None;
    }

    pub(crate) fn queue_scroll(&mut self, direction: isize, count: usize) {
        self.pause_edge_scroll();
        self.pending_scroll = self
            .pending_scroll
            .saturating_add(direction.saturating_mul(count as isize))
            .clamp(-10_000, 10_000);
    }

    pub(crate) fn take_scroll_step(&mut self, scroll_rows: usize) -> Option<isize> {
        if self.pending_scroll != 0 {
            // Wheel events already carry the same row delta as unselected
            // scrolling. Consume their coalesced delta in the next frame;
            // throttling it to one row makes a flick take dozens of frames.
            return Some(std::mem::take(&mut self.pending_scroll));
        }
        let direction = self.edge_scroll_direction(scroll_rows)?;
        self.mark_edge_attempt(direction, scroll_rows);
        Some(direction)
    }

    pub(crate) fn cancel_pending_scroll(&mut self) {
        self.pending_scroll = 0;
        self.pending_keyboard_move = None;
    }

    pub(crate) fn edge_scroll_direction(&self, scroll_rows: usize) -> Option<isize> {
        if !self.dragging || !self.moved_vertically || self.snapshot.is_none() {
            return None;
        }
        let (_, row) = self.pointer?;
        let direction = if row <= self.area.y {
            -1
        } else if row >= self.area.bottom().saturating_sub(1) {
            1
        } else {
            return None;
        };
        (self.last_edge_attempt != Some((direction, scroll_rows))).then_some(direction)
    }

    pub(crate) fn mark_edge_attempt(&mut self, direction: isize, scroll_rows: usize) {
        self.last_edge_attempt = Some((direction, scroll_rows));
    }

    /// Returns text to copy only for the explicit right-click copy action.
    /// Left-button release keeps the highlight visible without touching the
    /// clipboard; copy requires Ctrl+C or right-click on the selection.
    /// (Cmd+C is the terminal's native selection on macOS and never reaches
    /// the app; see #1566.)
    pub(crate) fn mouse(&mut self, event: MouseEvent) -> Option<String> {
        match event.kind {
            MouseEventKind::Down(MouseButton::Left) => {
                let shift_extend =
                    event.modifiers.contains(KeyModifiers::SHIFT) && self.has_selection();
                let old_range = self.range();
                let old_unit = self.unit;
                let now = Instant::now();
                let count = match self.last_click {
                    Some((when, x, y, count))
                        if x == event.column
                            && y == event.row
                            && now.duration_since(when).as_millis() <= 400 =>
                    {
                        count % 3 + 1
                    }
                    _ => 1,
                };
                if !shift_extend {
                    self.last_click = Some((now, event.column, event.row, count));
                }
                if !shift_extend {
                    self.clear();
                }
                if self.inside(event.column, event.row) {
                    let position = self.position(event.column, event.row);
                    if shift_extend {
                        self.origin_range = old_range;
                        self.unit = old_unit;
                        if let Some(position) = position {
                            self.extend_semantic(position);
                        }
                        // The released selection pruned the rows between it
                        // and this viewport; rebuild them from the pinned
                        // snapshot so the extended range stays copyable.
                        self.regenerate_gap_from_snapshot();
                    } else {
                        self.anchor = position;
                        self.focus = position;
                        self.unit = match count {
                            2 => SelectionUnit::Word,
                            3 => SelectionUnit::Line,
                            _ => SelectionUnit::Character,
                        };
                        if self.unit != SelectionUnit::Character {
                            self.origin_range =
                                position.and_then(|position| self.unit_range(position, self.unit));
                            self.semantic_range = self.origin_range;
                        }
                    }
                    self.dragging = true;
                    self.origin_row = event.row;
                }
            }
            MouseEventKind::Drag(MouseButton::Left) if self.dragging => {
                self.pointer = Some((event.column, event.row));
                self.moved_vertically |= event.row != self.origin_row;
                self.last_edge_attempt = None;
                self.extend_from_pointer();
                // A coalesced wheel burst can skip entire viewports. Recover
                // missing rows only when the gesture extends across that gap,
                // so scrolling itself stays as cheap as unselected scrolling.
                self.regenerate_gap_from_snapshot();
            }
            MouseEventKind::Up(MouseButton::Left) if self.dragging => {
                if self.snapshot.is_some() {
                    self.pointer = Some((event.column, event.row));
                    self.extend_from_pointer();
                    // A shift-drag can jump viewports in one gesture; fill any
                    // rows it crossed so release leaves a copyable range.
                    self.regenerate_gap_from_snapshot();
                } else {
                    self.focus = self.position(event.column, event.row);
                    if let Some(position) = self.focus {
                        if self.origin_range.is_some() {
                            self.extend_semantic(position);
                        }
                    }
                }
                self.dragging = false;
                self.pointer = None;
                if !self.has_selection() {
                    self.clear();
                }
                // Keep the highlight but do not copy: copying requires an
                // explicit Ctrl+C or right-click. See #1492 and #1566.
                return None;
            }
            MouseEventKind::Down(MouseButton::Right) if self.inside(event.column, event.row) => {
                return self.selected_text();
            }
            _ => {}
        }
        None
    }
}
