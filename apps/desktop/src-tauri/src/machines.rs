//! Settings › Machines: the other computers this app is paired with.
//!
//! The webview cannot dial a machine itself (the gateway refuses browser
//! `Origin`s, and the pairing token is in the operating system credential
//! store), so this module owns the connection to each saved machine: one
//! supervisor per machine that connects over the first route that answers,
//! retries with jittered backoff for as long as the machine is saved — the
//! route that worked last first, and at once when this computer's network
//! changes, it wakes from sleep, the app comes to the front, a probe finds a
//! route that answers, or an agent asks (`machines_retry`) — and relays the machine's ACP
//! frames to the webview over a Tauri Channel in the same shape the local
//! engine uses
//! (`engine.rs`). `rustcode-client` holds the registry, the tokens, the
//! pairing flow and the WebSocket; nothing here hands a token to the webview.
//!
//! Names follow docs/terminology.md: a **machine** is a computer, Settings ›
//! Machines lists them, and the server is what runs on each one.

pub(crate) mod discovery;

use crate::engine::EngineEvent;
use crate::machine_link::Link;
use anyhow::Error;
use lifecycle::{joins, stop};
use rustcode_client::machine::{machine_from_pairing, normalize_code, Connector};
use rustcode_client::tokens::{self as token_store, STORE_TIMEOUT};
use rustcode_client::{
    backoff_delay_for, Approved, Cause, ClientKind, DiscoveredMachine, Machine, MachineRegistry,
    OverlayProvider, ProbeOutcome, Route, RouteChange, RouteProbe, TokenStore, Unreachable,
};
use serde::Serialize;
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::ipc::Channel;
use tokio::sync::Notify;

#[path = "machine_attempts.rs"]
mod attempts;
#[path = "machine_lifecycle.rs"]
mod lifecycle;
use attempts::{lasted, Repeats};

/// How long Bonjour listens when Settings › Machines asks for the machines on
/// this network.
pub const DISCOVERY: Duration = Duration::from_secs(4);

/// A connection that stayed up this long resets the backoff: a machine that
/// worked and then dropped is tried again after a second, not after a minute.
pub const STABLE_AFTER: Duration = Duration::from_secs(30);

/// How often a machine that is waiting looks at this computer's own addresses,
/// so a network change (a VPN up, another Wi-Fi) is acted on in seconds instead
/// of at the end of the backoff.
pub const NETWORK_POLL: Duration = Duration::from_secs(5);

/// How long one write to a connected machine may take. A peer that vanished
/// without a reset leaves a full send buffer, and a write to it would block
/// until TCP gives up, minutes later, with the row still saying Connected.
/// Longer than the gateway's own 10 s, so a 1 MiB upload over a slow uplink
/// is not mistaken for a dead link.
pub const SEND_TIMEOUT: Duration = Duration::from_secs(30);

/// Where a machine stands, as the page shows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MachineState {
    /// A connection is being made now.
    Connecting,
    Connected,
    /// Not reachable; the supervisor tries again after `retryInSecs`.
    Offline,
    /// A route answered, but the machine would not serve this computer: its
    /// server is not running, it speaks another protocol version, it does not
    /// allow this device. `reason` says which; the supervisor keeps trying,
    /// since most of these end on the machine's side.
    Unavailable,
    /// The machine refused this computer's pairing: it has to be paired again.
    NeedsPairing,
    /// Not connected and not trying: the app has not asked yet, or was told to stop.
    Stopped,
}

/// One way to reach a machine, as the page shows it.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteView {
    /// `lan`, `tailscale`, `vpn` or `public`.
    kind: &'static str,
    address: String,
    /// `netbird`, `tailscale` or `zerotier` when the machine named the overlay
    /// the address is on; the app labels the route with it.
    provider: Option<&'static str>,
    /// The traffic is encrypted: by the network itself (Tailscale, a VPN), or
    /// by the machine's own TLS once its certificate is pinned, on any route.
    /// A plain LAN route to a machine that is not pinned never is (#3701).
    encrypted: bool,
    /// What the last test of this route found, or none if it was never tested.
    probe: Option<ProbeView>,
    /// Turned off by the user: shown, never dialled.
    off: bool,
    /// Added by the user, so removing it is final.
    manual: bool,
    /// An SSH route's `user@host` or alias, and the gateway port there.
    ssh_destination: Option<String>,
    ssh_gateway_port: Option<u16>,
}

impl RouteView {
    fn of(route: &Route, machine: &Machine) -> Self {
        Self {
            kind: route.kind.as_str(),
            address: route.address.clone(),
            provider: route.provider.map(OverlayProvider::as_str),
            encrypted: machine.route_encrypted(route),
            probe: machine.probe_for(&route.address).map(ProbeView::of),
            off: route.off,
            manual: route.manual,
            ssh_destination: route.ssh.as_ref().map(|ssh| ssh.destination.clone()),
            ssh_gateway_port: route.ssh.as_ref().map(|ssh| ssh.gateway_port),
        }
    }
}

/// A machine that moved to another kind of network while this app held it.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteChangeView {
    /// Counts the changes of this machine since the app started.
    seq: u64,
    /// The route it was on and the one it is on now.
    from: RouteView,
    to: RouteView,
    /// From a tunnel to a network that does not encrypt.
    downgrade: bool,
}

/// The last test of one route, as the page shows it.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeView {
    /// `reachable`, `refused`, `timeout` or `unreachable`.
    outcome: &'static str,
    /// Milliseconds to connect, or to be turned away; none for a timeout.
    latency_ms: Option<u64>,
    detail: Option<String>,
    /// RFC 3339.
    at: String,
}

impl ProbeView {
    fn of(probe: &RouteProbe) -> Self {
        Self {
            outcome: probe.outcome.as_str(),
            latency_ms: probe.latency_ms,
            detail: probe.detail.clone(),
            at: probe.at.to_rfc3339(),
        }
    }
}

/// A saved machine and its live state.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineView {
    /// The machine's `host_id`, which is what every command takes.
    id: String,
    /// New threads are not started here from this app.
    paused: bool,
    /// The name the machine reports.
    name: String,
    /// The name this app shows for it, or none while the reported one is shown.
    display_name: Option<String>,
    /// The glyph this app draws, or none for the platform's own.
    icon: Option<String>,
    /// The series tint of that glyph.
    icon_tint: Option<String>,
    /// `macos`, `windows`, `linux`, or `unknown` for a machine that does not
    /// report one yet.
    platform: String,
    /// The RustCode version it reported when it last answered, or none from a
    /// machine that has not said. The row compares it with this app's version.
    version: Option<String>,
    /// Every route saved for it, in the order they are tried.
    routes: Vec<RouteView>,
    /// The route this connection came up over, or the one it will try first.
    route: Option<RouteView>,
    /// The latest time this app reached the machine over another kind of
    /// network than before (the LAN where it was a tunnel). The app tells the
    /// person once per `seq`.
    route_change: Option<RouteChangeView>,
    state: MachineState,
    /// Why it is not connected, as a word to branch on (`unreachable`,
    /// `rejected_token`, `version_mismatch`, `not_allowed`,
    /// `server_not_running`, `busy`, `rejected`, `dropped`), or none while it
    /// is connected or has not tried yet.
    reason: Option<&'static str>,
    /// Why it is not connected, in words a person can act on.
    detail: Option<String>,
    /// What to check when it is reachable one way and not another, e.g. the
    /// overlay route does not answer while the LAN does.
    hint: Option<String>,
    /// Seconds until the next attempt, while it waits.
    retry_in_secs: Option<u64>,
    /// A forwarded port whose tunnel, run outside RustCode, is why the
    /// machine is away: the row offers to let RustCode manage that tunnel.
    forward: Option<ForwardView>,
    /// RFC 3339, as the registry stores it.
    added_at: String,
    last_connected_at: Option<String>,
}

