//! Best-effort Discord Rich Presence through the local desktop IPC socket.
//!
//! The IPC client is deliberately isolated on a standard-library worker
//! thread. Discord may be stopped, starting, or disconnected at any time, and
//! none of those cases should stall the TUI or require a Discord login flow.

use crate::app::TokenUsage;
use crate::app::activity::{ActivityKind, ActivitySnapshot};
use discord_rich_presence::{DiscordIpc, DiscordIpcClient, activity};
use serde::Serialize;
use serde_json::{Value, json};
use std::path::Path;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub(crate) const DISCORD_CLIENT_ID: &str = "1533154312622964970";
/// Product name shown as the activity title. Without it Discord falls back to
/// the Developer Portal application name, which is not ours to fix from code.
const DISCORD_ACTIVITY_NAME: &str = "RustCode";
const DISCORD_LARGE_IMAGE: &str = "rustcode_logo";
const DISCORD_LARGE_IMAGE_TEXT: &str = "RustCode — GitHub repository";
const DISCORD_REPOSITORY_BUTTON_LABEL: &str = "Visit repo";
const DISCORD_REPOSITORY_URL: &str = "https://github.com/LHagfoss/rustcode";
const DISCORD_INSTALL_URL: &str = "https://github.com/LHagfoss/rustcode#install";
const MAX_ACTIVITY_CHARS: usize = 128;
const INITIAL_RETRY_DELAY: Duration = Duration::from_secs(5);
const MAX_RETRY_DELAY: Duration = Duration::from_secs(60);
const TOKEN_TOTAL_REFRESH_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscordPresence {
    pub(crate) state: String,
    pub(crate) details: String,
}

impl DiscordPresence {
    /// Presence for a client that shares only which project is open and
    /// whether it is working, such as the macOS app.
    pub fn for_project(working: bool, project: &str) -> Self {
        Self {
            state: sanitize(if working { "Working" } else { "Idle" }),
            details: sanitize(if project.trim().is_empty() {
                "RustCode session"
            } else {
                project
            }),
        }
    }

    pub fn from_activity_with_usage(
        activity: &ActivitySnapshot,
        session_title: &str,
        usage: Option<&TokenUsage>,
    ) -> Self {
        let state = match activity.kind {
            ActivityKind::Ready => "Idle",
            ActivityKind::Queued => "Queued",
            ActivityKind::Working => "Thinking",
            ActivityKind::RunningTool => "Running tools",
            ActivityKind::ActionRequired => "Action required",
        };
        let detail = activity
            .detail
            .as_deref()
            .filter(|detail| !detail.trim().is_empty())
            .map(|detail| format!("{session_title} · {detail}"))
            .unwrap_or_else(|| session_title.to_owned());
        let detail = match format_token_usage(usage) {
            Some(usage) => format!("{detail} · {usage}"),
            None => detail,
        };

        Self {
            state: sanitize(state),
            details: sanitize(if detail.trim().is_empty() {
                "RustCode session"
            } else {
                &detail
            }),
        }
    }

    pub(crate) fn with_release_metadata(&self, total_tokens: Option<u64>) -> Self {
        let activity = if self.state == "Idle" {
            String::new()
        } else {
            format!("{} · ", self.state)
        };
        let mut state = format!("{activity}v{}", env!("CARGO_PKG_VERSION"));
        if let Some(total_tokens) = total_tokens {
            state.push_str(&format!(
                " · {} tokens recorded",
                compact_total_token_count(total_tokens)
            ));
        }
        Self {
            state: sanitize(&state),
            details: self.details.clone(),
        }
    }
}

/// The Discord account signed in to the desktop client, as its IPC `READY`
/// handshake reports it. Read-only: the handshake needs no OAuth scope and
/// RustCode never stores it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordUser {
    pub id: String,
    pub username: String,
    pub display_name: Option<String>,
    pub avatar_url: Option<String>,
}

