use super::*;

impl AppState {
    #[cfg(test)]
    pub fn record_warning(&mut self, warning: impl Into<String>) {
        self.exit_warnings.push(warning.into());
    }

    /// Open the read-only usage panel, snapshotting monthly usage so the panel
    /// does not reread the usage file on every frame while it stays open.
    pub fn open_stats_modal(&mut self) {
        self.stats_usage_history = crate::config::get_usage_history();
        self.show_stats_modal = true;
    }

    /// Display command output outside the conversation/provider history.
    pub fn show_command_panel(&mut self, title: &'static str, content: impl Into<String>) {
        self.command_panel_generation = self.command_panel_generation.wrapping_add(1);
        if self
            .command_panel
            .as_ref()
            .is_none_or(|panel| panel.title != title)
        {
            self.modal_scroll_row = 0;
        }
        self.command_panel = Some(CommandPanel {
            title,
            content: content.into(),
        });
        self.request_redraw();
    }

    pub(crate) fn show_command_panel_request(
        &mut self,
        title: &'static str,
        content: impl Into<String>,
    ) -> u64 {
        self.show_command_panel(title, content);
        self.command_panel_generation
    }

    /// Refresh an asynchronous command panel only while the request that
    /// opened it remains current.
    pub(crate) fn update_command_panel_if_current(
        &mut self,
        title: &'static str,
        generation: u64,
        content: impl Into<String>,
    ) {
        if self.command_panel_generation == generation
            && let Some(panel) = self
                .command_panel
                .as_mut()
                .filter(|panel| panel.title == title)
        {
            panel.content = content.into();
            self.request_redraw();
        }
    }

    /// Refresh an asynchronous command without reopening a dismissed panel.
    pub fn update_command_panel(&mut self, title: &'static str, content: impl Into<String>) {
        if self
            .command_panel
            .as_ref()
            .is_some_and(|panel| panel.title == title)
        {
            self.show_command_panel(title, content);
        }
    }

    /// True when any modal overlay is open (pickers or tool confirmation);
    /// the background content renders dimmed.
    pub fn modal_open(&self) -> bool {
        self.user_overlay_open()
            || self.status == AppStatus::AwaitingToolConfirmation
            || self.status == AppStatus::AwaitingQuestion
    }

    pub fn user_overlay_open(&self) -> bool {
        self.settings_picker.is_some()
            || self.command_panel.is_some()
            || self.tasks_panel.is_some()
            || self.show_model_picker
            || self.show_theme_picker
            || self.show_command_picker
            || self.show_history_picker
            || self.show_subagent_picker
            || self.show_context_modal
            || self.show_status_modal
            || self.show_stats_modal
            || self.show_session_modal
            || self.show_update_prompt
            || self.show_mcp_config
            || matches!(
                self.status,
                AppStatus::VerbosityPicker
                    | AppStatus::ThinkingPicker
                    | AppStatus::EffortPicker
                    | AppStatus::ProtocolPicker
                    | AppStatus::YoloPicker
            )
    }

    /// Restores status when closing a modal or picker, preserving running turns if active.
    pub fn close_modal_status(&mut self) {
        if self.settings_picker.take().is_some() {
            return;
        }
        self.status = if self.orchestrator_running {
            AppStatus::Streaming
        } else if !self.pending_queue.is_empty() {
            AppStatus::Queued
        } else {
            AppStatus::Idle
        };
    }

    /// Context window of the active profile, in tokens.
    pub fn active_context_window(&self) -> u32 {
        self.active_context_budget().context_window
    }

    pub fn select_session_profile(&mut self, name: &str) -> Result<(), String> {
        let profile = self
            .config
            .models
            .iter()
            .find(|p| p.name == name)
            .ok_or_else(|| {
                format!("unknown model profile '{name}'. Run rustcode auth status to list profiles")
            })?;
        self.api_base_url.clone_from(&profile.url);
        self.model_name.clone_from(&profile.model);
        self.session_profile = Some(name.to_owned());
        Ok(())
    }

