//! Active model profiles, reasoning effort, vision/context budgets, session persistence, and tool protocol resolution.

use super::AppState;

impl AppState {
    /// Turn YOLO on or off for the active session and record it with the
    /// session, so an owner that later takes the session over (a remote
    /// gateway restart, an app opening it) starts the same way.
    pub fn set_auto_confirm(&mut self, enabled: bool) {
        self.auto_confirm = enabled;
        self.record_auto_confirm();
    }

    /// Record the current YOLO setting with the active session.
    pub fn record_auto_confirm(&self) {
        crate::sessions::save_session_yolo(&self.active_session_id, self.auto_confirm);
        // The access the orchestration tools read (`orchestration/local_threads.rs`)
        // follows the switch: YOLO is Full access, and off is the safe side of it.
        crate::sessions::save_session_access(
            &self.active_session_id,
            if self.auto_confirm { "full" } else { "ask" },
        );
    }

    /// Start YOLO as recorded for the active session, or as the user's
    /// `yolo` config default when the session never set it.
    pub fn restore_auto_confirm(&mut self) {
        self.auto_confirm =
            crate::sessions::load_session_yolo(&self.active_session_id).unwrap_or(self.config.yolo);
    }

    /// Remember the active model profile and its reasoning effort for this
    /// session, so reopening or resuming it does not fall back to defaults.
    pub fn record_session_model(&self) {
        if let Some(profile) = self.active_model_profile() {
            crate::sessions::save_session_model(
                &self.active_session_id,
                rustcode_session::SessionModel {
                    profile: profile.name,
                    reasoning_effort: profile.reasoning_effort,
                    fast: self.fast_mode,
                },
            );
        }
    }

    /// Record a compaction that just rewrote the active history: the stats
    /// for `/context` and the clients, the session's metadata, and the card
    /// a client shows in the chat.
    ///
    /// The provider's last usage measured the prompt before the compaction.
    /// Kept, it went on driving the context meter and the next budget check,
    /// which added the old prompt size back on top of the compacted history
    /// (a 161k session compacted to 49k still read 168k), so it is dropped
    /// and the history is estimated until the next response measures it.
    pub fn record_compaction(
        &mut self,
        trigger: crate::app::CompactionTrigger,
        mode: crate::app::CompactionMode,
        before_tokens: usize,
        after_tokens: usize,
        messages_considered: usize,
    ) {
        let previous_count = self
            .last_compaction
            .as_ref()
            .map(|stats| stats.count)
            .unwrap_or(0);
        let stats = crate::app::CompactionStats::new(
            trigger,
            mode,
            before_tokens,
            after_tokens,
            messages_considered,
            previous_count,
        );
        self.current_token_usage = None;
        crate::data_store::record_compaction(&crate::data_store::CompactionRow {
            thread_id: self.active_session_id.clone(),
            turn_id: None,
            harness: Some(crate::harness::BUILTIN_ID.to_owned()),
            model: self.active_model_profile().map(|profile| profile.model),
            at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            duration_ms: None,
            trigger: match trigger {
                crate::app::CompactionTrigger::Auto => "auto_context",
                crate::app::CompactionTrigger::Manual => "manual",
            }
            .to_owned(),
            mode: Some(
                match mode {
                    crate::app::CompactionMode::AiSummary => "ai_summary",
                    crate::app::CompactionMode::DeterministicRecord => "deterministic_record",
                }
                .to_owned(),
            ),
            tokens_before: Some(stats.before_tokens as i64),
            tokens_after: Some(stats.after_tokens as i64),
            messages_before: Some(stats.messages_considered as i64),
            messages_after: None,
            idle_secs_before: None,
            count: Some(i64::from(stats.count)),
            success: true,
            error_kind: None,
            external_id: None,
            source: Some("rustcode".to_owned()),
        });
        crate::logger::operational_event(
            "context.compaction",
            serde_json::json!({
                "session_id": self.active_session_id,
                "trigger": stats.trigger,
                "mode": stats.mode,
                "before_tokens": stats.before_tokens,
                "after_tokens": stats.after_tokens,
                "reclaimed_tokens": stats.reclaimed_tokens,
                "count": stats.count,
            }),
        );
        let at_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
        crate::sessions::save_session_compaction(
            &self.active_session_id,
            stats.to_session_record(at_ms),
        );
        self.pending_compaction_card = Some(stats.clone());
        // The card says how it ended; a "compacting" or "failed" line before it is stale.
        self.pending_compaction_progress = None;
        self.compaction_summary_error = None;
        self.last_compaction = Some(stats);
    }

    /// Start with the compaction stats recorded for the active session, so
    /// the count goes on from where it was.
    pub fn restore_session_compaction(&mut self) {
        self.last_compaction = crate::sessions::load_session_compaction(&self.active_session_id)
            .as_ref()
            .and_then(crate::app::CompactionStats::from_session_record);
        self.pending_compaction_card = None;
        self.pending_compaction_progress = None;
        self.compaction_summary_error = None;
    }