impl DiscordUser {
    pub(crate) fn from_ready(ready: &Value) -> Option<Self> {
        let user = ready.get("data")?.get("user")?;
        let id = user
            .get("id")?
            .as_str()
            .filter(|id| !id.is_empty() && id.chars().all(|c| c.is_ascii_digit()))?;
        let username = sanitize(user.get("username")?.as_str()?);
        if username.is_empty() {
            return None;
        }
        let display_name = user
            .get("global_name")
            .and_then(Value::as_str)
            .map(sanitize)
            .filter(|name| !name.is_empty());
        let avatar_url = user
            .get("avatar")
            .and_then(Value::as_str)
            .filter(|hash| {
                !hash.is_empty() && hash.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            })
            .map(|hash| format!("https://cdn.discordapp.com/avatars/{id}/{hash}.png?size=128"));
        Some(Self {
            id: id.to_owned(),
            username,
            display_name,
            avatar_url,
        })
    }
}

/// What the worker last saw: the signed-in user, the activity Discord
/// accepted, and when the activity's elapsed timer started.
#[derive(Debug, Clone, Default)]
pub(crate) struct DiscordPresenceView {
    pub user: Option<DiscordUser>,
    pub published: Option<DiscordPresence>,
    pub started_at: u64,
}

impl DiscordPresenceView {
    /// The card Settings draws: the published activity, else `fallback`
    /// (what would publish), with the same name, image text and button.
    pub(crate) fn preview(&self, fallback: impl FnOnce() -> DiscordPresence) -> Value {
        let live = self.published.is_some();
        let shown = self.published.clone().unwrap_or_else(fallback);
        json!({
            "name": DISCORD_ACTIVITY_NAME,
            "details": shown.details,
            "state": shown.state,
            "imageText": DISCORD_LARGE_IMAGE_TEXT,
            "button": { "label": DISCORD_REPOSITORY_BUTTON_LABEL, "url": DISCORD_REPOSITORY_URL },
            "buttons": [
                { "label": DISCORD_REPOSITORY_BUTTON_LABEL, "url": DISCORD_REPOSITORY_URL },
                { "label": "Install", "url": DISCORD_INSTALL_URL },
            ],
            "startedAt": (live && self.started_at > 0).then_some(self.started_at),
            "live": live,
            "user": self.user,
        })
    }
}

/// Return a display-safe workspace identity without ever exposing parent
/// directories. This is intentionally based on the final path component, not
/// on a path with the user's home directory replaced or abbreviated.
pub fn workspace_basename(path: Option<&Path>) -> String {
    let Some(path) = path else {
        return "workspace".to_owned();
    };

    let raw = path.to_string_lossy();
    let basename = raw
        .trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default();
    let basename = sanitize(basename);
    if basename.is_empty() || basename == "." || basename == ".." {
        "workspace".to_owned()
    } else {
        basename
    }
}

fn format_token_usage(usage: Option<&TokenUsage>) -> Option<String> {
    let usage = usage?;
    let mut parts = Vec::with_capacity(2);
    if usage.completion_tokens > 0 {
        parts.push(format!(
            "out {}",
            compact_token_count(usage.completion_tokens)
        ));
    }
    if usage.total_tokens > 0 {
        parts.push(format!("total {}", compact_token_count(usage.total_tokens)));
    }
    (!parts.is_empty()).then(|| parts.join(" · "))
}

/// Round usage to checkpoints that are useful in a compact presence. Provider
/// usage can arrive while a response is being rendered; the buckets prevent a
/// Discord update for every small counter change or streaming delta.
fn compact_token_count(tokens: u32) -> String {
    let checkpoint = if tokens < 100 {
        10
    } else if tokens < 1_000 {
        50
    } else if tokens < 10_000 {
        100
    } else if tokens < 1_000_000 {
        1_000
    } else {
        100_000
    };
    let rounded = tokens
        .saturating_add(checkpoint / 2)
        .checked_div(checkpoint)
        .unwrap_or_default()
        .saturating_mul(checkpoint);

    if rounded < 1_000 {
        rounded.to_string()
    } else if rounded < 1_000_000 {
        format_one_decimal(rounded, 1_000, 'k')
    } else {
        format_one_decimal(rounded, 1_000_000, 'm')
    }
}

