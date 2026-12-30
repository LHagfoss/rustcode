//! The hub role (#3957, `docs/architecture/hub-plan.md` phase 5).
//!
//! A hub is an ordinary machine with `"hub": true` in `<config>/hub.json`
//! (`rc machines hub on`). Another machine joins it with
//! `rc machines hub join <machine>`: that machine's gateway keeps an
//! outbound WebSocket to the hub's gateway, the device connection it already
//! has as a paired desktop or command line, and switches it to the hub link
//! with a `hub_join` frame. The hub can then reach it without any inbound
//! port on the member.
//!
//! An outside agent signed in on the hub that names a member in `machine`
//! has its call checked by the hub's own gate first, then sent to the member
//! as a `hub_call`. The member answers it through its own outside-agent gate,
//! at the access it granted the hub (`hub_result`), so a member is never
//! reached above the ceiling it set, whatever the agent may do on the hub.
//! Threads stay on the machine that runs them; nothing is copied to the hub.
//!
//! While a member is offline the hub keeps what can wait (`start_session`,
//! `message_session`) in a bounded mailbox and delivers it when the member
//! joins again. Everything else fails at once, naming the machine and when
//! it was last seen. The fleet still talks directly when the hub is down: the
//! hub only adds a route, it replaces none.
//!
//! The frames are the hub's own, between two RustCode gateways, and are not
//! part of the phone's remote protocol contract (`docs/remote-protocol`).

use super::gateway::MAX_FRAME_BYTES;
use crate::daemon::private_files::{publish_private_json, read_private_json};
/// The outside-agent access levels, which a membership's ceiling uses.
pub use crate::orchestration::outside::Scope;
use crate::orchestration::tool_socket::CallAnswer;
use chrono::{DateTime, Utc};
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_util::sync::CancellationToken;

/// The role file, next to `machines.json`.
pub const HUB_FILE: &str = "hub.json";
/// What the hub knows about its members, connected or not.
const MEMBERS_FILE: &str = "remote/hub-members.json";
/// Calls waiting for an offline member.
const MAILBOX_FILE: &str = "remote/hub-mailbox.json";
const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;
/// The most members a hub remembers; the least recently seen go first.
const MAX_MEMBERS: usize = 64;
/// Calls kept for one offline machine.
pub const MAILBOX_PER_MACHINE: usize = 32;
/// Calls kept for every offline machine together.
pub const MAILBOX_TOTAL: usize = 256;
/// How long a call waits for an offline machine before it is dropped.
pub const MAILBOX_DAYS: i64 = 7;
/// How long the hub waits for a member to answer one call. `wait_thread`
/// waits for a turn, so this is long; the call may still finish there.
pub const HUB_CALL_TIMEOUT: Duration = Duration::from_secs(300);
/// How long the hub waits for a member to open a multiplexed ACP stream.
pub const HUB_ACP_OPEN_TIMEOUT: Duration = Duration::from_secs(15);
/// Maximum concurrent proxied ACP streams carried over one member link.
pub const MAX_ACP_STREAMS: usize = 16;
/// The tools that may wait for an offline member: each one only hands the
/// member work, and the agent is told the work is queued, not done.
pub const QUEUEABLE: [&str; 2] = [
    crate::orchestration::START_SESSION,
    crate::orchestration::MESSAGE_SESSION,
];
/// The largest answer a member sends; a longer one is cut with a note.
const MAX_CONTENT_BYTES: usize = MAX_FRAME_BYTES - 64 * 1024;

// ------------------------------------------------------------ the role file

/// `<config>/hub.json`: whether this machine is the fleet's hub, and the hub
/// this machine joined. Either, both or neither.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HubConfig {
    /// This machine is the hub: members may join it.
    #[serde(default)]
    pub hub: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member: Option<Membership>,
    /// The hub also runs a relay ([`crate::remote_relay`]) and hands its
    /// members the link, so each one registers with it on its own.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub relay: bool,
    /// The name or address members and devices dial the hub's relay at, when
    /// the hub's own routes do not name it (a port forward to a public IP).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_host: Option<String>,
}

/// The hub this machine keeps a link to, and what the hub may do here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Membership {
    /// The hub's `host_id`, as `machines.json` saves it.
    pub machine: String,
    /// The hub's name when it was joined, for messages.
    pub name: String,
    /// The ceiling for every call the hub forwards, at the outside-agent
    /// levels. Read-only unless the owner raised it.
    pub access: Scope,
    /// Ask in the app before a forwarded call that changes something.
    #[serde(default = "yes")]
    pub ask: bool,
}

fn yes() -> bool {
    true
}

impl HubConfig {
    pub fn path(config_dir: &Path) -> PathBuf {
        config_dir.join(HUB_FILE)
    }

    /// The role file, or the default (no role) when there is none or it does
    /// not parse.
    pub fn load(config_dir: &Path) -> Self {
        let path = Self::path(config_dir);
        if !path.exists() {
            return Self::default();
        }
        read_private_json(&path, 64 * 1024).unwrap_or_default()
    }

    /// The role file of this user's configuration directory.
    pub fn current() -> Self {
        crate::config::get_config_dir()
            .map(|dir| Self::load(&dir))
            .unwrap_or_default()
    }

    pub fn save(&self, config_dir: &Path) -> anyhow::Result<()> {
        publish_private_json(&Self::path(config_dir), self)
    }
}

// ---------------------------------------------------------------- the frames

/// What a member sends on its link.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MemberFrame {
    /// Switch this authenticated connection to the hub link. The access and
    /// `ask` are the member's own ceiling, shown on the hub; the member
    /// enforces them.
    HubJoin {
        access: Scope,
        #[serde(default)]
        ask: bool,
    },
    HubResult {
        call_id: u64,
        success: bool,
        content: String,
    },
    AcpOpened {
        stream_id: u64,
    },
    AcpFrame {
        stream_id: u64,
        payload: Value,
    },
    AcpClosed {
        stream_id: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

/// What the hub sends on a member's link.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HubFrame {
    HubJoined,
    /// The relay the hub runs, as a join link, or none when it stopped. Sent
    /// after `hub_joined` and whenever it changes.
    HubRelay {
        #[serde(default)]
        link: Option<String>,
    },
    HubCall {
        call_id: u64,
        tool: String,
        arguments: Value,
        /// Who asked on the hub, for the member's audit log and approval card.
        caller: String,
    },
    MobileOpen {
        stream_id: u64,
        phone: String,
    },
    AcpOpen {
        stream_id: u64,
    },
    AcpFrame {
        stream_id: u64,
        payload: Value,
    },
    AcpClose {
        stream_id: u64,
    },
}

