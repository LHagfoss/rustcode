//! Viewport row capture, pruning, and pinned-snapshot gap regeneration.

use ratatui::{
    buffer::Buffer,
    layout::Rect,
    widgets::{Paragraph, Wrap},
};
use std::sync::Arc;

use super::{PaintedRow, TranscriptSelection, buffer_content_hash, buffer_row_cells};

impl TranscriptSelection {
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
            // Scroll offsets count pre-wrapped visual Lines. The selected view
            // stays bottom-anchored when its height changes.
            self.viewport_top_key += self.viewport_scroll as i64 - scroll_rows as i64
                + self.area.height as i64
                - area.height as i64;
            // A pinned view reads its text from `captured`, so the frame is
            // only scanned for the rows that scrolled in since the last frame.
            self.area = area;
            self.rows = Vec::new();
            self.rows_scanned = false;
            self.set_soft_wrap_before(soft_wrap_before);
            self.viewport_scroll = scroll_rows;
            self.capture_missing_rows(area, buffer);
        } else {
            // No active selection: reuse the last scan when the frame is
            // unchanged instead of rebuilding a Vec<PaintedRow> with one
            // String per cell plus a deep equality compare every frame.
            // The buffer hash walks cells without allocating Strings, so an
            // unchanged frame does no per-cell allocation and never reaches
            // `buffer_row_cells` (#1582).
            let keyboard_selected =
                self.keyboard_mode && self.keyboard_anchor != self.keyboard_focus;
            if self.anchor.is_none() && self.focus.is_none() && !keyboard_selected && !self.dragging
            {
                // Fast path: geometry/scroll/wrap changed => content definitely
                // changed, rescan without paying for a hash first. Only hash
                // when a static frame is possible.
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
                // No selection to clear on drift; just refresh the cache.
                // Geometry changed, so skip hashing this frame; the next
                // static frame will hash and populate the cache.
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

    pub(super) fn capture_painted_rows(&mut self) {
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
        // A collapsed drag still has to stay reachable, so fall back to the
        // anchor and focus rows when there is no range to read yet.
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
    pub(super) fn regenerate_gap_from_snapshot(&mut self) {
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
        // Render only the requested span, measured from the pinned tail.
        // A deep transcript must not be rendered in full after a wheel burst.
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
        let mut temp = crate::ui::TranscriptState::default();
        temp.scroll_up(scroll);
        // Reuse the immutable selected-history projection that already covers
        // the scrolled viewport, instead of revisiting all newer blocks.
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
        let lines = crate::ui::render_visible_conversation_with_transcript(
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
        // Map the returned tail window back to the original pinned keys.
        let base = total_visual as i64 + temp.scroll_rows() as i64 - pinned_tail;
        // One neighbour each side keeps `copied_range`'s trailing-space
        // decision exact when the extended edge ends mid-logical-line.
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
        // Drop the neighbours again if they fall outside the selected and
        // viewport ranges; they were only needed to decide trailing spaces.
        // `prune_captured` on the next frame does this, so no work here.
    }
}
