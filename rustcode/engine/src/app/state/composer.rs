//! Composer input editing, selection, cursor motion, completion queries, and command suggestions.

use super::AppState;

impl AppState {
    fn clamp_cursor(&mut self) {
        self.cursor_position = self.cursor_position.min(self.input_buffer.len());
        while !self.input_buffer.is_char_boundary(self.cursor_position) {
            self.cursor_position -= 1;
        }
    }

    /// Ordered composer selection byte range, if any (#1493).
    /// Bounds are clamped to char boundaries so stale anchors after submit
    /// or history recall cannot panic or paint spuriously.
    pub fn composer_selection_range(&self) -> Option<(usize, usize)> {
        let mut anchor = self.composer_selection_anchor?.min(self.input_buffer.len());
        while !self.input_buffer.is_char_boundary(anchor) && anchor > 0 {
            anchor -= 1;
        }
        let mut cursor = self.cursor_position.min(self.input_buffer.len());
        while !self.input_buffer.is_char_boundary(cursor) && cursor > 0 {
            cursor -= 1;
        }
        let (start, end) = if anchor <= cursor {
            (anchor, cursor)
        } else {
            (cursor, anchor)
        };
        (start < end).then_some((start, end))
    }

    pub fn has_composer_selection(&self) -> bool {
        self.composer_selection_range().is_some()
    }

    pub fn composer_selected_text(&self) -> Option<String> {
        self.composer_selection_range()
            .map(|(start, end)| self.input_buffer[start..end].to_owned())
    }

    pub fn clear_composer_selection(&mut self) {
        self.composer_selection_anchor = None;
        self.composer_selecting = false;
    }

    /// Delete the selected range, placing the cursor at its start.
    /// Returns true when a selection was removed.
    pub fn delete_composer_selection(&mut self) -> bool {
        if let Some((start, end)) = self.composer_selection_range() {
            self.input_buffer.replace_range(start..end, "");
            self.cursor_position = start;
            self.clear_composer_selection();
            self.history_index = None;
            self.reset_suggestion_index();
            self.request_redraw();
            true
        } else {
            false
        }
    }

    fn char_len_before_cursor(&self) -> Option<usize> {
        self.input_buffer[..self.cursor_position]
            .chars()
            .next_back()
            .map(|c| c.len_utf8())
    }

    pub fn insert_char(&mut self, c: char) {
        self.history_index = None;
        self.clamp_cursor();
        // Typing replaces the selected range (#1493).
        if self.delete_composer_selection() {
            self.clamp_cursor();
        }
        self.input_buffer.insert(self.cursor_position, c);
        self.cursor_position += c.len_utf8();
        self.reset_suggestion_index();
        self.request_redraw();
    }

    pub fn delete_char_backspace(&mut self) {
        self.history_index = None;
        self.clamp_cursor();
        // Backspace deletes the selected range first (#1493).
        if self.delete_composer_selection() {
            return;
        }
        if let Some(len) = self.char_len_before_cursor() {
            self.cursor_position -= len;
            self.input_buffer.remove(self.cursor_position);
        }
        self.reset_suggestion_index();
        self.request_redraw();
    }

    pub fn delete_char_delete(&mut self) {
        self.history_index = None;
        self.clamp_cursor();
        // Delete removes the selected range first (#1493).
        if self.delete_composer_selection() {
            return;
        }
        if self.cursor_position < self.input_buffer.len() {
            self.input_buffer.remove(self.cursor_position);
        }
        self.reset_suggestion_index();
        self.request_redraw();
    }

    pub fn delete_word_backspace(&mut self) {
        self.history_index = None;
        self.clamp_cursor();
        if self.delete_composer_selection() {
            return;
        }
        let end = self.cursor_position;
        self.move_cursor_word_left();
        let mut start = self.cursor_position;
        // Deleting a slash command's name leaves the `/` so the command
        // picker stays open; a lone `/` is still removed.
        if start == 0 && end > 1 && self.input_buffer.starts_with('/') {
            start = 1;
            self.cursor_position = start;
        }
        if start < end {
            self.input_buffer.replace_range(start..end, "");
        }
        self.reset_suggestion_index();
        self.request_redraw();
    }

    pub fn delete_word_forward(&mut self) {
        self.history_index = None;
        self.clamp_cursor();
        if self.delete_composer_selection() {
            return;
        }
        let start = self.cursor_position;
        self.move_cursor_word_right();
        let end = self.cursor_position;
        self.cursor_position = start;
        if start < end {
            self.input_buffer.replace_range(start..end, "");
        }
        self.reset_suggestion_index();
        self.request_redraw();
    }

