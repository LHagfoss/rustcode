//! Mouse selection anchored to a pinned transcript viewport.

mod capture;
mod input;
mod projection;
#[cfg(test)]
mod tests;
mod text;

use crossterm::event::KeyCode;
use ratatui::{buffer::Buffer, layout::Rect};
use std::{collections::BTreeMap, sync::Arc, time::Instant};
use unicode_width::UnicodeWidthStr;

use super::RenderSnapshot;
use projection::SelectedHistoryProjection;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
struct CellPosition {
    row: i64,
    column: usize,
}

/// One painted visual row of the transcript.
///
/// `text_end` is derived once when the row is read, so copy and highlight never
/// rescan the row's terminal-width padding.
#[derive(Clone, Eq, PartialEq)]
struct PaintedRow {
    cells: Vec<String>,
    soft_wrap_before: bool,
    text_end: usize,
}

impl PaintedRow {
    fn new(cells: Vec<String>, soft_wrap_before: bool) -> Self {
        let text_end = cells
            .iter()
            .rposition(|cell| !cell.trim().is_empty())
            .map_or(0, |column| column + 1);
        Self {
            cells,
            soft_wrap_before,
            text_end,
        }
    }
}

/// Reads one visual row out of a rendered frame.
///
/// Empty cells are the trailing half of a wide grapheme, so a cell covered by
/// an earlier wide symbol yields no character of its own.
fn buffer_row_cells(area: Rect, buffer: &Buffer, y: u16) -> Vec<String> {
    let mut continuation = 0;
    (area.x..area.right())
        .map(|x| {
            let symbol = buffer
                .cell((x, y))
                .map(|cell| cell.symbol().to_owned())
                .unwrap_or_default();
            if continuation > 0 {
                continuation -= 1;
                String::new()
            } else {
                continuation = symbol.width().saturating_sub(1);
                symbol
            }
        })
        .collect()
}

/// Hashes the visible buffer without allocating per-cell Strings.
///
/// `buffer_row_cells` allocates one String per cell; hashing borrows each
/// symbol so an unchanged frame can skip the scan entirely (#1582).
fn buffer_content_hash(area: Rect, buffer: &Buffer) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    area.hash(&mut hasher);
    for y in area.y..area.bottom() {
        for x in area.x..area.right() {
            buffer
                .cell((x, y))
                .map(|cell| cell.symbol())
                .unwrap_or_default()
                .hash(&mut hasher);
        }
    }
    hasher.finish()
}

#[derive(Clone, Copy, Default, Eq, PartialEq)]
enum SelectionUnit {
    #[default]
    Character,
    Word,
    Line,
}

#[derive(Default)]
pub(crate) struct TranscriptSelection {
    area: Rect,
    rows: Vec<PaintedRow>,
    rows_scanned: bool,
    soft_wrap_before: Vec<bool>,
    anchor: Option<CellPosition>,
    focus: Option<CellPosition>,
    semantic_range: Option<(CellPosition, CellPosition)>,
    origin_range: Option<(CellPosition, CellPosition)>,
    unit: SelectionUnit,
    last_click: Option<(Instant, u16, u16, u8)>,
    keyboard_mode: bool,
    keyboard_anchor: Option<CellPosition>,
    keyboard_focus: Option<CellPosition>,
    pending_keyboard_move: Option<(KeyCode, i64, usize)>,
    dragging: bool,
    snapshot: Option<Arc<RenderSnapshot>>,
    selected_projection: Option<SelectedHistoryProjection>,
    pinned_width: u16,
    pinned_height: u16,
    pinned_scroll: usize,
    captured: BTreeMap<i64, PaintedRow>,
    viewport_scroll: usize,
    viewport_top_key: i64,
    pending_scroll: isize,
    pointer: Option<(u16, u16)>,
    origin_row: u16,
    moved_vertically: bool,
    last_edge_attempt: Option<(isize, usize)>,
    unpinned_hash: Option<(Rect, Vec<bool>, usize, u64)>,
}

impl TranscriptSelection {
    pub(crate) fn clear(&mut self) {
        self.anchor = None;
        self.focus = None;
        self.semantic_range = None;
        self.origin_range = None;
        self.unit = SelectionUnit::Character;
        self.keyboard_mode = false;
        self.keyboard_anchor = None;
        self.keyboard_focus = None;
        self.pending_keyboard_move = None;
        self.dragging = false;
        self.snapshot = None;
        self.selected_projection = None;
        self.captured.clear();
        self.pointer = None;
        self.moved_vertically = false;
        self.last_edge_attempt = None;
        self.pending_scroll = 0;
    }

