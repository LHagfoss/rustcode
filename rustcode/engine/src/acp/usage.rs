//! Context and token usage over ACP. The standard `usage_update` carries the
//! context window (`used` / `size`); RustCode's session token totals ride in
//! `_meta.rustcode`, since the update has no fields for them. The engine
//! does not price requests, so `cost` stays unset.

use agent_client_protocol::schema::v1::{SessionUpdate, UsageUpdate};

use crate::provider_auth::claude_usage::{Freshness, usage};

/// Bumped when the `_meta.rustcode` usage fields change incompatibly.
pub(crate) const USAGE_META_VERSION: u32 = 1;

/// The session's context and token usage as the TUI footer reports it.
///
/// `used` is the prompt the provider counted for the latest request; with no
/// current request (a freshly loaded session) it is estimated from the active
/// history instead of reusing a saved request's usage, which a compaction may
/// have made stale. Input and output totals sum the usage recorded on each
/// assistant message; input re-counts the conversation on every request, so
/// it is what a provider bills and far larger than the context in use.
pub(crate) fn usage_update(state: &crate::app::AppState) -> SessionUpdate {
    // Built once: it scans the skill folders and rebuilds the system prompt,
    // with the session lock held.
    let breakdown = crate::controller::ContextBreakdown::from_state(state);
    let (used, estimated) = match state.current_token_usage.as_ref() {
        Some(usage) => (u64::from(usage.prompt_tokens), false),
        None => {
            let chars: usize = state
                .history
                .iter()
                .map(|message| message.content.len())
                .sum();
            // The system prompt, tools and skills ride on every request too.
            let overhead = breakdown.system_prompt_tokens
                + breakdown.system_tools_tokens
                + breakdown.skills_tokens;
            ((chars / 4 + overhead) as u64, true)
        }
    };
    let size = u64::from(state.active_context_window());
    let (mut input, mut output, mut cached, mut responses) = (0u64, 0u64, 0u64, 0u64);
    for usage in state
        .history
        .iter()
        .filter(|message| message.role == "assistant")
        .filter_map(|message| message.token_usage.as_ref())
    {
        input += u64::from(usage.prompt_tokens);
        output += u64::from(usage.completion_tokens);
        cached += u64::from(usage.cached_tokens.unwrap_or(0));
        responses += 1;
    }
    let mut meta = serde_json::Map::new();
    meta.insert(
        "rustcode".to_owned(),
        serde_json::json!({
            "kind": "usage",
            "version": USAGE_META_VERSION,
            "estimated": estimated,
            "inputTokens": input,
            "outputTokens": output,
            "cachedTokens": cached,
            "responses": responses,
            "context": context_breakdown_json(state, &breakdown),
        }),
    );
    SessionUpdate::UsageUpdate(UsageUpdate::new(used, size).meta(meta))
}

/// Bumped when the `_meta.rustcode` context fields change incompatibly.
/// v2 adds the `compaction` object and the compacted-history category.
pub(crate) const CONTEXT_META_VERSION: u32 = 2;

/// The `/context` breakdown as data, for clients that draw it themselves.
/// Category names and order match the TUI legend. `reserves` is null when the
/// active profile's reserves do not describe the window in view.
pub(crate) fn context_breakdown(state: &crate::app::AppState) -> serde_json::Value {
    context_breakdown_json(
        state,
        &crate::controller::ContextBreakdown::from_state(state),
    )
}

fn context_breakdown_json(
    state: &crate::app::AppState,
    breakdown: &crate::controller::ContextBreakdown,
) -> serde_json::Value {
    let categories = crate::controller::CONTEXT_CATEGORY_LABELS
        .iter()
        .zip(breakdown.category_tokens())
        .zip(breakdown.items.iter())
        .map(|((name, tokens), items)| {
            let items = items
                .iter()
                .map(|item| serde_json::json!({"name": item.name, "tokens": item.tokens}))
                .collect::<Vec<_>>();
            serde_json::json!({"name": name, "tokens": tokens, "items": items})
        })
        .collect::<Vec<_>>();
    // The built-in harness compacts when the history reaches the model
    // profile's safe allowance, so the bar can mark that point. An external
    // harness reports no such threshold and gets null.
    let budget = state.active_context_budget();
    let compact_at = (budget.history_tokens > 0 && budget.history_tokens < budget.context_window)
        .then(|| serde_json::json!({"tokens": budget.history_tokens}));
    serde_json::json!({
        "version": CONTEXT_META_VERSION,
        "model": state.active_model_profile().map(|profile| profile.name),
        "window": breakdown.context_window,
        "used": breakdown.current_usage.used_tokens,
        "estimated": breakdown.current_usage.source
            == crate::controller::ContextUsageSource::HistoryEstimate,
        "free": breakdown.remaining_tokens,
        "compactAt": compact_at,
        "categories": categories,
        "compaction": breakdown.compaction.as_ref().map(|stats| serde_json::json!({
            "trigger": stats.trigger,
            "mode": stats.mode,
            "beforeTokens": stats.before_tokens,
            "afterTokens": stats.after_tokens,
            "reclaimedTokens": stats.reclaimed_tokens,
            "messagesConsidered": stats.messages_considered,
            "count": stats.count,
        })),
        "reserves": breakdown.configured_guards.map(|guards| serde_json::json!({
            "output": guards.output_tokens,
            "thinking": guards.thinking_tokens,
            "tools": guards.tool_tokens,
            "safety": guards.safety_tokens,
            "providerOverhead": guards.provider_framing_tokens,
        })),
    })
}

/// Bumped when the `_meta.rustcode` compaction card fields change
/// incompatibly.
pub(crate) const COMPACTION_META_VERSION: u32 = 1;

/// The chat's compaction card: a reply chunk whose text says what happened,
/// for a client that does not draw the card, and whose
/// `_meta.rustcode.kind == "compaction"` carries the numbers and the summary
/// the model now works from. `stats` is `None` for a replayed compaction the
/// session has no record of. `text` replaces the default one-line notice.
pub(crate) fn compaction_card(
    stats: Option<&crate::app::CompactionStats>,
    summary: Option<&str>,
    text: Option<String>,
) -> SessionUpdate {
    use agent_client_protocol::schema::v1::{ContentBlock, ContentChunk, TextContent};
    let text = text.unwrap_or_else(|| match stats {
        Some(stats) => format!(
            "History compacted: reduced context from {} to {} tokens.",
            stats.before_tokens, stats.after_tokens
        ),
        None => "History compacted.".to_owned(),
    });
    let mut meta = serde_json::Map::new();
    meta.insert(
        "rustcode".to_owned(),
        serde_json::json!({
            "kind": "compaction",
            "version": COMPACTION_META_VERSION,
            "phase": "completed",
            "trigger": stats.map(|stats| stats.trigger),
            "mode": stats.map(|stats| stats.mode),
            "beforeTokens": stats.map(|stats| stats.before_tokens),
            "afterTokens": stats.map(|stats| stats.after_tokens),
            "reclaimedTokens": stats.map(|stats| stats.reclaimed_tokens),
            "count": stats.map(|stats| stats.count),
            "summary": summary,
        }),
    );
    SessionUpdate::AgentMessageChunk(
        ContentChunk::new(ContentBlock::Text(TextContent::new(text))).meta(meta),
    )
}

