//! Lazily rendered committed history projection behind an active selection.

use ratatui::text::Line;
use std::sync::Arc;

/// Lazily rendered committed blocks for the immutable history behind an
/// active selection. Blocks are stored newest-first with cumulative row
/// counts, so scrolling deeper adds only newly exposed history and painting a
/// viewport does not revisit the selected prefix.
pub(in crate::ui) struct SelectedHistoryProjection {
    blocks: Vec<Arc<Vec<Line<'static>>>>,
    rows_from_tail: Vec<usize>,
    next_index: usize,
    display_start: usize,
    pub(super) width: u16,
    pub(super) height: u16,
    finished: bool,
}

impl SelectedHistoryProjection {
    pub(in crate::ui) fn new(
        history_len: usize,
        display_start: usize,
        width: u16,
        height: u16,
    ) -> Self {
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

    pub(in crate::ui) fn total_rows(&self) -> usize {
        self.rows_from_tail.last().copied().unwrap_or_default()
    }

    pub(in crate::ui) fn next_index(&self) -> usize {
        self.next_index
    }

    pub(in crate::ui) fn display_start(&self) -> usize {
        self.display_start
    }

    pub(in crate::ui) fn finished(&self) -> bool {
        self.finished
    }

    pub(in crate::ui) fn append(&mut self, block: Arc<Vec<Line<'static>>>, next_index: usize) {
        self.next_index = next_index;
        if block.is_empty() {
            return;
        }
        let total_rows = self.total_rows().saturating_add(block.len());
        self.blocks.push(block);
        self.rows_from_tail.push(total_rows);
    }

    pub(in crate::ui) fn finish(&mut self) {
        self.finished = true;
    }

    /// Return a chronological line slice measured from the newest history row.
    pub(in crate::ui) fn rows_from_tail_range(
        &self,
        start: usize,
        end: usize,
    ) -> Vec<Line<'static>> {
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
