//! Harness process launch, adapter dispatch (ACP vs Codex), and model listing.

use super::{Output, OutputSender, START_TIMEOUT, StartOptions};
use crate::harness::auto_compact;
use crate::harness::rpc::RpcPeer;
use crate::harness::rpc_capture::RpcRecorder;
use crate::harness::{HarnessKind, HarnessModel, ResolvedHarness, acp_child, codex, process};
use agent_client_protocol::schema::v1::{
    ContentBlock, RequestPermissionOutcome, RequestPermissionResponse, SessionConfigOption,
    StopReason,
};
use std::path::Path;
use std::sync::Arc;
use tokio::sync::mpsc;

pub(crate) enum Adapter {
    Acp(acp_child::AcpAdapter),
    Codex(codex::CodexAdapter),
}

/// The variables a harness's process is started with, and the ones it must
/// not inherit. A named account is only a config directory of its own
/// (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`): the harness keeps its own sign-in
/// there. HOME stays untouched, which would hide the macOS Keychain login, and
/// the login shell's API keys are dropped so they cannot override the chosen
/// login.
pub(super) fn launch_env(
    harness: &ResolvedHarness,
    options: &StartOptions,
) -> (Vec<(String, String)>, Vec<&'static str>) {
    let mut env = match harness.id.as_str() {
        "pi" => crate::harness::pi_mcp::thread_environment(options),
        _ => Vec::new(),
    };
    if let Some(launch) = &options.orchestrator {
        env.extend(crate::orchestration::cli_bridge::shell_env(launch));
    }
    if harness.id == "claude-code"
        && let Some(threshold) = options.compact_at
        && std::env::var_os(auto_compact::CLAUDE_WINDOW_ENV).is_none()
    {
        env.insert(
            0,
            (
                auto_compact::CLAUDE_WINDOW_ENV.to_owned(),
                auto_compact::claude_window(threshold).to_string(),
            ),
        );
    }
    // A custom harness's own variables go first, so an account's login directory wins.
    let at = env
        .iter()
        .take_while(|(name, _)| name == auto_compact::CLAUDE_WINDOW_ENV)
        .count();
    env.splice(at..at, harness.env.iter().cloned());
    let mut remove: Vec<&'static str> = Vec::new();
    let account = options
        .account
        .as_ref()
        .filter(|account| account.harness == harness.id);
    if let Some(account) = account
        && let Some(layout) = crate::harness::config::account_layout(&harness.id)
    {
        let dir = account.resolved_dir();
        match crate::harness::config::login_env(&harness.id, &dir) {
            // The Mac's own login: no variable at all. macOS keys Claude Code's
            // sign-in's Keychain item on `CLAUDE_CONFIG_DIR`, so setting it to
            // the default directory would read as signed out, and `~/.codex`
            // is what the harness reads with none.
            None => remove.push(layout.env_var),
            Some((name, value)) => env.push((name.to_owned(), value)),
        }
        remove.extend(layout.drop_env.iter().copied());
    }
    (env, remove)
}

impl Adapter {
    /// Start `harness`'s child and connect to it. An npm adapter that found no
    /// matching version in a stale cache starts once more from the registry
    /// (`crate::harness::npx`).
    pub(crate) async fn start(
        harness: &ResolvedHarness,
        cwd: &Path,
        options: StartOptions,
        out: OutputSender,
    ) -> Result<Self, String> {
        let started = Self::start_once(harness, cwd, options.clone(), out.clone()).await;
        let Err(error) = &started else {
            return started;
        };
        let Some(command) = crate::harness::npx::online_retry(&harness.command, error) else {
            return started;
        };
        crate::dbg_log!(
            "{}: npm found no matching version in its cache; starting again from the registry",
            harness.name
        );
        let online = ResolvedHarness {
            command,
            ..harness.clone()
        };
        Self::start_once(&online, cwd, options, out).await
    }