    pub(crate) fn selected_profile_name(&self) -> &str {
        self.session_profile
            .as_deref()
            .unwrap_or_else(|| self.config.default.big())
    }

    pub fn active_model_profile(&self) -> Option<crate::config::ModelProfile> {
        let selected_name = self.selected_profile_name();
        let matching = self
            .config
            .models
            .iter()
            .filter(|profile| profile.matches_request(&self.api_base_url, &self.model_name))
            .collect::<Vec<_>>();
        if let Some(selected) = matching
            .iter()
            .find(|profile| profile.name == selected_name)
        {
            return Some((*selected).clone());
        }
        if matching.len() > 1 && matching.iter().any(|profile| profile.credential.is_some()) {
            return None;
        }
        matching
            .first()
            .map(|profile| (*profile).clone())
            .or_else(|| {
                let mut candidates = self
                    .config
                    .models
                    .iter()
                    .filter(|p| p.model == self.model_name || p.name == self.model_name);
                let candidate = candidates.next()?;
                candidates.next().is_none().then(|| candidate.clone())
            })
    }

    /// Whether the active endpoint/model should receive the local-model
    /// compatibility contract when no profile override says otherwise.
    pub fn active_model_is_local(&self) -> bool {
        self.active_model_profile()
            .is_some_and(|profile| profile.is_local())
            || {
                let lower = self.api_base_url.to_ascii_lowercase();
                lower.contains("11434") || lower.contains("ollama")
            }
    }

    pub fn vision_model_profile(&self) -> Option<crate::config::ModelProfile> {
        let name = self.config.vision_model.as_deref()?;
        self.config
            .models
            .iter()
            .find(|p| p.name == name)
            .cloned()
            .or_else(|| {
                let mut matching = self
                    .config
                    .models
                    .iter()
                    .filter(|profile| profile.model == name);
                let profile = matching.next()?;
                matching.next().is_none().then(|| profile.clone())
            })
    }

    pub fn get_history_token_budget(&self) -> u32 {
        self.active_context_budget().history_tokens
    }

    /// A single model-aware budget shared by automatic compaction and final
    /// request trimming. Profiles without a matching entry retain the existing
    /// default window and conservative reserves.
    pub fn active_context_budget(&self) -> crate::config::ContextBudget {
        self.active_model_profile()
            .map(|profile| profile.context_budget())
            .unwrap_or_else(|| {
                crate::config::ModelProfile {
                    name: self.model_name.clone(),
                    url: self.api_base_url.clone(),
                    model: self.model_name.clone(),
                    context_window: Some(crate::config::DEFAULT_CONTEXT_WINDOW),
                    engine: None,
                    api_key: None,
                    env_key: None,
                    tool_protocol: None,
                    enable_thinking: None,
                    reasoning_effort: None,
                    max_tokens: None,
                    supports_vision: None,
                    ..Default::default()
                }
                .context_budget()
            })
    }