/// Where a compaction is, before there is a card: running, or ended without
/// compacting. The client shows `Compacting context…` for `started` and
/// replaces it with the completed card (`phase: "completed"`) or, for
/// `failed`, an error line saying why. A client that does not know `phase`
/// reads this as a compaction card with the text, as before.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CompactionPhase {
    Started,
    Failed,
    Skipped,
}

pub(crate) fn compaction_progress_card(phase: CompactionPhase, text: String) -> SessionUpdate {
    use agent_client_protocol::schema::v1::{ContentBlock, ContentChunk, TextContent};
    let phase = match phase {
        CompactionPhase::Started => "started",
        CompactionPhase::Failed => "failed",
        CompactionPhase::Skipped => "skipped",
    };
    let mut meta = serde_json::Map::new();
    meta.insert(
        "rustcode".to_owned(),
        serde_json::json!({
            "kind": "compaction",
            "version": COMPACTION_META_VERSION,
            "phase": phase,
        }),
    );
    SessionUpdate::AgentMessageChunk(
        ContentChunk::new(ContentBlock::Text(TextContent::new(text))).meta(meta),
    )
}

/// `_meta` for the `/context` reply chunk: the breakdown beside the Markdown.
pub(crate) fn context_reply_meta(
    state: &crate::app::AppState,
) -> serde_json::Map<String, serde_json::Value> {
    let mut meta = serde_json::Map::new();
    meta.insert(
        "rustcode".to_owned(),
        serde_json::json!({
            "kind": "context",
            "version": CONTEXT_META_VERSION,
            "context": context_breakdown(state),
        }),
    );
    meta
}

/// `_rustcode/usage/limits`: the plan's short and long usage windows for the
/// session's account, or null when none are known. The app asks when a turn
/// ends and when its meter is hovered, so a slow source never holds a turn.
#[derive(
    Debug, Clone, serde::Serialize, serde::Deserialize, agent_client_protocol::JsonRpcRequest,
)]
#[request(method = "_rustcode/usage/limits", response = serde_json::Value)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageLimitsRequest {
    pub session_id: String,
}

/// Answer `_rustcode/usage/limits`. A ChatGPT sign-in reports no windows
/// itself; the Codex CLI's are read then (cached a minute) and kept.
pub(crate) async fn limits(
    state: &std::sync::Arc<tokio::sync::Mutex<crate::app::AppState>>,
) -> serde_json::Value {
    let (known, chatgpt) = {
        let state = state.lock().await;
        let chatgpt = state.active_model_profile().is_some_and(|profile| {
            profile
                .credential
                .as_ref()
                .is_some_and(|binding| binding.is_chatgpt())
        });
        (state.provider_rate_limits.clone(), chatgpt)
    };
    let limits = if chatgpt {
        // The native harness's ChatGPT profile signs in with the Mac's own
        // `~/.codex`; a Codex thread on a named account is read per thread.
        match crate::provider_auth::codex_usage::rate_limits(None).await {
            Some(limits) => {
                state.lock().await.provider_rate_limits = Some(limits.clone());
                Some(limits)
            }
            None => known,
        }
    } else {
        known
    };
    limits_json(limits.as_ref(), if chatgpt { "codex" } else { "provider" })
}

/// The harness of a thread that runs on another agent than RustCode's own
/// (its record names one), else None.
pub(crate) fn external_harness(session_id: &str) -> Option<String> {
    crate::harness::store::load(session_id)
        .map(|record| record.harness)
        .filter(|harness| harness != "rustcode")
}

/// The `CODEX_HOME` of the named account a thread on another harness runs on,
/// else None: the harness's own login (`~/.codex` for Codex), or no account at
/// all, which read the same login and so share one answer.
pub(crate) fn account_home(session_id: &str, harness: &str) -> Option<std::path::PathBuf> {
    let record = crate::harness::store::load(session_id)?;
    let dir = crate::harness::session::account_config_dir(&record, harness)?;
    // The Mac's own login runs with no variable at all, so it is the same read.
    (!crate::harness::config::is_default_dir(harness, &dir)).then_some(dir)
}

/// `_rustcode/usage/limits` for a thread on another harness: the Codex CLI's
/// windows of the login in `home` (the Mac's own `~/.codex` for `None`), and
/// Claude Code's where reading them asks nothing of the user. A login's numbers
/// are its own: the account the thread runs on, never another home's.
pub(crate) async fn harness_limits(
    harness: &str,
    home: Option<&std::path::Path>,
    model: Option<&str>,
) -> serde_json::Value {
    match harness {
        #[cfg(unix)]
        "antigravity" => {
            let read = crate::provider_auth::antigravity_usage::read_cached(false).await;
            let limits = read
                .and_then(Result::ok)
                .and_then(|rows| antigravity_limits(&rows, model));
            limits_json(limits.as_ref(), "antigravity")
        }
        "codex" => {
            let limits = crate::provider_auth::codex_usage::rate_limits(home).await;
            limits_json(limits.as_ref(), "codex")
        }
        "claude-code" if claude_limits_without_asking() => {
            use crate::provider_auth::claude_usage::{Freshness, usage};
            let read = usage(home, Freshness::Cached).await;
            limits_json(claude_limits(&read).as_ref(), "claude-code")
        }
        _ => serde_json::Value::Null,
    }
}

/// The model a thread on another harness runs, as its record names it.
pub(crate) fn external_model(session_id: &str) -> Option<String> {
    crate::harness::store::load(session_id)
        .and_then(|record| record.model)
        .filter(|model| !model.is_empty())
}

/// Antigravity's quota for the group `model` draws on: Gemini models share
/// one group and the other providers' models another (`agy --print /usage`).
/// A thread with no model runs Gemini, Antigravity's default. The group's
/// 5-hour window comes first and its weekly one second, as the meter reads
/// them; null when the report has neither for that group.
#[cfg_attr(not(unix), allow(dead_code))]
fn antigravity_limits(
    rows: &[serde_json::Value],
    model: Option<&str>,
) -> Option<crate::provider_auth::ProviderRateLimits> {
    let gemini = model.is_none_or(|model| model.to_ascii_lowercase().starts_with("gemini"));
    let in_group = |row: &&serde_json::Value| {
        let label = row["label"].as_str().unwrap_or_default();
        let group = label.split(" · ").next().unwrap_or_default();
        group.to_ascii_lowercase().contains("gemini") == gemini
    };
    let window = |minutes: u64| {
        rows.iter()
            .filter(in_group)
            .find(|row| row["windowMinutes"].as_u64() == Some(minutes))
            .and_then(|row| {
                Some(crate::provider_auth::RateLimitWindow {
                    used_percent: row["usedPercent"].as_f64()?,
                    window_minutes: Some(minutes),
                    resets_at: row["resetsAt"].as_i64(),
                })
            })
    };
    let limits = crate::provider_auth::ProviderRateLimits {
        primary: window(300),
        secondary: window(10_080),
    };
    (limits.primary.is_some() || limits.secondary.is_some()).then_some(limits)
}

/// Whether a thread's own limits call may read Claude Code's sign-in. On macOS
/// it is in the Keychain, which can prompt, so the app reads it only through
/// `_rustcode/usage/plans` after the user chose to. Elsewhere it is
/// `<config dir>/.credentials.json`, read like any file. That is what lets a
/// Mac show the plan of a Claude Code thread running on a paired Linux machine:
/// its plans call only ever reaches the Mac's own engine and sign-in.
fn claude_limits_without_asking() -> bool {
    !cfg!(target_os = "macos")
}