    async fn start_once(
        harness: &ResolvedHarness,
        cwd: &Path,
        options: StartOptions,
        out: OutputSender,
    ) -> Result<Self, String> {
        let (mut env, remove) = launch_env(harness, &options);
        // A delegate building a Rust project in a worktree: a shared build
        // directory, a queue for the build slots, background priority.
        let mut priority = crate::harness::build_env::Priority::Normal;
        if let Some(build) = crate::harness::build_env::for_launch(cwd, &env) {
            env.extend(build.env);
            priority = build.priority;
        }
        let (child, stdout, stdin) = process::spawn_with(
            &harness.id,
            &crate::harness::npx::with_pi_adapter(harness),
            cwd,
            options.log_session.clone(),
            &env,
            &remove,
            priority,
        )?;
        let recorder = options.thread_id.as_ref().map(|thread_id| {
            let protocol = match harness.kind {
                HarnessKind::Codex => "codex-app-server",
                _ => "acp",
            };
            RpcRecorder::new(
                thread_id.clone(),
                Some(harness.id.clone()),
                Some(protocol.to_owned()),
            )
        });
        let (peer, incoming) = RpcPeer::start(stdout, stdin, recorder);
        let started = tokio::time::timeout(
            START_TIMEOUT,
            Self::connect(harness, peer, incoming, Some(child), cwd, options, out),
        )
        .await
        .unwrap_or_else(|_| {
            Err(format!(
                "{} did not start within {} s",
                harness.name,
                START_TIMEOUT.as_secs()
            ))
        });
        if let Err(error) = &started {
            crate::harness::learn(&harness.id, |learned| learned.error = Some(error.clone()));
        }
        started
    }

    /// Drive an already connected harness; tests pass in-process pipes.
    pub(crate) async fn connect(
        harness: &ResolvedHarness,
        peer: Arc<RpcPeer>,
        incoming: mpsc::UnboundedReceiver<crate::harness::rpc::Incoming>,
        child: Option<process::HarnessProcess>,
        cwd: &Path,
        options: StartOptions,
        out: OutputSender,
    ) -> Result<Self, String> {
        match harness.kind {
            HarnessKind::Codex => {
                codex::CodexAdapter::connect(harness, peer, incoming, child, cwd, options, out)
                    .await
                    .map(Adapter::Codex)
            }
            HarnessKind::Acp => {
                acp_child::AcpAdapter::connect(harness, peer, incoming, child, cwd, options, out)
                    .await
                    .map(Adapter::Acp)
            }
            HarnessKind::Builtin => Err("the built-in harness runs in the engine".to_owned()),
        }
    }

    pub(crate) fn native_session_id(&self) -> String {
        match self {
            Adapter::Acp(adapter) => adapter.native_session_id(),
            Adapter::Codex(adapter) => adapter.native_session_id(),
        }
    }

    pub(crate) fn is_alive(&self) -> bool {
        match self {
            Adapter::Acp(adapter) => adapter.is_alive(),
            Adapter::Codex(adapter) => adapter.is_alive(),
        }
    }

    /// The harness process's id, the root of the tree its turn's commands run in.
    pub(crate) fn pid(&self) -> Option<u32> {
        match self {
            Adapter::Acp(adapter) => adapter.pid(),
            Adapter::Codex(adapter) => adapter.pid(),
        }
    }

    pub(crate) async fn prompt(
        &self,
        prompt: Vec<ContentBlock>,
        requested_service_tier: &mut Option<String>,
    ) -> Result<StopReason, String> {
        match self {
            Adapter::Acp(adapter) => adapter.prompt(prompt).await,
            Adapter::Codex(adapter) => adapter.prompt(prompt, requested_service_tier).await,
        }
    }

    /// Tell the harness whether its thread runs with Full access. Only Codex sandboxes its own
    /// shell and takes the policy from the client; the others have no policy to change.
    pub(crate) fn apply_access(&self, full: Option<bool>) {
        if let (Adapter::Codex(adapter), Some(full)) = (self, full) {
            adapter.set_full_access(full);
        }
    }

    pub(crate) fn cancel(&self) {
        match self {
            Adapter::Acp(adapter) => adapter.cancel(),
            Adapter::Codex(adapter) => adapter.cancel(),
        }
    }

    pub(crate) async fn steer(&self, prompt: &[ContentBlock]) -> bool {
        match self {
            Adapter::Acp(adapter) => adapter.steer(prompt).await,
            Adapter::Codex(adapter) => adapter.steer(prompt).await,
        }
    }