    pub(super) fn clamp_cursor(&mut self) {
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

    pub(super) fn char_len_before_cursor(&self) -> Option<usize> {
        self.input_buffer[..self.cursor_position]
            .chars()
            .next_back()
            .map(|c| c.len_utf8())
    }

    pub fn insert_char(&mut self, c: char) {
        self.history_index = None;
        self.clamp_cursor();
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

    pub fn reset_suggestion_index(&mut self) {
        let completion = self.completion_identity();
        if self.dismissed_completion.as_ref() != completion.as_ref() {
            self.dismissed_completion = None;
        }
        if completion.is_some() && self.dismissed_completion.is_none() {
            if self.active_suggestion_index.is_none() {
                self.active_suggestion_index = Some(0);
            }
        } else {
            self.active_suggestion_index = None;
        }
    }

    pub fn completion_identity(&self) -> Option<String> {
        if let Some(command) = crate::app::suggestion::command_token(&self.input_buffer) {
            return Some(format!("command:{command}"));
        }
        rustcode_core::input::get_at_word_query(&self.input_buffer, self.cursor_position)
            .map(|(start, query)| format!("file:{start}:{query}"))
    }

    pub fn dismiss_completion(&mut self) -> bool {
        let Some(completion) = self.completion_identity() else {
            return false;
        };
        self.dismissed_completion = Some(completion);
        self.active_suggestion_index = None;
        self.request_redraw();
        true
    }

    pub fn move_cursor_left(&mut self) {
        self.clamp_cursor();
        if let Some(len) = self.char_len_before_cursor() {
            self.cursor_position -= len;
        }
        self.reset_suggestion_index();
        self.request_redraw();
    }

    pub fn move_cursor_right(&mut self) {
        self.clamp_cursor();
        if let Some(c) = self.input_buffer[self.cursor_position..].chars().next() {
            self.cursor_position += c.len_utf8();
        }
        self.reset_suggestion_index();
        self.request_redraw();
    }

    pub fn move_cursor_word_left(&mut self) {
        self.clamp_cursor();
        let mut pos = self.cursor_position;

        while let Some(c) = self.input_buffer[..pos].chars().next_back() {
            if !c.is_whitespace() {
                break;
            }
            pos -= c.len_utf8();
        }

        while let Some(c) = self.input_buffer[..pos].chars().next_back() {
            if c.is_whitespace() {
                break;
            }
            pos -= c.len_utf8();
        }
        self.cursor_position = pos;
        self.reset_suggestion_index();
        self.request_redraw();
    }

    pub fn move_cursor_word_right(&mut self) {
        self.clamp_cursor();
        let mut pos = self.cursor_position;

        while let Some(c) = self.input_buffer[pos..].chars().next() {
            if c.is_whitespace() {
                break;
            }
            pos += c.len_utf8();
        }

        while let Some(c) = self.input_buffer[pos..].chars().next() {
            if !c.is_whitespace() {
                break;
            }
            pos += c.len_utf8();
        }
        self.cursor_position = pos;
        self.reset_suggestion_index();
        self.request_redraw();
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

    pub fn move_cursor_line_up(&mut self) {
        self.clamp_cursor();
        let pos = self.cursor_position;
        let before = &self.input_buffer[..pos];
        let current_line_start = before.rfind('\n').map_or(0, |i| i + 1);
        let col = before[current_line_start..].chars().count();

        if current_line_start > 0 {
            let prev_line_end = current_line_start - 1;
            let prev_line_start = self.input_buffer[..prev_line_end]
                .rfind('\n')
                .map_or(0, |i| i + 1);
            let prev_line = &self.input_buffer[prev_line_start..prev_line_end];
            let prev_char_count = prev_line.chars().count();
            let target_col = col.min(prev_char_count);
            let target_byte_offset: usize = prev_line
                .chars()
                .take(target_col)
                .map(|c| c.len_utf8())
                .sum();
            self.cursor_position = prev_line_start + target_byte_offset;
        } else {
            self.cursor_position = 0;
        }
        self.request_redraw();
    }

    pub fn move_cursor_line_down(&mut self) {
        self.clamp_cursor();
        let pos = self.cursor_position;
        let before = &self.input_buffer[..pos];
        let current_line_start = before.rfind('\n').map_or(0, |i| i + 1);
        let col = before[current_line_start..].chars().count();

        if let Some(next_line_start_rel) = self.input_buffer[pos..].find('\n') {
            let next_line_start = pos + next_line_start_rel + 1;
            let next_line_end = self.input_buffer[next_line_start..]
                .find('\n')
                .map_or(self.input_buffer.len(), |i| next_line_start + i);
            let next_line = &self.input_buffer[next_line_start..next_line_end];
            let next_char_count = next_line.chars().count();
            let target_col = col.min(next_char_count);
            let target_byte_offset: usize = next_line
                .chars()
                .take(target_col)
                .map(|c| c.len_utf8())
                .sum();
            self.cursor_position = next_line_start + target_byte_offset;
        } else {
            self.cursor_position = self.input_buffer.len();
        }
        self.request_redraw();
    }

    pub fn get_command_suggestion(&self) -> Option<String> {
        if let Some(index) = self.active_suggestion_index
            && let Some(token) = crate::app::suggestion::command_token(&self.input_buffer)
            && token.len() == self.input_buffer.len()
        {
            let commands = crate::app::suggestion::filtered_commands(&self.input_buffer);
            let selected = commands.get(index.min(commands.len().saturating_sub(1)))?;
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

    /// Pull the most recently queued prompt back into the input box so the
    /// user can edit or drop it. Internal wakeup entries are left untouched.
    /// Returns true when a prompt was pulled.
    pub fn pop_queued_prompt(&mut self) -> bool {
        let changed = self.composer().pop_queued_prompt();
        if changed {
            self.request_redraw();
        }
        changed
    }

    /// Whether the current streaming turn is the regular interactive turn
    /// explicitly marked as accepting steering, with no blocking interaction
    /// awaiting the user's decision.
    pub fn can_accept_steer(&self) -> bool {
        self.active_turn_steerable_session.as_deref() == Some(self.active_session_id.as_str())
            && self.status == AppStatus::Streaming
            && self.pending_tool_confirmation.is_none()
            && self.pending_question.is_none()
            && self.pending_question_queue.is_empty()
    }

    /// Queue one distinct steer for the active session. Whitespace-only text
    /// is ignored; valid text is preserved byte-for-byte.
    pub(crate) fn queue_steer(&mut self, text: String) -> bool {
        if text.trim().is_empty() || !self.can_accept_steer() {
            return false;
        }
        self.pending_steers.push(PendingSteer {
            session_id: self.active_session_id.clone(),
            text,
        });
        true
    }

    /// Atomically remove the complete steer batch for `session_id` so callers
    /// can append it to history under the same state lock.
    pub(crate) fn take_steers_for_history(&mut self, session_id: &str) -> Vec<String> {
        if self.active_turn_steerable_session.as_deref() != Some(session_id)
            || self
                .pending_steers
                .iter()
                .any(|steer| steer.session_id != session_id)
        {
            return Vec::new();
        }
        self.pending_steers
            .drain(..)
            .map(|steer| steer.text)
            .collect()
    }

    /// Move this session's still-pending steers ahead of existing follow-ups.
    /// Finalization may already have cleared the active marker; the active
    /// session and every captured item must still match before promotion.
    pub(crate) fn promote_pending_steers_to_queue(&mut self, session_id: &str) {
        if self.active_session_id != session_id
            || self.pending_steers.is_empty()
            || self
                .pending_steers
                .iter()
                .any(|steer| steer.session_id != session_id)
        {
            return;
        }
        let prompts = self
            .pending_steers
            .drain(..)
            .map(|steer| steer.text)
            .collect::<Vec<_>>();
        let promoted_count = prompts.len();
        let insertion_position = self
            .promoted_steer_prefix_count
            .min(self.pending_queue.len());
        self.pending_queue
            .splice(insertion_position..insertion_position, prompts);
        self.promoted_steer_prefix_count = self
            .promoted_steer_prefix_count
            .saturating_add(promoted_count);
        if self.active_turn_steerable_session.as_deref() == Some(session_id) {
            self.active_turn_steerable_session = None;
        }
    }

    /// Drop steering state when the active session is replaced.
    pub(crate) fn clear_session_steering(&mut self) {
        self.pending_steers.clear();
        self.promoted_steer_prefix_count = 0;
        self.active_turn_steerable_session = None;
        self.draft_submit_mode = DraftSubmitMode::Steer;
    }

    /// Mark a popped FIFO head as a promoted steer when it belongs to the
    /// tracked queue prefix.
    pub(crate) fn take_promoted_steer_prefix_prompt(&mut self) -> bool {
        if self.promoted_steer_prefix_count == 0 {
            return false;
        }
        self.promoted_steer_prefix_count -= 1;
        true
    }

    /// Keep the promoted-steer prefix count aligned when an item is removed
    /// from the pending queue for editing or cancellation.
    pub(crate) fn note_pending_prompt_removed(&mut self, position: usize) {
        if position < self.promoted_steer_prefix_count {
            self.promoted_steer_prefix_count -= 1;
        }
    }

    /// Remove one controller-addressed user prompt only when its identity still
    /// matches the snapshot the frontend acted on. This prevents a stale row
    /// from removing a newer duplicate after the queue changes.
    pub(crate) fn remove_pending_user_prompt(
        &mut self,
        mode: DraftSubmitMode,
        position: usize,
        expected_text: &str,
    ) -> Option<String> {
        match mode {
            DraftSubmitMode::Steer => {
                let prompt = self.pending_steers.get(position)?;
                if prompt.session_id != self.active_session_id || prompt.text != expected_text {
                    return None;
                }
                Some(self.pending_steers.remove(position).text)
            }
            DraftSubmitMode::Queue => {
                let prompt = self.pending_queue.get(position)?;
                if prompt.starts_with("__task_wakeup__:") || prompt != expected_text {
                    return None;
                }
                let prompt = self.pending_queue.remove(position);
                self.note_pending_prompt_removed(position);
                Some(prompt)
            }
        }
    }

    /// Remove background wakeups whose results are already part of the history
    /// snapshot being sent to the model. User prompts remain queued in order.
    pub(crate) fn consume_observed_background_wakeups(&mut self) -> usize {
        let before = self.pending_queue.len();
        self.pending_queue
            .retain(|item| !item.starts_with("__task_wakeup__:"));
        before.saturating_sub(self.pending_queue.len())
    }

    /// Remove background wakeups the request being composed already answers:
    /// results in history and results `manage_task` `wait` returned. A wakeup
    /// whose result is still withheld stays queued, otherwise that result
    /// would reach neither the model nor the transcript.
    pub(crate) fn consume_answered_background_wakeups(&mut self) -> usize {
        crate::prune_delivered_background_outputs(self);
        let withheld = self
            .pending_background_outputs
            .iter()
            .map(|pending| format!("__task_wakeup__:{}", pending.task_id))
            .collect::<Vec<_>>();
        let before = self.pending_queue.len();
        self.pending_queue
            .retain(|item| !item.starts_with("__task_wakeup__:") || withheld.contains(item));
        before.saturating_sub(self.pending_queue.len())
    }

    pub fn history_up(&mut self) {
        self.composer().history_up();
        self.request_redraw();
    }

    pub fn history_down(&mut self) {
        self.composer().history_down();
        self.request_redraw();
    }

    pub fn scroll_up(&mut self, amount: u16) {
        self.clear_selection();
        self.is_scroll_locked_to_bottom = false;
        self.scroll_row = self.scroll_row.saturating_sub(amount);
    }

    pub fn scroll_down(&mut self, amount: u16) {
        self.clear_selection();
        let max = self.last_max_scroll;
        let next = self.scroll_row.saturating_add(amount).min(max);
        self.scroll_row = next;
        if next >= max {
            self.is_scroll_locked_to_bottom = true;
        }
    }

    /// One page = the visible conversation height, minus a line of overlap for context.
    pub fn page_rows(&self) -> u16 {
        self.viewport_height.saturating_sub(1).max(1)
    }

    /// Which clickable element sits under a screen cell. Hit-tested against the
    /// rects and rows the last render recorded, so it is only meaningful for
    /// coordinates from the current frame.
    #[cfg(test)]
    pub fn hover_target_at(&self, column: u16, row: u16) -> HoverTarget {
        if let Some(rect) = self.scroll_to_bottom_btn
            && rect.contains(column, row)
        {
            return HoverTarget::ScrollPill;
        }
        if let Some((_, code_text)) = self.code_copy_rows.iter().find(|(r, _)| *r == row) {
            let badge_width = if self
                .last_copy_text
                .as_ref()
                .is_some_and(|(t_text, t)| t_text == code_text && t.elapsed().as_secs() < 2)
            {
                12
            } else {
                9
            };
            let is_on_copy_button = self.chat_area.map_or(true, |ca| {
                column >= (ca.x + ca.width).saturating_sub(badge_width)
            });
            if is_on_copy_button {
                return HoverTarget::CopyBadge(row);
            }
        }
        HoverTarget::None
    }

    /// Tool protocol to use when talking to `url`.
    ///
    /// A profile override wins; otherwise a provider known to implement
    /// function calling gets the structured protocol, because a call returned
    /// as data cannot be confused with prose about a call. Everything else
    /// falls back to the configured text protocol, which is what servers
    /// without function calling need. A rejected probe cannot fall back to an
    /// API-native global default, so that case uses the JSON text protocol.
    pub fn tool_protocol_for(&self, url: &str) -> crate::config::ToolProtocol {
        if let Some(profile) = self.config.models.iter().find(|profile| profile.url == url)
            && let Some(protocol) = profile.tool_protocol
        {
            return protocol;
        }
        if self.config.models.iter().any(|profile| {
            (profile.url == url || profile.endpoint_url() == url)
                && profile.resolved_api_protocol() == crate::config::ApiProtocol::Responses
        }) {
            return crate::config::ToolProtocol::ApiNative;
        }
        let detected_support = self.function_calling_support.get(url).copied();
        if crate::config::provider_supports_function_calling(url) || detected_support == Some(true)
        {
            return crate::config::ToolProtocol::ApiNative;
        }
        if detected_support == Some(false)
            && self.config.tool_protocol == crate::config::ToolProtocol::ApiNative
        {
            return crate::config::ToolProtocol::Json;
        }
        self.config.tool_protocol
    }

    /// True when this endpoint's function-calling support is still unknown, so
    /// the caller should probe before building a turn.
    pub fn function_calling_unknown(&self, url: &str) -> bool {
        let responses_api = self.config.models.iter().any(|profile| {
            (profile.url == url || profile.endpoint_url() == url)
                && profile.resolved_api_protocol() == crate::config::ApiProtocol::Responses
        });
        if responses_api {
            return false;
        }
        let overridden = self
            .config
            .models
            .iter()
            .any(|profile| profile.url == url && profile.tool_protocol.is_some());
        !overridden
            && !crate::config::provider_supports_function_calling(url)
            && !self.function_calling_support.contains_key(url)
    }

    /// Record what a probe found, for this run only.
    ///
    /// Deliberately not written to the config file: the answer can change when
    /// a gateway is reconfigured, and silently editing settings the user did not
    /// write would make that change impossible to notice. One tiny request per
    /// endpoint per run is cheaper than a wrong answer cached forever. Use
    /// `/protocol` to pin a choice.
    pub fn record_function_calling_support(&mut self, url: &str, supported: bool) {
        self.function_calling_support
            .insert(url.to_string(), supported);
    }

    /// Tool protocol for the model this session is currently talking to.
    pub fn active_tool_protocol(&self) -> crate::config::ToolProtocol {
        self.tool_protocol_for(&self.api_base_url)
    }

    pub fn clear_selection(&mut self) {
        self.sel_start = None;
        self.sel_end = None;
        self.selecting = false;
        self.sel_in_input = false;
    }

    /// Append a compact notification to the durable conversation transcript.
    pub fn set_notice(&mut self, text: impl Into<String>) {
        self.history.push(ChatMessage::new("system", text.into()));
        self.request_redraw();
    }

    pub fn set_transient_notice(&mut self, text: impl Into<String>) {
        self.transient_notice = Some((
            text.into(),
            std::time::Instant::now() + std::time::Duration::from_secs(4),
        ));
        self.request_redraw();
    }

    pub fn active_transient_notice(&self) -> Option<&str> {
        self.transient_notice
            .as_ref()
            .filter(|(_, expires)| *expires > std::time::Instant::now())
            .map(|(text, _)| text.as_str())
    }

    pub fn clear_expired_transient_notice(&mut self) -> bool {
        if self
            .transient_notice
            .as_ref()
            .is_some_and(|(_, expires)| *expires <= std::time::Instant::now())
        {
            self.transient_notice = None;
            self.request_redraw();
            return true;
        }
        false
    }

    pub fn set_warning_notice(&mut self, text: impl Into<String>) {
        self.set_notice(text);
    }
}