fn format_one_decimal(value: u32, unit: u32, suffix: char) -> String {
    let whole = value / unit;
    let tenth = value % unit / (unit / 10);
    if tenth == 0 {
        format!("{whole}{suffix}")
    } else {
        format!("{whole}.{tenth}{suffix}")
    }
}

fn compact_total_token_count(tokens: u64) -> String {
    let (unit, suffix) = if tokens >= 1_000_000_000_000 {
        (1_000_000_000_000, 't')
    } else if tokens >= 1_000_000_000 {
        (1_000_000_000, 'b')
    } else if tokens >= 1_000_000 {
        (1_000_000, 'm')
    } else if tokens >= 1_000 {
        (1_000, 'k')
    } else {
        return tokens.to_string();
    };
    format_one_decimal_u64(tokens, unit, suffix)
}

fn format_one_decimal_u64(value: u64, unit: u64, suffix: char) -> String {
    let whole = value / unit;
    let tenth = value % unit / (unit / 10);
    if tenth == 0 {
        format!("{whole}{suffix}")
    } else {
        format!("{whole}.{tenth}{suffix}")
    }
}

fn sanitize(value: &str) -> String {
    let compact = value
        .chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut value = compact.chars().take(MAX_ACTIVITY_CHARS).collect::<String>();
    if compact.chars().count() > MAX_ACTIVITY_CHARS {
        value.push('…');
    }
    value
}

fn activity_payload<'a>(presence: &'a DiscordPresence, start_time: u64) -> activity::Activity<'a> {
    activity::Activity::new()
        .name(DISCORD_ACTIVITY_NAME)
        .state(presence.state.as_str())
        .details(presence.details.as_str())
        .assets(
            activity::Assets::new()
                .large_image(DISCORD_LARGE_IMAGE)
                .large_text(DISCORD_LARGE_IMAGE_TEXT),
        )
        .buttons(vec![
            activity::Button::new(DISCORD_REPOSITORY_BUTTON_LABEL, DISCORD_REPOSITORY_URL),
            activity::Button::new("Install", DISCORD_INSTALL_URL),
        ])
        .timestamps(activity::Timestamps::new().start(start_time as i64))
}

/// Candidate Unix IPC sockets used by Discord's desktop client. This is only
/// a read-only status probe; actual connection remains delegated to the RPC
/// crate. Windows uses named pipes, so there is no filesystem probe there.
pub(crate) fn ipc_socket_candidates() -> Vec<PathBuf> {
    #[cfg(unix)]
    {
        let mut roots = Vec::new();
        for key in ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"] {
            if let Some(value) = std::env::var_os(key) {
                let root = PathBuf::from(value);
                if !roots.contains(&root) {
                    roots.push(root);
                }
            }
        }
        if !roots.iter().any(|root| root == "/tmp") {
            roots.push(PathBuf::from("/tmp"));
        }
        roots
            .into_iter()
            .flat_map(|root| (0..10).map(move |index| root.join(format!("discord-ipc-{index}"))))
            .collect()
    }
    #[cfg(not(unix))]
    {
        Vec::new()
    }
}

pub fn ipc_socket_detected() -> bool {
    ipc_socket_detected_in(&ipc_socket_candidates())
}

fn ipc_socket_detected_in(candidates: &[PathBuf]) -> bool {
    candidates.iter().any(|path| path.exists())
}

/// The synchronous IPC implementation, kept private to the worker thread.
struct DiscordRpcHandler {
    client: Option<DiscordIpcClient>,
    start_time: u64,
    enabled: bool,
    view: Arc<Mutex<DiscordPresenceView>>,
}