/// Claude's plan windows as the two a limits answer carries: the 5-hour window
/// first and the weekly one second, as the composer's meter reads them. A
/// failed read, or one with neither window, is no numbers (null).
fn claude_limits(
    read: &crate::provider_auth::claude_usage::ClaudeUsage,
) -> Option<crate::provider_auth::ProviderRateLimits> {
    use crate::provider_auth::claude_usage::ClaudeUsage;
    let ClaudeUsage::Windows { windows, .. } = read else {
        return None;
    };
    let labelled = |label: &str| {
        windows
            .iter()
            .find(|w| w.label == label)
            .map(|w| w.window.clone())
    };
    let limits = crate::provider_auth::ProviderRateLimits {
        primary: labelled("5-hour"),
        secondary: labelled("Weekly"),
    };
    (limits.primary.is_some() || limits.secondary.is_some()).then_some(limits)
}

/// `_rustcode/usage/plans`: every subscription this machine is signed in to,
/// with its windows, for Settings › Usage. Needs no session. Claude's numbers
/// come from Claude Code's sign-in, which on macOS is in the Keychain, so it is
/// read only when the app asks for it (`claude: true`) after the user chose to.
#[derive(
    Debug, Clone, serde::Serialize, serde::Deserialize, agent_client_protocol::JsonRpcRequest,
)]
#[request(method = "_rustcode/usage/plans", response = serde_json::Value)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsagePlansRequest {
    /// Read the machine's Antigravity CLI quota for Settings › Usage.
    #[serde(default)]
    pub antigravity: bool,
    #[serde(default)]
    pub claude: bool,
    /// Read each named Claude account's own sign-in too. Only an explicit
    /// look in Settings › Usage asks for that: an unseen Keychain item can
    /// raise a macOS prompt.
    #[serde(default)]
    pub claude_accounts: bool,
    /// Read only this named Claude account's own sign-in, and nothing else: the
    /// app asks for the account of the thread on screen, so one Keychain item at
    /// a time is read in the background. Independent of `claude`, so a default
    /// login that is not read (or is signed out) does not keep the account's
    /// numbers away. An id that names no account of the config reads nothing.
    #[serde(default)]
    pub claude_account: Option<String>,
    /// Read every Claude login again instead of the last answer, even one under
    /// a minute old. Only Settings › Usage's Refresh sends it, which is how a
    /// sign-in renewed in Claude Code is seen at once rather than after the
    /// cache's minute or a paused background read.
    #[serde(default)]
    pub force: bool,
}

/// The named Claude accounts a request reads, in row order: every one on an
/// explicit look (Settings › Usage), else only the id the app named. Accounts
/// of other harnesses, and an id that names none, are not read at all.
pub(crate) fn named_claude_accounts<'a>(
    request: &UsagePlansRequest,
    known: &'a [crate::harness::config::HarnessAccount],
) -> Vec<&'a crate::harness::config::HarnessAccount> {
    let accounts = known
        .iter()
        .filter(|account| account.harness == "claude-code");
    if request.claude && request.claude_accounts {
        accounts.collect()
    } else {
        match request.claude_account.as_deref() {
            Some(id) => accounts.filter(|account| account.id == id).collect(),
            None => Vec::new(),
        }
    }
}

/// The named Codex accounts a request reads, in row order. Codex reads its
/// local `CODEX_HOME/auth.json` without any Keychain prompt, so every named
/// login is read alongside the default `~/.codex` login.
pub(crate) fn named_codex_accounts<'a>(
    known: &'a [crate::harness::config::HarnessAccount],
) -> Vec<&'a crate::harness::config::HarnessAccount> {
    known
        .iter()
        .filter(|account| account.harness == "codex")
        .collect()
}

/// Answer `_rustcode/usage/plans`: `{plans: [{id, name, status, plan?, error?,
/// reason?, asOf?, windows: [{label, usedPercent, windowMinutes, resetsAt}]}]}`,
/// where status is `ok`, `signedOut`, `notInstalled`, `unavailable` or
/// `notAsked`, a `ok` row's `asOf` is when the numbers were read when they are
/// the last ones RustCode recorded rather than a read now (their access token
/// lapsed), and an `unavailable` Claude row's `reason` is `expired`, `refused`,
/// `forbidden`, `denied` or `transient` (see `claude_usage::NoUsage`).
pub(crate) async fn plans(request: UsagePlansRequest) -> serde_json::Value {
    let force = request.force;
    plans_forcing_antigravity(request, force).await
}

/// `plans`, with Antigravity's own read forced or not apart from the rest: a
/// paired computer's Refresh reads `agy` again without forcing a Claude read.
async fn plans_forcing_antigravity(
    request: UsagePlansRequest,
    force_antigravity: bool,
) -> serde_json::Value {
    let antigravity = async {
        if request.antigravity {
            #[cfg(unix)]
            return crate::provider_auth::antigravity_usage::plan(force_antigravity).await;
        }
        None::<serde_json::Value>
    };
    let (mut plans, antigravity) = tokio::join!(subscription_plans(&request), antigravity);
    plans.extend(antigravity);
    let observations = plans.clone();
    let _ = tokio::task::spawn_blocking(move || {
        crate::data_store::quota::record(&observations);
    });
    serde_json::json!({ "plans": plans })
}

/// `_rustcode/usage/shared`: the plans a paired computer may read here, so
/// its app shows this machine's subscriptions while their own copy of the
/// sign-in has lapsed (a server where every thread runs keeps its tokens fresh,
/// a Mac that only drives it does not). Numbers only: no token or sign-in
/// leaves this machine. Claude Code's logins are read only where that asks
/// nothing of the user (`claude_limits_without_asking`): on macOS the Keychain
/// can prompt, and a prompt nobody at that Mac asked for must never appear.
#[derive(
    Debug, Clone, serde::Serialize, serde::Deserialize, agent_client_protocol::JsonRpcRequest,
)]
#[request(method = "_rustcode/usage/shared", response = serde_json::Value)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageSharedRequest {
    /// Settings › Usage's Refresh on the paired computer: read the Antigravity
    /// CLI again now. Only `agy`'s local report: Claude and Codex stay on the
    /// engine's minute of cache, so a paired device never forces those reads.
    #[serde(default)]
    pub force: bool,
}

/// Answer `_rustcode/usage/shared`: the `_rustcode/usage/plans` rows for the
/// Codex login, Antigravity (when installed), and — where reading asks nothing —
/// every Claude login, from the engine's minute of cache (Antigravity read again
/// when `force`).
pub(crate) async fn shared_plans(request: UsageSharedRequest) -> serde_json::Value {
    plans_forcing_antigravity(
        shared_request(claude_limits_without_asking()),
        request.force,
    )
    .await
}

/// What a paired computer's read asks of `plans`: never forced, Antigravity
/// from its cache (non-interactive, browser launchers suppressed), and Claude
/// only when `claude` (no Keychain behind it).
fn shared_request(claude: bool) -> UsagePlansRequest {
    UsagePlansRequest {
        antigravity: true,
        claude,
        claude_accounts: claude,
        claude_account: None,
        force: false,
    }
}

