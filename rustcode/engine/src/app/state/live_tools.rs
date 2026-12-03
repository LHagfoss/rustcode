//! Live tool call tracking, speculative previews, and streaming tool output.

use super::models::MAX_LIVE_TOOL_OUTPUT_BYTES;
use super::{AppState, LiveToolCall, LiveToolFinish, LiveToolOutputChunk};
use std::sync::Arc;

impl AppState {
    /// Add a live tool projection for the TUI without changing canonical
    /// conversation history or provider-facing state.
    pub fn begin_live_tool_call(
        &mut self,
        provider_call_id: Option<&str>,
        tool_name: &str,
        arguments: &serde_json::Value,
    ) -> String {
        let (action, target) = crate::app::activity::summarize_tool_call(tool_name, arguments);
        let cwd = arguments
            .get("cwd")
            .and_then(serde_json::Value::as_str)
            .map(|cwd| rustcode_core::activity::sanitize_tool_parameter(cwd, 160));
        let summary = live_call_summary(arguments);
        if let Some(call) = Arc::make_mut(&mut self.live_tool_calls)
            .iter_mut()
            .find(|call| {
                !call.execution_started
                    && match provider_call_id {
                        Some(call_id) => call.provider_call_id.as_deref() == Some(call_id),
                        // Text protocols do not provide a stable call id. Keep
                        // one speculative projection for the whole response;
                        // the final tool name/arguments replace the preview as
                        // the stream becomes authoritative.
                        None => call.provider_call_id.is_none(),
                    }
            })
        {
            call.tool_name = tool_name.to_owned();
            call.action = action;
            call.target = target;
            call.cwd = cwd;
            call.summary = summary;
            call.execution_started = true;
            call.started_at = std::time::Instant::now();
            let key = call.key.clone();
            self.request_redraw();
            return key;
        }

        let sequence = self.live_tool_call_sequence;
        self.live_tool_call_sequence = self.live_tool_call_sequence.saturating_add(1);
        let key = match provider_call_id {
            Some(call_id) => format!("provider:{call_id}:{sequence}"),
            None => format!("local:{sequence}"),
        };
        let mut call = LiveToolCall::new(
            key.clone(),
            provider_call_id.map(str::to_owned),
            tool_name,
            action,
            target,
        );
        call.cwd = cwd;
        call.summary = summary;
        Arc::make_mut(&mut self.live_tool_calls).push(call);
        self.request_redraw();
        key
    }

    /// Update or project a speculative live tool call during stream reception
    /// so partial arguments (e.g. TargetFile, CommandLine, Query) render live.
    pub fn update_speculative_live_tool_call(
        &mut self,
        provider_call_id: Option<&str>,
        tool_name: &str,
        arguments: &serde_json::Value,
    ) {
        if tool_name.is_empty() {
            return;
        }
        let (action, target) = crate::app::activity::summarize_tool_call(tool_name, arguments);
        self.update_speculative_live_tool_call_with_summary(
            provider_call_id,
            tool_name,
            action,
            target,
            live_call_summary(arguments),
        );
    }

    /// Project a native text-protocol call before its arguments identify a
    /// target. Fenced calls retain their existing target-based visibility.
    pub fn update_speculative_native_tool_call(
        &mut self,
        tool_name: &str,
        arguments: &serde_json::Value,
    ) {
        if tool_name.is_empty() {
            return;
        }
        let (mut action, mut target) =
            crate::app::activity::summarize_tool_call(tool_name, arguments);
        if target.is_empty() || target == "?" {
            action = "Calling".to_owned();
            target = crate::tools::mcp_tool_display_name(tool_name)
                .unwrap_or_else(|| tool_name.to_owned());
        }
        self.update_speculative_live_tool_call_with_summary(
            None,
            tool_name,
            action,
            target,
            live_call_summary(arguments),
        );
    }