impl DiscordRpcHandler {
    #[cfg(test)]
    fn new() -> Self {
        Self::with_view(Arc::default())
    }

    fn with_view(view: Arc<Mutex<DiscordPresenceView>>) -> Self {
        let start_time = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_secs())
            .unwrap_or(0);
        if let Ok(mut view) = view.lock() {
            view.started_at = start_time;
        }
        Self {
            client: None,
            start_time,
            enabled: false,
            view,
        }
    }

    fn change_view(&self, change: impl FnOnce(&mut DiscordPresenceView)) {
        if let Ok(mut view) = self.view.lock() {
            change(&mut view);
        }
    }

    fn connect(&mut self) -> bool {
        if !self.enabled || self.client.is_some() {
            return self.client.is_some();
        }
        let mut client = DiscordIpcClient::new(DISCORD_CLIENT_ID);
        let Some(ready) = handshake(&mut client) else {
            return false;
        };
        if let Some(user) = DiscordUser::from_ready(&ready) {
            self.change_view(|view| view.user = Some(user));
        }
        self.client = Some(client);
        true
    }

    fn set_activity(&mut self, presence: &DiscordPresence) -> bool {
        if !self.enabled {
            return false;
        }
        if !self.connect() {
            return false;
        }
        let Some(client) = &mut self.client else {
            return false;
        };
        let payload = activity_payload(presence, self.start_time);
        if client.set_activity(payload).is_ok() {
            self.change_view(|view| view.published = Some(presence.clone()));
            true
        } else {
            self.disconnect();
            false
        }
    }

    fn clear_activity(&mut self) {
        self.change_view(|view| view.published = None);
        if let Some(client) = &mut self.client {
            let _ = client.clear_activity();
        }
    }

    fn disconnect(&mut self) {
        self.change_view(|view| view.published = None);
        if let Some(mut client) = self.client.take() {
            let _ = client.close();
        }
    }

    fn shutdown(&mut self) {
        self.clear_activity();
        self.enabled = false;
        self.disconnect();
    }

    fn set_enabled(&mut self, enabled: bool) {
        if self.enabled == enabled {
            return;
        }
        if enabled {
            self.enabled = true;
        } else {
            self.shutdown();
        }
    }
}

/// `DiscordIpc::connect` with the `READY` reply kept: it names the user.
fn handshake(client: &mut DiscordIpcClient) -> Option<Value> {
    client.connect_ipc().ok()?;
    client
        .send(json!({ "v": 1, "client_id": DISCORD_CLIENT_ID }), 0)
        .ok()?;
    client.recv().ok().map(|(_, ready)| ready)
}

impl Drop for DiscordRpcHandler {
    fn drop(&mut self) {
        self.shutdown();
    }
}

enum Command {
    Update(DiscordPresence),
    SetEnabled(bool),
    Shutdown,
}

/// Non-blocking handle used by the TUI. Presence updates are deduplicated
/// before they reach the worker, so streaming frames do not spam Discord IPC.
pub struct DiscordRpcWorker {
    sender: Sender<Command>,
    last_presence: Arc<Mutex<Option<DiscordPresence>>>,
    view: Arc<Mutex<DiscordPresenceView>>,
    enabled: AtomicBool,
    thread: Option<JoinHandle<()>>,
}

impl DiscordRpcWorker {
    pub fn new(enabled: bool) -> Self {
        let (sender, receiver) = mpsc::channel();
        let view = Arc::new(Mutex::new(DiscordPresenceView::default()));
        let handler_view = Arc::clone(&view);
        let thread = thread::Builder::new()
            .name("rustcode-discord-rpc".to_owned())
            .spawn(move || run_worker(receiver, enabled, handler_view))
            .expect("Discord RPC worker thread should start");
        Self {
            sender,
            last_presence: Arc::new(Mutex::new(None)),
            view,
            enabled: AtomicBool::new(enabled),
            thread: Some(thread),
        }
    }