/// The forwarded-port route of a machine whose tunnel is down, and the SSH
/// route that would replace it when the app found the `ssh -L` behind it.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardView {
    /// The forwarded route's address, e.g. `127.0.0.1:17880`.
    address: String,
    /// The host that `ssh -L` signs in to, when found: what the row fills in.
    ssh: Option<String>,
    ssh_port: Option<u16>,
    identity: Option<String>,
    /// The gateway's port on that host, where the forward pointed.
    gateway_port: u16,
}

impl ForwardView {
    fn of(stalled: &Stalled) -> Self {
        let ssh = stalled.owner.as_ref();
        Self {
            address: stalled.address.clone(),
            ssh: ssh.map(|ssh| ssh.destination.clone()),
            ssh_port: ssh.and_then(|ssh| ssh.port),
            identity: ssh
                .and_then(|ssh| ssh.identity.as_ref())
                .map(|path| path.to_string_lossy().into_owned()),
            gateway_port: ssh.map_or(rustcode_client::DEFAULT_PORT, |ssh| ssh.gateway_port),
        }
    }
}

/// What `machines_discover` answers: the rows the Add sheet lists, and what to
/// say when the local search failed (the overlay rows are there either way).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Discovery {
    pub rows: Vec<DiscoveredView>,
    pub notice: Option<String>,
}

/// A machine the Add sheet lists without an address typed: one Bonjour found
/// on this network, or one whose handshake reported an overlay address this
/// app saved for it.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredView {
    name: String,
    /// `bonjour` for a machine announcing itself here, `overlay` for a saved
    /// machine reached at an address its own handshake reported.
    source: &'static str,
    /// The address to dial: a LAN one when there is one.
    address: Option<String>,
    addresses: Vec<String>,
    gateway_id: Option<String>,
    /// `macos`, `windows`, `linux`, or none for a machine that has not said.
    platform: Option<String>,
    /// The RustCode version it reported, when it is a saved machine that has
    /// answered: an older one is what the row says to update.
    version: Option<String>,
    /// `lan`, `netbird`, `tailscale`, `zerotier`, `vpn` or `public`.
    route_kind: String,
    /// What to check when one route answers and another does not (#3402).
    hint: Option<String>,
    /// Whether this app already has it.
    saved: bool,
}

/// What the app receives while it asks a machine to connect.
#[derive(Clone, Debug, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PairingEvent {
    /// The request is in front of the owner of that machine. `askId` is the
    /// page's own name for it, which `machines_cancel` and `machines_pair` take.
    Waiting { ask_id: String, host: String },
    /// The owner accepted; the code the machine now shows is what pairs it.
    Approved {
        ask_id: String,
        code_length: u32,
        expires_in_secs: u64,
    },
    /// The owner denied the request.
    Refused { message: String },
}

/// An accepted connection request waiting for the code.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AskView {
    ask_id: String,
    code_length: u32,
    expires_in_secs: u64,
}

/// An accepted request and what the page asked for, kept until the code
/// arrives. The socket inside `approved` is the connection the code travels
/// on, so it must stay open between the two commands.
struct PendingApproval {
    approved: Approved,
    address: String,
    name: Option<String>,
}

/// One machine's supervisor.
struct Live {
    /// Sends one JSON-RPC line to the machine. The queue outlives a
    /// connection, and what is left in it when the next one opens is thrown
    /// away: those lines belong to the connection that ended.
    outbox: Option<tokio::sync::mpsc::Sender<String>>,
    /// The windows this machine's connection is relayed to.
    link: Arc<Link>,
    /// Aborted when the app asks for the machine to be connected again or
    /// disconnected; dropping it closes the socket.
    task: Option<tauri::async_runtime::JoinHandle<()>>,
    state: MachineState,
    route: Option<Route>,
    /// The route that answered in the last attempt that failed: a machine that
    /// refused, or whose server is gone, is shown where it was reached rather
    /// than on the first saved route.
    answered: Option<Route>,
    /// The route the last connection came up over, kept while the machine is
    /// reconnecting: a later connection over another kind of network is a
    /// route change.
    last_connected: Option<Route>,
    /// The latest move to another kind of network, for the app to tell the
    /// person about once.
    shift: Option<RouteShift>,
    /// Why the last attempt failed.
    cause: Option<Cause>,
    detail: Option<String>,
    /// What to check when one kind of route answers and another does not,
    /// e.g. a NetBird address blocked while the LAN works (#3202).
    hint: Option<String>,
    retry_in_secs: Option<u64>,
    /// The forwarded port whose dead tunnel kept the last attempt from
    /// answering ([`stalled_forward`]).
    stalled: Option<Stalled>,
    /// Ends the supervisor's backoff early: the app came to the front, a probe
    /// found a route that answers, or an agent asked. Kept across restarts.
    wake: Arc<Notify>,
}

impl Live {
    fn new() -> Self {
        Self {
            outbox: None,
            link: Arc::default(),
            task: None,
            state: MachineState::Stopped,
            route: None,
            answered: None,
            last_connected: None,
            shift: None,
            cause: None,
            detail: None,
            hint: None,
            retry_in_secs: None,
            stalled: None,
            wake: Arc::new(Notify::new()),
        }
    }

    /// Whether the supervisor is waiting out a backoff, which a wake ends.
    fn waiting(&self) -> bool {
        self.task.is_some()
            && matches!(
                self.state,
                MachineState::Offline | MachineState::Unavailable
            )
    }
}

/// The app's machines: the supervisors it runs and the connection requests
/// whose code the user is about to type.
#[derive(Default)]
pub struct Machines {
    live: Mutex<HashMap<String, Live>>,
    approved: Mutex<HashMap<String, PendingApproval>>,
    /// The asks in flight, by the page's own id for them. Cancelling one wakes
    /// the command waiting for the owner's answer, which drops its socket.
    asks: Mutex<HashMap<String, Arc<Notify>>>,
    /// The token store, opened once: reaching the credential store on every
    /// retry would prompt for it again and again.
    tokens: Mutex<Option<Arc<TokenStore>>>,
    /// The steps of the connection over SSH in progress, or of the last one,
    /// for the page to poll (`machines_ssh_progress`).
    ssh: Mutex<SshRun>,
    /// Whether the app's window has focus. While it does, a machine that went
    /// away is retried within [`rustcode_client::FOREGROUND_BACKOFF_MAX`]
    /// rather than after up to a minute.
    foreground: AtomicBool,
}

/// One connection over SSH, as the page shows it.
#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshRun {
    pub running: bool,
    pub steps: Vec<rustcode_client::ssh::Progress>,
}

/// The configuration directory the engine and `rc machines` use, so the
/// app and the command line see one set of saved machines.
fn config_dir() -> Result<PathBuf, String> {
    rustcode_client::config::config_dir().map_err(chain)
}

/// An error with its context chain, for a message the page shows.
fn chain(error: anyhow::Error) -> String {
    format!("{error:#}")
}

impl Machines {
    /// The machine token store, opened once. Every call that reaches it blocks on
    /// the operating system's IPC (a Secret Service prompt, a keychain unlock),
    /// so it runs off the runtime with a deadline: a store that never answers is
    /// a message to show, not a command that never returns.
    async fn tokens(self: &Arc<Self>, config_dir: &Path) -> Result<Arc<TokenStore>, String> {
        if let Some(tokens) = self.tokens.lock().unwrap().as_ref() {
            return Ok(Arc::clone(tokens));
        }
        let tokens = Arc::new(
            rustcode_client::tokens::open_bounded(config_dir, STORE_TIMEOUT)
                .await
                .map_err(chain)?,
        );
        *self.tokens.lock().unwrap() = Some(Arc::clone(&tokens));
        Ok(tokens)
    }