    pub(crate) fn has_selection(&self) -> bool {
        self.range().is_some()
            || (self.keyboard_mode && self.keyboard_anchor != self.keyboard_focus)
    }

    pub(crate) fn is_dragging(&self) -> bool {
        self.dragging
    }

    pub(crate) fn is_active(&self) -> bool {
        self.snapshot.is_some()
    }

    pub(super) fn ensure_selected_projection(
        &mut self,
        history_len: usize,
        display_start: usize,
        width: u16,
        height: u16,
    ) {
        let stale = self
            .selected_projection
            .as_ref()
            .is_some_and(|projection| projection.width != width || projection.height != height);
        if stale {
            self.selected_projection = None;
        }
        if self.snapshot.is_some() && self.selected_projection.is_none() {
            self.selected_projection = Some(SelectedHistoryProjection::new(
                history_len,
                display_start,
                width,
                height,
            ));
        }
    }

    pub(super) fn selected_projection(&self) -> Option<&SelectedHistoryProjection> {
        self.selected_projection.as_ref()
    }

    pub(super) fn selected_projection_mut(&mut self) -> Option<&mut SelectedHistoryProjection> {
        self.selected_projection.as_mut()
    }

    pub(crate) fn is_keyboard_mode(&self) -> bool {
        self.keyboard_mode
    }

    #[cfg(test)]
    pub(crate) fn area(&self) -> Rect {
        self.area
    }

    fn row_key(&self, local_row: usize) -> i64 {
        self.viewport_top_key + local_row as i64
    }

    fn position(&self, column: u16, row: u16) -> Option<CellPosition> {
        if self.area.is_empty() {
            return None;
        }
        let local_row = usize::from(row.clamp(self.area.y, self.area.bottom() - 1) - self.area.y);
        let local_row = if self.snapshot.is_some() {
            local_row.min(self.soft_wrap_before.len().checked_sub(1)?)
        } else {
            local_row
        };
        Some(CellPosition {
            row: if self.snapshot.is_some() {
                self.row_key(local_row)
            } else {
                local_row as i64
            },
            column: {
                let local =
                    usize::from(column.clamp(self.area.x, self.area.right() - 1) - self.area.x);
                if self.snapshot.is_some() {
                    local.min(self.pinned_width.saturating_sub(1) as usize)
                } else {
                    local
                }
            },
        })
    }

    fn inside(&self, column: u16, row: u16) -> bool {
        column >= self.area.x
            && column < self.area.right()
            && row >= self.area.y
            && row < self.area.bottom()
    }

    fn range(&self) -> Option<(CellPosition, CellPosition)> {
        if let Some(range) = self.semantic_range {
            return Some(range);
        }
        let (Some(anchor), Some(focus)) = (self.anchor, self.focus) else {
            return None;
        };
        (anchor != focus).then_some((anchor.min(focus), anchor.max(focus)))
    }

    fn soft_wrap_before(&self, row: i64) -> bool {
        self.painted_row(row)
            .is_some_and(|painted| painted.soft_wrap_before)
    }

    fn painted_row(&self, row: i64) -> Option<&PaintedRow> {
        if self.snapshot.is_some() {
            self.captured.get(&row)
        } else {
            self.rows.get(row as usize)
        }
    }

    fn row_cells(&self, row: i64) -> Option<&[String]> {
        Some(&self.painted_row(row)?.cells)
    }

    fn first_row(&self) -> i64 {
        if self.snapshot.is_some() {
            *self.captured.keys().next().unwrap_or(&0)
        } else {
            0
        }
    }

    fn last_row(&self) -> i64 {
        if self.snapshot.is_some() {
            *self.captured.keys().next_back().unwrap_or(&0)
        } else {
            self.rows.len().saturating_sub(1) as i64
        }
    }

    /// Column just past the last cell that carries text, i.e. where the
    /// terminal-width padding of the row starts.
    fn text_end(&self, row: i64) -> usize {
        self.painted_row(row).map_or(0, |painted| painted.text_end)
    }

    pub(crate) fn pinned_snapshot(&self) -> Option<Arc<RenderSnapshot>> {
        self.snapshot.as_ref().map(Arc::clone)
    }

    pub(crate) fn pinned_width(&self) -> Option<u16> {
        self.snapshot.as_ref().map(|_| self.pinned_width)
    }
}
