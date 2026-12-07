//! Modals, command panels, scrolling, hover hit-testing, and footer/transcript notices.

#[cfg(test)]
use super::HoverTarget;
use super::{AppState, AppStatus, ChatMessage, CommandPanel};

/// A footer notice replaced sooner than this is queued to be shown again.
const MIN_NOTICE_VISIBLE: std::time::Duration = std::time::Duration::from_millis(1500);
const MAX_QUEUED_NOTICES: usize = 4;

/// How long a footer notice stays: long enough to read, by its length.
fn transient_notice_duration(text: &str) -> std::time::Duration {
    let millis = 3000 + 40 * text.chars().count() as u64;
    std::time::Duration::from_millis(millis.min(8000))
}

impl AppState {
    pub fn scroll_to_bottom(&mut self) {
        self.scroll_row = self.last_max_scroll;
    }

    /// Open the read-only usage panel, snapshotting monthly usage so the panel
    /// does not reread the usage file on every frame while it stays open.
    pub fn open_stats_modal(&mut self) {
        self.stats_usage_history = crate::sessions::get_usage_history();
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
    /// opened it remains current. Returns whether it was.
    pub(crate) fn update_command_panel_if_current(
        &mut self,
        title: &'static str,
        generation: u64,
        content: impl Into<String>,
    ) -> bool {
        if self.command_panel_generation == generation
            && let Some(panel) = self
                .command_panel
                .as_mut()
                .filter(|panel| panel.title == title)
        {
            panel.content = content.into();
            self.request_redraw();
            return true;
        }
        false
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
            || self.skills_panel.is_some()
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

    /// Show a short-lived notice in the footer. It replaces the one showing;
    /// a notice replaced before it had been readable waits its turn instead
    /// of being lost, so a result that arrives right after a key press does
    /// not swallow that key's feedback, or the other way round.
    pub fn set_transient_notice(&mut self, text: impl Into<String>) {
        let text = text.into();
        let now = std::time::Instant::now();
        self.transient_notice_queue.retain(|queued| *queued != text);
        if let Some((showing, expires)) = self.transient_notice.take()
            && showing != text
            && expires > now
            && now + transient_notice_duration(&showing) < expires + MIN_NOTICE_VISIBLE
        {
            if self.transient_notice_queue.len() == MAX_QUEUED_NOTICES {
                self.transient_notice_queue.pop_front();
            }
            self.transient_notice_queue.push_back(showing);
        }
        let expires = now + transient_notice_duration(&text);
        self.transient_notice = Some((text, expires));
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
            self.transient_notice = self.transient_notice_queue.pop_front().map(|text| {
                let expires = std::time::Instant::now() + transient_notice_duration(&text);
                (text, expires)
            });
            self.request_redraw();
            return true;
        }
        false
    }

    pub fn set_warning_notice(&mut self, text: impl Into<String>) {
        self.set_notice(text);
    }
}