    fn connector(config_dir: &Path) -> Result<Connector, String> {
        Connector::new(config_dir, ClientKind::Desktop).map_err(chain)
    }

    /// The saved machines, oldest first, each with its live state.
    fn list(&self) -> Result<Vec<MachineView>, String> {
        let config_dir = config_dir()?;
        let registry = MachineRegistry::load(&config_dir).map_err(chain)?;
        let live = self.live.lock().unwrap();
        Ok(registry
            .ordered()
            .into_iter()
            .map(|machine| view(machine, live.get(&machine.host_id)))
            .collect())
    }

    /// The window gained or lost focus. Gaining it also ends every wait, so a
    /// machine that is away is tried again at once.
    pub fn set_foreground(&self, focused: bool) {
        let was = self.foreground.swap(focused, Ordering::Relaxed);
        if focused && !was {
            self.retry(None);
        }
    }

    fn foreground(&self) -> bool {
        self.foreground.load(Ordering::Relaxed)
    }

    /// Wake the supervisors waiting out a backoff: one machine's, or every
    /// machine's when `id` is none. Answers the ids that were woken; a machine
    /// that is connected, connecting, stopped or needs pairing is left alone.
    fn retry(&self, id: Option<&str>) -> Vec<String> {
        let live = self.live.lock().unwrap();
        live.iter()
            .filter(|(key, entry)| id.is_none_or(|id| id == key.as_str()) && entry.waiting())
            .map(|(key, entry)| {
                entry.wake.notify_one();
                key.clone()
            })
            .collect()
    }

    /// Attach a window to one machine's connection. A window that joins a
    /// machine another window keeps connected shares it; the window that
    /// asked before (a page that reloaded) starts a fresh supervisor, and the
    /// other windows see it connect again.
    fn connect(
        self: &Arc<Self>,
        id: &str,
        window: &str,
        channel: Channel<EngineEvent>,
    ) -> Result<(), String> {
        let config_dir = config_dir()?;
        let registry = MachineRegistry::load(&config_dir).map_err(chain)?;
        let machine = registry
            .get(id)
            .ok_or("That machine is no longer saved.")?
            .clone();
        let (outbox, inbox) = tokio::sync::mpsc::channel::<String>(256);
        let (wake, link) = {
            let mut live = self.live.lock().unwrap();
            let entry = live.entry(id.to_owned()).or_insert_with(Live::new);
            if joins(entry, window) {
                entry.link.attach(window, channel);
                return Ok(());
            }
            if entry.task.is_some() {
                emit_closed(&entry.link, "Connecting again.");
            }
            stop(entry);
            entry.link.attach(window, channel);
            entry.outbox = Some(outbox);
            entry.state = MachineState::Connecting;
            // A fresh wake: a permit left by a wake nobody waited for must not
            // cut the new supervisor's first backoff short.
            entry.wake = Arc::new(Notify::new());
            (Arc::clone(&entry.wake), Arc::clone(&entry.link))
        };
        let machines = Arc::clone(self);
        let target = id.to_owned();
        let task = tauri::async_runtime::spawn({
            let target = target.clone();
            async move {
                supervise(machines, target, machine, link, inbox, wake).await;
            }
        });
        if let Some(entry) = self.live.lock().unwrap().get_mut(&target) {
            entry.task = Some(task);
        }
        Ok(())
    }

    /// A window leaves one machine, or every machine when it closed. A
    /// machine no window is left on is stopped.
    pub fn detach_window(&self, window: &str, id: Option<&str>) {
        let mut live = self.live.lock().unwrap();
        for (_, entry) in live
            .iter_mut()
            .filter(|(key, _)| id.is_none_or(|id| id == key.as_str()))
        {
            if entry.link.detach(window) {
                stop(entry);
            }
        }
    }
}

fn view(machine: &Machine, live: Option<&Live>) -> MachineView {
    MachineView {
        id: machine.host_id.clone(),
        paused: machine.paused,
        name: machine.name.clone(),
        display_name: machine.display_name.clone(),
        icon: machine.icon.clone(),
        icon_tint: machine.icon_tint.clone(),
        platform: machine.platform.clone(),
        version: machine.version.clone(),
        routes: machine
            .routes
            .iter()
            .map(|route| RouteView::of(route, machine))
            .collect(),
        // The route in use; else the one that answered last time it was
        // tried; else the one it last connected over. A Windows machine
        // reachable over NetBird was shown on a LAN address that timed out.
        route: live
            .and_then(|live| live.route.as_ref().or(live.answered.as_ref()))
            .or_else(|| machine.last_working_route())
            .map(|route| RouteView::of(route, machine)),
        route_change: live
            .and_then(|live| live.shift.as_ref())
            .map(|shift| RouteChangeView {
                seq: shift.seq,
                from: RouteView::of(&shift.from, machine),
                to: RouteView::of(&shift.to, machine),
                // A pinned machine is dialled over its own TLS on every
                // route, so no move between networks loses encryption.
                downgrade: shift.downgrade && machine.tls_fingerprint.is_none(),
            }),
        state: live.map_or(MachineState::Stopped, |live| live.state),
        reason: live
            .filter(|live| live.state != MachineState::Connected)
            .and_then(|live| live.cause)
            .map(Cause::as_str),
        detail: live.and_then(|live| live.detail.clone()),
        hint: live.and_then(|live| live.hint.clone()),
        retry_in_secs: live.and_then(|live| live.retry_in_secs),
        forward: live
            .filter(|live| live.state != MachineState::Connected)
            .and_then(|live| live.stalled.as_ref())
            .filter(|stalled| stalled.offer)
            .map(ForwardView::of),
        added_at: machine.added_at.to_rfc3339(),
        last_connected_at: machine.last_connected_at.map(|at| at.to_rfc3339()),
    }
}

#[path = "machine_supervisor.rs"]
mod supervisor;
use supervisor::*;

/// A forwarded port whose tunnel, run outside RustCode, is down.
#[derive(Clone, Debug)]
struct Stalled {
    /// The forwarded route's address.
    address: String,
    /// What to run to bring the tunnel back, which the row shows.
    advice: String,
    /// The SSH route behind it, when the `ssh -L` that runs it was found.
    owner: Option<rustcode_client::SshRoute>,
    /// Whether the row offers to let RustCode manage the tunnel: not when an
    /// SSH route of RustCode's own is already on.
    offer: bool,
}