async fn subscription_plans(request: &UsagePlansRequest) -> Vec<serde_json::Value> {
    use crate::provider_auth::codex_usage::{CodexUsageError, read_with_freshness};
    let freshness = if request.force {
        Freshness::Now
    } else {
        Freshness::Cached
    };
    let known = crate::harness::config::config_dir()
        .map(|dir| crate::harness::config::load_accounts_in(&dir))
        .unwrap_or_default();
    let default_codex = read_with_freshness(None, request.force).await;
    let default_codex_fp = codex_fingerprint(None);
    let codex_not_installed = matches!(default_codex, Err(CodexUsageError::NotInstalled));
    let named_codex = named_reads(
        named_codex_accounts(&known),
        Some(&default_codex),
        freshness,
        |dir, freshness| async move {
            if codex_not_installed {
                return Err(CodexUsageError::NotInstalled);
            }
            read_with_freshness(dir.as_deref(), matches!(freshness, Freshness::Now)).await
        },
    )
    .await;
    let mut codex_rows = Vec::with_capacity(1 + named_codex.len());
    let mut default_codex_row = codex_row("codex", "ChatGPT", None, default_codex.as_ref());
    attach_fingerprint(&mut default_codex_row, default_codex_fp.clone());
    codex_rows.push(default_codex_row);
    for (account, read) in &named_codex {
        let mut row = codex_row(
            &format!("codex:{}", account.id),
            account.display_name(),
            Some(&account.id),
            read.as_ref(),
        );
        let dir = account.resolved_dir();
        let fp = if crate::harness::config::is_default_dir(&account.harness, &dir) {
            default_codex_fp.clone().or_else(|| codex_fingerprint(None))
        } else {
            codex_fingerprint(Some(&dir))
        };
        attach_fingerprint(&mut row, fp);
        codex_rows.push(row);
    }
    let default = if request.claude {
        Some(usage(None, freshness).await)
    } else {
        None
    };
    let named = named_reads(
        named_claude_accounts(request, &known),
        default.as_ref(),
        freshness,
        |dir, freshness| async move { usage(dir.as_deref(), freshness).await },
    )
    .await;
    let default_asked = default.is_some();
    let default_fp = if default_asked {
        claude_fingerprint(None)
    } else {
        None
    };
    let mut plans = plans_answer(default, &named, codex_rows);
    if default_asked {
        attach_fingerprint(&mut plans[0], default_fp.clone());
    }
    for (idx, (account, _)) in named.iter().enumerate() {
        let dir = account.resolved_dir();
        let fp = if crate::harness::config::is_default_dir(&account.harness, &dir) {
            default_fp.clone().or_else(|| claude_fingerprint(None))
        } else {
            claude_fingerprint(Some(&dir))
        };
        if let Some(row) = plans.get_mut(1 + idx) {
            attach_fingerprint(row, fp);
        }
    }
    plans
}

/// Attaches a non-PII account fingerprint to a plan row when known, so paired
/// machines can deduplicate the same subscription without sharing credentials.
fn attach_fingerprint(row: &mut serde_json::Value, fingerprint: Option<String>) {
    if let Some(fp) = fingerprint {
        row["fingerprint"] = serde_json::Value::String(fp);
    }
}

/// A short deterministic hash of a provider's stable account identifier.
/// Never carries emails, tokens, or raw UUIDs across the wire.
fn hash_fingerprint(harness: &str, raw: &str) -> String {
    use sha2::Digest;
    let mut hasher = sha2::Sha256::new();
    hasher.update(harness.as_bytes());
    hasher.update(b":");
    hasher.update(raw.as_bytes());
    let digest = hasher.finalize();
    digest
        .iter()
        .take(8)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn claude_fingerprint_from_json(value: &serde_json::Value) -> Option<String> {
    let account = value
        .pointer("/oauthAccount/accountUuid")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let org = value
        .pointer("/oauthAccount/organizationUuid")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let identity = match (account, org) {
        (Some(a), Some(o)) => format!("{a}:{o}"),
        (Some(a), None) => a.to_owned(),
        (None, Some(o)) => o.to_owned(),
        (None, None) => return None,
    };
    Some(hash_fingerprint("claude-code", &identity))
}

fn claude_fingerprint(config_dir: Option<&std::path::Path>) -> Option<String> {
    let candidates: Vec<std::path::PathBuf> = match config_dir {
        Some(dir) => vec![dir.join(".claude.json")],
        None => match crate::home::home_dir() {
            Some(home) => vec![
                home.join(".claude.json"),
                home.join(".claude").join(".claude.json"),
            ],
            None => return None,
        },
    };
    candidates.into_iter().find_map(|path| {
        let bytes = std::fs::read(path).ok()?;
        let json = serde_json::from_slice::<serde_json::Value>(&bytes).ok()?;
        claude_fingerprint_from_json(&json)
    })
}

fn codex_fingerprint_from_json(value: &serde_json::Value) -> Option<String> {
    let account_id = value
        .pointer("/tokens/account_id")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    Some(hash_fingerprint("codex", account_id))
}

fn codex_fingerprint(home: Option<&std::path::Path>) -> Option<String> {
    let dir = match home {
        Some(dir) => dir.to_path_buf(),
        None => std::env::var_os("CODEX_HOME")
            .filter(|value| !value.is_empty())
            .map(std::path::PathBuf::from)
            .or_else(|| crate::home::home_dir().map(|h| h.join(".codex")))?,
    };
    let bytes = std::fs::read(dir.join("auth.json")).ok()?;
    let json = serde_json::from_slice::<serde_json::Value>(&bytes).ok()?;
    codex_fingerprint_from_json(&json)
}

/// Reads one row per named account. An account on `~/.claude` is the login
/// with no `CLAUDE_CONFIG_DIR`: it reuses the default row's read rather than
/// asking the Keychain and Anthropic again for the same login, which a forced
/// read would otherwise do twice.
async fn named_reads<'a, T, R, Fut>(
    accounts: Vec<&'a crate::harness::config::HarnessAccount>,
    default: Option<&T>,
    freshness: Freshness,
    read: R,
) -> Vec<(&'a crate::harness::config::HarnessAccount, T)>
where
    T: Clone,
    R: Fn(Option<std::path::PathBuf>, Freshness) -> Fut,
    Fut: std::future::Future<Output = T>,
{
    let mut named = Vec::new();
    for account in accounts {
        let dir = account.resolved_dir();
        let row = if crate::harness::config::is_default_dir(&account.harness, &dir) {
            match default {
                Some(row) => row.clone(),
                None => read(None, freshness).await,
            }
        } else {
            read(Some(dir), freshness).await
        };
        named.push((account, row));
    }
    named
}

/// The answer's rows: the default login first (silent when it was not read),
/// then each named account read, in the order they were read, then the other
/// subscriptions. Pure, so the row shape is tested without a Keychain.
fn plans_answer(
    default: Option<crate::provider_auth::claude_usage::ClaudeUsage>,
    named: &[(
        &crate::harness::config::HarnessAccount,
        crate::provider_auth::claude_usage::ClaudeUsage,
    )],
    codex: Vec<serde_json::Value>,
) -> Vec<serde_json::Value> {
    let mut plans = Vec::new();
    plans.push(match default {
        Some(read) => claude_row("claude", "Claude", None, read),
        None => serde_json::json!({"id": "claude", "name": "Claude", "via": "Claude Code",
                                   "harness": "claude-code", "account": null,
                                   "status": "notAsked", "windows": []}),
    });
    for (account, read) in named {
        plans.push(claude_row(
            &format!("claude:{}", account.id),
            account.display_name(),
            Some(&account.id),
            read.clone(),
        ));
    }
    plans.extend(codex);
    plans
}

fn codex_row(
    id: &str,
    name: &str,
    account: Option<&str>,
    read: Result<
        &crate::provider_auth::ProviderRateLimits,
        &crate::provider_auth::codex_usage::CodexUsageError,
    >,
) -> serde_json::Value {
    use crate::provider_auth::codex_usage::CodexUsageError;
    let row = |status: &str, error: Option<&str>, windows: Vec<serde_json::Value>| {
        serde_json::json!({
            "id": id,
            "name": name,
            "via": "Codex CLI",
            "harness": "codex",
            "account": account,
            "status": status,
            "error": error,
            "windows": windows,
        })
    };
    match read {
        Ok(limits) => {
            let windows: Vec<_> = [limits.primary.as_ref(), limits.secondary.as_ref()]
                .into_iter()
                .flatten()
                .map(|w| {
                    serde_json::json!({
                        "label": window_label(w.window_minutes),
                        "usedPercent": w.used_percent,
                        "windowMinutes": w.window_minutes,
                        "resetsAt": w.resets_at,
                    })
                })
                .collect();
            row("ok", None, windows)
        }
        Err(CodexUsageError::NotInstalled) => row("notInstalled", None, vec![]),
        Err(CodexUsageError::SignedOut) => row("signedOut", None, vec![]),
        Err(CodexUsageError::Unavailable(error)) => row("unavailable", Some(error), vec![]),
    }
}

fn claude_row(
    id: &str,
    name: &str,
    account: Option<&str>,
    usage: crate::provider_auth::claude_usage::ClaudeUsage,
) -> serde_json::Value {
    use crate::provider_auth::claude_usage::ClaudeUsage;
    let row = |status: &str, error: Option<&str>, plan: Option<&str>, windows: Vec<_>| {
        serde_json::json!({
            "id": id, "name": name, "via": "Claude Code", "harness": "claude-code",
            "account": account, "status": status, "error": error,
            "plan": plan, "windows": windows,
        })
    };
    match usage {
        ClaudeUsage::Windows {
            plan,
            windows,
            as_of,
        } => {
            let windows: Vec<_> = windows
                .iter()
                .map(|w| {
                    serde_json::json!({
                        "label": w.label,
                        "usedPercent": w.window.used_percent,
                        "windowMinutes": w.window.window_minutes,
                        "resetsAt": w.window.resets_at,
                    })
                })
                .collect();
            let mut value = row("ok", None, plan.as_deref(), windows);
            // Numbers recorded before this login's access token lapsed are
            // still its numbers, marked with when they were read so the app can
            // say "as of" instead of drawing them as this minute's.
            if as_of.is_some() {
                value["asOf"] = serde_json::json!(as_of);
            }
            value
        }
        ClaudeUsage::NotSignedIn => row("signedOut", None, None, vec![]),
        // `reason` is what tells the app whether to retry on its own: an
        // expired sign-in is renewed in Claude Code, a denied Keychain prompt
        // must not be raised again every poll.
        ClaudeUsage::Unavailable { reason, message } => {
            let mut value = row("unavailable", Some(&message), None, vec![]);
            value["reason"] = serde_json::json!(reason.as_str());
            value
        }
    }
}

fn window_label(minutes: Option<u64>) -> &'static str {
    match minutes {
        Some(300) => "5-hour",
        Some(10_080) => "Weekly",
        Some(1_440) => "Daily",
        _ => "Usage",
    }
}