impl MemberFrame {
    /// The join frame, when `text` is one.
    pub fn parse_join(text: &str) -> Option<(Scope, bool)> {
        match serde_json::from_str(text).ok()? {
            Self::HubJoin { access, ask } => Some((access, ask)),
            Self::HubResult { .. }
            | Self::AcpOpened { .. }
            | Self::AcpFrame { .. }
            | Self::AcpClosed { .. } => None,
        }
    }
}

/// A member's answer, cut to fit one frame.
pub fn result_frame(call_id: u64, success: bool, mut content: String) -> MemberFrame {
    if content.len() > MAX_CONTENT_BYTES {
        let mut end = MAX_CONTENT_BYTES;
        while !content.is_char_boundary(end) {
            end -= 1;
        }
        content.truncate(end);
        content.push_str("\n[cut: the answer was longer than the hub link carries]");
    }
    MemberFrame::HubResult {
        call_id,
        success,
        content,
    }
}

// --------------------------------------------------------------- the members

/// One member as the hub shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HubMember {
    pub host_id: String,
    pub name: String,
    /// The ceiling the member said it grants the hub.
    pub access: Scope,
    pub ask: bool,
    pub online: bool,
    /// When the member last joined or left; now while it is online.
    pub last_seen_at: DateTime<Utc>,
    /// Calls waiting for it.
    #[serde(default)]
    pub queued: usize,
    /// Queued calls delivered to it lately, newest first, with how they ended.
    #[serde(default)]
    pub deliveries: Vec<Delivery>,
}

/// How a queued call ended once the member received it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Delivery {
    pub tool: String,
    pub at: DateTime<Utc>,
    pub success: bool,
    /// The start of the member's answer, so a refusal says why.
    pub outcome: String,
}

/// How much of a member's answer a delivery record keeps.
const OUTCOME_LIMIT: usize = 200;
/// The most delivery records the hub keeps per member.
const DELIVERIES_PER_MACHINE: usize = 20;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct KnownMember {
    host_id: String,
    name: String,
    access: Scope,
    #[serde(default)]
    ask: bool,
    last_seen_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Mail {
    id: String,
    host_id: String,
    tool: String,
    arguments: Value,
    caller: String,
    queued_at: DateTime<Utc>,
    /// The link it was last sent on; a newer link resends it only once that
    /// link is gone.
    #[serde(default)]
    in_flight: Option<u64>,
    /// Set once the member answered it; kept, bounded, as a record.
    #[serde(default)]
    delivered: Option<Delivery>,
}

/// One event arriving from a member on a multiplexed ACP stream.
#[derive(Debug, Clone, PartialEq)]
pub enum HubAcpEvent {
    Frame(Value),
    Closed(Option<String>),
}

/// A live proxied ACP stream multiplexed over a member's hub link.
pub struct HubAcpStream {
    stream_id: u64,
    commands: mpsc::Sender<LinkCommand>,
    incoming: mpsc::Receiver<HubAcpEvent>,
}

impl HubAcpStream {
    pub async fn send(&self, payload: Value) -> Result<(), ()> {
        self.commands
            .send(LinkCommand::SendAcp {
                stream_id: self.stream_id,
                payload,
            })
            .await
            .map_err(|_| ())
    }

    pub async fn recv(&mut self) -> Option<HubAcpEvent> {
        self.incoming.recv().await
    }
}

impl Drop for HubAcpStream {
    fn drop(&mut self) {
        let _ = self.commands.try_send(LinkCommand::CloseAcp {
            stream_id: self.stream_id,
        });
    }
}

/// A call on its way to a connected member.
struct Outgoing {
    tool: String,
    arguments: Value,
    caller: String,
    reply: oneshot::Sender<CallAnswer>,
}

enum LinkCommand {
    Call(Outgoing),
    OpenAcp {
        phone: Option<String>,
        reply: oneshot::Sender<Result<HubAcpStream, String>>,
    },
    SendAcp {
        stream_id: u64,
        payload: Value,
    },
    CloseAcp {
        stream_id: u64,
    },
}

struct Link {
    device: String,
    epoch: u64,
    commands: mpsc::Sender<LinkCommand>,
    /// Cancelled when a newer link from the same machine replaces this one,
    /// so a task holding open ACP streams still ends.
    superseded: CancellationToken,
}

#[derive(Default)]
struct Inner {
    links: HashMap<String, Link>,
    next_epoch: u64,
    /// Every link still being served, including one a newer link replaced.
    live: std::collections::HashSet<u64>,
}

/// How a forwarded call ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum HubCallAnswer {
    /// `machine` names no member of this hub (or this machine is no hub):
    /// the caller answers it as it would without a hub.
    NotMember,
    Answered {
        success: bool,
        content: String,
    },
}

impl HubCallAnswer {
    fn failure(content: impl Into<String>) -> Self {
        Self::Answered {
            success: false,
            content: content.into(),
        }
    }
}

/// The hub's members: the links of the connected ones, and on disk what it
/// knows about all of them and the calls waiting for the offline ones.
pub struct Members {
    dir: PathBuf,
    relay_link: Mutex<Option<String>>,
    inner: Mutex<Inner>,
    roster_version: tokio::sync::watch::Sender<u64>,
    phones: bool,
}

impl Members {
    pub fn new(config_dir: &Path) -> Self {
        Self {
            dir: config_dir.to_owned(),
            relay_link: Mutex::new(None),
            inner: Mutex::new(Inner::default()),
            roster_version: tokio::sync::watch::Sender::new(0),
            phones: false,
        }
    }

    pub(super) fn subscribe_roster(&self) -> tokio::sync::watch::Receiver<u64> {
        self.roster_version.subscribe()
    }

    fn notify_roster(&self) {
        self.roster_version.send_modify(|version| {
            *version = version.wrapping_add(1);
        });
    }

    pub(super) fn phone_links(dir: &Path) -> Self {
        Self {
            phones: true,
            ..Self::new(dir)
        }
    }

    pub(super) fn linked(&self, machine: &str, device: &str) -> bool {
        self.inner()
            .links
            .get(machine)
            .is_some_and(|link| link.device == device && !link.commands.is_closed())
    }