/// What to run to bring back the tunnel behind a machine's forwarded port,
/// when no route answered and one of them is a port on this computer's
/// loopback that something outside RustCode forwards (`ssh -L`). `None` when
/// the machine has no such route, or its tunnel works and the machine behind
/// it is what is away.
///
/// The port is checked with a plain connect. One that refuses is a tunnel
/// that is not running. One that takes the socket and closes it is a working
/// `ssh -L` whose far end refused: the tunnel is fine. One that takes it and
/// then says nothing is a tunnel whose link died, the `ssh -L` a sleep left
/// behind: RustCode cannot restart it, and without this the row only said
/// the address did not answer in 5 s.
///
/// The machine is read again, so a forward the user just handed to RustCode
/// (turned off) is not checked.
async fn stalled_forward(config_dir: &Path, id: &str) -> Option<Stalled> {
    use tokio::io::AsyncReadExt;
    let machine = MachineRegistry::load(config_dir).ok()?.get(id)?.clone();
    let route = machine
        .routes
        .iter()
        .find(|route| route.is_dialable() && route.is_local_forward())?;
    let wait = rustcode_client::FORWARD_CHECK_TIMEOUT;
    let connected =
        tokio::time::timeout(wait, tokio::net::TcpStream::connect(route.address.as_str())).await;
    let listening = match connected {
        Ok(Ok(mut socket)) => {
            let mut byte = [0u8; 1];
            match tokio::time::timeout(wait, socket.read(&mut byte)).await {
                // Silent: the forward holds the socket on a dead link.
                Err(_) => true,
                // Closed or answered: the tunnel carries traffic.
                Ok(_) => return None,
            }
        }
        _ => false,
    };
    // The `ssh -L` still runs while its link is dead; one that is gone left
    // no command line to read, and the row asks for the host instead.
    let port = rustcode_client::transport::port_or_default(&route.address);
    let owner = rustcode_client::forward::find_forward_owner(port).await;
    let offer = !machine
        .routes
        .iter()
        .any(|route| route.kind == rustcode_client::RouteKind::Ssh && route.is_dialable());
    Some(Stalled {
        address: route.address.clone(),
        advice: rustcode_client::forward_advice(
            &route.address,
            listening,
            owner.as_ref().map(|ssh| ssh.destination.as_str()),
        ),
        owner,
        offer,
    })
}

/// Frames that were ready together, on their way to the page as one message.
struct Batch {
    lines: Vec<String>,
    bytes: usize,
}

impl Batch {
    fn new(first: String) -> Self {
        Self {
            bytes: first.len(),
            lines: vec![first],
        }
    }

    fn push(&mut self, line: String) {
        self.bytes += line.len();
        self.lines.push(line);
    }

    /// Whether another frame fits in the message.
    fn has_room(&self) -> bool {
        self.lines.len() < crate::engine::BATCH_LINES && self.bytes < crate::engine::BATCH_BYTES
    }

    fn into_event(mut self) -> EngineEvent {
        if self.lines.len() == 1 {
            EngineEvent::Line {
                line: self.lines.pop().unwrap_or_default(),
            }
        } else {
            EngineEvent::Lines { lines: self.lines }
        }
    }
}

/// Whether pairing again is what would fix this failure. Read from the
/// client's typed errors, never the message: a reworded error must not turn a
/// revoked pairing into endless retries, or the reverse. A refusal counts only
/// from a route that proved it is the machine, so a stranger on a stale
/// address never ends the retries.
pub fn needs_pairing(error: &Error) -> bool {
    rustcode_client::needs_new_pairing(error)
}

fn set_connected(machines: &Arc<Machines>, id: &str, route: &Route) {
    let mut live = machines.live.lock().unwrap();
    if let Some(entry) = live.get_mut(id) {
        entry.state = MachineState::Connected;
        record_route(entry, route);
        entry.answered = None;
        entry.cause = None;
        entry.detail = None;
        entry.hint = None;
        entry.retry_in_secs = None;
    }
}

/// A machine now connected over another kind of network than it last was:
/// `seq` counts them, so the app tells the person once per change however
/// often it reads the status.
#[derive(Clone, Debug, PartialEq, Eq)]
struct RouteShift {
    seq: u64,
    from: Route,
    to: Route,
    downgrade: bool,
}

/// Remember the route a connection came up over, and note when it is another
/// kind of network than the last one.
fn record_route(entry: &mut Live, route: &Route) {
    if let Some((previous, change)) = entry
        .last_connected
        .as_ref()
        .and_then(|previous| Some((previous, RouteChange::between(Some(previous), route)?)))
    {
        let seq = entry.shift.as_ref().map_or(1, |shift| shift.seq + 1);
        entry.shift = Some(RouteShift {
            seq,
            from: previous.clone(),
            to: route.clone(),
            downgrade: change.is_downgrade(),
        });
    }
    entry.last_connected = Some(route.clone());
    entry.route = Some(route.clone());
}

/// Show a hint on a connected machine, unless the connection moved on.
fn set_hint(machines: &Arc<Machines>, id: &str, hint: Option<String>) {
    let mut live = machines.live.lock().unwrap();
    if let Some(entry) = live.get_mut(id) {
        if entry.state == MachineState::Connected {
            entry.hint = hint;
        }
    }
}

/// Ask the machine's overlay routes whether they answer, after it connected
/// over another route, and put the answer in its status. The probe runs on a
/// task of its own: it is a diagnostic, never a reason to wait.
fn schedule_overlay_probe(
    machines: &Arc<Machines>,
    config_dir: &Path,
    id: &str,
    machine: Machine,
    route: Route,
    failed: Vec<rustcode_client::RouteFailure>,
) {
    let has_overlay = machine.routes.iter().any(|saved| {
        matches!(
            saved.kind,
            rustcode_client::RouteKind::Vpn | rustcode_client::RouteKind::Tailscale
        ) && saved.address != route.address
    });
    if !has_overlay {
        return;
    }
    let machines = Arc::clone(machines);
    let config_dir = config_dir.to_path_buf();
    let id = id.to_owned();
    tauri::async_runtime::spawn(async move {
        let Ok(connector) = Machines::connector(&config_dir) else {
            return;
        };
        let mut failures = failed;
        failures.extend(connector.probe_overlay_routes(&machine, &route).await);
        let hint = rustcode_client::RouteReport {
            routes: &machine.routes,
            in_use: &route,
            failures: &failures,
            local: &rustcode_client::local_addresses(),
        }
        .hint();
        let mut live = machines.live.lock().unwrap();
        let still_connected = live.get(&id).is_some_and(|entry| {
            entry.state == MachineState::Connected
                && entry
                    .route
                    .as_ref()
                    .is_some_and(|in_use| in_use.address == route.address)
        });
        if still_connected {
            if let Some(entry) = live.get_mut(&id) {
                entry.hint = hint;
            }
        }
    });
}

fn set_state(
    machines: &Arc<Machines>,
    id: &str,
    state: MachineState,
    detail: Option<String>,
    retry_in_secs: Option<u64>,
) {
    let mut live = machines.live.lock().unwrap();
    if let Some(entry) = live.get_mut(id) {
        entry.state = state;
        entry.detail = detail;
        entry.retry_in_secs = retry_in_secs;
        if state != MachineState::Connected {
            entry.route = None;
        }
    }
}

/// Keep what [`stalled_forward`] found for the row, or clear it.
fn set_stalled(machines: &Arc<Machines>, id: &str, stalled: Option<Stalled>) {
    if let Some(entry) = machines.live.lock().unwrap().get_mut(id) {
        entry.stalled = stalled;
    }
}

fn emit_closed(channel: &Link, reason: &str) {
    let _ = channel.send(EngineEvent::Closed {
        reason: reason.to_owned(),
    });
}

fn emit_log(channel: &Link, line: String) {
    let _ = channel.send(EngineEvent::Log { line });
}

// ---------------------------------------------------------------- commands

#[tauri::command(async)]
pub fn machines_list(
    machines: tauri::State<'_, Arc<Machines>>,
) -> Result<Vec<MachineView>, String> {
    machines.list()
}

/// How this computer is told apart from another one in a browse: Bonjour
/// announces the gateway this computer runs too, and the Add sheet must not
/// offer to connect it to itself.
struct ThisComputer {
    /// The gateway id this computer presents (its own gateway's, when it runs one).
    gateway_id: Option<String>,
    /// The port its gateway listens on.
    port: u16,
    /// Whether an address belongs to one of this computer's interfaces.
    owns: fn(IpAddr) -> bool,
}

impl ThisComputer {
    fn read() -> Self {
        let dir = config_dir().ok();
        Self {
            gateway_id: dir
                .as_deref()
                .and_then(|dir| rustcode_client::machine::Identity::load(dir).ok())
                .map(|identity| identity.host_id),
            port: dir
                .as_deref()
                .and_then(gateway_port)
                .unwrap_or(rustcode_client::DEFAULT_PORT),
            owns: is_local_address,
        }
    }