    pub fn kill_line_to_end(&mut self) {
        self.history_index = None;
        self.clamp_cursor();
        if self.delete_composer_selection() {
            return;
        }
        let start = self.cursor_position;
        let end = crate::app::text_edit::line_end(&self.input_buffer, start);
        if start < end {
            self.input_buffer.replace_range(start..end, "");
        }
        self.reset_suggestion_index();
        self.request_redraw();
    }

    pub fn kill_line_to_start(&mut self) {
        self.history_index = None;
        self.clamp_cursor();
        if self.delete_composer_selection() {
            return;
        }
        let end = self.cursor_position;
        let start = self.input_buffer[..end].rfind('\n').map_or(0, |i| i + 1);
        if start < end {
            self.input_buffer.replace_range(start..end, "");
            self.cursor_position = start;
        }
        self.reset_suggestion_index();
        self.request_redraw();
    }

    /// Re-evaluate the popup selection after the draft or the cursor changed.
    /// A selection belongs to the completion it was made in: once the token,
    /// argument or `@` query changes, the first row is selected again instead
    /// of leaving an index that points at a different row or past the list.
    pub fn reset_suggestion_index(&mut self) {
        let completion = self.completion_identity();
        if self.dismissed_completion.as_ref() != completion.as_ref() {
            self.dismissed_completion = None;
        }
        if completion.is_some() && self.dismissed_completion.is_none() {
            if self.active_suggestion_index.is_none() || self.suggestion_identity != completion {
                self.active_suggestion_index = Some(0);
            }
        } else {
            self.active_suggestion_index = None;
        }
        self.suggestion_identity = completion;
    }