fn limits_json(
    limits: Option<&crate::provider_auth::ProviderRateLimits>,
    source: &str,
) -> serde_json::Value {
    let Some(limits) = limits else {
        return serde_json::Value::Null;
    };
    let window = |window: Option<&crate::provider_auth::RateLimitWindow>| {
        window.map(|window| {
            serde_json::json!({
                "usedPercent": window.used_percent,
                "windowMinutes": window.window_minutes,
                "resetsAt": window.resets_at,
            })
        })
    };
    serde_json::json!({
        "source": source,
        "primary": window(limits.primary.as_ref()),
        "secondary": window(limits.secondary.as_ref()),
    })
}

mod resets;
pub(crate) use resets::{ResetRequest, reset};
#[cfg(test)]
mod tests {
    use super::{
        COMPACTION_META_VERSION, USAGE_META_VERSION, compaction_card, context_reply_meta,
        usage_update,
    };
    use crate::app::{ChatMessage, TokenUsage};

    /// Tokens every request carries besides the transcript, as estimated.
    fn overhead(state: &crate::app::AppState) -> u64 {
        let breakdown = crate::controller::ContextBreakdown::from_state(state);
        (breakdown.system_prompt_tokens + breakdown.system_tools_tokens + breakdown.skills_tokens)
            as u64
    }

    fn assistant(prompt: u32, completion: u32, cached: Option<u32>) -> ChatMessage {
        let mut message = ChatMessage::new("assistant", "reply");
        message.token_usage = Some(TokenUsage {
            prompt_tokens: prompt,
            completion_tokens: completion,
            total_tokens: prompt + completion,
            cached_tokens: cached,
            ..Default::default()
        });
        message
    }

    /// A named account as the config lists it, for the plans request's shaping.
    fn account(id: &str, harness: &str) -> crate::harness::config::HarnessAccount {
        crate::harness::config::HarnessAccount {
            id: id.to_owned(),
            harness: harness.to_owned(),
            name: None,
            config_dir: format!("/tmp/{id}"),
        }
    }

    fn claude_windows(
        used_percent: f64,
        minutes: u64,
    ) -> crate::provider_auth::claude_usage::ClaudeUsage {
        crate::provider_auth::claude_usage::ClaudeUsage::Windows {
            plan: Some("max".into()),
            as_of: None,
            windows: vec![crate::provider_auth::claude_usage::LabelledWindow {
                label: "5-hour",
                window: crate::provider_auth::RateLimitWindow {
                    used_percent,
                    window_minutes: Some(minutes),
                    resets_at: None,
                },
            }],
        }
    }

    /// The composer's meter asks for the account of the thread on screen; the
    /// default login beside it is a separate ask.
    #[test]
    fn a_plans_request_reads_the_one_account_it_names() {
        let known = [
            account("work", "claude-code"),
            account("home", "claude-code"),
            account("other", "codex"),
        ];
        let named = super::named_claude_accounts(
            &super::UsagePlansRequest {
                antigravity: false,
                claude: true,
                claude_accounts: false,
                claude_account: Some("work".into()),
                force: false,
            },
            &known,
        );
        assert_eq!(
            named.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(),
            ["work"]
        );
        // Without an id, or with one that belongs to another harness, nothing is read.
        let none = super::UsagePlansRequest {
            antigravity: false,
            claude: true,
            claude_accounts: false,
            claude_account: None,
            force: false,
        };
        assert!(super::named_claude_accounts(&none, &known).is_empty());
        let unknown = super::UsagePlansRequest {
            antigravity: false,
            claude: true,
            claude_accounts: false,
            claude_account: Some("gone".into()),
            force: false,
        };
        assert!(super::named_claude_accounts(&unknown, &known).is_empty());
        // An explicit look in Settings › Usage reads every one of them.
        let all = super::named_claude_accounts(
            &super::UsagePlansRequest {
                antigravity: false,
                claude: true,
                claude_accounts: true,
                claude_account: None,
                force: false,
            },
            &known,
        );
        assert_eq!(
            all.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(),
            ["work", "home"]
        );
    }