    /// The same gateway id, or one of this computer's own addresses on its
    /// gateway port (an announcement that carries no id, or an old one).
    fn is(&self, machine: &DiscoveredMachine) -> bool {
        if let (Some(own), Some(found)) = (&self.gateway_id, &machine.gateway_id) {
            if own == found {
                return true;
            }
        }
        machine.port == self.port
            && machine
                .addresses
                .iter()
                .any(|address| (self.owns)(*address))
    }
}

/// The port the local gateway listens on, from its registration file.
fn gateway_port(config_dir: &Path) -> Option<u16> {
    let bytes = std::fs::read(config_dir.join("remote/registration.json")).ok()?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let listen = value.get("listen_address")?.as_str()?;
    listen
        .parse::<SocketAddr>()
        .ok()
        .map(|address| address.port())
}

/// Whether `address` is one of this computer's own: only an address on a local
/// interface can be bound.
fn is_local_address(address: IpAddr) -> bool {
    address.is_loopback() || std::net::UdpSocket::bind((address, 0)).is_ok()
}

/// What one Bonjour record says, plus what this app already knows of the
/// machine when it is saved.
fn discovered(machine: &DiscoveredMachine, saved: &[MachineView]) -> DiscoveredView {
    let known = machine
        .gateway_id
        .as_ref()
        .and_then(|id| saved.iter().find(|view| &view.id == id));
    let route = machine.address().map(Route::new);
    DiscoveredView {
        name: machine.name.clone(),
        source: "bonjour",
        address: route.as_ref().map(|route| route.address.clone()),
        addresses: machine.addresses.iter().map(ToString::to_string).collect(),
        gateway_id: machine.gateway_id.clone(),
        platform: known.map(|view| view.platform.clone()),
        version: known.and_then(|view| view.version.clone()),
        route_kind: route_kind_name(route.as_ref()),
        hint: known.and_then(|view| view.hint.clone()),
        saved: known.is_some(),
    }
}

/// A saved machine reached at an address its handshake reported — the overlay
/// peers a browse on the LAN cannot hear. One row per machine, at the first
/// route that is not a LAN address.
fn overlay_peers(saved: &[MachineView], found: &[DiscoveredView]) -> Vec<DiscoveredView> {
    saved
        .iter()
        .filter(|view| {
            !found
                .iter()
                .any(|row| row.gateway_id.as_deref() == Some(&view.id))
        })
        .filter_map(|view| {
            let route = view
                .routes
                .iter()
                .find(|route| route.kind != "lan")
                .or_else(|| view.route.as_ref().filter(|route| route.kind != "lan"))?;
            Some(DiscoveredView {
                name: view.name.clone(),
                source: "overlay",
                address: Some(route.address.clone()),
                addresses: vec![route.address.clone()],
                gateway_id: Some(view.id.clone()),
                platform: Some(view.platform.clone()),
                version: view.version.clone(),
                route_kind: route_route_kind_name(route),
                hint: view.hint.clone(),
                saved: true,
            })
        })
        .collect()
}

/// The kind a route is shown as: the overlay's own name when the machine
/// named it (`netbird`), else `lan`, `tailscale`, `vpn` or `public`.
fn route_kind_name(route: Option<&Route>) -> String {
    match route {
        Some(route) => route
            .provider
            .map_or(route.kind.as_str(), OverlayProvider::as_str)
            .to_owned(),
        None => "lan".to_owned(),
    }
}

fn route_route_kind_name(route: &RouteView) -> String {
    route.provider.unwrap_or(route.kind).to_owned()
}

/// Ask `address` to let this app in (`Settings › Machines › Add machine`).
///
/// `ask_id` is the page's own name for the request: it is registered before
/// anything is dialled, so `machines_cancel` can drop the socket whether the
/// owner has answered yet or not. The owner answers on that machine; the
/// accepted request waits here for its code. A denial, a request nobody
/// answered or a cancel comes back as this command's error, in words the page
/// shows where "Waiting for ‹host›…" was.
#[tauri::command]
pub async fn machines_ask(
    machines: tauri::State<'_, Arc<Machines>>,
    ask_id: String,
    address: String,
    name: Option<String>,
    on_event: Channel<PairingEvent>,
) -> Result<AskView, String> {
    ensure_ask_id(&ask_id)?;
    let cancel = Arc::new(Notify::new());
    machines
        .asks
        .lock()
        .unwrap()
        .insert(ask_id.clone(), Arc::clone(&cancel));
    let question = ask_machine(&machines, &ask_id, &address, name, &on_event, &cancel).await;
    // The ask is over either way; `pair` keeps the accepted one under its own
    // entry, so this only drops the cancel signal.
    machines.asks.lock().unwrap().remove(&ask_id);
    question
}

async fn ask_machine(
    machines: &Arc<Machines>,
    ask_id: &str,
    address: &str,
    name: Option<String>,
    on_event: &Channel<PairingEvent>,
    cancel: &Arc<Notify>,
) -> Result<AskView, String> {
    let config_dir = config_dir()?;
    let connector = Machines::connector(&config_dir)?;
    // Open the credential store before anything is dialled: a store that cannot
    // answer would otherwise surface only after the other machine's owner has
    // accepted the request and enrolled this computer — the pairing would look
    // hung, and the machine there would list a device that never arrives (#3325).
    machines.tokens(&config_dir).await?;
    let label = name.clone().unwrap_or_else(|| address.to_owned());
    let ask = connector
        .ask(address)
        .await
        .map_err(|error| format!("{error:#}"))?;
    on_event
        .send(PairingEvent::Waiting {
            ask_id: ask_id.to_owned(),
            host: label.clone(),
        })
        .ok();
    // The wait is dropped (and its socket with it) the moment the page
    // cancels, instead of holding a request nobody wants for two minutes.
    let answer = {
        let waiting = ask.wait(rustcode_client::machine::APPROVAL_TIMEOUT);
        tokio::pin!(waiting);
        tokio::select! {
            answer = &mut waiting => answer,
            () = cancel.notified() => {
                return Err("The request was cancelled.".to_owned());
            }
        }
    };
    let approved = match answer {
        Ok(Some(approved)) => approved,
        Ok(None) => {
            let message =
                format!("{label} did not answer the request. Ask again, or accept it on that machine first.");
            let _ = on_event.send(PairingEvent::Refused {
                message: message.clone(),
            });
            return Err(message);
        }
        Err(error) => {
            let message = format!("{error:#}");
            let _ = on_event.send(PairingEvent::Refused {
                message: message.clone(),
            });
            return Err(message);
        }
    };
    // Cancelled in the instant between the answer and this line: the cancel
    // took the entry, so the socket is dropped rather than kept for a code
    // nobody will type.
    if !machines.asks.lock().unwrap().contains_key(ask_id) {
        return Err("The request was cancelled.".to_owned());
    }
    let view = AskView {
        ask_id: ask_id.to_owned(),
        code_length: approved.code_length(),
        expires_in_secs: approved.expires_in().as_secs(),
    };
    on_event
        .send(PairingEvent::Approved {
            ask_id: ask_id.to_owned(),
            code_length: view.code_length,
            expires_in_secs: view.expires_in_secs,
        })
        .ok();
    machines.approved.lock().unwrap().insert(
        ask_id.to_owned(),
        PendingApproval {
            approved,
            address: address.to_owned(),
            name,
        },
    );
    Ok(view)
}