    /// Argument values that depend on the running session.
    pub fn argument_sources(&self) -> crate::app::suggestion::ArgumentSources<'_> {
        crate::app::suggestion::ArgumentSources {
            models: &self.config.models,
            themes: &self.theme_names,
        }
    }

    /// The `@` file query under the cursor, when it is the active completion.
    pub fn file_completion_query(&self) -> Option<(usize, String)> {
        crate::app::suggestion::file_completion_query(&self.input_buffer, self.cursor_position)
    }

    /// The slash completion to offer, unless an `@` query takes precedence.
    pub fn slash_completion(&self) -> Option<crate::app::suggestion::SlashCompletion<'_>> {
        if self.file_completion_query().is_some() {
            return None;
        }
        crate::app::suggestion::slash_completion(
            &self.input_buffer,
            self.cursor_position,
            &self.argument_sources(),
        )
    }

    /// Number of rows the active completion offers.
    pub fn completion_len(&self) -> usize {
        use crate::app::suggestion::SlashCompletion;
        if let Some((_, query)) = self.file_completion_query() {
            return crate::app::list_project_file_paths(&query).len();
        }
        match self.slash_completion() {
            Some(SlashCompletion::Commands { commands, .. }) => commands.len(),
            Some(SlashCompletion::Arguments { values, .. }) => values.len(),
            None => 0,
        }
    }

    /// What the completion popup shows right now; nothing once dismissed.
    pub fn completion_popup(&self) -> crate::app::suggestion::CompletionPopup {
        crate::app::suggestion::completion_popup(
            &self.input_buffer,
            self.cursor_position,
            self.dismissed_completion.as_deref(),
            &self.argument_sources(),
        )
    }

    /// True while a completion is offered and has not been dismissed.
    pub fn completion_open(&self) -> bool {
        let identity = self.completion_identity();
        identity.is_some() && identity != self.dismissed_completion
    }

    pub fn completion_identity(&self) -> Option<String> {
        crate::app::suggestion::completion_identity(
            &self.input_buffer,
            self.cursor_position,
            &self.argument_sources(),
        )
    }

    pub fn dismiss_completion(&mut self) -> bool {
        let Some(completion) = self.completion_identity() else {
            return false;
        };
        // An already dismissed popup is not there to dismiss again, so the
        // next Escape reaches whatever is beneath it.
        if self.dismissed_completion.as_ref() == Some(&completion) {
            return false;
        }
        self.dismissed_completion = Some(completion);
        self.active_suggestion_index = None;
        self.request_redraw();
        true
    }

    /// Move the composer cursor with one of the shared editing motions.
    fn move_cursor(&mut self, motion: crate::app::text_edit::TextEdit<'static>) {
        // The composer's own insert and delete paths handle selection,
        // history and markers; only motions go through here.
        let mut text = std::mem::take(&mut self.input_buffer);
        crate::app::text_edit::apply(&mut text, &mut self.cursor_position, motion);
        self.input_buffer = text;
        self.request_redraw();
    }

    pub fn move_cursor_left(&mut self) {
        self.move_cursor(crate::app::text_edit::TextEdit::Left);
        self.reset_suggestion_index();
    }

    pub fn move_cursor_right(&mut self) {
        self.move_cursor(crate::app::text_edit::TextEdit::Right);
        self.reset_suggestion_index();
    }

    pub fn move_cursor_word_left(&mut self) {
        self.move_cursor(crate::app::text_edit::TextEdit::WordLeft);
        self.reset_suggestion_index();
    }

    pub fn move_cursor_word_right(&mut self) {
        self.move_cursor(crate::app::text_edit::TextEdit::WordRight);
        self.reset_suggestion_index();
    }

    pub fn move_cursor_to_start(&mut self) {
        self.cursor_position = 0;
        self.reset_suggestion_index();
        self.request_redraw();
    }

    pub fn move_cursor_to_end(&mut self) {
        self.cursor_position = self.input_buffer.len();
        self.reset_suggestion_index();
        self.request_redraw();
    }

    /// Home: the start of the line the cursor is on.
    pub fn move_cursor_line_start(&mut self) {
        self.move_cursor(crate::app::text_edit::TextEdit::LineStart);
        self.reset_suggestion_index();
    }

    /// End: the end of the line the cursor is on.
    pub fn move_cursor_line_end(&mut self) {
        self.move_cursor(crate::app::text_edit::TextEdit::LineEnd);
        self.reset_suggestion_index();
    }

    pub fn move_cursor_line_up(&mut self) {
        self.move_cursor(crate::app::text_edit::TextEdit::LineUp);
    }

    pub fn move_cursor_line_down(&mut self) {
        self.move_cursor(crate::app::text_edit::TextEdit::LineDown);
    }

    pub fn get_command_suggestion(&self) -> Option<String> {
        // The ghost text previews the row selected in the popup, so it is
        // there as soon as a command is typed and follows the arrow keys.
        // It used to appear only once Tab had started the legacy cycle.
        if let Some(index) = self.active_suggestion_index
            && let Some(crate::app::suggestion::SlashCompletion::Commands { token, commands }) =
                self.slash_completion()
            && token.len() == self.input_buffer.len()
        {
            let selected = commands.get(index.min(commands.len().saturating_sub(1)))?;
            // A fuzzy hit does not extend what was typed, so it has no suffix
            // to preview; the popup row is its only hint.
            return selected
                .name
                .get(..token.len())
                .filter(|head| head.eq_ignore_ascii_case(token))
                .map(|_| selected.name[token.len()..].to_owned())
                .filter(|suffix| !suffix.is_empty());
        }
        self.suggestion_cycle
            .get_completion_suffix(&self.input_buffer)
    }

    pub fn cycle_suggestion(&mut self) {
        if self.suggestion_cycle.cycle(&self.input_buffer) {
            let Some(command) =
                crate::app::suggestion::command_token(&self.input_buffer).map(str::to_owned)
            else {
                return;
            };
            let prefix = self
                .suggestion_cycle
                .original_prefix
                .as_deref()
                .unwrap_or(&self.input_buffer);
            let matches: Vec<&str> = crate::app::suggestion::filtered_commands(prefix)
                .iter()
                .map(|command| command.name)
                .collect();
            if let Some(idx) = self.suggestion_cycle.suggestion_index
                && idx < matches.len()
            {
                let replacement = matches[idx];
                let suffix_cursor = self.cursor_position.saturating_sub(command.len());
                self.input_buffer
                    .replace_range(0..command.len(), replacement);
                self.cursor_position = replacement
                    .len()
                    .saturating_add(suffix_cursor)
                    .min(self.input_buffer.len());
            }
        }
        self.request_redraw();
    }

    pub fn reset_suggestion_cycle(&mut self) {
        self.composer().reset_suggestion_cycle();
        self.request_redraw();
    }

    pub fn history_up(&mut self) {
        self.composer().history_up();
        self.request_redraw();
    }

    pub fn history_down(&mut self) {
        self.composer().history_down();
        self.request_redraw();
    }
}
