//! Mouse selection anchored to a pinned transcript viewport.

use crossterm::event::{KeyCode, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use ratatui::{
    buffer::Buffer,
    layout::Rect,
    style::{Modifier, Style},
    text::Line,
    widgets::{Paragraph, Wrap},
};
use std::{collections::BTreeMap, sync::Arc, time::Instant};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

use super::RenderSnapshot;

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

/// Lazily rendered committed blocks for the immutable history behind an
/// active selection. Blocks are stored newest-first with cumulative row
/// counts, so scrolling deeper adds only newly exposed history and painting a
/// viewport does not revisit the selected prefix.
pub(super) struct SelectedHistoryProjection {
    blocks: Vec<Arc<Vec<Line<'static>>>>,
    rows_from_tail: Vec<usize>,
    next_index: usize,
    display_start: usize,
    width: u16,
    height: u16,
    finished: bool,
}

impl SelectedHistoryProjection {
    fn new(history_len: usize, display_start: usize, width: u16, height: u16) -> Self {
        Self {
            blocks: Vec::new(),
            rows_from_tail: vec![0],
            next_index: history_len,
            display_start,
            width,
            height,
            finished: false,
        }
    }

    pub(super) fn total_rows(&self) -> usize {
        self.rows_from_tail.last().copied().unwrap_or_default()
    }

    pub(super) fn next_index(&self) -> usize {
        self.next_index
    }

    pub(super) fn display_start(&self) -> usize {
        self.display_start
    }

    pub(super) fn finished(&self) -> bool {
        self.finished
    }

    pub(super) fn append(&mut self, block: Arc<Vec<Line<'static>>>, next_index: usize) {
        self.next_index = next_index;
        if block.is_empty() {
            return;
        }
        let total_rows = self.total_rows().saturating_add(block.len());
        self.blocks.push(block);
        self.rows_from_tail.push(total_rows);
    }

    pub(super) fn finish(&mut self) {
        self.finished = true;
    }

    /// Return a chronological line slice measured from the newest history row.
    pub(super) fn rows_from_tail_range(&self, start: usize, end: usize) -> Vec<Line<'static>> {
        let end = end.min(self.total_rows());
        if start >= end || self.blocks.is_empty() {
            return Vec::new();
        }
        let start = start.min(end);
        let newest = self
            .rows_from_tail
            .partition_point(|rows| *rows <= start)
            .saturating_sub(1)
            .min(self.blocks.len().saturating_sub(1));
        let oldest = self
            .rows_from_tail
            .partition_point(|rows| *rows < end)
            .saturating_sub(1)
            .min(self.blocks.len().saturating_sub(1));
        let mut rows = Vec::with_capacity(end - start);
        for index in (newest..=oldest).rev() {
            let block_start = self.rows_from_tail[index];
            let block_end = self.rows_from_tail[index + 1];
            let from_tail = start.max(block_start);
            let through_tail = end.min(block_end);
            if from_tail >= through_tail {
                continue;
            }
            let block = &self.blocks[index];
            let start_in_block = block.len() - (through_tail - block_start);
            let end_in_block = block.len() - (from_tail - block_start);
            rows.extend_from_slice(&block[start_in_block..end_in_block]);
        }
        rows
    }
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

    #[cfg(test)]
    pub(crate) fn refresh(&mut self, area: Rect, buffer: &Buffer, soft_wrap_before: &[bool]) {
        self.refresh_view(area, buffer, soft_wrap_before, 0);
    }

    pub(crate) fn refresh_view(
        &mut self,
        area: Rect,
        buffer: &Buffer,
        soft_wrap_before: &[bool],
        scroll_rows: usize,
    ) {
        let geometry_changed = self.area != area;
        if self.snapshot.is_some() {
            self.viewport_top_key += self.viewport_scroll as i64 - scroll_rows as i64
                + self.area.height as i64
                - area.height as i64;
            self.area = area;
            self.rows = Vec::new();
            self.rows_scanned = false;
            self.set_soft_wrap_before(soft_wrap_before);
            self.viewport_scroll = scroll_rows;
            self.capture_missing_rows(area, buffer);
        } else {
            let keyboard_selected =
                self.keyboard_mode && self.keyboard_anchor != self.keyboard_focus;
            if self.anchor.is_none() && self.focus.is_none() && !keyboard_selected && !self.dragging
            {
                let geometry_same = self.rows_scanned
                    && self.area == area
                    && self.soft_wrap_before == soft_wrap_before
                    && self.viewport_scroll == scroll_rows;
                if geometry_same {
                    let hash = buffer_content_hash(area, buffer);
                    if let Some((_, _, _, prev_hash)) = &self.unpinned_hash
                        && *prev_hash == hash
                    {
                        return;
                    }
                    let rows = (area.y..area.bottom())
                        .map(|y| {
                            PaintedRow::new(
                                buffer_row_cells(area, buffer, y),
                                soft_wrap_before
                                    .get(usize::from(y - area.y))
                                    .copied()
                                    .unwrap_or(false),
                            )
                        })
                        .collect::<Vec<_>>();
                    self.rows = rows;
                    self.rows_scanned = true;
                    self.unpinned_hash = Some((area, soft_wrap_before.to_vec(), scroll_rows, hash));
                    return;
                }
                let rows = (area.y..area.bottom())
                    .map(|y| {
                        PaintedRow::new(
                            buffer_row_cells(area, buffer, y),
                            soft_wrap_before
                                .get(usize::from(y - area.y))
                                .copied()
                                .unwrap_or(false),
                        )
                    })
                    .collect::<Vec<_>>();
                self.area = area;
                self.rows = rows;
                self.rows_scanned = true;
                self.set_soft_wrap_before(soft_wrap_before);
                self.viewport_scroll = scroll_rows;
                self.unpinned_hash = None;
                return;
            }
            let rows = (area.y..area.bottom())
                .map(|y| {
                    PaintedRow::new(
                        buffer_row_cells(area, buffer, y),
                        soft_wrap_before
                            .get(usize::from(y - area.y))
                            .copied()
                            .unwrap_or(false),
                    )
                })
                .collect::<Vec<_>>();
            if self.rows_scanned
                && (self.area != area
                    || self.rows != rows
                    || self.soft_wrap_before != soft_wrap_before)
            {
                self.clear();
            }
            self.area = area;
            self.rows = rows;
            self.rows_scanned = true;
            self.set_soft_wrap_before(soft_wrap_before);
            self.viewport_scroll = scroll_rows;
        }
        if let Some((key, previous_top, count)) = self.pending_keyboard_move
            && self.viewport_top_key != previous_top
        {
            self.pending_keyboard_move = None;
            self.move_keyboard(key);
            if count > 1 {
                self.move_keyboard(key);
                if let Some((_, _, remaining)) = &mut self.pending_keyboard_move {
                    *remaining = remaining.saturating_add(count - 2);
                }
            }
        }
        if self.snapshot.is_some() {
            if self.dragging && !geometry_changed {
                self.extend_from_pointer();
            }
            self.prune_captured();
        }
    }

    fn set_soft_wrap_before(&mut self, soft_wrap_before: &[bool]) {
        if self.soft_wrap_before != soft_wrap_before {
            self.soft_wrap_before.clear();
            self.soft_wrap_before.extend_from_slice(soft_wrap_before);
        }
    }

    fn row_key(&self, local_row: usize) -> i64 {
        self.viewport_top_key + local_row as i64
    }

    /// Captures the painted rows that are not pinned yet.
    ///
    /// Pinned rows are already in `captured`, so a scrolled frame only pays for
    /// the rows that actually moved into view.
    fn capture_missing_rows(&mut self, area: Rect, buffer: &Buffer) {
        let count = usize::from(area.height).min(self.soft_wrap_before.len());
        for local_row in 0..count {
            let key = self.row_key(local_row);
            if self.captured.contains_key(&key) {
                continue;
            }
            let cells = buffer_row_cells(area, buffer, area.y + local_row as u16);
            let soft_wrap_before = self.soft_wrap_before[local_row];
            self.captured
                .insert(key, PaintedRow::new(cells, soft_wrap_before));
        }
    }

    fn capture_painted_rows(&mut self) {
        for local_row in 0..usize::from(self.area.height).min(self.soft_wrap_before.len()) {
            let key = self.row_key(local_row);
            if self.captured.contains_key(&key) {
                continue;
            }
            let Some(row) = self.rows.get(local_row) else {
                break;
            };
            self.captured.insert(key, row.clone());
        }
    }

    /// Drops captured rows that no live selection or viewport can reach.
    ///
    /// A gesture in progress can move its focus to any row in the viewport, so
    /// everything between the selection and the viewport stays reachable. Once
    /// the gesture is over only the selected rows, the viewport, and the rows a
    /// shift-click would extend from remain, which is what keeps a long scroll
    /// away from a released selection from pinning the whole history. Soft-wrapped
    /// runs are contiguous, so growing each range out to its run boundaries keeps
    /// the rows a word or line selection can still walk into.
    fn prune_captured(&mut self) {
        let top = self.viewport_top_key;
        let mut ranges = vec![(
            top,
            top + self.soft_wrap_before.len().saturating_sub(1) as i64,
        )];
        let selected = self.range().or_else(|| {
            self.anchor
                .zip(self.focus)
                .map(|(start, end)| (start.min(end), start.max(end)))
        });
        for (start, end) in [selected, self.origin_range].into_iter().flatten() {
            ranges.push((start.row.min(end.row), start.row.max(end.row)));
        }
        if self.dragging || self.keyboard_mode {
            let low = ranges.iter().map(|(low, _)| *low).min().unwrap_or(top);
            let high = ranges.iter().map(|(_, high)| *high).max().unwrap_or(top);
            ranges = vec![(low, high)];
        }
        for (low, high) in &mut ranges {
            while self.soft_wrap_before(*low) && self.captured.contains_key(&(*low - 1)) {
                *low -= 1;
            }
            while self.soft_wrap_before(*high + 1) && self.captured.contains_key(&(*high + 1)) {
                *high += 1;
            }
        }
        let span = ranges.iter().map(|(low, high)| high - low + 1).sum::<i64>();
        if self.captured.len() as i64 <= span {
            return;
        }
        self.captured.retain(|key, _| {
            ranges
                .iter()
                .any(|(low, high)| (*low..=*high).contains(key))
        });
    }

    /// Rebuilds painted rows a released selection pruned before a shift-click.
    ///
    /// Pruning keeps only the selected rows and the viewport once the gesture
    /// is over, so scrolling several viewports away drops everything between
    /// them. A shift-click then extends over rows that are no longer in
    /// `captured`, and `selected_text` would return `None`. The pinned
    /// snapshot is immutable, so the missing visual rows are re-rendered from
    /// it at the pinned width: the same `Paragraph` wrap the live frame uses,
    /// which preserves wide characters, soft wraps and the pinned layout
    /// across resizes. Only the extended range (plus one neighbour each side
    /// for the trailing-space decision in `copied_range`) is inserted, so an
    /// idle selection stays bounded and the capture grows only to the rows the
    /// new selection actually covers (#1562).
    fn regenerate_gap_from_snapshot(&mut self) {
        let Some(range) = self.range() else {
            return;
        };
        let (start, end) = (range.0.row.min(range.1.row), range.0.row.max(range.1.row));
        let mut gaps = Vec::new();
        let mut gap_start = None;
        for row in start..=end {
            if self.captured.contains_key(&row) {
                if let Some(first) = gap_start.take() {
                    gaps.push((first, row - 1));
                }
            } else {
                gap_start.get_or_insert(row);
            }
        }
        if let Some(first) = gap_start {
            gaps.push((first, end));
        }
        for (mut first, last) in gaps {
            while first <= last {
                let through = last.min(first.saturating_add(60_000));
                self.regenerate_snapshot_rows(first, through);
                first = through.saturating_add(1);
            }
        }
    }

    fn regenerate_snapshot_rows(&mut self, start: i64, end: i64) {
        let Some(snapshot) = self.snapshot.as_ref().map(Arc::clone) else {
            return;
        };
        if self.pinned_width == 0 || self.pinned_height == 0 {
            return;
        }
        let requested_start = start.saturating_sub(1);
        let requested_end = end.saturating_add(1);
        let pinned_tail = self.pinned_height as i64 + self.pinned_scroll as i64;
        let scroll = pinned_tail.saturating_sub(requested_end + 1).max(0) as usize;
        let height = requested_end
            .saturating_sub(requested_start)
            .saturating_add(1);
        let Ok(height) = u16::try_from(height) else {
            return;
        };
        let mut temp = super::TranscriptState::default();
        temp.scroll_up(scroll);
        let projection_height = self
            .selected_projection
            .as_ref()
            .filter(|projection| projection.width == self.pinned_width)
            .map(|projection| projection.height);
        if projection_height.is_some() {
            temp.selection.snapshot = Some(Arc::clone(&snapshot));
            temp.selection.selected_projection = self.selected_projection.take();
            if let Some(projection) = temp.selection.selected_projection.as_mut() {
                projection.height = height;
            }
        }
        let lines = super::render_visible_conversation_with_transcript(
            &snapshot,
            self.pinned_width,
            height,
            &mut temp,
        );
        if let Some(original_height) = projection_height {
            self.selected_projection = temp.selection.selected_projection.take();
            if let Some(projection) = self.selected_projection.as_mut() {
                projection.height = original_height;
            }
        }
        if lines.is_empty() {
            return;
        }
        let soft_wrap_flags: Vec<bool> = lines
            .iter()
            .flat_map(|line| {
                let count = Paragraph::new(line.clone())
                    .wrap(Wrap { trim: false })
                    .line_count(self.pinned_width)
                    .max(1);
                std::iter::once(false).chain(std::iter::repeat_n(true, count.saturating_sub(1)))
            })
            .collect();
        let total_visual = soft_wrap_flags.len();
        if total_visual == 0 {
            return;
        }
        let Ok(total_height) = u16::try_from(total_visual) else {
            return;
        };
        let source_area = Rect::new(0, 0, self.pinned_width, total_height);
        let mut source = Buffer::empty(source_area);
        {
            use ratatui::widgets::Widget as _;
            let paragraph = Paragraph::new(lines).wrap(Wrap { trim: false });
            paragraph.render(source_area, &mut source);
        }
        let base = total_visual as i64 + temp.scroll_rows() as i64 - pinned_tail;
        for row in start.saturating_sub(1)..=end.saturating_add(1) {
            if self.captured.contains_key(&row) {
                continue;
            }
            let index = base + row;
            if index < 0 || index >= total_visual as i64 {
                continue;
            }
            let visual = index as u16;
            let cells = buffer_row_cells(source_area, &source, visual);
            let soft_wrap_before = soft_wrap_flags
                .get(index as usize)
                .copied()
                .unwrap_or(false);
            self.captured
                .insert(row, PaintedRow::new(cells, soft_wrap_before));
        }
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

    fn unit_range(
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

    fn extend_from_pointer(&mut self) {
        if let Some((column, row)) = self.pointer {
            self.focus = self.position(column, row);
            if self.unit != SelectionUnit::Character || self.origin_range.is_some() {
                if let Some(position) = self.focus {
                    self.extend_semantic(position);
                }
            }
        }
    }

    pub(crate) fn pinned_snapshot(&self) -> Option<Arc<RenderSnapshot>> {
        self.snapshot.as_ref().map(Arc::clone)
    }

    pub(crate) fn pinned_width(&self) -> Option<u16> {
        self.snapshot.as_ref().map(|_| self.pinned_width)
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
                self.regenerate_gap_from_snapshot();
            }
            MouseEventKind::Up(MouseButton::Left) if self.dragging => {
                if self.snapshot.is_some() {
                    self.pointer = Some((event.column, event.row));
                    self.extend_from_pointer();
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
                return None;
            }
            MouseEventKind::Down(MouseButton::Right) if self.inside(event.column, event.row) => {
                return self.selected_text();
            }
            _ => {}
        }
        None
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

#[cfg(test)]
#[path = "selection_tests.rs"]
mod tests;