/// An ask id travels back and forth as a command argument and a map key: it is
/// short, printable and never empty.
fn ensure_ask_id(ask_id: &str) -> Result<(), String> {
    let usable = !ask_id.is_empty()
        && ask_id.len() <= 64
        && ask_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if usable {
        Ok(())
    } else {
        Err("The page sent an ask id that is not one. Start the request again.".to_owned())
    }
}

/// The code the machine shows, typed here: the machine is saved, its token
/// kept, and its supervisor can start.
#[tauri::command]
pub async fn machines_pair(
    machines: tauri::State<'_, Arc<Machines>>,
    ask_id: String,
    code: String,
) -> Result<MachineView, String> {
    let pending = machines
        .approved
        .lock()
        .unwrap()
        .remove(&ask_id)
        .ok_or("That connection request is over. Ask the machine to connect again.")?;
    let code = normalize_code(&code);
    let expected = pending.approved.code_length() as usize;
    if code.len() != expected {
        return Err(format!(
            "A pairing code is exactly {expected} digits. Ask the machine again for a new code."
        ));
    }
    let paired = pending
        .approved
        .pair(&code)
        .await
        .map_err(|error| format!("The code was not accepted: {error:#}"))?;
    let welcome = paired.session.welcome().clone();
    let machine = machine_from_pairing(&welcome, Route::new(pending.address), pending.name);
    save_pairing(&machines, machine, &paired).await
}

/// Pair with a connect code created on another machine (`Settings ›
/// Machines › Connect with a code`): no request and no accept step there.
/// `address` is where to reach it when the code carries none, or instead of
/// the one it carries.
#[tauri::command]
pub async fn machines_connect_code(
    machines: tauri::State<'_, Arc<Machines>>,
    expected_gateway: Option<String>,
    code: String,
    address: Option<String>,
    name: Option<String>,
) -> Result<MachineView, String> {
    let code = rustcode_client::connect_code::parse(&code).map_err(chain)?;
    if let Some(expected) = expected_gateway.as_deref() {
        crate::connect_account::check_invitation(expected, code.gateway_id())?;
    }
    let config_dir = config_dir()?;
    let connector = Machines::connector(&config_dir)?;
    // The store before the code is spent, as for a request (#3325).
    machines.tokens(&config_dir).await?;
    let (paired, route) = connector
        .pair_with_code(&code, address.as_deref())
        .await
        .map_err(chain)?;
    let welcome = paired.session.welcome().clone();
    let mut machine = machine_from_pairing(&welcome, route, name);
    // It answered `describe` before the code went out.
    machine.describes = true;
    save_pairing(&machines, machine, &paired).await
}

/// Connect over SSH (`Settings › Machines › Connect over SSH`): sign in to
/// `target`, install RustCode there at this version when `allow_install` and
/// it is missing or older, start its server with `rc up` and pair with
/// the code it printed. The page polls `machines_ssh_progress` for the steps;
/// a failure's message names its step.
#[tauri::command]
pub async fn machines_connect_ssh(
    machines: tauri::State<'_, Arc<Machines>>,
    target: String,
    port: Option<u16>,
    identity: Option<String>,
    allow_install: bool,
    name: Option<String>,
    via: Option<rustcode_client::ssh::Via>,
) -> Result<MachineView, String> {
    let identity = identity
        .map(|path| path.trim().to_owned())
        .filter(|path| !path.is_empty())
        .map(PathBuf::from);
    let target = rustcode_client::ssh::SshTarget::parse(&target, port, identity).map_err(chain)?;
    {
        let mut run = machines.ssh.lock().unwrap();
        if run.running {
            return Err("A connection over SSH is already running.".to_owned());
        }
        *run = SshRun {
            running: true,
            steps: Vec::new(),
        };
    }
    let result = async {
        let config_dir = config_dir()?;
        let connector = Machines::connector(&config_dir)?;
        // The store before the code is spent, as for a connect code (#3325).
        machines.tokens(&config_dir).await?;
        let shared = Arc::clone(&machines);
        let mut progress = move |step: rustcode_client::ssh::Progress| {
            let mut run = shared.ssh.lock().unwrap();
            // One line per step: its latest state.
            run.steps.retain(|seen| seen.step != step.step);
            run.steps.push(step);
        };
        let mut approve = move |_: &rustcode_client::ssh::Probe| allow_install;
        let connected = rustcode_client::ssh::connect(
            &connector,
            &target,
            rustcode_client::ssh::Options {
                via: via.unwrap_or_default(),
                approve_install: &mut approve,
                progress: &mut progress,
            },
        )
        .await
        .map_err(chain)?;
        let mut machine = connected.machine(name);
        machine.describes = true;
        save_pairing(&machines, machine, &connected.paired).await
    }
    .await;
    machines.ssh.lock().unwrap().running = false;
    result
}

/// The last step of mutual access: have the computer just connected over SSH
/// redeem `link`, a connect code the page created on this computer, so it can
/// reach this one too. The step joins the steps `machines_ssh_progress`
/// reports; a failure's message says what to do, and the one-way pairing
/// stays as it is.
#[tauri::command]
pub async fn machines_pair_back(
    machines: tauri::State<'_, Arc<Machines>>,
    target: String,
    port: Option<u16>,
    identity: Option<String>,
    link: String,
) -> Result<(), String> {
    let identity = identity
        .map(|path| path.trim().to_owned())
        .filter(|path| !path.is_empty())
        .map(PathBuf::from);
    let target = rustcode_client::ssh::SshTarget::parse(&target, port, identity).map_err(chain)?;
    {
        let mut run = machines.ssh.lock().unwrap();
        if run.running {
            return Err("A connection over SSH is already running.".to_owned());
        }
        run.running = true;
    }
    let shared = Arc::clone(&machines);
    let mut progress = move |step: rustcode_client::ssh::Progress| {
        let mut run = shared.ssh.lock().unwrap();
        run.steps.retain(|seen| seen.step != step.step);
        run.steps.push(step);
    };
    let result = rustcode_client::ssh::pair_back(&target, &link, &mut progress)
        .await
        .map_err(chain);
    machines.ssh.lock().unwrap().running = false;
    result
}

/// The steps of the connection over SSH in progress, or of the last one.
#[tauri::command]
pub fn machines_ssh_progress(machines: tauri::State<'_, Arc<Machines>>) -> SshRun {
    machines.ssh.lock().unwrap().clone()
}

/// Keep what a pairing handed out: the token, then the machine.
async fn save_pairing(
    machines: &Arc<Machines>,
    machine: Machine,
    paired: &rustcode_client::Paired,
) -> Result<MachineView, String> {
    let config_dir = config_dir()?;
    // The token first: a saved machine without one would only ever say "pair
    // again", while a token whose machine was not saved is unreachable. The
    // store was opened before the request was sent, so this is the write, and a
    // write that does not land in time says so instead of waiting for ever.
    let tokens = machines.tokens(&config_dir).await?;
    token_store::set_bounded(
        Arc::clone(&tokens),
        machine.host_id.clone(),
        paired.secret.clone(),
        STORE_TIMEOUT,
    )
    .await
    .map_err(|error| {
        format!(
            "{} accepted this computer, but its pairing token could not be stored: {error:#}. \
             It now lists this computer as a device; pair again once the store answers, or remove \
             this computer on {} first.",
            machine.name, machine.name
        )
    })?;
    let mut registry = MachineRegistry::load(&config_dir).map_err(chain)?;
    if let Err(error) = registry.insert(machine.clone()) {
        let _ = tokens.remove(&machine.host_id);
        return Err(format!(
            "The machine is paired, but could not be saved: {error:#}"
        ));
    }
    let _ = registry.mark_connected(
        &machine.host_id,
        &machine.routes[0].address,
        chrono::Utc::now(),
    );
    let connecting = Live {
        state: MachineState::Connecting,
        ..Live::new()
    };
    Ok(view(&machine, Some(&connecting)))
}