    /// A login that could not be read says why in a word the app can act on,
    /// and its numbers are not reported as if they were read.
    #[test]
    fn a_failed_login_carries_its_reason() {
        use crate::provider_auth::claude_usage::{ClaudeUsage, NoUsage};
        let value = super::claude_row(
            "claude",
            "Claude",
            None,
            ClaudeUsage::Unavailable {
                reason: NoUsage::Expired,
                message: "expired".into(),
            },
        );
        assert_eq!(value["status"], "unavailable");
        assert_eq!(value["reason"], "expired");
        assert_eq!(value["error"], "expired");
        assert!(value["windows"].as_array().unwrap().is_empty());
        // A row that was read has no reason to give.
        let ok = super::claude_row("claude", "Claude", None, claude_windows(4.0, 300));
        assert!(ok.get("reason").is_none());
        // An account's row carries its own id and reason, apart from the default login's.
        let denied = super::claude_row(
            "claude:work",
            "Work",
            Some("work"),
            ClaudeUsage::Unavailable {
                reason: NoUsage::Denied,
                message: "denied".into(),
            },
        );
        assert_eq!(denied["account"], "work");
        assert_eq!(denied["reason"], "denied");
    }

    /// Numbers that were read now say nothing about when; numbers RustCode
    /// recorded before this login's access token lapsed carry `asOf`, so the
    /// app can show them "as of" then instead of as this minute's.
    #[test]
    fn recorded_numbers_say_when_they_were_read() {
        let fresh = super::claude_row(
            "claude:work",
            "Work",
            Some("work"),
            claude_windows(4.0, 300),
        );
        assert_eq!(fresh["status"], "ok");
        assert!(fresh.get("asOf").is_none());
        let mut recorded = claude_windows(41.5, 10_080);
        if let crate::provider_auth::claude_usage::ClaudeUsage::Windows { as_of, .. } =
            &mut recorded
        {
            *as_of = Some(1_762_500_000);
        }
        let value = super::claude_row("claude:work", "Work", Some("work"), recorded);
        assert_eq!(value["status"], "ok");
        assert_eq!(value["asOf"], 1_762_500_000);
        assert_eq!(value["windows"][0]["usedPercent"], 41.5);
        assert_eq!(value["account"], "work");
        assert!(value.get("reason").is_none());
    }

    /// `force` is what Settings › Usage's Refresh sends, and an older app that
    /// does not send it still gets the cached read.
    #[test]
    fn a_forced_read_is_asked_for_and_optional() {
        let quiet: super::UsagePlansRequest = serde_json::from_value(serde_json::json!({
            "claude": true,
            "claudeAccounts": true
        }))
        .unwrap();
        assert!(!quiet.force);
        let forced: super::UsagePlansRequest = serde_json::from_value(serde_json::json!({
            "claude": true,
            "force": true
        }))
        .unwrap();
        assert!(forced.force);
    }