    pub(crate) async fn fork(&self, cwd: &Path) -> Option<String> {
        match self {
            Adapter::Acp(adapter) => adapter.fork(cwd).await,
            Adapter::Codex(adapter) => adapter.fork(cwd).await,
        }
    }

    pub(crate) fn config_options(&self) -> Vec<SessionConfigOption> {
        match self {
            Adapter::Acp(adapter) => adapter.config_options(),
            Adapter::Codex(adapter) => adapter.config_options(),
        }
    }

    pub(crate) async fn set_config(
        &self,
        id: &str,
        value: serde_json::Value,
    ) -> Result<Vec<SessionConfigOption>, String> {
        match self {
            Adapter::Acp(adapter) => adapter.set_config(id, value).await,
            Adapter::Codex(adapter) => adapter.set_config(id, value),
        }
    }

    /// The model and effort the harness runs with now.
    pub(crate) fn model_and_effort(&self) -> (Option<String>, Option<String>) {
        match self {
            Adapter::Acp(adapter) => adapter.model_and_effort(),
            Adapter::Codex(adapter) => adapter.model_and_effort(),
        }
    }

    /// The harness's models, asking the models a person can see for the
    /// efforts they themselves offer (`AcpChild::probed_models`). `known` is
    /// what a previous listing learned, `preferred` the model a setting or a
    /// thread uses. Only an ACP harness has to be asked; Codex lists the
    /// efforts of each model itself.
    pub(crate) async fn probed_models(
        &self,
        known: &[HarnessModel],
        preferred: &[String],
    ) -> Vec<HarnessModel> {
        match self {
            Adapter::Acp(adapter) => adapter.probed_models(known, preferred).await,
            Adapter::Codex(adapter) => adapter.models(),
        }
    }

    /// Record the efforts of the model the harness runs now, for the cache.
    /// Only an ACP harness learns them here; Codex listed them from
    /// `model/list`.
    pub(crate) fn learn_efforts(&self, harness: &str) {
        if let Adapter::Acp(adapter) = self {
            adapter.learn_efforts(harness);
        }
    }

    pub(crate) fn kill(&self) {
        match self {
            Adapter::Acp(adapter) => adapter.kill(),
            Adapter::Codex(adapter) => adapter.kill(),
        }
    }
}

/// Start `harness` briefly to list its models.
pub(crate) async fn list_models(harness: &ResolvedHarness) -> Result<Vec<HarnessModel>, String> {
    let (out, mut drain) = mpsc::unbounded_channel();
    // Nothing reads a model listing's updates; answer anything it asks.
    tokio::spawn(async move {
        while let Some(output) = drain.recv().await {
            match output {
                Output::Permission { reply, .. } => {
                    let _ = reply.send(RequestPermissionResponse::new(
                        RequestPermissionOutcome::Cancelled,
                    ));
                }
                Output::Flush(reply) => {
                    let _ = reply.send(());
                }
                Output::Update(_)
                | Output::Marker(_)
                | Output::Activity(_)
                | Output::ChildActivity(_) => {}
                Output::Heartbeat | Output::TurnStarted(_) | Output::TurnEnded => {}
            }
        }
    });
    let cwd = std::env::temp_dir();
    let adapter = Adapter::start(harness, &cwd, StartOptions::default(), out).await?;
    // A scratch session in the temp directory, kept for this listing alone:
    // what it switches to learn a model's levels never touches a thread.
    let learned = crate::harness::learned_for(&harness.id);
    let known = if learned.probed {
        learned.models.unwrap_or_default()
    } else {
        // A thread start knows one model's efforts for all of them.
        Vec::new()
    };
    let models = adapter
        .probed_models(&known, &preferred_models(harness))
        .await;
    // A harness that always offers models when signed in and offered none
    // failed to set up the session; say why rather than list nothing.
    let reason = match &adapter {
        Adapter::Acp(acp)
            if models.is_empty() && harness.known.is_some_and(|known| known.lists_models) =>
        {
            Some(acp.no_models_reason(&harness.name).await)
        }
        _ => None,
    };
    adapter.kill();
    match reason {
        Some(reason) => Err(reason),
        None => Ok(models),
    }
}