/// Stop waiting for a machine's owner, at any point of the ask: a request
/// still waiting wakes up and drops its socket; an accepted one waiting for
/// its code is dropped here.
#[tauri::command(async)]
pub fn machines_cancel(
    machines: tauri::State<'_, Arc<Machines>>,
    ask_id: String,
) -> Result<(), String> {
    if let Some(cancel) = machines.asks.lock().unwrap().remove(&ask_id) {
        // A permit is kept for a waiter that has not reached its select yet.
        cancel.notify_one();
    }
    machines.approved.lock().unwrap().remove(&ask_id);
    Ok(())
}

/// Forget a machine and its token, after asking the machine to end this
/// computer's pairing there. Answers what to tell the owner, which says when
/// the machine could not be asked and still lists this computer.
///
/// The credential goes first: a machine whose token could not be deleted stays
/// listed, with a plain reason, instead of becoming a row that can never pair
/// again. (A machine left without a token is re-paired, which works.)
#[tauri::command]
pub async fn machines_remove(
    machines: tauri::State<'_, Arc<Machines>>,
    id: String,
) -> Result<String, String> {
    let config_dir = config_dir()?;
    let mut registry = MachineRegistry::load(&config_dir).map_err(chain)?;
    let machine = registry
        .get(&id)
        .ok_or("That machine is no longer saved.")?
        .clone();
    if let Some(mut entry) = machines.live.lock().unwrap().remove(&machine.host_id) {
        if let Some(task) = entry.task.take() {
            task.abort();
        }
    }
    let tokens = machines.tokens(&config_dir).await?;
    let unpaired = rustcode_client::unpair_machine(
        &Machines::connector(&config_dir)?,
        &machine,
        &tokens,
        rustcode_client::UNPAIR_TIMEOUT,
    )
    .await;
    let host_id = machine.host_id.clone();
    token_store::bounded("deleting the pairing token", STORE_TIMEOUT, move || {
        tokens.remove(&host_id)
    })
    .await
    .map_err(|error| {
        format!(
            "Could not delete {}'s pairing token: {error:#}",
            machine.name
        )
    })?;
    if let Err(error) = registry.remove(&machine.host_id) {
        // The token is gone, so the row cannot connect until it is paired
        // again; say that rather than leaving a row that silently fails.
        return Err(format!(
            "{}'s pairing token was deleted, but the machine could not be removed: {error:#}. \
             Pair with it again, or remove it once more.",
            machine.name
        ));
    }
    Ok(rustcode_client::removal_message(
        machine.display_name.as_deref().unwrap_or(&machine.name),
        Some(unpaired),
    ))
}

/// Rename a machine. The name is stamped with the time, so the machine
/// sync (`state/fleet.ts`) carries it to the machine and the rest of the fleet,
/// where the newest rename wins. `None` or a blank name shows the name the
/// machine reports again.
#[tauri::command(async)]
pub fn machines_set_display_name(id: String, name: Option<String>) -> Result<(), String> {
    let config_dir = config_dir()?;
    let mut registry = MachineRegistry::load(&config_dir).map_err(chain)?;
    registry
        .set_display_name(&id, name.as_deref())
        .map_err(chain)
}

/// A name the fleet agreed on for one machine: what `_rustcode/environment/sync`
/// answered, with the time it was chosen.
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetName {
    id: String,
    name: String,
    /// RFC 3339.
    updated_at: String,
}

/// Take the names the fleet agreed on for the machines saved here, where they
/// are newer than the saved ones. Answers the ids whose name changed. A name
/// with a time that does not parse, or for a machine not saved, is skipped.
#[tauri::command(async)]
pub fn machines_apply_fleet(names: Vec<FleetName>) -> Result<Vec<String>, String> {
    let config_dir = config_dir()?;
    let mut registry = MachineRegistry::load(&config_dir).map_err(chain)?;
    let mut changed = Vec::new();
    for fleet in names {
        let Ok(at) = chrono::DateTime::parse_from_rfc3339(&fleet.updated_at) else {
            continue;
        };
        let at = at.with_timezone(&chrono::Utc);
        if registry
            .apply_fleet_name(&fleet.id, &fleet.name, at)
            .map_err(chain)?
        {
            changed.push(fleet.id);
        }
    }
    Ok(changed)
}

/// Choose the glyph and series tint this app draws for a machine. `icon` of
/// `None` returns to the platform's own glyph.
#[tauri::command(async)]
pub fn machines_set_icon(
    id: String,
    icon: Option<String>,
    tint: Option<String>,
) -> Result<(), String> {
    let config_dir = config_dir()?;
    let mut registry = MachineRegistry::load(&config_dir).map_err(chain)?;
    registry
        .set_icon(&id, icon.as_deref(), tint.as_deref())
        .map_err(chain)
}

/// Pause or resume new threads on a machine: Run on refuses a paused one,
/// while its connection and its existing threads stay as they are.
#[tauri::command(async)]
pub fn machines_set_paused(id: String, paused: bool) -> Result<(), String> {
    let config_dir = config_dir()?;
    let mut registry = MachineRegistry::load(&config_dir).map_err(chain)?;
    registry.set_paused(&id, paused).map_err(chain)
}

/// Add a route to a saved machine by hand: an SSH route (`ssh` is
/// `user@host` or an alias from `~/.ssh/config`) or a network address. The
/// route is tested at once, and a machine waiting out its backoff is tried
/// again when it answers. Answers the refreshed machines.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub async fn machines_route_add(
    machines: tauri::State<'_, Arc<Machines>>,
    id: String,
    ssh: Option<String>,
    ssh_port: Option<u16>,
    identity: Option<String>,
    gateway_port: Option<u16>,
    address: Option<String>,
) -> Result<Vec<MachineView>, String> {
    let route = match (
        ssh.map(|s| s.trim().to_owned()),
        address.map(|a| a.trim().to_owned()),
    ) {
        (Some(destination), _) if !destination.is_empty() => {
            ssh_route(&destination, ssh_port, identity, gateway_port)?
        }
        (_, Some(address)) if !address.is_empty() => {
            rustcode_client::transport::dial_target(&address).map_err(chain)?;
            if !rustcode_client::may_send_secrets(&address) {
                return Err(format!(
                    "{address} is a public address: RustCode never sends a sign-in over one unencrypted. Use a LAN, VPN (NetBird, Tailscale) or SSH route instead."
                ));
            }
            Route::new(address)
        }
        _ => return Err("Type an SSH host or an address.".to_owned()),
    };
    let config_dir = config_dir()?;
    let mut registry = MachineRegistry::load(&config_dir).map_err(chain)?;
    registry
        .add_manual_route(&id, route.clone())
        .map_err(chain)?;
    let machine = registry
        .get(&id)
        .ok_or("That machine is no longer saved.")?
        .clone();
    let connector = Machines::connector(&config_dir)?;
    let probe = connector.probe_route(&route).await;
    let answered = probe.outcome == ProbeOutcome::Reachable;
    let mut probes: Vec<RouteProbe> = machine
        .probes
        .iter()
        .filter(|saved| saved.address != probe.address)
        .cloned()
        .collect();
    probes.push(probe);
    registry.set_probes(&id, probes).map_err(chain)?;
    if answered {
        machines.retry(Some(&id));
    }
    machines.list()
}

/// The SSH route the Add route form or a tunnel takeover describes.
fn ssh_route(
    destination: &str,
    ssh_port: Option<u16>,
    identity: Option<String>,
    gateway_port: Option<u16>,
) -> Result<Route, String> {
    let identity = identity
        .map(|path| path.trim().to_owned())
        .filter(|path| !path.is_empty())
        .map(PathBuf::from);
    let target =
        rustcode_client::ssh::SshTarget::parse(destination, ssh_port, identity).map_err(chain)?;
    Ok(target.route(gateway_port))
}