    fn update_speculative_live_tool_call_with_summary(
        &mut self,
        provider_call_id: Option<&str>,
        tool_name: &str,
        action: String,
        target: String,
        summary: Option<String>,
    ) {
        if let Some(call) = Arc::make_mut(&mut self.live_tool_calls)
            .iter_mut()
            .find(|call| {
                !call.execution_started
                    && match provider_call_id {
                        Some(call_id) => call.provider_call_id.as_deref() == Some(call_id),
                        // A provider-less projection represents the one
                        // textual call allowed in the current model turn.
                        // Reuse it even if the streamed tool name changes;
                        // structured calls retain independent provider IDs.
                        None => call.provider_call_id.is_none(),
                    }
            })
        {
            call.tool_name = tool_name.to_owned();
            call.action = action;
            call.target = target;
            // A streamed `summary` names the call before it runs.
            call.summary = summary;
            self.request_redraw();
            return;
        }

        let sequence = self.live_tool_call_sequence;
        self.live_tool_call_sequence = self.live_tool_call_sequence.saturating_add(1);
        let key = match provider_call_id {
            Some(call_id) => format!("provider:{call_id}:{sequence}"),
            None => format!("local:{sequence}"),
        };
        let mut call = LiveToolCall::new(
            key,
            provider_call_id.map(str::to_owned),
            tool_name,
            action,
            target,
        );
        call.execution_started = false;
        call.summary = summary;
        Arc::make_mut(&mut self.live_tool_calls).push(call);
        self.request_redraw();
    }

    /// Append bounded command output to one presentation-only live tool cell.
    /// `stderr` is retained so failures can be styled independently while the
    /// canonical tool result continues to own the complete bounded payload.
    pub fn append_live_tool_output(&mut self, key: &str, bytes: &[u8], stderr: bool) {
        if bytes.is_empty() {
            return;
        }
        let Some(call) = Arc::make_mut(&mut self.live_tool_calls)
            .iter_mut()
            .find(|call| call.key == key)
        else {
            return;
        };
        let text = String::from_utf8_lossy(bytes);
        if let Some(last) = call.output.back_mut()
            && last.stderr == stderr
        {
            last.text.push_str(&text);
        } else {
            call.output.push_back(LiveToolOutputChunk {
                stderr,
                text: text.into_owned(),
            });
        }

        let mut retained = call
            .output
            .iter()
            .map(|chunk| chunk.text.len())
            .sum::<usize>();
        while retained > MAX_LIVE_TOOL_OUTPUT_BYTES && call.output.len() > 1 {
            if let Some(removed) = call.output.pop_front() {
                retained = retained.saturating_sub(removed.text.len());
                call.omitted_output_bytes =
                    call.omitted_output_bytes.saturating_add(removed.text.len());
            }
        }
        if retained > MAX_LIVE_TOOL_OUTPUT_BYTES
            && let Some(chunk) = call.output.front_mut()
        {
            let remove = retained - MAX_LIVE_TOOL_OUTPUT_BYTES;
            let mut boundary = remove.min(chunk.text.len());
            while boundary < chunk.text.len() && !chunk.text.is_char_boundary(boundary) {
                boundary += 1;
            }
            chunk.text.drain(..boundary);
            call.omitted_output_bytes = call.omitted_output_bytes.saturating_add(boundary);
        }
        self.request_redraw();
    }

    /// Finish one live tool projection. The completed semantic result is
    /// persisted separately as the normal `ChatMessage` tool result.
    ///
    /// While a turn is executing a batch the projection is kept and marked
    /// finished, so its row holds its place until the whole batch is recorded;
    /// removing it at once made rows vanish and reappear together.
    pub fn finish_live_tool_call(&mut self, key: &str, success: bool) {
        let Some(position) = self
            .live_tool_calls
            .iter()
            .position(|live_call| live_call.key == key)
        else {
            return;
        };
        let calls = Arc::make_mut(&mut self.live_tool_calls);
        if self.retain_finished_live_tool_calls {
            let call = &mut calls[position];
            call.finished = Some(models::LiveToolFinish {
                success,
                elapsed: call.started_at.elapsed(),
            });
        } else {
            calls.remove(position);
        }
        self.request_redraw();
    }