    /// Continue with the model profile and effort recorded for the active
    /// session. A session that never set them, or whose profile no longer
    /// exists, keeps the configured defaults.
    pub fn restore_session_model(&mut self) {
        let Some(saved) = crate::sessions::load_session_model(&self.active_session_id) else {
            return;
        };
        self.apply_session_model(&saved);
    }

    pub(crate) fn apply_session_model(&mut self, saved: &rustcode_session::SessionModel) -> bool {
        let Some(profile) = self
            .config
            .models
            .iter_mut()
            .find(|profile| profile.name == saved.profile)
        else {
            return false;
        };
        profile.reasoning_effort = saved.reasoning_effort.clone();
        self.fast_mode = saved.fast;
        self.model_name = profile.model.clone();
        self.api_base_url = profile.url.clone();
        let name = profile.name.clone();
        self.config.mark_session_effort(&name);
        self.config.use_profile_for_session(name);
        true
    }

    /// Whether the active profile reaches its model over a ChatGPT plan, the
    /// only transport fast mode applies to.
    pub fn active_profile_uses_chatgpt(&self) -> bool {
        crate::network::is_chatgpt_credential(self.active_model_profile().as_ref())
    }

    /// What `/fast` reports after changing or showing the setting.
    pub fn fast_mode_notice(&self) -> String {
        let state = if self.fast_mode {
            "On: faster responses, uses your plan's usage faster."
        } else {
            "Off: standard speed."
        };
        if self.active_profile_uses_chatgpt() {
            state.to_owned()
        } else {
            format!("{state} It applies only to ChatGPT-plan models; the current model is not one.")
        }
    }

    /// Turn fast mode on or off for this session and remember it.
    pub fn set_fast_mode(&mut self, enabled: bool) {
        self.fast_mode = enabled;
        // Turning Fast on again is a new request worth reporting on.
        self.service_tier_downgrade_noticed = false;
        self.record_session_model();
    }

    /// Compare the tier a response was served at with the one requested, and
    /// tell the user once when a Fast request was served at another tier
    /// (#2608): in the footer for the TUI, and as a pending notice ACP sends.
    /// A response served at the requested tier rearms the notice, so a later
    /// downgrade is reported again.
    pub(crate) fn note_served_service_tier(
        &mut self,
        requested: Option<&serde_json::Value>,
        served: &serde_json::Value,
    ) {
        let Some(requested) = requested.filter(|tier| !tier.is_null()) else {
            return;
        };
        if requested == served {
            self.service_tier_downgrade_noticed = false;
            return;
        }
        if self.service_tier_downgrade_noticed {
            return;
        }
        self.service_tier_downgrade_noticed = true;
        let served = served.as_str().unwrap_or("another");
        let text = format!(
            "Fast mode was requested, but the provider served this response at the {served} tier."
        );
        self.pending_service_tier_notice = Some(text.clone());
        self.set_transient_notice(text);
    }

    /// Context window of the active profile, in tokens.
    pub fn active_context_window(&self) -> u32 {
        self.active_context_budget().context_window
    }

    /// `profile` as image handling must see it: without image input once its
    /// provider refused images this session.
    pub(crate) fn with_image_rejection(
        &self,
        mut profile: crate::config::ModelProfile,
    ) -> crate::config::ModelProfile {
        if self.image_rejecting_profiles.contains(&profile.name) {
            profile.supports_vision = Some(false);
        }
        profile
    }

    /// The active model writes reasoning behind bare `thought` markers.
    pub fn active_model_writes_bare_thought_markers(&self) -> bool {
        let model = self
            .active_model_profile_index()
            .map_or(self.config.default.big(), |index| {
                self.config.models[index].model.as_str()
            });
        rustcode_tool_protocol::text::model_writes_bare_thought_markers(model)
    }

    pub fn active_model_profile(&self) -> Option<crate::config::ModelProfile> {
        self.active_model_profile_index()
            .map(|index| self.config.models[index].clone())
    }

    /// Index into `config.models` of the profile requests are sent with.
    /// Settings such as reasoning effort must be read from and written to
    /// this profile: several profiles can share one base URL, so the first
    /// profile with a matching URL is not necessarily the active one.
    pub fn active_model_profile_index(&self) -> Option<usize> {
        let selected_name = self.config.default.big();
        let matching = self
            .config
            .models
            .iter()
            .enumerate()
            .filter(|(_, profile)| profile.matches_request(&self.api_base_url, &self.model_name))
            .collect::<Vec<_>>();
        if let Some((index, _)) = matching
            .iter()
            .find(|(_, profile)| profile.name == selected_name)
        {
            return Some(*index);
        }
        if matching.len() > 1
            && matching
                .iter()
                .any(|(_, profile)| profile.credential.is_some())
        {
            return None;
        }
        matching.first().map(|(index, _)| *index).or_else(|| {
            let mut candidates = self
                .config
                .models
                .iter()
                .enumerate()
                .filter(|(_, p)| p.model == self.model_name || p.name == self.model_name);
            let (index, _) = candidates.next()?;
            candidates.next().is_none().then_some(index)
        })
    }