/// Let RustCode manage the tunnel behind a forwarded port (`address`): test
/// an SSH route to `ssh`, the host the user's `ssh -L` signs in to, and once
/// it answers, save it and turn the forwarded port off. From then on each
/// connection runs its own `ssh -W`, so after a wake the next attempt opens
/// a fresh tunnel instead of waiting on the one the sleep killed. Nothing is
/// saved when the test fails; the error says why. Answers the refreshed
/// machines.
#[tauri::command(async)]
pub async fn machines_forward_take_over(
    machines: tauri::State<'_, Arc<Machines>>,
    id: String,
    address: String,
    ssh: String,
    ssh_port: Option<u16>,
    identity: Option<String>,
    gateway_port: Option<u16>,
) -> Result<Vec<MachineView>, String> {
    let route = ssh_route(ssh.trim(), ssh_port, identity, gateway_port)?;
    let config_dir = config_dir()?;
    take_over_forward(&config_dir, &id, &address, route).await?;
    set_stalled(machines.inner(), &id, None);
    machines.retry(Some(&id));
    machines.list()
}

async fn take_over_forward(
    config_dir: &Path,
    id: &str,
    address: &str,
    route: Route,
) -> Result<(), String> {
    let connector = Machines::connector(config_dir)?;
    let probe = connector.probe_route(&route).await;
    if probe.outcome != ProbeOutcome::Reachable {
        let why = probe
            .detail
            .clone()
            .unwrap_or_else(|| "it did not answer in time".to_owned());
        return Err(format!(
            "RustCode could not reach the gateway through {}: {why}",
            route.address
        ));
    }
    let mut registry = MachineRegistry::load(config_dir).map_err(chain)?;
    registry
        .take_over_forward(id, address, route)
        .map_err(chain)?;
    let machine = registry
        .get(id)
        .ok_or("That machine is no longer saved.")?
        .clone();
    let mut probes: Vec<RouteProbe> = machine
        .probes
        .iter()
        .filter(|saved| saved.address != probe.address)
        .cloned()
        .collect();
    probes.push(probe);
    registry.set_probes(id, probes).map_err(chain)?;
    Ok(())
}

/// Remove one route of a saved machine. A route the machine reports comes
/// back on its next connection; turning it off keeps it from being dialled.
#[tauri::command(async)]
pub fn machines_route_remove(
    machines: tauri::State<'_, Arc<Machines>>,
    id: String,
    address: String,
) -> Result<Vec<MachineView>, String> {
    let config_dir = config_dir()?;
    let mut registry = MachineRegistry::load(&config_dir).map_err(chain)?;
    registry.remove_route(&id, &address).map_err(chain)?;
    machines.list()
}

/// Turn one route of a saved machine on or off. The connection in use keeps
/// running; the next one follows the change.
#[tauri::command(async)]
pub fn machines_route_set_off(
    machines: tauri::State<'_, Arc<Machines>>,
    id: String,
    address: String,
    off: bool,
) -> Result<Vec<MachineView>, String> {
    let config_dir = config_dir()?;
    let mut registry = MachineRegistry::load(&config_dir).map_err(chain)?;
    registry.set_route_off(&id, &address, off).map_err(chain)?;
    if !off {
        machines.retry(Some(&id));
    }
    machines.list()
}

/// Test every route of one machine (all of them when `id` is none) with a plain
/// connect, save what each found, and answer the refreshed machines. The
/// connect carries no token, so a route that is down costs only its timeout.
///
/// A machine that is waiting out its backoff while one of its routes answered
/// is tried again at once: a probe that finds the machine is the best reason
/// there is to connect to it.
#[tauri::command(async)]
pub async fn machines_probe(
    machines: tauri::State<'_, Arc<Machines>>,
    id: Option<String>,
) -> Result<Vec<MachineView>, String> {
    let config_dir = config_dir()?;
    let registry = MachineRegistry::load(&config_dir).map_err(chain)?;
    let targets: Vec<Machine> = match &id {
        Some(id) => vec![registry
            .get(id)
            .ok_or("That machine is no longer saved.")?
            .clone()],
        None => registry.machines().to_vec(),
    };
    // One task per machine, so a machine that is down costs its timeout once,
    // not once per machine.
    let tasks: Vec<_> = targets
        .iter()
        .map(|machine| {
            let machine = machine.clone();
            let config_dir = config_dir.clone();
            tauri::async_runtime::spawn(async move {
                let connector = Machines::connector(&config_dir)?;
                Ok::<_, String>(connector.probe_routes(&machine).await)
            })
        })
        .collect();
    let mut registry = registry;
    for (machine, task) in targets.iter().zip(tasks) {
        let probes = task.await.map_err(|error| error.to_string())??;
        let answered = probes
            .iter()
            .any(|probe| probe.outcome == ProbeOutcome::Reachable);
        registry
            .set_probes(&machine.host_id, probes)
            .map_err(chain)?;
        if answered {
            machines.retry(Some(&machine.host_id));
        }
    }
    machines.list()
}

/// Try machines again now instead of at the end of their backoff: one machine,
/// or every machine that is waiting when `id` is none. The app calls it when
/// its window comes to the front or the network comes back, and
/// `list_machines` when an agent asks for a machine. Answers the ids that were
/// woken.
#[tauri::command(async)]
pub fn machines_retry(
    machines: tauri::State<'_, Arc<Machines>>,
    id: Option<String>,
) -> Result<Vec<String>, String> {
    Ok(machines.retry(id.as_deref()))
}

/// Connect to one machine and relay its ACP to this page.
#[tauri::command(async)]
pub fn machine_connect(
    window: tauri::WebviewWindow,
    machines: tauri::State<'_, Arc<Machines>>,
    id: String,
    on_event: Channel<EngineEvent>,
) -> Result<(), String> {
    machines.inner().connect(&id, window.label(), on_event)
}

/// One ACP line for a machine, exactly as the webview writes it to the local
/// engine.
#[tauri::command(async)]
pub fn machine_send(
    window: tauri::WebviewWindow,
    machines: tauri::State<'_, Arc<Machines>>,
    id: String,
    line: String,
) -> Result<(), String> {
    let live = machines.live.lock().unwrap();
    let entry = live
        .get(&id)
        .ok_or("That machine is no longer connected.")?;
    let outbox = entry
        .outbox
        .as_ref()
        .ok_or("That machine is not connected yet.")?;
    let Some(line) = entry.link.outbound(window.label(), &line) else {
        return Ok(());
    };
    outbox
        .try_send(line)
        .map_err(|_| "The machine is not keeping up; the line was dropped.".to_string())
}

/// This page is done with one machine's connection: it leaves it, and the
/// connection ends once no window is left on it.
#[tauri::command(async)]
pub fn machine_detach(
    window: tauri::WebviewWindow,
    machines: tauri::State<'_, Arc<Machines>>,
    id: String,
) {
    machines.detach_window(window.label(), Some(&id));
}

/// Stop trying to reach one machine. Nothing is forgotten: connecting again
/// starts a fresh supervisor.
#[tauri::command(async)]
pub fn machine_disconnect(
    machines: tauri::State<'_, Arc<Machines>>,
    id: String,
) -> Result<(), String> {
    let mut live = machines.live.lock().unwrap();
    if let Some(entry) = live.get_mut(&id) {
        stop(entry);
        emit_closed(&entry.link, "Disconnected.");
    }
    Ok(())
}

#[cfg(test)]
#[path = "machine_tests.rs"]
mod tests;