/// The models a setting names for `harness`: the engine's default, and the
/// model its entry remembers. A listing asks them for their own efforts first.
fn preferred_models(harness: &ResolvedHarness) -> Vec<String> {
    let Ok(dir) = crate::harness::config::config_dir() else {
        return Vec::new();
    };
    let (defaults, entries) = crate::harness::config::load_in(&dir);
    [
        defaults.model,
        entries
            .into_iter()
            .find(|entry| entry.id == harness.id)
            .and_then(|entry| entry.model),
    ]
    .into_iter()
    .flatten()
    .filter(|model| !model.is_empty())
    .collect()
}

/// `model` and `effort` options from a model list, without a running
/// harness.
pub(crate) fn offline_config_options(
    models: &[HarnessModel],
    model: Option<&str>,
    effort: Option<&str>,
    fast: bool,
) -> Vec<SessionConfigOption> {
    use agent_client_protocol::schema::v1::{
        SessionConfigOptionCategory, SessionConfigSelectOption,
    };
    let mut choices = models
        .iter()
        .map(|model| SessionConfigSelectOption::new(model.id.clone(), model.name.clone()))
        .collect::<Vec<_>>();
    let current = model
        .map(str::to_owned)
        .or_else(|| models.first().map(|model| model.id.clone()));
    let Some(current) = current else {
        return Vec::new();
    };
    if !models.iter().any(|model| model.id == current) {
        choices.push(SessionConfigSelectOption::new(
            current.clone(),
            current.clone(),
        ));
    }
    let mut options = vec![
        SessionConfigOption::select("model", "Model", current.clone(), choices)
            .category(SessionConfigOptionCategory::Model),
    ];
    let listed = models.iter().find(|model| model.id == current);
    if let Some(listed) = listed
        && !listed.efforts.is_empty()
    {
        let chosen = effort
            .filter(|effort| listed.efforts.iter().any(|known| known == effort))
            .map(str::to_owned)
            .or_else(|| listed.default_effort.clone())
            .unwrap_or_else(|| listed.efforts[0].clone());
        let choices = listed
            .efforts
            .iter()
            .map(|effort| SessionConfigSelectOption::new(effort.clone(), effort.clone()))
            .collect::<Vec<_>>();
        options.push(
            SessionConfigOption::select("effort", "Effort", chosen, choices)
                .category(SessionConfigOptionCategory::ThoughtLevel),
        );
    }
    if model.is_some() && listed.is_some_and(|model| model.fast) {
        options.push(codex::fast_option(fast));
    }
    options
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::orchestration::cli_bridge::{CREDENTIAL_ENV, SOCKET_ENV, THREAD_ENV};
    use crate::orchestration::tool_socket::Launch;

    fn resolved(kind: HarnessKind) -> ResolvedHarness {
        ResolvedHarness {
            id: "codex".to_owned(),
            name: "Codex".to_owned(),
            kind,
            command: vec!["codex".to_owned()],
            env: Vec::new(),
            enabled: true,
            known: None,
        }
    }

    #[test]
    fn launch_env_exports_windows_pipe_bridge_for_cli_only_and_omits_when_disabled() {
        let pipe = r"\\.\pipe\rustcode-orchestrator-win";
        let launch = Launch::new(
            r"C:\Users\dev\.rustcode\bin\rc.exe".into(),
            "thread-win",
            Path::new(pipe),
            "win-secret",
        )
        .with_cli_only(true);
        let (env, _) = launch_env(
            &resolved(HarnessKind::Codex),
            &StartOptions {
                orchestrator: Some(launch),
                ..StartOptions::default()
            },
        );
        let get = |name: &str| {
            env.iter()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.as_str())
        };
        assert_eq!(get(THREAD_ENV), Some("thread-win"));
        assert_eq!(get(SOCKET_ENV), Some(pipe));
        assert_eq!(get(CREDENTIAL_ENV), Some("win-secret"));

        let (disabled_env, _) = launch_env(&resolved(HarnessKind::Codex), &StartOptions::default());
        assert!(!disabled_env.iter().any(|(key, _)| key == SOCKET_ENV));
    }
}