    /// Keep finished projections until [`Self::clear_finished_live_tool_calls`].
    pub fn retain_finished_live_tool_calls(&mut self) {
        self.retain_finished_live_tool_calls = true;
    }

    /// Drop the projections of calls whose results are now in history.
    pub fn clear_finished_live_tool_calls(&mut self) {
        self.retain_finished_live_tool_calls = false;
        let before = self.live_tool_calls.len();
        if self
            .live_tool_calls
            .iter()
            .any(|call| call.finished.is_some())
        {
            Arc::make_mut(&mut self.live_tool_calls).retain(|call| call.finished.is_none());
        }
        if self.live_tool_calls.len() != before {
            self.request_redraw();
        }
    }

    /// Remove projections left by cancellation or an interrupted turn.
    pub fn clear_live_tool_calls(&mut self) {
        self.retain_finished_live_tool_calls = false;
        if !self.live_tool_calls.is_empty() {
            Arc::make_mut(&mut self.live_tool_calls).clear();
            self.request_redraw();
        }
    }

    /// Drop not-yet-started projections (e.g. scheduler-deferred calls) so a
    /// completed or rescheduled batch cannot linger under an active group.
    /// Executing calls are left untouched (#1495).
    pub fn clear_speculative_live_tool_calls(&mut self) {
        let before = self.live_tool_calls.len();
        Arc::make_mut(&mut self.live_tool_calls).retain(|call| call.execution_started);
        if self.live_tool_calls.len() != before {
            self.request_redraw();
        }
    }

    /// Clear all render-only state left by a cancelled or interrupted turn.
    pub fn clear_active_turn_projection(&mut self) {
        self.current_user_wait_started_at = None;
        self.clear_current_response();
        self.clear_live_tool_calls();
        self.running_tools.clear();
        self.current_token_usage = None;
        self.current_turn_token_usage = None;
        self.current_round_token_usage = None;
        self.current_round_estimated_input_tokens = 0;
        self.current_round_estimated_output_tokens = 0;
        self.current_provider_request_prompt_estimate = 0;
        self.current_turn_token_usage_is_estimated = false;
        self.token_usage_in_flight = false;
        self.provider_request_in_flight = false;
        self.stream_tracker = None;
        self.turn_progress_at = None;
        self.generation_start_time = None;
        self.current_turn_started_at = None;
        self.request_redraw();
    }

    /// Drop the calls the scheduler is holding for a later round (#1590).
    /// Nothing owed to the model survives the turn that queued it, so a
    /// session switch, a cancellation, and a turn that ends before draining
    /// all release the batch here.
    pub fn clear_deferred_tool_calls(&mut self) {
        self.deferred_tool_calls.clear();
    }

    pub fn move_tool_confirmation_selection(&mut self, direction: i8) {
        let max = self
            .pending_tool_confirmation
            .as_ref()
            .filter(|items| {
                items.len() == 1
                    && (items[0].rememberable_prefix.is_some()
                        || items[0].forbidden_prefix.is_some())
            })
            .map_or(1, |items| {
                1 + items[0].rememberable_prefix.is_some() as usize
                    + items[0].forbidden_prefix.is_some() as usize
            });
        self.tool_confirmation_selected = if direction < 0 {
            self.tool_confirmation_selected.saturating_sub(1)
        } else {
            (self.tool_confirmation_selected + 1).min(max)
        };
        self.request_redraw();
    }
}

/// The `summary` a call's arguments carry, bounded for a one-line row.
fn live_call_summary(arguments: &serde_json::Value) -> Option<String> {
    crate::tools::call_summary(arguments)
        .map(|summary| rustcode_core::activity::sanitize_tool_parameter(summary, 120))
}