    /// The join link of the relay this hub runs now, if it runs one.
    pub fn relay_link(&self) -> Option<String> {
        self.relay_link
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    pub(super) fn set_relay_link(&self, link: Option<String>) {
        *self
            .relay_link
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = link;
    }

    fn inner(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Whether this machine takes members now.
    pub fn is_hub(&self) -> bool {
        HubConfig::load(&self.dir).hub
    }

    fn known(&self) -> Vec<KnownMember> {
        read_private_json(&self.dir.join(MEMBERS_FILE), MAX_FILE_BYTES).unwrap_or_default()
    }

    fn save_known(&self, known: &[KnownMember]) {
        if let Err(error) = publish_private_json(&self.dir.join(MEMBERS_FILE), &known) {
            crate::dbg_log!("hub: members not saved: {error:#}");
        }
    }

    fn mail(&self) -> Vec<Mail> {
        let cutoff = Utc::now() - chrono::Duration::days(MAILBOX_DAYS);
        let mut mail: Vec<Mail> =
            read_private_json(&self.dir.join(MAILBOX_FILE), MAX_FILE_BYTES).unwrap_or_default();
        mail.retain(|item| item.queued_at > cutoff);
        mail
    }

    fn save_mail(&self, mail: &[Mail]) -> bool {
        match publish_private_json(&self.dir.join(MAILBOX_FILE), &mail) {
            Ok(()) => true,
            Err(error) => {
                crate::dbg_log!("hub: mailbox not saved: {error:#}");
                false
            }
        }
    }

    fn remember(&self, host_id: &str, name: &str, access: Scope, ask: bool) {
        let mut known = self.known();
        known.retain(|member| member.host_id != host_id);
        known.push(KnownMember {
            host_id: host_id.to_owned(),
            name: name.to_owned(),
            access,
            ask,
            last_seen_at: Utc::now(),
        });
        known.sort_by_key(|member| std::cmp::Reverse(member.last_seen_at));
        known.truncate(MAX_MEMBERS);
        self.save_known(&known);
    }

    fn seen(&self, host_id: &str) {
        let mut known = self.known();
        if let Some(member) = known.iter_mut().find(|member| member.host_id == host_id) {
            member.last_seen_at = Utc::now();
            self.save_known(&known);
        }
    }

    /// The member `selector` names: its `host_id`, or a name only one member has.
    fn resolve(&self, selector: &str) -> Result<Option<KnownMember>, String> {
        let selector = selector.trim();
        let known = self.known();
        if let Some(member) = known.iter().find(|member| member.host_id == selector) {
            return Ok(Some(member.clone()));
        }
        let named: Vec<&KnownMember> = known
            .iter()
            .filter(|member| member.name.eq_ignore_ascii_case(selector))
            .collect();
        match named.as_slice() {
            [] => Ok(None),
            [one] => Ok(Some((*one).clone())),
            _ => Err(format!(
                "error: more than one machine on this hub is called {selector}; pass its id from list_machines instead. Nothing was sent."
            )),
        }
    }

    /// Whether `selector` names a member this hub knows, linked or not.
    pub fn knows(&self, selector: &str) -> bool {
        !matches!(self.resolve(selector), Ok(None))
    }

    /// Every member, connected ones first.
    pub fn list(&self) -> Vec<HubMember> {
        let online: Vec<String> = self.inner().links.keys().cloned().collect();
        let mail = self.mail();
        let mut members: Vec<HubMember> = self
            .known()
            .into_iter()
            .map(|member| {
                let online = online.contains(&member.host_id);
                let theirs = mail.iter().filter(|item| item.host_id == member.host_id);
                let mut deliveries: Vec<Delivery> = theirs
                    .clone()
                    .filter_map(|item| item.delivered.clone())
                    .collect();
                deliveries.sort_by_key(|delivery| std::cmp::Reverse(delivery.at));
                HubMember {
                    queued: theirs.filter(|item| item.delivered.is_none()).count(),
                    deliveries,
                    host_id: member.host_id,
                    name: member.name,
                    access: member.access,
                    ask: member.ask,
                    online,
                    last_seen_at: if online {
                        Utc::now()
                    } else {
                        member.last_seen_at
                    },
                }
            })
            .collect();
        members.sort_by_key(|member| !member.online);
        members
    }

    /// Send one call to the member `selector` names, or queue it while that
    /// member is offline, or refuse it.
    pub async fn call(
        &self,
        selector: &str,
        tool: &str,
        arguments: Value,
        caller: &str,
    ) -> HubCallAnswer {
        if !self.is_hub() {
            return HubCallAnswer::NotMember;
        }
        let member = match self.resolve(selector) {
            Ok(Some(member)) => member,
            Ok(None) => return HubCallAnswer::NotMember,
            Err(message) => return HubCallAnswer::failure(message),
        };
        let link = self
            .inner()
            .links
            .get(&member.host_id)
            .map(|link| link.commands.clone());
        if let Some(commands) = link {
            let (reply, answer) = oneshot::channel();
            let sent = commands
                .send(LinkCommand::Call(Outgoing {
                    tool: tool.to_owned(),
                    arguments: arguments.clone(),
                    caller: caller.to_owned(),
                    reply,
                }))
                .await;
            if sent.is_ok() {
                return match tokio::time::timeout(HUB_CALL_TIMEOUT, answer).await {
                    Ok(Ok(answer)) => HubCallAnswer::Answered {
                        success: answer.success,
                        content: answer.content,
                    },
                    Ok(Err(_)) if tool == crate::orchestration::LIST_SESSIONS => {
                        Self::inventory_offline(&member.name)
                    }
                    Ok(Err(_)) => HubCallAnswer::failure(format!(
                        "error: {} went offline before it answered {tool}. It may have run there; check with list_threads on that machine before retrying.",
                        member.name
                    )),
                    Err(_) => HubCallAnswer::failure(format!(
                        "error: {} did not answer {tool} within {} seconds. It may still finish there.",
                        member.name,
                        HUB_CALL_TIMEOUT.as_secs()
                    )),
                };
            }
        }
        if tool == crate::orchestration::LIST_SESSIONS {
            return Self::inventory_offline(&member.name);
        }
        self.offline(&member, tool, arguments, caller)
    }

    /// Open a multiplexed ACP stream to the connected member `selector` names.
    pub async fn open_acp(&self, selector: &str) -> Result<HubAcpStream, String> {
        self.open_stream(selector, None).await
    }

    pub(super) async fn open_stream(
        &self,
        selector: &str,
        mobile: Option<(&str, &str)>,
    ) -> Result<HubAcpStream, String> {
        let member = if self.phones {
            if mobile.is_none() {
                return Err("only phone streams are supported".into());
            }
            KnownMember {
                host_id: selector.into(),
                name: selector.into(),
                access: Scope::ReadOnly,
                ask: true,
                last_seen_at: Utc::now(),
            }
        } else {
            if !self.is_hub() {
                return Err("this machine is not the fleet's hub".to_owned());
            }
            match self.resolve(selector) {
                Ok(Some(member)) => member,
                Ok(None) => return Err(format!("{selector} is not a member of this hub")),
                Err(message) => return Err(message),
            }
        };
        let commands = self
            .inner()
            .links
            .get(&member.host_id)
            .filter(|link| {
                mobile.is_none_or(|(device, _)| member.host_id == selector && device == link.device)
            })
            .map(|link| link.commands.clone())
            .ok_or_else(|| format!("{} is offline", member.name))?;
        let (reply, opened) = oneshot::channel();
        commands
            .send(LinkCommand::OpenAcp {
                reply,
                phone: mobile.map(|(_, phone)| phone.to_owned()),
            })
            .await
            .map_err(|_| format!("{} went offline", member.name))?;
        match tokio::time::timeout(HUB_ACP_OPEN_TIMEOUT, opened).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(format!("{} went offline before opening ACP", member.name)),
            Err(_) => Err(format!(
                "{} did not open ACP within {} seconds",
                member.name,
                HUB_ACP_OPEN_TIMEOUT.as_secs()
            )),
        }
    }

    fn inventory_offline(name: &str) -> HubCallAnswer {
        HubCallAnswer::failure(json!({"error":{
            "code":"MACHINE_OFFLINE",
            "message":format!("{name} is offline. Wake the machine and reconnect its hub link, then retry.")
        }}).to_string())
    }

    fn offline(
        &self,
        member: &KnownMember,
        tool: &str,
        mut arguments: Value,
        caller: &str,
    ) -> HubCallAnswer {
        let last_seen = member.last_seen_at.format("%Y-%m-%d %H:%M UTC");
        if !QUEUEABLE.contains(&tool) {
            return HubCallAnswer::failure(format!(
                "error: {} is offline (last seen {last_seen}), and {tool} cannot wait for it. Nothing was sent. Only starting a thread and sending one a message wait on the hub.",
                member.name
            ));
        }
        let mut mail = self.mail();
        let waiting = |item: &&Mail| item.delivered.is_none();
        let theirs = mail
            .iter()
            .filter(waiting)
            .filter(|item| item.host_id == member.host_id)
            .count();
        if theirs >= MAILBOX_PER_MACHINE || mail.iter().filter(waiting).count() >= MAILBOX_TOTAL {
            return HubCallAnswer::failure(format!(
                "error: {} is offline (last seen {last_seen}) and the hub already holds as many calls for it as it keeps. Nothing was sent.",
                member.name
            ));
        }
        let id = uuid::Uuid::new_v4().simple().to_string();
        // Delivered at most once per member process: a redelivery after a
        // link that dropped before the answer replays the first answer.
        if arguments
            .get(crate::orchestration::CLIENT_REQUEST_ID)
            .is_none()
            && let Some(object) = arguments.as_object_mut()
        {
            object.insert(
                crate::orchestration::CLIENT_REQUEST_ID.to_owned(),
                json!(format!("hub-{id}")),
            );
        }
        mail.push(Mail {
            id,
            host_id: member.host_id.clone(),
            tool: tool.to_owned(),
            arguments,
            caller: caller.to_owned(),
            queued_at: Utc::now(),
            in_flight: None,
            delivered: None,
        });
        if !self.save_mail(&mail) {
            return HubCallAnswer::failure(format!(
                "error: {} is offline (last seen {last_seen}), and the hub could not save the call to deliver later. Nothing was queued.",
                member.name
            ));
        }
        HubCallAnswer::Answered {
            success: true,
            content: json!({
                "queued": true,
                "machine": member.name,
                "last_seen": member.last_seen_at,
                "note": format!(
                    "{} is offline. The hub holds this {tool} and delivers it when the machine connects again, for up to {MAILBOX_DAYS} days. Nothing has run yet.",
                    member.name
                ),
            })
            .to_string(),
        }
    }

    #[cfg(test)]
    pub(crate) fn inventory_fixture(
        &self,
        dir: PathBuf,
        runner: std::sync::Arc<dyn crate::orchestration::outside::Runner>,
    ) -> tokio::task::JoinHandle<()> {
        let (_, _, mut calls, _) = self.join("mac-id", "device", "Mac", Scope::ReadOnly, false);
        tokio::spawn(async move {
            let settings = crate::orchestration::outside::Settings {
                grants: dir.join("outside-agents.json"),
                data: None,
                approval_wait: Duration::from_secs(1),
                needs_approver: false,
            };
            while let Some(LinkCommand::Call(call)) = calls.recv().await {
                let answer = crate::orchestration::outside_hub::answer_for_hub_with(
                    &settings,
                    runner.as_ref(),
                    &dir,
                    &call.tool,
                    &call.arguments,
                    &call.caller,
                    &CancellationToken::new(),
                )
                .await;
                call.reply.send(answer).unwrap();
            }
        })
    }

    /// Register a member's link, replacing an older one from the same
    /// machine. Its commands arrive on the receiver until [`Self::leave`].
    fn join(
        &self,
        host_id: &str,
        device: &str,
        name: &str,
        access: Scope,
        ask: bool,
    ) -> (
        u64,
        mpsc::Sender<LinkCommand>,
        mpsc::Receiver<LinkCommand>,
        CancellationToken,
    ) {
        if !self.phones {
            self.remember(host_id, name, access, ask);
        }
        let (commands, receiver) = mpsc::channel(256);
        let superseded = CancellationToken::new();
        let mut inner = self.inner();
        inner.next_epoch += 1;
        let epoch = inner.next_epoch;
        inner.live.insert(epoch);
        if let Some(old) = inner.links.insert(
            host_id.to_owned(),
            Link {
                device: device.to_owned(),
                epoch,
                commands: commands.clone(),
                superseded: superseded.clone(),
            },
        ) {
            old.superseded.cancel();
        }
        drop(inner);
        self.notify_roster();
        (epoch, commands, receiver, superseded)
    }

    fn leave(&self, host_id: &str, epoch: u64) {
        let mut inner = self.inner();
        inner.live.remove(&epoch);
        if inner
            .links
            .get(host_id)
            .is_some_and(|link| link.epoch == epoch)
        {
            inner.links.remove(host_id);
            drop(inner);
            if !self.phones {
                self.seen(host_id);
            }
            self.notify_roster();
        }
    }

    /// The calls waiting for `host_id` that no live link is already
    /// delivering, marked as sent on link `epoch`.
    fn take_mail(&self, host_id: &str, epoch: u64) -> Vec<Mail> {
        let live = self.inner().live.clone();
        let mut mail = self.mail();
        let mut taken = Vec::new();
        for item in mail.iter_mut() {
            let busy = item.in_flight.is_some_and(|sent| live.contains(&sent));
            if item.host_id == host_id && item.delivered.is_none() && !busy {
                item.in_flight = Some(epoch);
                taken.push(item.clone());
            }
        }
        if !taken.is_empty() {
            self.save_mail(&mail);
        }
        taken
    }

    /// Record how the member answered queued call `id`, keeping the newest
    /// records per member.
    fn delivered(&self, id: &str, success: bool, content: &str) {
        let mut mail = self.mail();
        let Some(item) = mail.iter_mut().find(|item| item.id == id) else {
            return;
        };
        let mut outcome = content.trim().to_owned();
        if outcome.len() > OUTCOME_LIMIT {
            let mut end = OUTCOME_LIMIT;
            while !outcome.is_char_boundary(end) {
                end -= 1;
            }
            outcome.truncate(end);
            outcome.push('…');
        }
        item.in_flight = None;
        item.delivered = Some(Delivery {
            tool: item.tool.clone(),
            at: Utc::now(),
            success,
            outcome,
        });
        let host = item.host_id.clone();
        let mut records: Vec<(DateTime<Utc>, String)> = mail
            .iter()
            .filter(|item| item.host_id == host)
            .filter_map(|item| item.delivered.as_ref().map(|d| (d.at, item.id.clone())))
            .collect();
        records.sort_by_key(|(at, _)| std::cmp::Reverse(*at));
        let dropped: Vec<String> = records
            .into_iter()
            .skip(DELIVERIES_PER_MACHINE)
            .map(|(_, id)| id)
            .collect();
        mail.retain(|item| !dropped.contains(&item.id));
        self.save_mail(&mail);
    }
}

// ------------------------------------------------------------------ the link

/// Who joined: the device record's identity, never the frame's.
pub(super) struct Joined {
    pub host_id: String,
    pub device: String,
    pub name: String,
    pub access: Scope,
    pub ask: bool,
}

/// How a link's timing is bounded; the gateway's own [`super::gateway::Limits`].
#[derive(Clone, Copy)]
pub(super) struct LinkTimes {
    pub write_timeout: Duration,
    pub ping_interval: Duration,
    pub idle_timeout: Duration,
}

enum Waiting {
    Caller(oneshot::Sender<CallAnswer>),
    Mail(String),
}

/// Serve one member's link until it closes, the member leaves the hub or
/// the hub role is turned off. Returns when the socket is done with.
pub(super) async fn serve<W, R>(
    members: &Members,
    joined: Joined,
    writer: &mut W,
    reader: &mut R,
    times: LinkTimes,
) where
    W: Sink<Message, Error = WsError> + Unpin,
    R: Stream<Item = Result<Message, WsError>> + Unpin,
{
    let (epoch, link_commands, mut commands, superseded) = members.join(
        &joined.host_id,
        &joined.device,
        &joined.name,
        joined.access,
        joined.ask,
    );
    struct Active<'a>(&'a Members, &'a str, u64);
    impl Drop for Active<'_> {
        fn drop(&mut self) {
            self.0.leave(self.1, self.2)
        }
    }
    let _active = Active(members, &joined.host_id, epoch);
    crate::dbg_log!(
        "hub: {} joined at {} access",
        joined.name,
        joined.access.as_str()
    );
    let mut waiting: HashMap<u64, Waiting> = HashMap::new();
    let mut next_call: u64 = 0;
    let mut acp_opening: HashMap<u64, oneshot::Sender<Result<HubAcpStream, String>>> =
        HashMap::new();
    let mut acp_streams: HashMap<u64, mpsc::Sender<HubAcpEvent>> = HashMap::new();
    let mut next_stream: u64 = 0;
    let send = |frame: &HubFrame| Message::text(serde_json::to_string(frame).unwrap_or_default());
    'link: {
        if write(writer, send(&HubFrame::HubJoined), times.write_timeout)
            .await
            .is_none()
        {
            break 'link;
        }
        let mut relay_sent = members.relay_link();
        let relay_frame = |link: &Option<String>| HubFrame::HubRelay { link: link.clone() };
        if write(writer, send(&relay_frame(&relay_sent)), times.write_timeout)
            .await
            .is_none()
        {
            break 'link;
        }
        for item in if members.phones {
            Vec::new()
        } else {
            members.take_mail(&joined.host_id, epoch)
        } {
            next_call += 1;
            waiting.insert(next_call, Waiting::Mail(item.id));
            let frame = HubFrame::HubCall {
                call_id: next_call,
                tool: item.tool,
                arguments: item.arguments,
                caller: item.caller,
            };
            if write(writer, send(&frame), times.write_timeout)
                .await
                .is_none()
            {
                break 'link;
            }
        }
        let mut ping = tokio::time::interval_at(
            tokio::time::Instant::now() + times.ping_interval,
            times.ping_interval,
        );
        let mut last_heard = tokio::time::Instant::now();
        loop {
            tokio::select! {
                _ = superseded.cancelled() => break 'link,
                command = commands.recv() => {
                    // A newer link from the same machine took over.
                    let Some(command) = command else { break 'link };
                    match command {
                        LinkCommand::Call(call) => {
                            next_call += 1;
                            let frame = HubFrame::HubCall {
                                call_id: next_call,
                                tool: call.tool,
                                arguments: call.arguments,
                                caller: call.caller,
                            };
                            waiting.insert(next_call, Waiting::Caller(call.reply));
                            if write(writer, send(&frame), times.write_timeout).await.is_none() {
                                break 'link;
                            }
                        }
                        LinkCommand::OpenAcp { reply, phone } => {
                            if acp_opening.len() + acp_streams.len() >= MAX_ACP_STREAMS {
                                let _ = reply.send(Err(format!(
                                    "too many open ACP streams to {}",
                                    joined.name
                                )));
                                continue;
                            }
                            next_stream += 1;
                            acp_opening.insert(next_stream, reply);
                            let frame = match phone {
                                Some(phone) => HubFrame::MobileOpen { stream_id: next_stream, phone },
                                None => HubFrame::AcpOpen { stream_id: next_stream },
                            };
                            if write(writer, send(&frame), times.write_timeout).await.is_none() {
                                break 'link;
                            }
                        }
                        LinkCommand::SendAcp { stream_id, payload } => {
                            if !acp_streams.contains_key(&stream_id) {
                                continue;
                            }
                            let frame = HubFrame::AcpFrame { stream_id, payload };
                            let Ok(encoded) = serde_json::to_string(&frame) else {
                                continue;
                            };
                            if encoded.len() > MAX_FRAME_BYTES {
                                if let Some(tx) = acp_streams.remove(&stream_id) {
                                    let _ = tx.try_send(HubAcpEvent::Closed(Some(
                                        "frame exceeded the hub link size limit".to_owned(),
                                    )));
                                }
                                let close = HubFrame::AcpClose { stream_id };
                                if write(writer, send(&close), times.write_timeout).await.is_none() {
                                    break 'link;
                                }
                                continue;
                            }
                            if write(writer, Message::text(encoded), times.write_timeout)
                                .await
                                .is_none()
                            {
                                break 'link;
                            }
                        }
                        LinkCommand::CloseAcp { stream_id } => {
                            let removed = acp_streams.remove(&stream_id).is_some()
                                || acp_opening.remove(&stream_id).is_some();
                            if removed {
                                let frame = HubFrame::AcpClose { stream_id };
                                if write(writer, send(&frame), times.write_timeout).await.is_none() {
                                    break 'link;
                                }
                            }
                        }
                    }
                }
                _ = ping.tick() => {
                    if last_heard.elapsed() >= times.idle_timeout || (!members.phones && !members.is_hub()) {
                        break 'link;
                    }
                    if write(writer, Message::Ping(Default::default()), times.write_timeout).await.is_none() {
                        break 'link;
                    }
                    let relay_now = members.relay_link();
                    if relay_now != relay_sent {
                        relay_sent = relay_now;
                        if write(writer, send(&relay_frame(&relay_sent)), times.write_timeout).await.is_none() {
                            break 'link;
                        }
                    }
                }
                inbound = reader.next() => match inbound {
                    Some(Ok(Message::Text(text))) => {
                        last_heard = tokio::time::Instant::now();
                        let Ok(frame) = serde_json::from_str::<MemberFrame>(text.as_str()) else {
                            continue;
                        };
                        match frame {
                            MemberFrame::HubJoin { .. } => {}
                            MemberFrame::HubResult { call_id, success, content } => {
                                match waiting.remove(&call_id) {
                                    Some(Waiting::Caller(reply)) => {
                                        let _ = reply.send(CallAnswer { success, content });
                                    }
                                    Some(Waiting::Mail(id)) => {
                                        crate::dbg_log!(
                                            "hub: delivered a queued call to {} ({})",
                                            joined.name,
                                            if success { "ok" } else { "refused" }
                                        );
                                        members.delivered(&id, success, &content);
                                    }
                                    None => {}
                                }
                            }
                            MemberFrame::AcpOpened { stream_id } => {
                                let Some(reply) = acp_opening.remove(&stream_id) else {
                                    let close = HubFrame::AcpClose { stream_id };
                                    if write(writer, send(&close), times.write_timeout)
                                        .await
                                        .is_none()
                                    {
                                        break 'link;
                                    }
                                    continue;
                                };
                                let (tx, rx) = mpsc::channel(256);
                                let stream = HubAcpStream {
                                    stream_id,
                                    commands: link_commands.clone(),
                                    incoming: rx,
                                };
                                acp_streams.insert(stream_id, tx);
                                if reply.send(Ok(stream)).is_err() {
                                    acp_streams.remove(&stream_id);
                                    let close = HubFrame::AcpClose { stream_id };
                                    if write(writer, send(&close), times.write_timeout)
                                        .await
                                        .is_none()
                                    {
                                        break 'link;
                                    }
                                }
                            }
                            MemberFrame::AcpFrame { stream_id, payload } => {
                                let closed = match acp_streams.get(&stream_id) {
                                    Some(tx) => tx.try_send(HubAcpEvent::Frame(payload)).is_err(),
                                    None => false,
                                };
                                if closed {
                                    acp_streams.remove(&stream_id);
                                    let close = HubFrame::AcpClose { stream_id };
                                    if write(writer, send(&close), times.write_timeout)
                                        .await
                                        .is_none()
                                    {
                                        break 'link;
                                    }
                                }
                            }
                            MemberFrame::AcpClosed { stream_id, reason } => {
                                if let Some(reply) = acp_opening.remove(&stream_id) {
                                    let why = reason.unwrap_or_else(|| {
                                        format!("{} closed the ACP stream", joined.name)
                                    });
                                    let _ = reply.send(Err(why));
                                } else if let Some(tx) = acp_streams.remove(&stream_id) {
                                    let _ = tx.try_send(HubAcpEvent::Closed(reason));
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_))) => {
                        last_heard = tokio::time::Instant::now();
                    }
                    Some(Ok(Message::Binary(_))) | Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break 'link,
                },
            }
        }
    }
    crate::dbg_log!("hub: {} left", joined.name);
}

async fn write<W>(writer: &mut W, message: Message, deadline: Duration) -> Option<()>
where
    W: Sink<Message, Error = WsError> + Unpin,
{
    match tokio::time::timeout(deadline, writer.send(message)).await {
        Ok(Ok(())) => Some(()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hub_dir() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        HubConfig {
            hub: true,
            member: None,
            ..Default::default()
        }
        .save(dir.path())
        .unwrap();
        dir
    }

    fn times() -> LinkTimes {
        LinkTimes {
            write_timeout: Duration::from_secs(5),
            ping_interval: Duration::from_secs(30),
            idle_timeout: Duration::from_secs(90),
        }
    }

    fn joined(name: &str, access: Scope) -> Joined {
        Joined {
            host_id: format!("host-{name}"),
            device: "device".into(),
            name: name.to_owned(),
            access,
            ask: false,
        }
    }

    /// A member at the other end of an in-memory link: what the hub writes
    /// arrives on `from_hub`, and what is pushed on `to_hub` reaches the hub.
    struct Wire {
        from_hub: mpsc::UnboundedReceiver<Message>,
        to_hub: mpsc::UnboundedSender<Result<Message, WsError>>,
    }

    impl Wire {
        async fn frame(&mut self) -> HubFrame {
            loop {
                match tokio::time::timeout(Duration::from_secs(5), self.from_hub.recv())
                    .await
                    .expect("the hub writes in time")
                    .expect("the link is open")
                {
                    Message::Text(text) => return serde_json::from_str(text.as_str()).unwrap(),
                    _ => continue,
                }
            }
        }

        fn answer(&self, call_id: u64, content: &str) {
            let frame = MemberFrame::HubResult {
                call_id,
                success: true,
                content: content.to_owned(),
            };
            self.to_hub
                .send(Ok(Message::text(serde_json::to_string(&frame).unwrap())))
                .unwrap();
        }
    }

    fn link(
        members: std::sync::Arc<Members>,
        joined: Joined,
    ) -> (Wire, tokio::task::JoinHandle<()>) {
        let (hub_out, from_hub) = mpsc::unbounded_channel::<Message>();
        let (to_hub, hub_in) = mpsc::unbounded_channel::<Result<Message, WsError>>();
        let task = tokio::spawn(async move {
            let mut writer = Box::pin(futures_util::sink::unfold(
                hub_out,
                |out: mpsc::UnboundedSender<Message>, message: Message| async move {
                    out.send(message).map_err(|_| WsError::ConnectionClosed)?;
                    Ok::<_, WsError>(out)
                },
            ));
            let mut reader = Box::pin(futures_util::stream::unfold(
                hub_in,
                |mut hub_in| async move { hub_in.recv().await.map(|item| (item, hub_in)) },
            ));
            serve(&members, joined, &mut writer, &mut reader, times()).await;
        });
        (Wire { from_hub, to_hub }, task)
    }

    #[test]
    fn the_role_file_round_trips_and_defaults_to_no_role() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(HubConfig::load(dir.path()), HubConfig::default());
        let config = HubConfig {
            hub: false,
            member: Some(Membership {
                machine: "vps-id".into(),
                name: "vps".into(),
                access: Scope::Delegate,
                ask: true,
            }),
            ..Default::default()
        };
        config.save(dir.path()).unwrap();
        assert_eq!(HubConfig::load(dir.path()), config);
        // A file written by hand without `ask` asks.
        std::fs::write(
            HubConfig::path(dir.path()),
            r#"{"member":{"machine":"a","name":"a","access":"read_only"}}"#,
        )
        .unwrap();
        assert!(HubConfig::load(dir.path()).member.unwrap().ask);
    }

    #[test]
    fn a_join_frame_is_told_from_everything_else() {
        assert_eq!(
            MemberFrame::parse_join(r#"{"type":"hub_join","access":"delegate","ask":true}"#),
            Some((Scope::Delegate, true))
        );
        assert_eq!(MemberFrame::parse_join(r#"{"type":"acp_open"}"#), None);
        assert_eq!(
            MemberFrame::parse_join(
                r#"{"type":"hub_result","call_id":1,"success":true,"content":""}"#
            ),
            None
        );
    }

    #[test]
    fn a_long_answer_is_cut_to_fit_one_frame() {
        let MemberFrame::HubResult { content, .. } =
            result_frame(1, true, "é".repeat(MAX_FRAME_BYTES))
        else {
            unreachable!()
        };
        assert!(content.len() < MAX_FRAME_BYTES);
        assert!(content.ends_with("hub link carries]"));
    }

    #[tokio::test]
    async fn a_call_reaches_a_connected_member_and_its_answer_comes_back() {
        let dir = hub_dir();
        let members = std::sync::Arc::new(Members::new(dir.path()));
        let (mut wire, _task) = link(members.clone(), joined("laptop", Scope::Delegate));
        assert_eq!(wire.frame().await, HubFrame::HubJoined);
        assert_eq!(wire.frame().await, HubFrame::HubRelay { link: None });
        let call = {
            let members = members.clone();
            tokio::spawn(async move {
                members
                    .call("LAPTOP", "list_sessions", json!({}), "ChatGPT")
                    .await
            })
        };
        let HubFrame::HubCall {
            call_id,
            tool,
            caller,
            ..
        } = wire.frame().await
        else {
            panic!("expected a call")
        };
        assert_eq!(
            (tool.as_str(), caller.as_str()),
            ("list_sessions", "ChatGPT")
        );
        wire.answer(call_id, "three threads");
        assert_eq!(
            call.await.unwrap(),
            HubCallAnswer::Answered {
                success: true,
                content: "three threads".into()
            }
        );
        let listed = members.list();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].online);
        assert_eq!(listed[0].access, Scope::Delegate);
    }

    #[tokio::test]
    async fn an_unknown_machine_or_a_machine_that_is_no_hub_is_not_a_member() {
        let dir = hub_dir();
        let members = Members::new(dir.path());
        assert_eq!(
            members
                .call("nobody", "list_sessions", json!({}), "x")
                .await,
            HubCallAnswer::NotMember
        );
        let plain = tempfile::tempdir().unwrap();
        let members = Members::new(plain.path());
        assert_eq!(
            members
                .call("laptop", "list_sessions", json!({}), "x")
                .await,
            HubCallAnswer::NotMember
        );
    }

    #[tokio::test]
    async fn an_offline_member_gets_queued_work_on_its_next_join_and_nothing_else() {
        let dir = hub_dir();
        let members = std::sync::Arc::new(Members::new(dir.path()));
        let (mut wire, task) = link(members.clone(), joined("laptop", Scope::Delegate));
        assert_eq!(wire.frame().await, HubFrame::HubJoined);
        assert_eq!(wire.frame().await, HubFrame::HubRelay { link: None });
        drop(wire);
        task.await.unwrap();
        assert!(!members.list()[0].online);

        // A read cannot wait; a start can, and says it has not run.
        let HubCallAnswer::Answered { success, content } = members
            .call("laptop", "list_sessions", json!({}), "x")
            .await
        else {
            panic!()
        };
        assert!(
            !success && content.contains("laptop is offline"),
            "{content}"
        );
        assert_eq!(
            serde_json::from_str::<Value>(&content).unwrap()["error"]["code"],
            "MACHINE_OFFLINE"
        );
        let HubCallAnswer::Answered { success, content } = members
            .call(
                "laptop",
                crate::orchestration::START_SESSION,
                json!({"prompt": "go"}),
                "ChatGPT",
            )
            .await
        else {
            panic!()
        };
        assert!(success && content.contains("\"queued\":true"), "{content}");
        assert_eq!(members.list()[0].queued, 1);

        // On the next join the call arrives with a retry key, and its answer
        // empties the mailbox.
        let (mut wire, _task) = link(members.clone(), joined("laptop", Scope::Delegate));
        assert_eq!(wire.frame().await, HubFrame::HubJoined);
        assert_eq!(wire.frame().await, HubFrame::HubRelay { link: None });
        let HubFrame::HubCall {
            call_id,
            tool,
            arguments,
            ..
        } = wire.frame().await
        else {
            panic!()
        };
        assert_eq!(tool, crate::orchestration::START_SESSION);
        assert!(
            arguments[crate::orchestration::CLIENT_REQUEST_ID]
                .as_str()
                .unwrap()
                .starts_with("hub-")
        );
        wire.answer(call_id, "{}");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while members.list()[0].queued > 0 {
            assert!(tokio::time::Instant::now() < deadline, "never delivered");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    #[test]
    fn a_call_in_flight_on_a_live_link_is_not_sent_again_and_its_outcome_is_kept() {
        let dir = hub_dir();
        let members = Members::new(dir.path());
        members.remember("h", "laptop", Scope::Delegate, false);
        let member = members.known().remove(0);
        let answer = members.offline(
            &member,
            crate::orchestration::MESSAGE_SESSION,
            json!({}),
            "x",
        );
        assert!(matches!(
            answer,
            HubCallAnswer::Answered { success: true, .. }
        ));
        let (old, _, _old_calls, _superseded) =
            members.join("h", "device", "laptop", Scope::Delegate, false);
        let sent = members.take_mail("h", old);
        assert_eq!(sent.len(), 1);
        let (new, _, _new_calls, _superseded_by_new) =
            members.join("h", "device", "laptop", Scope::Delegate, false);
        assert!(
            members.take_mail("h", new).is_empty(),
            "the old link still delivers it"
        );
        members.leave("h", old);
        let (newer, _, _newer_calls, _superseded_last) =
            members.join("h", "device", "laptop", Scope::Delegate, false);
        assert_eq!(
            members.take_mail("h", newer).len(),
            1,
            "resent once that link is gone"
        );
        members.delivered(
            &sent[0].id,
            false,
            "error: approval needed and no app is open",
        );
        let listed = &members.list()[0];
        assert_eq!(listed.queued, 0);
        assert_eq!(listed.deliveries.len(), 1);
        assert!(!listed.deliveries[0].success);
        assert!(listed.deliveries[0].outcome.contains("approval needed"));
        assert!(
            members.take_mail("h", newer).is_empty(),
            "a delivered call is never resent"
        );
    }

    #[test]
    fn a_call_the_hub_cannot_save_is_not_reported_as_queued() {
        let dir = hub_dir();
        std::fs::create_dir_all(dir.path().join(MAILBOX_FILE)).unwrap();
        let members = Members::new(dir.path());
        members.remember("h", "laptop", Scope::Delegate, false);
        let member = members.known().remove(0);
        let HubCallAnswer::Answered { success, content } = members.offline(
            &member,
            crate::orchestration::MESSAGE_SESSION,
            json!({}),
            "x",
        ) else {
            panic!()
        };
        assert!(
            !success && content.contains("Nothing was queued"),
            "{content}"
        );
    }

    #[tokio::test]
    async fn the_mailbox_is_bounded_per_machine() {
        let dir = hub_dir();
        let members = std::sync::Arc::new(Members::new(dir.path()));
        let (wire, task) = link(members.clone(), joined("laptop", Scope::Delegate));
        drop(wire);
        task.await.unwrap();
        for _ in 0..MAILBOX_PER_MACHINE {
            let answer = members
                .call(
                    "laptop",
                    crate::orchestration::MESSAGE_SESSION,
                    json!({}),
                    "x",
                )
                .await;
            assert!(matches!(
                answer,
                HubCallAnswer::Answered { success: true, .. }
            ));
        }
        let HubCallAnswer::Answered { success, content } = members
            .call(
                "laptop",
                crate::orchestration::MESSAGE_SESSION,
                json!({}),
                "x",
            )
            .await
        else {
            panic!()
        };
        assert!(!success && content.contains("as many calls"), "{content}");
    }

    #[tokio::test]
    async fn a_member_that_drops_mid_call_is_reported_and_a_newer_link_replaces_an_older_one() {
        let dir = hub_dir();
        let members = std::sync::Arc::new(Members::new(dir.path()));
        let (mut first, first_task) = link(members.clone(), joined("laptop", Scope::ReadOnly));
        assert_eq!(first.frame().await, HubFrame::HubJoined);
        assert_eq!(first.frame().await, HubFrame::HubRelay { link: None });
        let call = {
            let members = members.clone();
            tokio::spawn(
                async move { members.call("laptop", "read_session", json!({}), "x").await },
            )
        };
        let HubFrame::HubCall { .. } = first.frame().await else {
            panic!()
        };
        // The hub loses the member before it answers.
        drop(first);
        first_task.await.unwrap();
        let HubCallAnswer::Answered { success, content } = call.await.unwrap() else {
            panic!()
        };
        assert!(!success && content.contains("went offline"), "{content}");

        let (mut older, older_task) = link(members.clone(), joined("laptop", Scope::ReadOnly));
        assert_eq!(older.frame().await, HubFrame::HubJoined);
        assert_eq!(older.frame().await, HubFrame::HubRelay { link: None });
        let (mut newer, _newer_task) = link(members.clone(), joined("laptop", Scope::Delegate));
        assert_eq!(newer.frame().await, HubFrame::HubJoined);
        assert_eq!(newer.frame().await, HubFrame::HubRelay { link: None });
        tokio::time::timeout(Duration::from_secs(5), older_task)
            .await
            .expect("the older link ends")
            .unwrap();
        let listed = members.list();
        assert!(listed[0].online, "the newer link is still registered");
        assert_eq!(listed[0].access, Scope::Delegate);
    }

    #[tokio::test]
    async fn a_member_learns_the_relay_the_hub_runs_when_it_joins() {
        let dir = hub_dir();
        let members = std::sync::Arc::new(Members::new(dir.path()));
        let link_text = "rustcode-relay://hub.example:17880?fp=ab&secret=s".to_owned();
        members.set_relay_link(Some(link_text.clone()));
        let (mut wire, _task) = link(members.clone(), joined("laptop", Scope::ReadOnly));
        assert_eq!(wire.frame().await, HubFrame::HubJoined);
        assert_eq!(
            wire.frame().await,
            HubFrame::HubRelay {
                link: Some(link_text)
            }
        );
    }

    #[test]
    fn an_older_member_reads_a_hub_file_without_the_relay() {
        let config: HubConfig = serde_json::from_str(r#"{"hub":true}"#).unwrap();
        assert!(config.hub && !config.relay && config.relay_host.is_none());
        let saved = serde_json::to_string(&config).unwrap();
        assert!(!saved.contains("relay"), "{saved}");
    }

    #[tokio::test]
    async fn acp_streams_multiplex_over_a_member_link_and_close_on_drop() {
        let dir = hub_dir();
        let members = std::sync::Arc::new(Members::new(dir.path()));
        let (mut wire, _task) = link(members.clone(), joined("studio", Scope::Delegate));
        assert_eq!(wire.frame().await, HubFrame::HubJoined);
        assert_eq!(wire.frame().await, HubFrame::HubRelay { link: None });

        for (selector, device) in [("studio", "device"), ("host-studio", "other")] {
            assert!(
                members
                    .open_stream(selector, Some((device, "phone")))
                    .await
                    .is_err()
            );
        }

        let opener = {
            let members = members.clone();
            tokio::spawn(async move { members.open_acp("studio").await })
        };
        let HubFrame::AcpOpen { stream_id } = wire.frame().await else {
            panic!("expected acp_open")
        };
        wire.to_hub
            .send(Ok(Message::text(
                serde_json::to_string(&MemberFrame::AcpOpened { stream_id }).unwrap(),
            )))
            .unwrap();
        let mut stream = opener.await.unwrap().expect("acp stream opened");

        let request = json!({"jsonrpc": "2.0", "id": 1, "method": "session/list"});
        stream.send(request.clone()).await.unwrap();
        assert_eq!(
            wire.frame().await,
            HubFrame::AcpFrame {
                stream_id,
                payload: request,
            }
        );

        let reply = json!({"jsonrpc": "2.0", "id": 1, "result": {"sessions": []}});
        wire.to_hub
            .send(Ok(Message::text(
                serde_json::to_string(&MemberFrame::AcpFrame {
                    stream_id,
                    payload: reply.clone(),
                })
                .unwrap(),
            )))
            .unwrap();
        assert_eq!(stream.recv().await, Some(HubAcpEvent::Frame(reply)));

        drop(stream);
        assert_eq!(wire.frame().await, HubFrame::AcpClose { stream_id });
    }

    #[tokio::test]
    async fn open_acp_fails_for_unknown_or_offline_members() {
        let dir = hub_dir();
        let members = std::sync::Arc::new(Members::new(dir.path()));
        assert!(
            members
                .open_acp("missing")
                .await
                .err()
                .unwrap()
                .contains("not a member")
        );
        let (wire, task) = link(members.clone(), joined("studio", Scope::Delegate));
        drop(wire);
        task.await.unwrap();
        assert!(
            members
                .open_acp("studio")
                .await
                .err()
                .unwrap()
                .contains("offline")
        );
    }
}