    /// `claude: false` asks for the account only: its row is answered, and the
    /// default login's row says nothing rather than being read.
    #[test]
    fn an_account_is_answered_without_the_default_login() {
        let work = account("work", "claude-code");
        let plans = super::plans_answer(
            None,
            &[(&work, claude_windows(71.0, 300))],
            vec![
                serde_json::json!({"id": "codex", "name": "ChatGPT", "status": "notInstalled",
                                    "windows": []}),
            ],
        );
        // Rows keep their shape and order: the default login first, then the
        // account's own, then the other subscriptions.
        assert_eq!(
            plans
                .iter()
                .map(|p| p["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["claude", "claude:work", "codex"]
        );
        assert_eq!(plans[0]["status"], "notAsked");
        assert!(plans[0]["windows"].as_array().unwrap().is_empty());
        assert_eq!(plans[1]["status"], "ok");
        assert_eq!(plans[1]["account"], "work");
        assert_eq!(plans[1]["name"], "work");
        assert_eq!(plans[1]["windows"][0]["usedPercent"], 71.0);
        assert_eq!(plans[1]["windows"][0]["label"], "5-hour");
        assert_eq!(plans[1]["plan"], "max");
    }

    /// A forced read of a `~/.claude` account must not ask twice: it shares
    /// the default login's read, which is the same Keychain item and login.
    #[tokio::test]
    async fn an_account_on_the_default_directory_shares_the_default_read() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        let Some(home) = std::env::var_os("HOME").map(std::path::PathBuf::from) else {
            return;
        };
        let own = crate::harness::config::HarnessAccount {
            id: "own".into(),
            harness: "claude-code".into(),
            name: Some("Claude".into()),
            config_dir: home.join(".claude").to_string_lossy().into_owned(),
        };
        let work = account("work", "claude-code");
        let accounts = vec![&own, &work];
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let reads = super::named_reads(
            accounts,
            Some(&7u8),
            crate::provider_auth::claude_usage::Freshness::Now,
            move |dir, _| {
                let seen = seen.clone();
                async move {
                    seen.fetch_add(1, Ordering::SeqCst);
                    if dir.is_some() { 9u8 } else { 4u8 }
                }
            },
        )
        .await;
        // Only the account with its own directory is read; the Mac's login is
        // the default row's answer.
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(reads[0].0.id, "own");
        assert_eq!(reads[0].1, 7, "the default read is reused, not asked again");
        assert_eq!(reads[1].1, 9);
    }

    /// Named Codex accounts are included in `plans_answer` with their own id,
    /// harness, account id, and windows alongside the default Codex login.
    #[test]
    fn named_codex_accounts_are_selected_and_shaped_for_usage() {
        let known = [
            account("work", "claude-code"),
            account("personal", "codex"),
            account("team", "codex"),
        ];
        let selected = super::named_codex_accounts(&known);
        assert_eq!(
            selected.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(),
            ["personal", "team"]
        );
        let limits = crate::provider_auth::ProviderRateLimits {
            primary: Some(crate::provider_auth::RateLimitWindow {
                used_percent: 31.0,
                window_minutes: Some(300),
                resets_at: Some(1_793_188_931),
            }),
            secondary: Some(crate::provider_auth::RateLimitWindow {
                used_percent: 63.0,
                window_minutes: Some(10_080),
                resets_at: Some(1_793_775_731),
            }),
        };
        let default_row = super::codex_row("codex", "ChatGPT", None, Ok(&limits));
        let team_row = super::codex_row("codex:team", "Team", Some("team"), Ok(&limits));
        let plans = super::plans_answer(None, &[], vec![default_row, team_row]);
        assert_eq!(
            plans
                .iter()
                .map(|p| p["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["claude", "codex", "codex:team"]
        );
        assert_eq!(plans[1]["harness"], "codex");
        assert!(plans[1]["account"].is_null());
        assert_eq!(plans[2]["harness"], "codex");
        assert_eq!(plans[2]["account"], "team");
        assert_eq!(plans[2]["name"], "Team");
        assert_eq!(plans[2]["via"], "Codex CLI");
        assert_eq!(plans[2]["status"], "ok");
        assert_eq!(plans[2]["windows"][0]["usedPercent"], 31.0);
        assert_eq!(plans[2]["windows"][1]["label"], "Weekly");
    }

    #[test]
    fn limits_answer_names_both_windows() {
        let limits = crate::provider_auth::ProviderRateLimits {
            primary: Some(crate::provider_auth::RateLimitWindow {
                used_percent: 42.0,
                window_minutes: Some(300),
                resets_at: Some(1_800_000_000),
            }),
            secondary: None,
        };
        let value = super::limits_json(Some(&limits), "codex");
        assert_eq!(value["source"], "codex");
        assert_eq!(value["primary"]["usedPercent"], 42.0);
        assert_eq!(value["primary"]["windowMinutes"], 300);
        assert!(value["secondary"].is_null());
        assert!(super::limits_json(None, "codex").is_null());
    }

    #[test]
    fn usage_update_reports_latest_prompt_and_session_totals() {
        let mut state = crate::app::AppState::new();
        state.history.replace(Vec::new());
        state.history.push(ChatMessage::new("user", "hello"));
        state.history.push(assistant(1_000, 200, Some(400)));
        state.history.push(ChatMessage::new("user", "again"));
        state.history.push(assistant(1_500, 300, None));
        state.current_token_usage = Some(TokenUsage {
            prompt_tokens: 1_500,
            completion_tokens: 300,
            total_tokens: 1_800,
            ..Default::default()
        });

        let value = serde_json::to_value(usage_update(&state)).unwrap();
        assert_eq!(value["sessionUpdate"], "usage_update");
        assert_eq!(value["used"], 1_500);
        assert_eq!(value["size"], u64::from(state.active_context_window()));
        assert!(value.get("cost").is_none());
        let meta = &value["_meta"]["rustcode"];
        assert_eq!(meta["kind"], "usage");
        assert_eq!(meta["version"], USAGE_META_VERSION);
        assert_eq!(meta["estimated"], false);
        assert_eq!(meta["inputTokens"], 2_500);
        assert_eq!(meta["outputTokens"], 500);
        assert_eq!(meta["cachedTokens"], 400);
        assert_eq!(meta["responses"], 2);
    }

    #[test]
    fn compaction_progress_is_a_compaction_chunk_with_a_phase() {
        use super::{CompactionPhase, compaction_progress_card};
        let started = serde_json::to_value(compaction_progress_card(
            CompactionPhase::Started,
            "Compacting context…".into(),
        ))
        .unwrap();
        assert_eq!(started["sessionUpdate"], "agent_message_chunk");
        assert_eq!(started["content"]["text"], "Compacting context…");
        assert_eq!(started["_meta"]["rustcode"]["kind"], "compaction");
        assert_eq!(started["_meta"]["rustcode"]["phase"], "started");

        let failed = serde_json::to_value(compaction_progress_card(
            CompactionPhase::Failed,
            "Context compaction failed: timed out".into(),
        ))
        .unwrap();
        assert_eq!(failed["_meta"]["rustcode"]["phase"], "failed");
        assert_eq!(
            failed["content"]["text"],
            "Context compaction failed: timed out"
        );

        let done = serde_json::to_value(compaction_card(None, None, None)).unwrap();
        assert_eq!(done["_meta"]["rustcode"]["phase"], "completed");
    }

    #[test]
    fn compaction_card_carries_the_numbers_and_the_summary() {
        let stats = crate::app::CompactionStats::new(
            crate::app::CompactionTrigger::Manual,
            crate::app::CompactionMode::AiSummary,
            161_495,
            4_200,
            116,
            1,
        );
        let value = serde_json::to_value(compaction_card(Some(&stats), Some("- Goal: ship"), None))
            .unwrap();
        assert_eq!(value["sessionUpdate"], "agent_message_chunk");
        assert_eq!(
            value["content"]["text"],
            "History compacted: reduced context from 161495 to 4200 tokens."
        );
        let meta = &value["_meta"]["rustcode"];
        assert_eq!(meta["kind"], "compaction");
        assert_eq!(meta["version"], COMPACTION_META_VERSION);
        assert_eq!(meta["trigger"], "manual");
        assert_eq!(meta["mode"], "ai_summary");
        assert_eq!(meta["beforeTokens"], 161_495);
        assert_eq!(meta["afterTokens"], 4_200);
        assert_eq!(meta["count"], 2);
        assert_eq!(meta["summary"], "- Goal: ship");

        let unknown = serde_json::to_value(compaction_card(None, None, None)).unwrap();
        assert_eq!(unknown["content"]["text"], "History compacted.");
        assert!(unknown["_meta"]["rustcode"]["count"].is_null());
    }

    /// The provider's last usage measured the prompt before a compaction;
    /// once the history is compacted the meter estimates the new history
    /// instead of showing the old size.
    #[test]
    fn compaction_drops_the_stale_provider_usage() {
        let mut state = crate::app::AppState::new();
        state.history.replace(Vec::new());
        state
            .history
            .push(ChatMessage::new("system", "a".repeat(4_000)));
        state.current_token_usage = Some(TokenUsage {
            prompt_tokens: 161_495,
            completion_tokens: 300,
            total_tokens: 161_795,
            ..Default::default()
        });

        state.record_compaction(
            crate::app::CompactionTrigger::Manual,
            crate::app::CompactionMode::AiSummary,
            161_495,
            1_000,
            116,
        );

        assert!(state.current_token_usage.is_none());
        let value = serde_json::to_value(usage_update(&state)).unwrap();
        assert_eq!(value["used"], 1_000 + overhead(&state));
        assert_eq!(value["_meta"]["rustcode"]["estimated"], true);
        assert_eq!(
            value["_meta"]["rustcode"]["context"]["compaction"]["count"],
            1
        );
        assert!(state.pending_compaction_card.is_some());
    }

    /// The count goes on across a reload, so a fourth compaction is not
    /// shown as the first.
    #[test]
    fn compaction_count_survives_a_reload() {
        let session_id = crate::sessions::create_detached_session();
        let mut state = crate::app::AppState::new();
        state.active_session_id = session_id.clone();
        for _ in 0..2 {
            state.record_compaction(
                crate::app::CompactionTrigger::Auto,
                crate::app::CompactionMode::AiSummary,
                100_000,
                5_000,
                40,
            );
        }

        let mut reopened = crate::app::AppState::new();
        reopened.active_session_id = session_id;
        reopened.restore_session_compaction();

        let restored = reopened.last_compaction.expect("restored compaction");
        assert_eq!(restored.count, 2);
        assert_eq!(restored.before_tokens, 100_000);
        assert_eq!(restored.trigger, crate::app::CompactionTrigger::Auto);
        assert!(
            reopened.pending_compaction_card.is_none(),
            "a reload replays the card from history, not as a new one"
        );
    }

    #[test]
    fn loaded_session_without_current_request_estimates_from_history() {
        let mut state = crate::app::AppState::new();
        state.history.replace(Vec::new());
        state.current_token_usage = None;
        state
            .history
            .push(ChatMessage::new("user", "a".repeat(400)));
        state.history.push(assistant(9_000, 10, None));

        let value = serde_json::to_value(usage_update(&state)).unwrap();
        // 400 + 5 characters at four per token and the system prompt, not
        // the saved 9 000 prompt.
        assert_eq!(value["used"], 101 + overhead(&state));
        assert_eq!(value["_meta"]["rustcode"]["estimated"], true);
        assert_eq!(value["_meta"]["rustcode"]["inputTokens"], 9_000);
    }

    #[test]
    fn context_breakdown_rides_on_usage_and_the_command_reply() {
        let mut state = crate::app::AppState::new();
        state.history.replace(Vec::new());
        state
            .history
            .push(ChatMessage::new("user", "a".repeat(400)));
        let value = serde_json::to_value(usage_update(&state)).unwrap();
        let context = &value["_meta"]["rustcode"]["context"];
        assert_eq!(context["version"], 2);
        assert_eq!(context["window"], u64::from(state.active_context_window()));
        assert_eq!(context["used"], 100 + overhead(&state));
        assert_eq!(context["estimated"], true);
        // No compaction has run in a fresh session.
        assert!(context["compaction"].is_null());
        let categories = context["categories"].as_array().unwrap();
        assert_eq!(categories.len(), 8);
        assert_eq!(categories[3]["name"], "Compacted history");
        assert_eq!(categories[0]["name"], "User messages");
        assert!(categories[0]["tokens"].as_u64().unwrap() > 0);
        let items = categories[0]["items"].as_array().unwrap();
        assert_eq!(
            items[0]["name"].as_str().unwrap(),
            format!("{}…", "a".repeat(72))
        );
        assert!(items[0]["tokens"].as_u64().unwrap() > 0);
        assert_eq!(
            context["compactAt"]["tokens"],
            u64::from(state.active_context_budget().history_tokens)
        );
        assert_eq!(
            context["free"].as_u64().unwrap(),
            u64::from(state.active_context_window()) - 100 - overhead(&state)
        );

        let meta = context_reply_meta(&state);
        assert_eq!(meta["rustcode"]["kind"], "context");
        assert_eq!(meta["rustcode"]["context"], *context);
    }
}

#[cfg(test)]
mod harness_tests {
    use super::{claude_limits, external_harness, harness_limits};
    use crate::harness::store::{HarnessRecord, save};

    #[tokio::test]
    async fn a_thread_on_another_harness_answers_for_that_harness() {
        save(
            "usage-codex-thread",
            &HarnessRecord::new("codex", "/tmp".into()),
        );
        save(
            "usage-claude-thread",
            &HarnessRecord::new("claude-code", "/tmp".into()),
        );
        assert_eq!(
            external_harness("usage-codex-thread").as_deref(),
            Some("codex")
        );
        assert_eq!(external_harness("usage-no-such-thread"), None);
        // A harness with no plan to read answers null.
        assert!(harness_limits("gemini", None, None).await.is_null());
    }

    #[test]
    fn antigravity_meter_reads_the_quota_group_of_the_threads_model() {
        let rows = vec![
            serde_json::json!({"label": "Gemini Models · Weekly", "usedPercent": 21.0,
                               "windowMinutes": 10_080, "resetsAt": 100}),
            serde_json::json!({"label": "Claude and GPT models · Weekly", "usedPercent": 60.0,
                               "windowMinutes": 10_080, "resetsAt": 200}),
            serde_json::json!({"label": "Claude and GPT models · 5-hour", "usedPercent": 5.0,
                               "windowMinutes": 300, "resetsAt": 50}),
        ];
        let gemini = super::antigravity_limits(&rows, Some("gemini-3.8-flash")).unwrap();
        assert!(gemini.primary.is_none());
        assert_eq!(gemini.secondary.as_ref().unwrap().used_percent, 21.0);
        assert_eq!(gemini.secondary.unwrap().resets_at, Some(100));
        // No model is Antigravity's default, a Gemini model.
        assert_eq!(
            super::antigravity_limits(&rows, None),
            Some(super::antigravity_limits(&rows, Some("gemini-3.8-flash")).unwrap())
        );
        let claude = super::antigravity_limits(&rows, Some("claude-opus-4-6-thinking")).unwrap();
        assert_eq!(claude.primary.unwrap().used_percent, 5.0);
        assert_eq!(claude.secondary.unwrap().used_percent, 60.0);
        assert_eq!(
            super::antigravity_limits(&rows[..1], Some("gpt-oss-120b-medium")),
            None
        );
    }

    #[test]
    fn claude_windows_become_the_limits_answer() {
        use crate::provider_auth::RateLimitWindow;
        use crate::provider_auth::claude_usage::{ClaudeUsage, LabelledWindow, NoUsage};
        let window = |used: f64, minutes: u64| RateLimitWindow {
            used_percent: used,
            window_minutes: Some(minutes),
            resets_at: Some(1_800_000_000),
        };
        let read = ClaudeUsage::Windows {
            plan: Some("max".into()),
            windows: vec![
                LabelledWindow {
                    label: "Weekly · Opus",
                    window: window(90.0, 10_080),
                },
                LabelledWindow {
                    label: "Weekly",
                    window: window(40.0, 10_080),
                },
                LabelledWindow {
                    label: "5-hour",
                    window: window(12.0, 300),
                },
            ],
            as_of: None,
        };
        let limits = claude_limits(&read).expect("windows");
        assert_eq!(limits.primary, Some(window(12.0, 300)));
        assert_eq!(limits.secondary, Some(window(40.0, 10_080)));
        assert_eq!(claude_limits(&ClaudeUsage::NotSignedIn), None);
        let failed = ClaudeUsage::Unavailable {
            reason: NoUsage::Expired,
            message: "expired".into(),
        };
        assert_eq!(claude_limits(&failed), None);
    }
}

#[cfg(test)]
mod shared_tests {
    use super::*;

    #[test]
    fn shared_read_never_forces_and_skips_claude_behind_a_keychain() {
        let asks = shared_request(false);
        assert!(!asks.claude && !asks.claude_accounts && !asks.force && asks.antigravity);
        assert!(asks.claude_account.is_none());
        let reads = shared_request(true);
        assert!(reads.claude && reads.claude_accounts && !reads.force && reads.antigravity);
    }

    #[test]
    fn fingerprints_are_stable_opaque_hashes_for_claude_and_codex() {
        let claude_a = claude_fingerprint_from_json(&serde_json::json!({
            "oauthAccount": {
                "accountUuid": "acc-123",
                "organizationUuid": "org-456",
                "emailAddress": "alice@example.com"
            }
        }))
        .expect("claude fingerprint");
        let claude_same = claude_fingerprint_from_json(&serde_json::json!({
            "oauthAccount": {
                "accountUuid": "acc-123",
                "organizationUuid": "org-456"
            }
        }))
        .expect("same claude fingerprint");
        let claude_other = claude_fingerprint_from_json(&serde_json::json!({
            "oauthAccount": {
                "accountUuid": "acc-999",
                "organizationUuid": "org-456"
            }
        }))
        .expect("other claude fingerprint");
        assert_eq!(claude_a, claude_same);
        assert_ne!(claude_a, claude_other);
        assert_eq!(claude_a.len(), 16);
        assert!(!claude_a.contains("acc-123"));
        assert_eq!(claude_fingerprint_from_json(&serde_json::json!({})), None);

        let codex_a = codex_fingerprint_from_json(&serde_json::json!({
            "tokens": { "account_id": "acct_xyz", "access_token": "secret" }
        }))
        .expect("codex fingerprint");
        let codex_other = codex_fingerprint_from_json(&serde_json::json!({
            "tokens": { "account_id": "acct_other" }
        }))
        .expect("other codex fingerprint");
        assert_ne!(codex_a, codex_other);
        assert_eq!(codex_a.len(), 16);
        assert!(!codex_a.contains("acct_xyz"));
        assert_eq!(
            codex_fingerprint_from_json(&serde_json::json!({"tokens": {}})),
            None
        );
    }
}