    /// The active profile, or else the first profile on the active base URL
    /// (the legacy lookup, kept for endpoints whose model is not configured).
    pub fn active_model_profile_mut(&mut self) -> Option<&mut crate::config::ModelProfile> {
        let index = self.active_model_profile_index().or_else(|| {
            let url = self.api_base_url.as_str();
            self.config.models.iter().position(|p| p.url == url)
        })?;
        self.config.models.get_mut(index)
    }

    /// Reasoning effort of the active profile (`None` = provider default).
    pub fn active_reasoning_effort(&mut self) -> Option<String> {
        self.active_model_profile_mut()
            .and_then(|profile| profile.reasoning_effort.clone())
    }

    /// Set the active profile's reasoning effort for this session and record
    /// it there, and report whether a profile was updated. The config file
    /// keeps the effort new sessions start with.
    pub fn set_active_reasoning_effort(&mut self, effort: Option<String>) -> bool {
        let Some(profile) = self.active_model_profile_mut() else {
            return false;
        };
        profile.reasoning_effort = effort;
        let name = profile.name.clone();
        self.config.mark_session_effort(&name);
        crate::config::save_entire_config(&self.config);
        self.record_session_model();
        true
    }

    /// The effort picker's rows: the levels the profile's provider lists
    /// (OpenAI's catalog adds `xhigh`), as the macOS app offers them, else
    /// low, medium and high; then Off (`None`).
    pub fn effort_choices(profile: Option<&crate::config::ModelProfile>) -> Vec<Option<String>> {
        let mut levels: Vec<String> = profile
            .map(crate::remote::projection::reasoning_efforts)
            .unwrap_or_default()
            .into_iter()
            .filter(|effort| effort != "default")
            .collect();
        if levels.is_empty() {
            levels = vec!["low".into(), "medium".into(), "high".into()];
        }
        levels
            .into_iter()
            .map(Some)
            .chain(std::iter::once(None))
            .collect()
    }

    /// Picker row for an effort among `choices`; Off for one it does not list.
    pub fn effort_picker_index(choices: &[Option<String>], effort: Option<&str>) -> usize {
        choices
            .iter()
            .position(|choice| choice.as_deref() == effort)
            .unwrap_or(choices.len().saturating_sub(1))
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

    /// Why an image prompt cannot be answered with the current model setup, or
    /// `None` when the main model or a usable `vision_model` can see images.
    pub fn image_support_error(&self) -> Option<&'static str> {
        if self
            .active_model_profile()
            .is_some_and(|profile| profile.image_input_supported() == Some(true))
        {
            return None;
        }
        let Some(fallback) = self.vision_model_profile() else {
            return Some(
                "Select a vision-capable model or configure vision_model on the Mac before attaching images",
            );
        };
        if fallback.image_input_supported() == Some(false) {
            return Some(
                "The configured vision_model does not support images; choose a vision-capable profile on the Mac",
            );
        }
        if fallback
            .credential
            .as_ref()
            .is_some_and(crate::provider_auth::CredentialRef::is_chatgpt)
        {
            return Some(
                "Use the vision-capable ChatGPT model as the main model, or configure an API-key vision_model on the Mac",
            );
        }
        None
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

    /// Tool protocol to use when talking to `url`.
    ///
    /// A profile override wins; otherwise a provider known to implement
    /// function calling gets the structured protocol, because a call returned
    /// as data cannot be confused with prose about a call. Everything else
    /// falls back to the configured text protocol, which is what servers
    /// without function calling need. A rejected probe cannot fall back to an
    /// API-native global default, so that case uses the JSON text protocol.
    pub fn tool_protocol_for(&self, url: &str) -> crate::config::ToolProtocol {
        let pinned = self
            .config
            .models
            .iter()
            .find(|profile| profile.url == url)
            .and_then(|profile| profile.tool_protocol);
        self.resolve_tool_protocol(url, pinned)
    }

    /// The protocol for `url` given the profile's own pin, if any.
    fn resolve_tool_protocol(
        &self,
        url: &str,
        pinned: Option<crate::config::ToolProtocol>,
    ) -> crate::config::ToolProtocol {
        if let Some(protocol) = pinned {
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
    /// Only its own profile's pin counts: several profiles can share one
    /// server URL, and another model's pin there is no evidence for this one.
    pub fn active_tool_protocol(&self) -> crate::config::ToolProtocol {
        match self.active_model_profile_index() {
            Some(index) => self
                .resolve_tool_protocol(&self.api_base_url, self.config.models[index].tool_protocol),
            None => self.tool_protocol_for(&self.api_base_url),
        }
    }

    /// Pin the active profile's tool protocol and save it, so it outlives the
    /// session and survives model switches. Without a matching profile it
    /// becomes the fallback for every model. Returns the profile's name.
    pub fn set_active_tool_protocol(
        &mut self,
        protocol: crate::config::ToolProtocol,
    ) -> Option<String> {
        let name = match self.active_model_profile_index() {
            Some(index) => {
                let profile = &mut self.config.models[index];
                profile.tool_protocol = Some(protocol);
                Some(profile.name.clone())
            }
            None => {
                self.config.tool_protocol = protocol;
                None
            }
        };
        crate::config::save_entire_config(&self.config);
        name
    }
}
