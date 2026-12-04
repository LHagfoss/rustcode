//! Selected text extraction, semantic word/line unit boundaries, and buffer highlight.

use ratatui::{
    buffer::Buffer,
    style::{Modifier, Style},
};
use unicode_segmentation::UnicodeSegmentation;

use super::{CellPosition, SelectionUnit, TranscriptSelection};

impl TranscriptSelection {
    /// Columns a visual row contributes to the copied text.
    ///
    /// A visual row is padded to the terminal width, so the tail of a row that
    /// ends a logical line is gutter padding rather than content. Only that
    /// padding is dropped: leading whitespace stays, and a row the next visual
    /// row soft-wraps into keeps its trailing whitespace, because that is the
    /// space that rejoins the wrapped words. Copy and highlight share this so
    /// they never disagree about which whitespace is selected.
    fn copied_range(&self, row: i64, from: usize, through: usize) -> Option<(usize, usize)> {
        let painted = self.painted_row(row)?;
        let from = from.min(painted.cells.len());
        let through = through.min(painted.cells.len());
        let through = if self.soft_wrap_before(row + 1) {
            through
        } else {
            // A drag that starts inside the padding of a row selects nothing
            // from it, so the end never moves behind the start.
            through.min(painted.text_end).max(from)
        };
        Some((from, through))
    }

    pub(crate) fn selected_text(&self) -> Option<String> {
        if self.keyboard_mode {
            return self.keyboard_selected_text();
        }
        let (start, end) = self.range()?;
        let mut text = String::new();
        for row in start.row..=end.row {
            if row > start.row && !self.soft_wrap_before(row) {
                text.push('\n');
            }
            let from = if row == start.row { start.column } else { 0 };
            let cells = self.row_cells(row)?;
            let through = if row == end.row {
                end.column.saturating_add(1)
            } else {
                cells.len()
            };
            let (from, through) = self.copied_range(row, from, through)?;
            text.extend(cells.get(from..through)?.iter().map(String::as_str));
        }
        // A drag that overshoots into the blank rows below the transcript has
        // still selected prose, not the blank lines after it. Keyboard range
        // selection keeps a trailing newline: walking a caret across a row
        // boundary asks for that newline.
        while text.ends_with('\n') {
            text.pop();
        }
        (!text.trim().is_empty()).then_some(text)
    }

    fn keyboard_selected_text(&self) -> Option<String> {
        let (Some(anchor), Some(focus)) = (self.keyboard_anchor, self.keyboard_focus) else {
            return None;
        };
        if anchor == focus {
            return None;
        }
        let (start, end) = (anchor.min(focus), anchor.max(focus));
        let mut text = String::new();
        for row in start.row..=end.row {
            if row > start.row && !self.soft_wrap_before(row) {
                text.push('\n');
            }
            let from = if row == start.row { start.column } else { 0 };
            let cells = self.row_cells(row)?;
            let through = if row == end.row {
                end.column
            } else {
                cells.len()
            };
            let (from, through) = self.copied_range(row, from, through)?;
            text.extend(cells.get(from..through)?.iter().map(String::as_str));
        }
        (!text.is_empty()).then_some(text)
    }

    pub(super) fn unit_range(
        &self,
        position: CellPosition,
        unit: SelectionUnit,
    ) -> Option<(CellPosition, CellPosition)> {
        if unit == SelectionUnit::Character {
            return Some((position, position));
        }
        let mut first = position.row;
        while first > self.first_row()
            && self.soft_wrap_before(first)
            && self.row_cells(first - 1).is_some()
        {
            first -= 1;
        }
        let mut last = position.row;
        while self.soft_wrap_before(last + 1) && self.row_cells(last + 1).is_some() {
            last += 1;
        }
        if unit == SelectionUnit::Line {
            let end_column = self
                .row_cells(last)?
                .iter()
                .rposition(|cell| !cell.trim().is_empty())
                .unwrap_or(0);
            return Some((
                CellPosition {
                    row: first,
                    column: 0,
                },
                CellPosition {
                    row: last,
                    column: end_column,
                },
            ));
        }
        // Keep a byte-to-cell map while joining painted rows. Empty cells are
        // continuations of a wide grapheme, so they share the preceding cell.
        let mut text = String::new();
        let mut spans = Vec::new();
        for row in first..=last {
            let cells = self.row_cells(row)?;
            let limit = if row == last {
                self.text_end(row)
            } else {
                cells.len()
            };
            for (column, cell) in cells.iter().take(limit).enumerate() {
                if cell.is_empty() {
                    continue;
                }
                let start = text.len();
                text.push_str(cell);
                spans.push((start, text.len(), CellPosition { row, column }));
            }
        }
        let byte = spans
            .iter()
            .rfind(|(_, _, cell)| cell.row == position.row && cell.column <= position.column)
            .map(|(start, _, _)| *start)?;
        let (start, segment) = text
            .split_word_bound_indices()
            .find(|(start, segment)| byte >= *start && byte < *start + segment.len())?;
        let (start, end) = if segment.chars().any(|ch| ch.is_alphanumeric() || ch == '_') {
            (start, start + segment.len())
        } else {
            let (offset, grapheme) =
                segment.grapheme_indices(true).find(|(offset, grapheme)| {
                    byte >= start + offset && byte < start + offset + grapheme.len()
                })?;
            (start + offset, start + offset + grapheme.len())
        };
        let start_position = spans
            .iter()
            .find(|(begin, through, _)| start >= *begin && start < *through)
            .map(|(_, _, cell)| *cell)?;
        let end_position = spans
            .iter()
            .find(|(begin, through, _)| end > *begin && end <= *through)
            .map(|(_, _, cell)| *cell)?;
        Some((start_position, end_position))
    }

    pub(crate) fn highlight(&self, buffer: &mut Buffer) {
        let Some((start, end)) = self.range() else {
            return;
        };
        for local_row in 0..self.area.height as usize {
            let row = if self.snapshot.is_some() {
                self.row_key(local_row)
            } else {
                local_row as i64
            };
            if row < start.row || row > end.row {
                continue;
            }
            let from = if row == start.row { start.column } else { 0 };
            let through = if row == end.row {
                end.column.saturating_add(1)
            } else {
                usize::from(self.area.width)
            };
            // Mark exactly the cells the copy reads, so the highlight never
            // claims trailing padding that the clipboard will not carry.
            let through = self
                .copied_range(row, from, through)
                .map_or(through, |(_, through)| through)
                .min(usize::from(self.area.width));
            for column in from..through {
                let x = self.area.x.saturating_add(column as u16);
                let y = self.area.y.saturating_add(local_row as u16);
                if let Some(cell) = buffer.cell_mut((x, y)) {
                    cell.set_style(Style::default().add_modifier(Modifier::REVERSED));
                }
            }
        }
    }
}