    pub fn update(&self, presence: DiscordPresence) {
        let Ok(mut last_presence) = self.last_presence.lock() else {
            return;
        };
        if last_presence.as_ref() == Some(&presence) {
            return;
        }
        *last_presence = Some(presence.clone());
        let _ = self.sender.send(Command::Update(presence));
    }

    pub(crate) fn view(&self) -> DiscordPresenceView {
        self.view
            .lock()
            .map(|view| view.clone())
            .unwrap_or_default()
    }

    pub fn set_enabled(&self, enabled: bool) {
        if self.enabled.swap(enabled, Ordering::Relaxed) != enabled {
            let _ = self.sender.send(Command::SetEnabled(enabled));
        }
    }

    pub fn shutdown(mut self) {
        let _ = self.sender.send(Command::Shutdown);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Drop for DiscordRpcWorker {
    fn drop(&mut self) {
        let _ = self.sender.send(Command::Shutdown);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn run_worker(
    receiver: mpsc::Receiver<Command>,
    initially_enabled: bool,
    view: Arc<Mutex<DiscordPresenceView>>,
) {
    let mut handler = DiscordRpcHandler::with_view(view);
    handler.enabled = initially_enabled;
    let mut desired = None;
    let mut retry_at = Instant::now();
    let mut retry_delay = INITIAL_RETRY_DELAY;
    let mut total_tokens = None;
    let mut total_loaded = false;
    let mut total_updated_at = Instant::now();
    let mut refresh_total = true;

    loop {
        match receiver.recv_timeout(Duration::from_secs(1)) {
            Ok(Command::Update(presence)) => {
                if desired.as_ref().is_some_and(|previous: &DiscordPresence| {
                    previous.state != "Idle" && presence.state == "Idle"
                }) {
                    refresh_total = true;
                }
                desired = Some(presence);
            }
            Ok(Command::SetEnabled(enabled)) => {
                apply_enablement(&mut handler, enabled, &mut retry_at, &mut retry_delay);
            }
            Ok(Command::Shutdown) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }

        if !handler.enabled {
            continue;
        }
        let Some(presence) = desired.as_ref() else {
            continue;
        };
        if refresh_total
            || !total_loaded
            || total_updated_at.elapsed() >= TOKEN_TOTAL_REFRESH_INTERVAL
        {
            total_tokens = crate::data_store::total_reported_tokens().ok().flatten();
            total_loaded = true;
            total_updated_at = Instant::now();
            refresh_total = false;
        }
        if Instant::now() < retry_at {
            continue;
        }
        if handler.set_activity(&presence.with_release_metadata(total_tokens)) {
            retry_delay = INITIAL_RETRY_DELAY;
        } else {
            retry_at = Instant::now() + retry_delay;
            retry_delay = (retry_delay * 2).min(MAX_RETRY_DELAY);
        }
    }
}

fn apply_enablement(
    handler: &mut DiscordRpcHandler,
    enabled: bool,
    retry_at: &mut Instant,
    retry_delay: &mut Duration,
) {
    if handler.enabled == enabled {
        return;
    }
    handler.set_enabled(enabled);
    *retry_at = Instant::now();
    *retry_delay = INITIAL_RETRY_DELAY;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot(kind: ActivityKind, detail: Option<&str>) -> ActivitySnapshot {
        ActivitySnapshot {
            kind,
            label: "test".to_owned(),
            detail: detail.map(str::to_owned),
            animated: false,
        }
    }

    #[test]
    fn activity_mapping_includes_session_title_and_state() {
        let presence = DiscordPresence::from_activity_with_usage(
            &snapshot(ActivityKind::RunningTool, Some("run_command")),
            "Fix parser",
            None,
        );
        assert_eq!(presence.state, "Running tools");
        assert_eq!(presence.details, "Fix parser · run_command");
    }

    #[test]
    fn worker_queues_only_discord_enablement_transitions() {
        let (sender, receiver) = mpsc::channel();
        let worker = DiscordRpcWorker {
            sender,
            last_presence: Arc::new(Mutex::new(None)),
            view: Arc::default(),
            enabled: AtomicBool::new(false),
            thread: None,
        };

        worker.set_enabled(false);
        worker.set_enabled(true);
        worker.set_enabled(true);
        worker.set_enabled(false);

        assert!(matches!(receiver.try_recv(), Ok(Command::SetEnabled(true))));
        assert!(matches!(
            receiver.try_recv(),
            Ok(Command::SetEnabled(false))
        ));
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn activity_mapping_sanitizes_and_bounds_titles() {
        let presence = DiscordPresence::from_activity_with_usage(
            &snapshot(ActivityKind::Ready, None),
            &format!("bad\n{}", "x".repeat(200)),
            None,
        );
        assert!(!presence.details.contains('\n'));
        assert!(presence.details.chars().count() <= MAX_ACTIVITY_CHARS + 1);
    }

    #[test]
    fn activity_payload_contains_repository_button_and_safe_asset_metadata() {
        let presence = DiscordPresence {
            state: "Thinking".to_owned(),
            details: "rustcode · out 1.2k".to_owned(),
        };
        let payload = serde_json::to_value(activity_payload(&presence, 42))
            .expect("Discord activity should serialize");

        assert_eq!(payload["name"], "RustCode");
        assert_eq!(payload["state"], "Thinking");
        assert_eq!(payload["details"], "rustcode · out 1.2k");
        assert_eq!(payload["assets"]["large_image"], "rustcode_logo");
        assert_eq!(
            payload["assets"]["large_text"],
            "RustCode — GitHub repository"
        );
        assert_eq!(payload["timestamps"]["start"], 42);
        assert_eq!(payload["buttons"][0]["label"], "Visit repo");
        assert_eq!(
            payload["buttons"][0]["url"],
            "https://github.com/LHagfoss/rustcode"
        );
        assert_eq!(payload["buttons"][1]["label"], "Install");
        assert_eq!(payload["buttons"][1]["url"], DISCORD_INSTALL_URL);
        assert!(!payload.to_string().contains("/Users/"));
        assert!(!payload.to_string().contains("token"));
    }

    #[test]
    fn workspace_fallback_uses_only_a_sanitized_basename() {
        assert_eq!(
            workspace_basename(Some(Path::new("/Users/alice/private/rustcode"))),
            "rustcode"
        );
        assert_eq!(
            workspace_basename(Some(Path::new(r"C:\Users\alice\private\rustcode"))),
            "rustcode"
        );
        assert_eq!(
            workspace_basename(Some(Path::new("/tmp/repo\nwith-control"))),
            "repo with-control"
        );
        assert!(
            !workspace_basename(Some(Path::new("/Users/alice/private/rustcode")))
                .contains("/Users/alice")
        );
    }

    #[test]
    fn token_usage_is_compact_and_checkpointed() {
        let usage = TokenUsage {
            completion_tokens: 1_234,
            total_tokens: 12_345,
            ..Default::default()
        };
        assert_eq!(
            format_token_usage(Some(&usage)).as_deref(),
            Some("out 1.2k · total 12k")
        );

        let nearby = TokenUsage {
            completion_tokens: 1_249,
            total_tokens: 12_399,
            ..usage
        };
        assert_eq!(
            format_token_usage(Some(&nearby)),
            format_token_usage(Some(&usage))
        );

        let presence = DiscordPresence::from_activity_with_usage(
            &snapshot(ActivityKind::Working, None),
            "rustcode",
            Some(&usage),
        );
        assert_eq!(presence.details, "rustcode · out 1.2k · total 12k");
    }

    #[test]
    fn disabled_worker_accepts_updates_without_connecting() {
        let worker = DiscordRpcWorker::new(false);
        worker.update(DiscordPresence {
            state: "Idle".to_owned(),
            details: "session".to_owned(),
        });
        worker.shutdown();
    }

    #[test]
    fn no_discord_socket_is_a_normal_unavailable_state() {
        let temporary = tempfile::tempdir().expect("temporary directory");
        let candidates = (0..10)
            .map(|index| temporary.path().join(format!("discord-ipc-{index}")))
            .collect::<Vec<_>>();
        assert!(!ipc_socket_detected_in(&candidates));
    }

    #[test]
    fn repeated_enablement_keeps_retry_backoff_and_changes_clear_the_worker() {
        let mut handler = DiscordRpcHandler::new();
        let mut retry_at = Instant::now() + MAX_RETRY_DELAY;
        let pending_retry = retry_at;
        let mut retry_delay = MAX_RETRY_DELAY;

        apply_enablement(&mut handler, false, &mut retry_at, &mut retry_delay);
        assert_eq!(retry_at, pending_retry);
        assert_eq!(retry_delay, MAX_RETRY_DELAY);
        assert!(!handler.enabled);

        apply_enablement(&mut handler, true, &mut retry_at, &mut retry_delay);
        assert!(handler.enabled);
        assert_eq!(retry_delay, INITIAL_RETRY_DELAY);
        assert!(retry_at <= Instant::now());

        apply_enablement(&mut handler, false, &mut retry_at, &mut retry_delay);
        assert!(!handler.enabled);
        assert!(handler.client.is_none());
        assert_eq!(retry_delay, INITIAL_RETRY_DELAY);
    }

    #[test]
    fn the_ready_handshake_names_the_user_without_trusting_its_text() {
        let ready = json!({"cmd": "DISPATCH", "evt": "READY", "data": {"v": 1, "user": {
            "id": "80351110224678912", "username": "nelly", "global_name": "Nelly\n",
            "avatar": "8342729096ea3675442027381ff50dfe", "discriminator": "0"}}});
        assert_eq!(
            DiscordUser::from_ready(&ready),
            Some(DiscordUser {
                id: "80351110224678912".into(),
                username: "nelly".into(),
                display_name: Some("Nelly".into()),
                avatar_url: Some(
                    "https://cdn.discordapp.com/avatars/80351110224678912/8342729096ea3675442027381ff50dfe.png?size=128"
                        .into()
                ),
            })
        );
        let no_avatar = json!({"data": {"user": {"id": "1", "username": "a", "avatar": null}}});
        let user = DiscordUser::from_ready(&no_avatar).unwrap();
        assert_eq!((user.display_name, user.avatar_url), (None, None));
        let odd_id = json!({"data": {"user": {"id": "1/../x", "username": "a"}}});
        assert_eq!(DiscordUser::from_ready(&odd_id), None);
        let odd_hash = json!({"data": {"user": {"id": "1", "username": "a", "avatar": "x/../y"}}});
        assert_eq!(DiscordUser::from_ready(&odd_hash).unwrap().avatar_url, None);
        assert_eq!(DiscordUser::from_ready(&json!({"evt": "ERROR"})), None);
    }

    #[test]
    fn the_preview_shows_what_discord_accepted_else_what_would_publish() {
        let mut view = DiscordPresenceView {
            started_at: 1_700_000_000,
            ..DiscordPresenceView::default()
        };
        let pending = view.preview(|| DiscordPresence::for_project(false, "app"));
        assert_eq!(pending["details"], "app");
        assert_eq!(pending["live"], false);
        assert_eq!(pending["startedAt"], Value::Null);
        assert_eq!(pending["button"]["url"], DISCORD_REPOSITORY_URL);

        view.published = Some(DiscordPresence::for_project(true, "web"));
        let live = view.preview(|| unreachable!("the published activity wins"));
        assert_eq!(live["details"], "web");
        assert_eq!(live["state"], "Working");
        assert_eq!(live["startedAt"], 1_700_000_000);
        assert_eq!(live["user"], Value::Null);
    }

    #[test]
    fn handler_shutdown_without_connection_is_safe() {
        DiscordRpcHandler::new().shutdown();
    }
}
