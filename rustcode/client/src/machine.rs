//! The machine client: what a `rustcode` on this computer does with another
//! machine's gateway.
//!
//! Three steps, in the order the protocol allows them:
//!
//! 1. [`Connector::ask`] sends `connect_request`. The machine's owner answers
//!    on the machine; this end waits on the same socket ([`Ask`]).
//! 2. [`Approved::pair`] sends the eight-digit code and receives the device
//!    token, shown once ([`Paired`]). A machine that takes
//!    [`CAPABILITY_TOKEN_ROTATION`] hands out a refresh token and a short-lived
//!    access token instead of the static token.
//! 3. [`Connector::authenticate`] presents those tokens on later connections,
//!    after which the socket speaks ACP ([`Session::acp`]).
//!
//! A rotating pairing reconnects with its access token while the machine still
//! accepts it, and with the refresh token otherwise. Every accepted refresh
//! token is replaced: the new one is written to [`TokenStore`] *before* the
//! rotation is acknowledged, so a crash between the two leaves the previous
//! token valid as the retry the machine makes idempotent.
//!
//! Before a token leaves this computer, the socket asks who answers
//! (`describe`): a route whose gateway names another machine is dropped with
//! the token unsent, and once a machine has answered `describe` it must on
//! every route ([`Machine::describes`]). Only a refusal from the machine
//! itself can then say "pair again" (#B1, #B2 of the connect audit).
//!
//! [`Connector::pair_with_code`] pairs with a connect code the other
//! machine's owner created there ([`crate::connect_code`]): no request, no
//! accept step.
//!
//! A machine can be reached by several routes. [`Connector::connect`] races
//! them ([`crate::routes`]): every LAN route at once, the overlay routes
//! after a second, and the first that authenticates as the machine we expect.
//! Every attempt hands back the addresses the machine reports, which
//! [`Connector::connect`] callers save as learned routes, so pairing once is
//! enough to reach the machine on another network.

use crate::connect_code::ConnectCode;
use crate::device_key::DeviceKey;
use crate::protocol::{
    CAPABILITY_TOKEN_ROTATION, DEVICE_KIND_CLI, DEVICE_KIND_DESKTOP,
    GATEWAY_CAPABILITY_MACHINE_CODES, HANDSHAKE_PROTOCOL_VERSION, HandshakeRequest,
    HandshakeResponse, HostRoute, PairingMethod, Secret,
};
use crate::registry::{
    Machine, MachineRegistry, ProbeOutcome, Route, RouteKind, RouteProbe, may_send_secrets,
    plain_ws_refusal, write_private_json,
};
use crate::routes::{DialFailure, Race, RaceSettings, RouteFailure, race};
use crate::tokens::{Access, TokenStore};
use crate::transport::{AcpChannel, Connection};
use anyhow::{Context, Result, bail, ensure};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// File holding this machine's own identifier under `machines/`.
const HOST_ID_FILE: &str = "host-id";
/// File holding this install's identifier under `machines/`.
const INSTALL_ID_FILE: &str = "install-id";

/// How long the owner has to answer a connection request. The gateway's own
/// request lifetime is two minutes; this leaves room for the answer's last
/// moment to arrive.
pub const APPROVAL_TIMEOUT: Duration = Duration::from_secs(150);

/// How long one route may take to authenticate before the next is tried.
pub const ROUTE_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a LAN route may hold the credential lock while it signs in. Its
/// socket is open and has said who it is by then, so the sign-in is a frame
/// or two on a local network; a route that stalls there must leave the
/// overlay routes behind it most of the race ([`crate::routes::RACE_DEADLINE`]).
pub const LAN_SIGN_IN_TIMEOUT: Duration = Duration::from_secs(2);
/// An SSH route's: the sign-in comes before the socket.
pub const SSH_ROUTE_TIMEOUT: Duration = Duration::from_secs(15);

/// What kind of client this is. A label for the owner, and what the machine
/// grants: ACP access follows an accepted request from a [`ClientKind::Desktop`],
/// while a [`ClientKind::Cli`] device is allowed the session protocol until the
/// owner grants it (`rc remote devices allow <device>`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientKind {
    Desktop,
    Cli,
}

impl ClientKind {
    /// The `device_kind` on the wire.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Desktop => DEVICE_KIND_DESKTOP,
            Self::Cli => DEVICE_KIND_CLI,
        }
    }
}

/// What this machine runs: `macos`, `windows`, `linux`, … lowercase, as the
/// gateway stores it.
pub fn platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else if cfg!(target_os = "ios") {
        "ios"
    } else if cfg!(target_os = "android") {
        "android"
    } else {
        "unknown"
    }
}

/// The identity this computer presents to other machines.
pub struct Identity {
    /// A label the owner sees: the computer's name where there is one.
    pub device_name: String,
    /// This computer's stable identifier. It is the local gateway's
    /// `gateway_id` when this profile runs one, so a machine that paired with
    /// this computer and this computer's own gateway agree on one identity.
    pub host_id: String,
    /// One random identifier per install, so pairing again replaces this
    /// install's device record instead of adding another.
    pub install_id: String,
}

impl Identity {
    /// Read or create this profile's identity under `config_dir`:
    /// `remote/gateway.json` first, then `machines/host-id`.
    pub fn load(config_dir: &Path) -> Result<Self> {
        Ok(Self {
            device_name: default_device_name(),
            host_id: host_id_from_gateway(config_dir).unwrap_or(host_id_from_file(config_dir)?),
            install_id: install_id(config_dir)?,
        })
    }
}

/// `remote/gateway.json`, the identity the local remote gateway keeps. It is
/// read, never created here: the gateway creates it under its own lock.
fn host_id_from_gateway(config_dir: &Path) -> Option<String> {
    #[derive(Deserialize)]
    struct GatewayIdentity {
        gateway_id: String,
    }
    let bytes = std::fs::read(config_dir.join("remote/gateway.json")).ok()?;
    let identity: GatewayIdentity = serde_json::from_slice(&bytes).ok()?;
    usable_id(&identity.gateway_id).then_some(identity.gateway_id)
}

fn host_id_from_file(config_dir: &Path) -> Result<String> {
    read_or_create_id(&crate::config::machines_dir(config_dir).join(HOST_ID_FILE))
}

#[derive(Serialize, Deserialize)]
struct StoredId {
    id: String,
}

fn install_id_path(config_dir: &Path) -> PathBuf {
    crate::config::machines_dir(config_dir).join(INSTALL_ID_FILE)
}

/// This profile's install identifier, created on first use.
///
/// It is what keeps one `RUSTCODE_CONFIG_DIR` profile's keychain entries (see
/// [`crate::tokens`]) and its device records on other machines apart from
/// another profile's: the token store names every entry by it.
pub fn install_id(config_dir: &Path) -> Result<String> {
    read_or_create_id(&install_id_path(config_dir))
}

/// Read a stored identifier, or create one and keep it.
fn read_or_create_id(path: &Path) -> Result<String> {
    if let Ok(bytes) = std::fs::read(path)
        && let Ok(stored) = serde_json::from_slice::<StoredId>(&bytes)
        && usable_id(&stored.id)
    {
        return Ok(stored.id);
    }
    let id = random_id();
    write_private_json(path, &StoredId { id: id.clone() })?;
    Ok(id)
}

/// The gateway accepts an identifier of 16 to 128 printable ASCII characters
/// and ignores anything else, so only that shape is ever stored or sent.
fn usable_id(value: &str) -> bool {
    (16..=128).contains(&value.len()) && value.chars().all(|character| character.is_ascii_graphic())
}

/// A random 128-bit identifier as lowercase hex, the shape the engine uses for
/// gateway and instance identifiers.
pub fn random_id() -> String {
    let random: [u8; 16] = rand::random();
    hex::encode(random)
}

/// This computer's name as the owner of another machine should see it, in
/// the order the gateway names itself (`remote_gateway::gateway::host_name`):
/// Windows' `COMPUTERNAME`, the Mac's Computer Name, an exported `HOSTNAME`,
/// then the kernel's host name. zsh does not export `HOSTNAME`, so on a Mac
/// the environment alone said `RustCode on macos` (#3417).
fn default_device_name() -> String {
    let candidates = [
        std::env::var("COMPUTERNAME").ok(),
        mac_computer_name(),
        std::env::var("HOSTNAME").ok(),
        kernel_host_name(),
    ];
    pick_device_name(candidates).unwrap_or_else(|| format!("RustCode on {}", platform()))
}

/// The first usable name: trimmed, without a `.local` suffix or control
/// characters, at most 64 characters.
fn pick_device_name(candidates: impl IntoIterator<Item = Option<String>>) -> Option<String> {
    candidates.into_iter().flatten().find_map(|name| {
        let name: String = name
            .trim()
            .trim_end_matches(".local")
            .chars()
            .filter(|c| !c.is_control())
            .take(64)
            .collect();
        let name = name.trim().to_owned();
        (!name.is_empty()).then_some(name)
    })
}

/// The name set in System Settings › General › About.
fn mac_computer_name() -> Option<String> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let output = std::process::Command::new("/usr/sbin/scutil")
        .args(["--get", "ComputerName"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()
        .filter(|output| output.status.success())?;
    Some(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// The host name Linux keeps for the running system.
fn kernel_host_name() -> Option<String> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    std::fs::read_to_string("/proc/sys/kernel/hostname")
        .or_else(|_| std::fs::read_to_string("/etc/hostname"))
        .ok()
}

/// One client, with the identity and kind it pairs and authenticates as.
pub struct Connector {
    pub kind: ClientKind,
    pub identity: Identity,
    /// Per-step timeout for connecting and for each handshake frame.
    pub timeout: Duration,
    /// Per-route deadline used when choosing a route. Short: a route that does
    /// not answer is skipped rather than waited on.
    pub route_timeout: Duration,
    /// One credential presentation at a time, across the routes of one race.
    /// A rotating refresh token presented on two sockets at once looks like a
    /// replay to the machine, which revokes the pairing. Other connectors and
    /// other processes are kept out by the token store's file lock
    /// ([`TokenStore::presentation_lock`]), taken under this one; it is taken
    /// *after* a route's socket opens, so a dead LAN dial does not hold the
    /// overlay attempt up, and the presentation under it is bounded by
    /// [`Connector::route_timeout`], so a socket that never answers does not
    /// hold the next route either.
    credentials: tokio::sync::Mutex<()>,
    /// Where `machines.json` is, to remember that a machine proves who it is.
    config_dir: PathBuf,
    /// Offer this install's key to a machine that takes keys. On by default;
    /// off keeps presenting tokens, as a client from before keys does.
    offer_key: bool,
}

/// What a socket proved about who answers it before a credential was sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Proof {
    /// It answered `describe` with the saved machine's `gateway_id`.
    Described,
    /// It predates `describe`, and the machine has never answered one: the
    /// `authenticated` frame's identity is checked afterwards, as before.
    Legacy,
}

impl Connector {
    pub fn new(config_dir: &Path, kind: ClientKind) -> Result<Self> {
        Ok(Self {
            kind,
            config_dir: config_dir.to_path_buf(),
            identity: Identity::load(config_dir)?,
            timeout: crate::transport::CONNECT_TIMEOUT,
            route_timeout: ROUTE_TIMEOUT,
            credentials: tokio::sync::Mutex::new(()),
            offer_key: true,
        })
    }

    /// The same connector, never offering this install's key: it keeps
    /// signing in with tokens, as a client from before device keys does.
    pub fn without_key(mut self) -> Self {
        self.offer_key = false;
        self
    }

    /// The same connector with other timeouts, for a glance like
    /// `rc machines list` that skips a route that does not answer in
    /// seconds instead of waiting on it.
    pub fn with_timeouts(mut self, route_timeout: Duration, timeout: Duration) -> Self {
        self.route_timeout = route_timeout;
        self.timeout = timeout;
        self
    }

    /// Ask `address` to let this client pair: send `connect_request` and wait
    /// for the machine to put it in front of its owner.
    ///
    /// A public address is refused before anything is dialled: the same socket
    /// carries the code and then the token, and plain `ws` would put both on
    /// the network in the clear (#2651).
    pub async fn ask(&self, address: &str) -> Result<Ask> {
        if !may_send_secrets(address) {
            return Err(plain_ws_refusal(address));
        }
        // The code and the token travel on this socket: over the machine's own
        // TLS when it offers it, so a machine that does is asked over TLS.
        let mut connection = match self.open_described(address, None).await? {
            (connection, HandshakeResponse::Described { .. }) => connection,
            // A machine that predates `describe` closes after it.
            (
                _,
                HandshakeResponse::Error {
                    code: crate::protocol::ErrorCode::InvalidFrame,
                    ..
                },
            ) => Connection::open_with_timeout(address, self.route_timeout).await?,
            (_, other) => return Err(handshake_failure("describe", other)),
        };
        let request = HandshakeRequest::ConnectRequest {
            protocol_version: HANDSHAKE_PROTOCOL_VERSION,
            device_name: self.identity.device_name.clone(),
            platform: platform().to_owned(),
            install_id: Some(self.identity.install_id.clone()),
            device_kind: Some(self.kind.as_str().to_owned()),
            host_id: Some(self.identity.host_id.clone()),
        };
        connection.send_handshake(&request).await?;
        let answer = connection.next_handshake(self.timeout).await?;
        match answer {
            HandshakeResponse::ConnectPending {
                request_id,
                expires_in_secs,
            } => Ok(Ask {
                connection,
                connect: request,
                request_id,
                expires_in: Duration::from_secs(expires_in_secs),
            }),
            other => Err(handshake_failure("connect_request", other)),
        }
    }

    /// Authenticate with a saved machine's tokens on `address`.
    ///
    /// The tokens are never sent to a public address on plain `ws`: that would
    /// hand them to the network before the machine could prove who it is. See
    /// [`crate::registry::may_send_secrets`] and #2651.
    ///
    /// A rotating device reconnects with the access token in memory while the
    /// machine still takes it, rotating nothing; otherwise it presents the
    /// durable refresh token, and the answer replaces it. The new refresh token
    /// is stored before the rotation is acknowledged ([`crate::tokens`]). A
    /// gateway that predates rotating tokens does not know the `refresh_token`
    /// field and answers `invalid_frame`; the static form saved by an older
    /// pairing is tried once after that.
    ///
    /// The whole step, from reading the stored token to storing the one that
    /// replaces it, runs under [`TokenStore::presentation_lock`], so the app, a
    /// CLI run and the server never present the same refresh token. A refusal
    /// that revokes the pairing removes the stored token, unless another
    /// process stored a newer one meanwhile.
    pub async fn authenticate(
        &self,
        address: &str,
        machine: &Machine,
        tokens: &TokenStore,
    ) -> Result<Session> {
        // One presentation at a time: a refresh token rotated concurrently
        // would be a replay, and a replay revokes the pairing.
        if !may_send_secrets(address) {
            return Err(plain_ws_refusal(address));
        }
        let first = self.open_proven(address, machine, None).await?;
        let _serialized = self.credentials.lock().await;
        let session = self
            .authenticate_with(Some(first), address, machine, tokens)
            .await?;
        self.remember_pin(machine, &session);
        Ok(session)
    }

    /// Dial `address` and send `describe`, over TLS whenever the machine's
    /// certificate is known: pinned to `pin`, or to the fingerprint the
    /// machine offers in its plain `described` frame, which is dialled again
    /// over TLS before anything else goes on the wire. A pinned dial that
    /// fails is never retried in the clear: that would be the downgrade a
    /// pin exists to refuse. The socket and its answer, unchecked.
    async fn open_described(
        &self,
        address: &str,
        pin: Option<Pin<'_>>,
    ) -> Result<(Connection, HandshakeResponse)> {
        let mut connection = match pin {
            Some(pin) => {
                Connection::open_pinned(
                    address,
                    pin.fingerprint,
                    pin.source.expected(),
                    pin.source.hint(),
                    self.route_timeout,
                )
                .await?
            }
            None => Connection::open_with_timeout(address, self.route_timeout).await?,
        };
        connection.send_handshake(&describe()).await?;
        let answer = connection.next_handshake(self.timeout).await?;
        if pin.is_none()
            && !crate::transport::is_tls(address)
            && let HandshakeResponse::Described {
                tls_fingerprint: Some(offered),
                ..
            } = &answer
            && crate::transport::is_fingerprint(offered)
        {
            let offered = offered.clone();
            drop(connection);
            let pin = Pin {
                fingerprint: &offered,
                source: PinSource::Offered,
            };
            return Box::pin(self.open_described(address, Some(pin))).await;
        }
        Ok((connection, answer))
    }

    /// Pin the certificate a session's TLS proved, the first time a sign-in
    /// to `machine` over its own TLS succeeds. Best effort, like
    /// [`Self::remember_describes`]: a registry that cannot be written pins
    /// it on the next connection.
    fn remember_pin(&self, machine: &Machine, session: &Session) {
        if machine.tls_fingerprint.is_some() {
            return;
        }
        if let Some(pinned) = session.welcome.tls_fingerprint.as_deref()
            && let Ok(mut registry) = MachineRegistry::load(&self.config_dir)
        {
            let _ = registry.set_tls_fingerprint(&machine.host_id, pinned);
        }
    }

    /// Open a socket to `address` and ask who answers before anything secret
    /// goes on it. `before` is what an earlier socket to the same address
    /// proved: a machine that answered `describe` once must answer it again.
    ///
    /// A gateway that names another machine is [`NotThisMachine`]; one that
    /// predates `describe` (it answers `invalid_frame` and closes) is dialled
    /// again for the old handshake, unless this machine is known to answer
    /// `describe`, when it is [`NotThisMachine`] too: whoever answers there
    /// cannot prove it is the machine, so it gets no token.
    async fn open_proven(
        &self,
        address: &str,
        machine: &Machine,
        before: Option<Proof>,
    ) -> Result<(Connection, Proof)> {
        let pin = machine.tls_fingerprint.as_deref();
        // A pinned machine answers `describe` over TLS; it never goes back to
        // the old handshake, which would be plain.
        if before == Some(Proof::Legacy) && pin.is_none() {
            let connection = Connection::open_with_timeout(address, self.route_timeout).await?;
            return Ok((connection, Proof::Legacy));
        }
        let pin = pin.map(|fingerprint| Pin {
            fingerprint,
            source: PinSource::Saved,
        });
        let (mut connection, answer) = self.open_described(address, pin).await?;
        match answer {
            HandshakeResponse::Described {
                gateway_id,
                host_name,
                challenge,
                ..
            } => {
                connection.set_challenge(challenge);
                if gateway_id != machine.host_id {
                    return Err(anyhow::Error::new(NotThisMachine {
                        address: address.to_owned(),
                        machine: machine.name.clone(),
                        answered: Some(match host_name {
                            Some(name) => format!("{name} ({gateway_id})"),
                            None => gateway_id,
                        }),
                    }));
                }
                Ok((connection, Proof::Described))
            }
            HandshakeResponse::Error {
                code: crate::protocol::ErrorCode::InvalidFrame,
                ..
            } if !machine.describes && before.is_none() && pin.is_none() => {
                drop(connection);
                let connection = Connection::open_with_timeout(address, self.route_timeout).await?;
                Ok((connection, Proof::Legacy))
            }
            HandshakeResponse::Error {
                code: crate::protocol::ErrorCode::InvalidFrame,
                ..
            } => Err(anyhow::Error::new(NotThisMachine {
                address: address.to_owned(),
                machine: machine.name.clone(),
                answered: None,
            })),
            other => Err(handshake_failure("describe", other)),
        }
    }

    /// Authenticate on `first`, a socket the caller dialled and proved, so a
    /// race can open and prove the sockets concurrently and still present
    /// the credential on one at a time. A caller that holds no lock must use
    /// [`Connector::authenticate`].
    async fn authenticate_with(
        &self,
        first: Option<(Connection, Proof)>,
        address: &str,
        machine: &Machine,
        tokens: &TokenStore,
    ) -> Result<Session> {
        if !may_send_secrets(address) {
            return Err(plain_ws_refusal(address));
        }
        let _presenting = tokens
            .presentation_lock(&machine.host_id, self.timeout)
            .await?;
        let stored = tokens.get(&machine.host_id)?;
        // The token store is what says so: it changes in the same write that
        // drops the token, while `machine` may be a copy saved before that.
        if machine.signs
            || stored
                .as_ref()
                .is_some_and(|stored| stored.expose() == crate::tokens::SIGNS_WITH_KEY)
        {
            return self.sign_in(first, address, machine, tokens).await;
        }
        let stored = stored.ok_or_else(|| PairingLost::new(machine, PairingLostReason::NoToken))?;
        let result = self.present(first, address, machine, tokens, &stored).await;
        if let Err(error) = &result
            && error
                .downcast_ref::<Refusal>()
                .is_some_and(|refusal| refusal.code.revoked_pairing())
        {
            // The machine revoked this pairing (or a token it retired came
            // back): the token presented is worthless, and keeping it would
            // only present it again. A newer one stored by another process
            // since, a pairing made again for one, is kept.
            let _ = tokens.remove_if_current(&machine.host_id, &stored);
        }
        result
    }

    /// Sign this socket's challenge with this install's key: the only way in
    /// to a machine that holds the key ([`Machine::signs`]). Nothing is
    /// stored or rotated. The caller holds the presentation lock.
    async fn sign_in(
        &self,
        first: Option<(Connection, Proof)>,
        address: &str,
        machine: &Machine,
        tokens: &TokenStore,
    ) -> Result<Session> {
        let key = DeviceKey::load(tokens)?
            .ok_or_else(|| PairingLost::new(machine, PairingLostReason::NoToken))?;
        let (mut connection, proved) = match first {
            Some(opened) => opened,
            None => {
                self.open_proven(address, machine, Some(Proof::Described))
                    .await?
            }
        };
        let Some(challenge) = connection.challenge().map(str::to_owned) else {
            // It took this key before, and now offers nothing to sign: an
            // older RustCode there, or not the machine. No token is left to
            // fall back on, and none should be sent.
            bail!(
                "{} no longer offers key sign-in, so this computer cannot prove who it is \
                 there; update RustCode on {} and connect again",
                machine.name,
                machine.name
            );
        };
        let signature = key.sign(&machine.host_id, &challenge, &machine.device_id);
        connection
            .send_handshake(&authenticate_signed(machine, signature))
            .await?;
        let answer = connection.next_handshake(self.timeout).await?;
        match answer {
            HandshakeResponse::Authenticated { .. } => {
                self.accept(machine, tokens, connection, answer, None, Some(proved))
                    .await
            }
            other => Err(handshake_failure("authenticate", other)),
        }
    }

    /// This install's public key, to send with a token to a machine that
    /// takes keys (its `described` frame carried a challenge). `None` when the
    /// machine does not, or the key cannot be made or stored here: the token
    /// keeps working, and the next connection tries again.
    async fn key_to_register(
        &self,
        first: &Option<(Connection, Proof)>,
        tokens: &TokenStore,
    ) -> Option<String> {
        let offered = first
            .as_ref()
            .is_some_and(|(connection, _)| connection.challenge().is_some());
        if !offered || !self.offer_key {
            return None;
        }
        DeviceKey::load_or_create(tokens, self.timeout)
            .await
            .map(|key| key.public_key())
            .ok()
    }

    /// Present the access token, then `stored`, on `address`. The caller holds
    /// the presentation lock.
    async fn present(
        &self,
        first: Option<(Connection, Proof)>,
        address: &str,
        machine: &Machine,
        tokens: &TokenStore,
        stored: &Secret,
    ) -> Result<Session> {
        let mut first = first;
        let mut proof = first.as_ref().map(|(_, proof)| *proof);
        let public_key = self.key_to_register(&first, tokens).await;

        // 1. The access token from the last connection, while it is valid. A
        //    reconnect inside its 15 minutes rotates nothing.
        if let Some(access) = tokens
            .access(&machine.host_id)
            .filter(|access| access.is_valid_at(Utc::now()))
        {
            let (connection, answer) = self
                .exchange_proven(
                    &mut first,
                    &mut proof,
                    address,
                    machine,
                    &authenticate_access(machine, access.token(), public_key.clone()),
                )
                .await?;
            match answer {
                HandshakeResponse::Error {
                    code: crate::protocol::ErrorCode::AccessExpired,
                    ..
                } => {
                    // Expired, replaced or minted before a restart: the refresh
                    // token is the one that never expires. Fall through once,
                    // on this route.
                    tokens.forget_access(&machine.host_id);
                }
                HandshakeResponse::Authenticated { .. } => {
                    return self
                        .accept(machine, tokens, connection, answer, Some(access), proof)
                        .await;
                }
                other => return Err(handshake_failure("authenticate", other)),
            }
        }

        // 2. The durable token. A rotating device names the capability again
        //    on this frame; the machine tied the pairing to it at `pair` time.
        //    The same frame is how a static pairing of a gateway this client
        //    paired with before rotation keeps working: the machine answers a
        //    refresh credential for a non-rotating record with that record.
        let (connection, answer) = self
            .exchange_proven(
                &mut first,
                &mut proof,
                address,
                machine,
                &authenticate_refresh(machine, stored, public_key.clone()),
            )
            .await?;
        if let HandshakeResponse::Error {
            code: crate::protocol::ErrorCode::InvalidFrame,
            ..
        } = answer
        {
            // A gateway from before rotating tokens does not know
            // `refresh_token`; the static form is what it reads.
            let (connection, answer) = self
                .exchange_proven(
                    &mut first,
                    &mut proof,
                    address,
                    machine,
                    &authenticate_static(machine, stored, public_key.clone()),
                )
                .await?;
            return match answer {
                HandshakeResponse::Authenticated { .. } => {
                    self.accept(machine, tokens, connection, answer, None, proof)
                        .await
                }
                other => Err(handshake_failure("authenticate", other)),
            };
        }
        match answer {
            HandshakeResponse::Authenticated { .. } => {
                self.accept(machine, tokens, connection, answer, None, proof)
                    .await
            }
            other => Err(handshake_failure("authenticate", other)),
        }
    }

    /// Send one handshake frame and read the answer, on `first` when the
    /// caller already opened and proved it, and otherwise on a fresh socket
    /// proved the way the first one was ([`Connector::open_proven`]): the
    /// gateway closes a socket after an error frame, and the next credential
    /// must not go to a stranger either. Error frames come back as the frame,
    /// not as an error, so the caller can read the code and try the next
    /// credential.
    async fn exchange_proven(
        &self,
        first: &mut Option<(Connection, Proof)>,
        proof: &mut Option<Proof>,
        address: &str,
        machine: &Machine,
        frame: &HandshakeRequest,
    ) -> Result<(Connection, HandshakeResponse)> {
        let (mut connection, proved) = match first.take() {
            Some(opened) => opened,
            None => self.open_proven(address, machine, *proof).await?,
        };
        *proof = Some(proved);
        connection.send_handshake(frame).await?;
        let answer = connection.next_handshake(self.timeout).await?;
        Ok((connection, answer))
    }

    /// Turn an accepted `authenticated` frame into a [`Session`], storing what
    /// the machine handed out. The new refresh token is durable before the
    /// rotation is acknowledged; the acknowledgement goes on the same socket,
    /// which is still speaking remote protocol frames.
    async fn accept(
        &self,
        machine: &Machine,
        tokens: &TokenStore,
        mut connection: Connection,
        answer: HandshakeResponse,
        presented: Option<Access>,
        proof: Option<Proof>,
    ) -> Result<Session> {
        let HandshakeResponse::Authenticated {
            gateway_id,
            instance_id,
            device_id,
            device_name,
            host_name,
            expires_at,
            refresh_token,
            access_token,
            access_expires_at,
            rotation_id,
            wire_names,
            version,
            platform,
            routes,
            key_registered,
            ..
        } = answer
        else {
            return Err(handshake_failure("authenticate", answer));
        };
        // Who answered is checked before anything it sent is kept: a different
        // endpoint on this address must not replace the saved credential or be
        // told the rotation landed. Dropping the connection leaves the stored
        // token untouched.
        check_identity(machine, &gateway_id, &device_id)?;
        if key_registered {
            // The machine took this install's key and dropped the token. The
            // marker replaces the token in one write, so the next connection
            // signs whichever copy of `machine` it is given.
            tokens.set_signs(&machine.host_id).with_context(|| {
                format!(
                    "{} now takes this computer's key instead of its token, but that could \
                     not be saved; pair it again if the next connection is refused",
                    machine.name
                )
            })?;
            // What the machines list shows; the marker above is what counts,
            // and a machine that is not saved has no row to mark.
            if let Ok(mut registry) = MachineRegistry::load(&self.config_dir) {
                let _ = registry.set_signs(&machine.host_id);
            }
        }
        if let Some(refresh) = &refresh_token {
            // Durable first: until this write lands, the answer is not
            // acknowledged and the token before it stays valid at the machine.
            tokens.set(&machine.host_id, refresh).with_context(|| {
                format!(
                    "{} replaced this computer's refresh token, but it could not be stored, \
                     so the rotation was not acknowledged; the token this computer already has \
                     stays valid until a later connection stores the new one",
                    machine.name
                )
            })?;
        }
        let access = match (access_token, parse_expiry(access_expires_at.as_deref())) {
            // A rotation hands out a new access token and its expiry.
            (Some(token), Some(expires_at)) => Some(Access::new(token, expires_at)),
            // An access reconnect hands out only the expiry: the token this
            // client presented keeps working until then.
            (None, Some(expires_at)) => {
                presented.map(|access| Access::new(access.token().clone(), expires_at))
            }
            (Some(_), None) | (None, None) => None,
        };
        match &access {
            Some(access) => tokens.keep_access(&machine.host_id, access.clone()),
            // Nothing to time: do not present it again.
            None => tokens.forget_access(&machine.host_id),
        }
        if let (Some(rotation_id), true) = (rotation_id, refresh_token.is_some()) {
            connection
                .send_handshake(&HandshakeRequest::TokenAck { rotation_id })
                .await
                .context("acknowledge the rotated refresh token")?;
        }
        let pinned = connection.pinned().map(str::to_owned);
        Ok(Session {
            connection,
            welcome: Welcome {
                gateway_id,
                instance_id,
                device_id,
                device_name,
                host_name,
                expires_at,
                wire_names,
                version,
                platform,
                routes: learned_routes(&routes),
                tls_fingerprint: pinned,
            },
            access,
            described: proof == Some(Proof::Described),
        })
    }

    /// Connect to `machine` over the first route that authenticates as it.
    ///
    /// A route is accepted only when the machine behind it reports the
    /// `host_id` the machine was saved under, so a stale address that now
    /// belongs to another computer is skipped instead of trusted.
    pub async fn connect(
        &self,
        machine: &Machine,
        tokens: &TokenStore,
    ) -> Result<(Session, Route)> {
        let connected = self.connect_raced(machine, tokens).await?;
        Ok((connected.session, connected.route))
    }

    /// The same connection, with what the race learned: the routes that did
    /// not answer and the addresses the machine reports it answers on now.
    ///
    /// The race ([`crate::routes`]) starts every LAN route at once, starts
    /// the overlay routes after a second if none answered, and takes the
    /// first that authenticates as this machine.
    pub async fn connect_raced(&self, machine: &Machine, tokens: &TokenStore) -> Result<Connected> {
        ensure!(
            !machine.routes.is_empty(),
            "{} has no route to try; add one",
            machine.name
        );
        // A public route would carry the tokens in the clear; it is not tried
        // at all, and a machine reachable only that way says why (#2651).
        let routes: Vec<Route> = machine
            .routes
            .iter()
            .filter(|route| route.is_dialable())
            .cloned()
            .collect();
        if routes.is_empty() {
            ensure!(
                machine.routes.iter().any(|route| !route.off),
                "every route to {} is turned off; turn one on in its settings",
                machine.display()
            );
            return Err(plain_ws_refusal(&machine.routes[0].address));
        }
        // A route on an overlay this computer is not on can never answer, so it
        // is dialled after the ones that can, and its failure earns no hint
        // (#3421). [`race`] orders by class only, and its order is stable
        // inside a class, so this order survives it.
        let routes =
            crate::routes::ordered_for_this_computer(&routes, &crate::routes::local_addresses());
        let settings = RaceSettings::default();
        let missing = &std::sync::OnceLock::new();
        let outcome = race(&routes, &settings, |route| async move {
            // An SSH route is dialled through a bridge on this computer's
            // loopback (`crate::tunnel`); it lives until this attempt ends,
            // and the connection it carried keeps its own `ssh`.
            let bridge = crate::relay::RouteBridge::open(&route, machine, tokens)
                .await
                .map_err(|error| DialFailure::unreachable(format!("{error:#}")))?;
            let address = bridge.as_ref().map_or_else(
                || route.address.clone(),
                |bridge| bridge.address().to_owned(),
            );
            let address = address.as_str();
            // SSH signs in before the socket opens: it gets longer.
            let route_timeout = if bridge.is_some() {
                self.route_timeout.max(SSH_ROUTE_TIMEOUT)
            } else {
                self.route_timeout
            };
            // Dial and ask who answers before taking the credential lock: a
            // LAN route that hangs must not keep the overlay route from
            // opening its socket, and a stranger on a stale address is
            // dropped here, its token unsent and its refusal never heard.
            let opened =
                match tokio::time::timeout(route_timeout, self.open_proven(address, machine, None))
                    .await
                {
                    Ok(Ok(opened)) => opened,
                    Ok(Err(error)) => {
                        let reason = match &bridge {
                            Some(bridge) => bridge.explain(format!("{error:#}")).await,
                            None => format!("{error:#}"),
                        };
                        return Err(DialFailure::unreachable(reason));
                    }
                    Err(_) => {
                        return Err(DialFailure::unreachable(format!(
                            "the address did not say who it is in {:.1}s",
                            route_timeout.as_secs_f64()
                        )));
                    }
                };
            let _serialized = self.credentials.lock().await;
            // Bound the locked section: a route that completes the WebSocket
            // upgrade and then never answers holds this lock through the
            // per-frame timeout, and every other route behind it. Ending it
            // at the route timeout keeps the race's own deadline in charge.
            // A LAN route gets less: the routes waiting behind it joined the
            // race a grace later and share the same deadline. A forwarded
            // loopback port is LAN by address only: its sign-in crosses
            // whatever carries the forward, and two seconds after a wake
            // failed every attempt while that forward reconnected.
            let sign_in_timeout =
                if route.kind == RouteKind::Lan && bridge.is_none() && !route.is_local_forward() {
                    route_timeout.min(LAN_SIGN_IN_TIMEOUT)
                } else {
                    route_timeout
                };
            let resolved = match tokio::time::timeout(
                sign_in_timeout,
                self.authenticate_with(Some(opened), address, machine, tokens),
            )
            .await
            {
                Ok(result) => result.and_then(|session| session.check(machine).map(|()| session)),
                Err(_) => Err(anyhow::anyhow!(
                    "the credential handshake did not finish in {:.1}s",
                    sign_in_timeout.as_secs_f64()
                )),
            };
            match resolved {
                Ok(session) => Ok(session),
                Err(error) => {
                    let refusal = error.downcast_ref::<Refusal>().map(|r| r.code).or_else(|| {
                        let lost = error.downcast_ref::<PairingLost>()?;
                        if lost.reason == PairingLostReason::NoToken {
                            let _ = missing.set(lost.clone());
                            return None;
                        }
                        Some(crate::protocol::ErrorCode::Unauthorized)
                    });
                    // A refusal that revoked the pairing already removed the
                    // token it made worthless ([`Self::authenticate_with`]).
                    Err(DialFailure {
                        reason: format!("{error:#}"),
                        refusal,
                    })
                }
            }
        })
        .await;
        match outcome {
            Race::Won {
                value,
                route,
                failures,
            } => {
                if value.described && !machine.describes {
                    self.remember_describes(machine);
                }
                self.remember_pin(machine, &value);
                Ok(Connected {
                    learned: value.welcome.routes.clone(),
                    session: value,
                    route,
                    failed: failures,
                })
            }
            Race::Lost { failures } => {
                // A route that refused the handshake answered: the machine is
                // up there, so the app shows that route rather than the first
                // saved one, which may be a LAN address that is not this
                // network's.
                let refusing = failures.iter().find(|failure| failure.refusal.is_some());
                let refused = refusing.and_then(|failure| failure.refusal);
                if refused.is_none()
                    && let Some(lost) = missing.get()
                {
                    return Err(lost.clone().into());
                }
                let answered = refusing.map(|failure| failure.route.address.clone());
                Err(anyhow::Error::new(Unreachable {
                    machine: machine.name.clone(),
                    attempts: failures
                        .iter()
                        .map(|failure| format!("{}: {}", failure.route.address, failure.reason))
                        .collect(),
                    refused,
                    answered,
                }))
            }
        }
    }

    /// Remember that `machine` answers `describe`, so no route to it ever
    /// gets a token again without proving it is the machine. Best effort: a
    /// registry that cannot be written is asked again on the next connection.
    fn remember_describes(&self, machine: &Machine) {
        if let Ok(mut registry) = MachineRegistry::load(&self.config_dir) {
            let _ = registry.set_describes(&machine.host_id);
        }
    }

    /// Pair with a connect code the other machine's owner created there: no
    /// request, no accept step. `address` is where to reach it when the code
    /// carries no address, or overrides the one it carries.
    ///
    /// The code's routes are raced for one that answers `describe` as a
    /// gateway that takes connect codes, and as the machine the code names
    /// when it names one; only that socket gets the code's secret, once. A
    /// public address is refused before anything is dialled, as in
    /// [`Connector::ask`].
    pub async fn pair_with_code(
        &self,
        code: &ConnectCode,
        address: Option<&str>,
    ) -> Result<(Paired, Route)> {
        let routes: Vec<Route> = match address.map(str::trim).filter(|a| !a.is_empty()) {
            Some(address) => vec![Route::new(address)],
            None => code
                .routes()
                .iter()
                .map(|route| {
                    Route::reported(
                        route.address.clone(),
                        &route.kind,
                        route.provider.as_deref(),
                    )
                })
                .collect(),
        };
        ensure!(
            !routes.is_empty(),
            "that connect code carries no address; give the address shown next to it"
        );
        let usable: Vec<Route> = routes
            .iter()
            .filter(|route| may_send_secrets(&route.address))
            .cloned()
            .collect();
        if usable.is_empty() {
            return Err(plain_ws_refusal(&routes[0].address));
        }
        let usable =
            crate::routes::ordered_for_this_computer(&usable, &crate::routes::local_addresses());
        let expected = code.gateway_id();
        let outcome = race(&usable, &RaceSettings::default(), |route| async move {
            // A code that carries the certificate's fingerprint vouches for
            // it: the secret goes only over TLS pinned to it.
            let described = tokio::time::timeout(
                self.route_timeout,
                self.open_described(
                    &route.address,
                    code.tls_fingerprint().map(|fingerprint| Pin {
                        fingerprint,
                        source: PinSource::Code,
                    }),
                ),
            )
            .await;
            let (connection, answer) = match described {
                Ok(Ok(described)) => described,
                Ok(Err(error)) => return Err(DialFailure::unreachable(format!("{error:#}"))),
                Err(_) => return Err(DialFailure::unreachable("the address did not answer")),
            };
            match answer {
                HandshakeResponse::Described {
                    gateway_id,
                    host_name,
                    capabilities,
                    ..
                } => {
                    if expected.is_some_and(|expected| expected != gateway_id) {
                        return Err(DialFailure::unreachable(format!(
                            "that address answers as {}, not the computer the code was made on; \
                             nothing was sent",
                            host_name.unwrap_or(gateway_id)
                        )));
                    }
                    if !capabilities
                        .iter()
                        .any(|capability| capability == GATEWAY_CAPABILITY_MACHINE_CODES)
                    {
                        return Err(DialFailure::unreachable(OLDER_MACHINE));
                    }
                    Ok(connection)
                }
                HandshakeResponse::Error {
                    code: crate::protocol::ErrorCode::InvalidFrame,
                    ..
                } => Err(DialFailure::unreachable(OLDER_MACHINE)),
                other => Err(DialFailure::unreachable(format!(
                    "{:#}",
                    handshake_failure("describe", other)
                ))),
            }
        })
        .await;
        let (mut connection, route) = match outcome {
            Race::Won { value, route, .. } => (value, route),
            Race::Lost { failures } => {
                return Err(anyhow::Error::new(Unreachable {
                    machine: code.host_name().map_or_else(
                        || "the computer the code was made on".to_owned(),
                        str::to_owned,
                    ),
                    attempts: failures
                        .iter()
                        .map(|failure| format!("{}: {}", failure.route.address, failure.reason))
                        .collect(),
                    refused: None,
                    answered: None,
                }));
            }
        };
        let request = HandshakeRequest::Pair {
            protocol_version: HANDSHAKE_PROTOCOL_VERSION,
            method: PairingMethod::Machine,
            secret: code.secret().clone(),
            device_name: self.identity.device_name.clone(),
            install_id: Some(self.identity.install_id.clone()),
            wire_names: None,
            device_kind: Some(self.kind.as_str().to_owned()),
            platform: Some(platform().to_owned()),
            host_id: Some(self.identity.host_id.clone()),
            capabilities: Some(vec![CAPABILITY_TOKEN_ROTATION.to_owned()]),
            public_key: None,
        };
        connection.send_handshake(&request).await?;
        let answer = connection
            .next_handshake(crate::transport::CONNECT_TIMEOUT)
            .await?;
        if let Some(expected) = expected
            && let HandshakeResponse::Paired { gateway_id, .. } = &answer
        {
            ensure!(
                gateway_id == expected,
                "the machine that answered is not the one the code was made on; nothing was saved"
            );
        }
        if let HandshakeResponse::Error {
            code: crate::protocol::ErrorCode::PairingFailed,
            ..
        } = &answer
        {
            bail!(
                "that code has expired, was already used or was mistyped. Create a new one on \
                 that machine (Settings › Machines › Create connect code, or `rc machines code`)"
            );
        }
        Ok((paired_from(connection, answer)?, route))
    }

    /// Connect to one route's address and drop the connection: no token and no
    /// handshake, so it answers only whether something is listening there and
    /// how long that took.
    pub async fn probe_route(&self, route: &Route) -> RouteProbe {
        let at = Utc::now();
        let mut probe = RouteProbe {
            address: route.address.clone(),
            outcome: ProbeOutcome::Unreachable,
            latency_ms: None,
            detail: None,
            at,
        };
        if let Some(ssh) = &route.ssh {
            return self.probe_ssh_route(probe, ssh).await;
        }
        let target = match crate::relay::route_target(&route.address) {
            Some(relay) => Ok(relay.to_owned()),
            None => crate::transport::dial_target(&route.address),
        };
        let Ok(target) = target else {
            probe.detail = Some("not an address this client can dial".to_owned());
            return probe;
        };
        let started = std::time::Instant::now();
        let elapsed = || u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        match tokio::time::timeout(self.route_timeout, tokio::net::TcpStream::connect(&target))
            .await
        {
            Ok(Ok(_)) => {
                probe.outcome = ProbeOutcome::Reachable;
                probe.latency_ms = Some(elapsed());
            }
            Ok(Err(error)) if error.kind() == std::io::ErrorKind::ConnectionRefused => {
                probe.outcome = ProbeOutcome::Refused;
                probe.latency_ms = Some(elapsed());
                probe.detail = Some(format!("{error}"));
            }
            Ok(Err(error)) if error.kind() == std::io::ErrorKind::TimedOut => {
                probe.outcome = ProbeOutcome::Timeout;
            }
            Ok(Err(error)) => probe.detail = Some(format!("{error}")),
            Err(_) => probe.outcome = ProbeOutcome::Timeout,
        }
        probe
    }

    /// An SSH route's test: open the WebSocket through the bridge, which
    /// proves the sign-in, the forward and the gateway at once. No handshake
    /// frame and no token is sent.
    async fn probe_ssh_route(
        &self,
        mut probe: RouteProbe,
        ssh: &crate::registry::SshRoute,
    ) -> RouteProbe {
        let bridge = match crate::tunnel::Bridge::open(ssh).await {
            Ok(bridge) => bridge,
            Err(error) => {
                probe.detail = Some(format!("{error:#}"));
                return probe;
            }
        };
        let started = std::time::Instant::now();
        // SSH signs in first, so it gets the longer of the two timeouts.
        let wait = self.route_timeout.max(Duration::from_secs(15));
        match tokio::time::timeout(wait, Connection::open_with_timeout(bridge.address(), wait))
            .await
        {
            Ok(Ok(_)) => {
                probe.outcome = ProbeOutcome::Reachable;
                probe.latency_ms =
                    Some(u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX));
            }
            Ok(Err(error)) => probe.detail = Some(bridge.explain(format!("{error:#}")).await),
            Err(_) => probe.outcome = ProbeOutcome::Timeout,
        }
        probe
    }

    /// Probe every route the machine has, at once, in the order they are saved.
    /// A public route is left out: this client never dials one (#2651).
    pub async fn probe_routes(&self, machine: &Machine) -> Vec<RouteProbe> {
        let attempts = machine
            .routes
            .iter()
            .filter(|route| route.may_send_secrets())
            .map(|route| self.probe_route(route));
        futures_util::future::join_all(attempts).await
    }

    /// Try the machine's overlay routes without using them, after a LAN route
    /// answered. The race stops once the LAN wins, so an overlay that accepts
    /// no inbound connections is only visible by asking: a plain TCP connect
    /// answers that question without a token or a handshake (#3202).
    pub async fn probe_overlay_routes(
        &self,
        machine: &Machine,
        in_use: &Route,
    ) -> Vec<RouteFailure> {
        // A route on an overlay this computer has no interface for can never
        // answer, so it is not asked about: its failure would earn no hint and
        // the diagnosis costs a connect (#3421).
        let local = crate::routes::local_addresses();
        let probes = machine.routes.iter().filter(|route| {
            matches!(route.kind, RouteKind::Vpn | RouteKind::Tailscale)
                && route.address != in_use.address
                && route.is_dialable()
                && crate::routes::on_local_overlay(route, &local)
        });
        let attempts = probes.map(|route| async move {
            let probe = self.probe_route(route).await;
            (probe.outcome != ProbeOutcome::Reachable).then(|| RouteFailure {
                route: route.clone(),
                reason: probe
                    .detail
                    .unwrap_or_else(|| "the address did not answer".to_owned()),
                refusal: None,
            })
        });
        futures_util::future::join_all(attempts)
            .await
            .into_iter()
            .flatten()
            .collect()
    }

    /// Connect and read the titles of the machine's threads, as ACP's
    /// `session/list` reports them. This is the one read that proves ACP
    /// works end to end; the thread list itself belongs to step 1.9.
    pub async fn thread_titles(
        &self,
        machine: &Machine,
        tokens: &TokenStore,
    ) -> Result<Vec<String>> {
        let (session, _route) = self.connect(machine, tokens).await?;
        let mut acp = session.acp().await?;
        thread_titles(&mut acp).await
    }
}

/// A connection that answered, with what the race around it learned.
pub struct Connected {
    pub session: Session,
    /// The route that answered.
    pub route: Route,
    /// Routes that did not answer before it did. A LAN win stops the race
    /// before the overlay attempts start, so this is empty for the usual home
    /// connection; [`Connector::probe_overlay_routes`] asks about them.
    pub failed: Vec<RouteFailure>,
    /// Addresses the machine reports it answers on now, wrapped as routes for
    /// [`MachineRegistry::learn_routes`](crate::registry::MachineRegistry::learn_routes).
    pub learned: Vec<Route>,
}

impl Connected {
    /// The hint for a route that does not answer while another one does, as
    /// `rc machines list` and the app show it.
    ///
    /// `routes` is every route saved for the machine, so an overlay that does
    /// answer can silence a hint about one that does not, and `local` is this
    /// computer's own addresses ([`crate::routes::local_addresses`]), so no
    /// hint asks about an overlay this computer is not on (#3421).
    pub fn hint(&self, routes: &[Route], local: &[std::net::IpAddr]) -> Option<String> {
        crate::routes::RouteReport {
            routes,
            in_use: &self.route,
            failures: &self.failed,
            local,
        }
        .hint()
    }
}

/// A connection request waiting for the machine's owner.
pub struct Ask {
    connection: Connection,
    /// The `connect_request` sent, repeated in the `pair` frame the gateway
    /// expects after `connect_approved`.
    connect: HandshakeRequest,
    request_id: String,
    expires_in: Duration,
}

impl std::fmt::Debug for Ask {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Ask")
            .field("request_id", &self.request_id)
            .field("expires_in", &self.expires_in)
            .finish_non_exhaustive()
    }
}

impl Ask {
    pub fn request_id(&self) -> &str {
        &self.request_id
    }

    /// How long the owner has to answer.
    pub fn expires_in(&self) -> Duration {
        self.expires_in
    }

    /// Wait for the owner's answer. `None` means nobody answered in time.
    pub async fn wait(self, timeout: Duration) -> Result<Option<Approved>> {
        let mut connection = self.connection;
        let answer = match connection.next_handshake(timeout).await {
            Ok(answer) => answer,
            // The machine dropped the socket when the request ran out.
            Err(_) if timeout >= self.expires_in => return Ok(None),
            Err(error) => return Err(error),
        };
        match answer {
            HandshakeResponse::ConnectApproved {
                code_length,
                expires_in_secs,
                ..
            } => Ok(Some(Approved {
                connection,
                connect: self.connect,
                code_length,
                expires_in: Duration::from_secs(expires_in_secs),
            })),
            HandshakeResponse::ConnectDenied => bail!("the machine's owner denied the request"),
            HandshakeResponse::ConnectExpired => Ok(None),
            other => Err(handshake_failure("connect_request", other)),
        }
    }
}

/// An accepted connection request, waiting for the code.
pub struct Approved {
    connection: Connection,
    connect: HandshakeRequest,
    code_length: u32,
    expires_in: Duration,
}

impl std::fmt::Debug for Approved {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Approved")
            .field("code_length", &self.code_length)
            .field("expires_in", &self.expires_in)
            .finish_non_exhaustive()
    }
}

impl Approved {
    /// How many digits the code has, as the machine said.
    pub fn code_length(&self) -> u32 {
        self.code_length
    }

    /// How long the code is accepted for.
    pub fn expires_in(&self) -> Duration {
        self.expires_in
    }

    /// Present the code the machine shows. `code` may be typed with a
    /// separator (`4821-9034`) or without; the gateway compares digits.
    pub async fn pair(mut self, code: &str) -> Result<Paired> {
        let code = normalize_code(code);
        ensure!(
            !code.is_empty(),
            "enter the {} digits the machine shows",
            self.code_length
        );
        let HandshakeRequest::ConnectRequest {
            device_name,
            platform,
            install_id,
            device_kind,
            host_id,
            ..
        } = &self.connect
        else {
            bail!("a `pair` frame follows a `connect_request`");
        };
        let request = HandshakeRequest::Pair {
            protocol_version: HANDSHAKE_PROTOCOL_VERSION,
            method: PairingMethod::Code,
            secret: Secret::new(code),
            device_name: device_name.clone(),
            install_id: install_id.clone(),
            wire_names: None,
            device_kind: device_kind.clone(),
            platform: Some(platform.clone()),
            host_id: host_id.clone(),
            // Ask for a refresh token instead of the static token: the pairing
            // then lasts until it is revoked, and reconnect does not expire.
            capabilities: Some(vec![CAPABILITY_TOKEN_ROTATION.to_owned()]),
            public_key: None,
        };
        self.connection.send_handshake(&request).await?;
        let answer = self
            .connection
            .next_handshake(crate::transport::CONNECT_TIMEOUT)
            .await?;
        paired_from(self.connection, answer)
    }
}

/// The token and session a `paired` frame hands out, on the socket it came on.
fn paired_from(connection: Connection, answer: HandshakeResponse) -> Result<Paired> {
    {
        match answer {
            HandshakeResponse::Paired {
                gateway_id,
                instance_id,
                device_id,
                device_name,
                token,
                host_name,
                expires_at,
                refresh_token,
                access_token,
                access_expires_at,
                wire_names,
                version,
                platform,
                routes,
                ..
            } => {
                // A gateway that takes the capability sends a refresh token;
                // an older one ignores it and sends the static token, which is
                // presented as the refresh token from then on.
                let secret = refresh_token.or(token).context(
                    "the machine accepted the pairing but sent no device token; pair again",
                )?;
                let access = access_token
                    .zip(parse_expiry(access_expires_at.as_deref()))
                    .map(|(token, expires_at)| Access::new(token, expires_at));
                let pinned = connection.pinned().map(str::to_owned);
                Ok(Paired {
                    secret,
                    access,
                    session: Session {
                        connection,
                        welcome: Welcome {
                            gateway_id,
                            instance_id,
                            device_id,
                            device_name,
                            host_name,
                            expires_at,
                            wire_names,
                            version,
                            platform,
                            routes: learned_routes(&routes),
                            tls_fingerprint: pinned,
                        },
                        access: None,
                        described: true,
                    },
                })
            }
            other => Err(handshake_failure("pair", other)),
        }
    }
}

/// A successful pairing: the durable token, and the authenticated connection.
pub struct Paired {
    /// What [`TokenStore::set`] keeps: the refresh token of a machine that
    /// rotates its tokens, or the static token of one that does not.
    pub secret: Secret,
    /// The access token this pairing was given, in memory only. It reconnects
    /// without rotating anything until it expires.
    pub access: Option<Access>,
    pub session: Session,
}

impl Paired {
    /// Keep what the pairing handed out: the durable token through
    /// [`TokenStore::set`], then the access token in memory for the next
    /// [`Connector::connect`].
    pub fn keep(&self, tokens: &TokenStore, host_id: &str) -> Result<()> {
        tokens.set(host_id, &self.secret)?;
        if let Some(access) = &self.access {
            tokens.keep_access(host_id, access.clone());
        }
        Ok(())
    }

    /// The access token the machine minted for this connection, if it handed
    /// one out.
    pub fn access(&self) -> Option<&Access> {
        self.access.as_ref()
    }
}

impl std::fmt::Debug for Paired {
    /// Never the token: a pairing credential in a log is a pairing credential
    /// in a log.
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Paired")
            .field("secret", &"<redacted>")
            .field("rotates", &self.access.is_some())
            .field("session", &self.session)
            .finish()
    }
}

/// A certificate fingerprint a dial is pinned to, and where it came from.
#[derive(Debug, Clone, Copy)]
struct Pin<'a> {
    fingerprint: &'a str,
    source: PinSource,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PinSource {
    /// Saved with the machine when it paired, or on its first TLS sign-in.
    Saved,
    /// Carried by the connect code being redeemed.
    Code,
    /// Offered a moment ago in the machine's plain `described` frame.
    Offered,
}

impl PinSource {
    /// The certificate a refused dial expected, for "did not answer with …".
    fn expected(self) -> &'static str {
        match self {
            Self::Saved => "the certificate saved for this machine",
            Self::Code => "the certificate the connect code names",
            Self::Offered => "the certificate it offered a moment before",
        }
    }

    /// What to do about it, appended to the refusal.
    fn hint(self) -> &'static str {
        match self {
            Self::Saved => "; if RustCode there was reinstalled, pair again",
            Self::Code | Self::Offered => "",
        }
    }
}

/// The machine's answer when a pairing is accepted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Welcome {
    /// The machine's stable identifier: what a [`Machine`] is keyed by.
    pub gateway_id: String,
    /// The machine's gateway process; changes on every gateway start.
    pub instance_id: String,
    /// This client's device record on the machine.
    pub device_id: String,
    pub device_name: String,
    /// The machine's own name, for display: a label, not an identity.
    pub host_name: Option<String>,
    pub expires_at: Option<String>,
    pub wire_names: Option<String>,
    /// The RustCode version that machine reported: the row it appears on says
    /// which machine needs updating. `None` from a gateway that predates it.
    pub version: Option<String>,
    /// What that machine runs: `macos`, `linux` or `windows`. `None` from a
    /// gateway that predates it, which keeps the saved `unknown`.
    pub platform: Option<String>,
    /// The addresses the machine reports it answers on, wrapped as routes.
    /// Empty from a gateway before the handshake carried them, and from a
    /// loopback-only listener no other machine can reach.
    pub routes: Vec<Route>,
    /// The certificate fingerprint the socket's TLS was pinned to: what the
    /// saved machine pins after this sign-in or pairing. `None` over plain
    /// `ws://` and over a `wss://` public address.
    pub tls_fingerprint: Option<String>,
}

impl Welcome {
    /// The name to show for the machine.
    pub fn machine_name(&self) -> String {
        self.host_name
            .clone()
            .unwrap_or_else(|| self.gateway_id.clone())
    }
}

/// An authenticated connection to one machine.
pub struct Session {
    connection: Connection,
    welcome: Welcome,
    /// The access token this connection presented or was given, in memory only.
    access: Option<Access>,
    /// The socket answered `describe` as the machine before any token went
    /// on it (or the token was a pairing's, which needs no proof).
    described: bool,
}

impl std::fmt::Debug for Session {
    /// The socket stays out of it; the machine and the device identify it.
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Session")
            .field("gateway_id", &self.welcome.gateway_id)
            .field("device_id", &self.welcome.device_id)
            .field("access", &self.access)
            .finish_non_exhaustive()
    }
}

impl Session {
    pub fn welcome(&self) -> &Welcome {
        &self.welcome
    }

    /// The access token this connection reconnects with, until it expires.
    pub fn access(&self) -> Option<&Access> {
        self.access.as_ref()
    }

    /// Check that this address really is the machine we saved: same `host_id`,
    /// and the device record the token belongs to.
    pub fn check(&self, machine: &Machine) -> Result<()> {
        check_identity(machine, &self.welcome.gateway_id, &self.welcome.device_id)
    }

    /// Switch the connection to ACP.
    pub async fn acp(self) -> Result<AcpChannel> {
        self.connection.acp_open().await
    }

    /// Switch the connection to the hub link, granting the hub `access` (an
    /// outside-agent level: `read_only`, `delegate`, `manage` or `admin`).
    pub async fn hub_join(self, access: &str, ask: bool) -> Result<AcpChannel> {
        self.connection.hub_open(access, ask).await
    }

    /// End this computer's pairing on the machine; see
    /// [`crate::transport::Connection::unpair`].
    pub async fn unpair(self, timeout: std::time::Duration) -> Result<bool> {
        self.connection.unpair(timeout).await
    }
}

/// The titles of the machine's threads, newest first as `session/list` lists
/// them. One ACP round trip: `initialize`, then `session/list`.
pub async fn thread_titles(channel: &mut AcpChannel) -> Result<Vec<String>> {
    channel
        .request(1, "initialize", serde_json::json!({"protocolVersion": 1}))
        .await
        .context("the machine refused the ACP handshake")?;
    let answer = channel
        .request(2, "session/list", serde_json::json!({}))
        .await
        .context("the machine refused session/list")?;
    let sessions = answer["result"]["sessions"]
        .as_array()
        .context("session/list answered without a session list")?;
    Ok(sessions
        .iter()
        .filter_map(|session| session["title"].as_str().map(str::to_owned))
        .collect())
}

/// Live load, memory, disk and pressure warnings for a paired machine.
/// One ACP round trip: `initialize`, then `_rustcode/machine/stats`.
pub async fn machine_stats(channel: &mut AcpChannel) -> Result<serde_json::Value> {
    channel
        .request(1, "initialize", serde_json::json!({"protocolVersion": 1}))
        .await
        .context("the machine refused the ACP handshake")?;
    let answer = channel
        .request(2, "_rustcode/machine/stats", serde_json::json!({}))
        .await
        .context("the machine refused _rustcode/machine/stats")?;
    answer
        .get("result")
        .cloned()
        .context("_rustcode/machine/stats answered without a result")
}

/// Turn a failure frame into an error a person can act on.
pub(crate) fn handshake_failure(step: &str, answer: HandshakeResponse) -> anyhow::Error {
    match answer {
        HandshakeResponse::Error {
            code,
            message,
            retry_after_secs,
        } => anyhow::Error::new(Refusal {
            step: step.to_owned(),
            code,
            message,
            retry_after_secs,
        }),
        other => anyhow::anyhow!("the machine answered {step} with {other:?}"),
    }
}

/// Whether an `authenticated` frame names the machine we saved and our device
/// record there.
fn check_identity(machine: &Machine, gateway_id: &str, device_id: &str) -> Result<()> {
    if gateway_id != machine.host_id {
        bail!(
            "that address answers as {gateway_id}, not {} ({})",
            machine.name,
            machine.host_id
        );
    }
    if device_id != machine.device_id {
        return Err(anyhow::Error::new(PairingLost::new(
            machine,
            PairingLostReason::DeviceReplaced,
        )));
    }
    Ok(())
}

/// The first frame that asks who answers.
fn describe() -> HandshakeRequest {
    HandshakeRequest::Describe {
        protocol_version: HANDSHAKE_PROTOCOL_VERSION,
    }
}

/// What a machine that predates connect codes earns.
const OLDER_MACHINE: &str = "that machine runs an older RustCode without connect codes; update \
     RustCode there, or add it with `rc machines add <address>` and accept the request there";

/// The `authenticate` frame that reconnects with an access token: no
/// capability, because nothing is asked for and nothing rotates.
fn authenticate_access(
    machine: &Machine,
    token: &Secret,
    public_key: Option<String>,
) -> HandshakeRequest {
    HandshakeRequest::Authenticate {
        protocol_version: HANDSHAKE_PROTOCOL_VERSION,
        device_id: machine.device_id.clone(),
        token: None,
        refresh_token: None,
        access_token: Some(token.clone()),
        wire_names: None,
        capabilities: None,
        public_key,
        signature: None,
    }
}

/// The `authenticate` frame of a machine that holds this install's key: the
/// socket's challenge signed, and no token.
fn authenticate_signed(machine: &Machine, signature: String) -> HandshakeRequest {
    HandshakeRequest::Authenticate {
        protocol_version: HANDSHAKE_PROTOCOL_VERSION,
        device_id: machine.device_id.clone(),
        token: None,
        refresh_token: None,
        access_token: None,
        wire_names: None,
        capabilities: None,
        public_key: None,
        signature: Some(signature),
    }
}

/// The `authenticate` frame that exchanges the durable token for a new pair.
/// It is the refresh token of a rotating device, and the static token of a
/// pairing the machine does not rotate.
fn authenticate_refresh(
    machine: &Machine,
    token: &Secret,
    public_key: Option<String>,
) -> HandshakeRequest {
    HandshakeRequest::Authenticate {
        protocol_version: HANDSHAKE_PROTOCOL_VERSION,
        device_id: machine.device_id.clone(),
        token: None,
        refresh_token: Some(token.clone()),
        access_token: None,
        wire_names: None,
        capabilities: Some(vec![CAPABILITY_TOKEN_ROTATION.to_owned()]),
        public_key,
        signature: None,
    }
}

/// The pre-rotation form of `authenticate`: the token under `token` and no
/// capability, which a gateway from before rotating tokens understands.
fn authenticate_static(
    machine: &Machine,
    token: &Secret,
    public_key: Option<String>,
) -> HandshakeRequest {
    HandshakeRequest::Authenticate {
        protocol_version: HANDSHAKE_PROTOCOL_VERSION,
        device_id: machine.device_id.clone(),
        token: Some(token.clone()),
        refresh_token: None,
        access_token: None,
        wire_names: None,
        capabilities: None,
        public_key,
        signature: None,
    }
}

/// An RFC 3339 UTC instant from the machine, or `None` when it is absent or
/// not one: an access token whose expiry cannot be read is not kept, and the
/// next connection presents the refresh token instead.
fn parse_expiry(value: Option<&str>) -> Option<DateTime<Utc>> {
    let value = value?;
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|instant| instant.with_timezone(&Utc))
}

/// The machine answered and refused: the gateway's error code, as a type, so
/// a caller can tell "pair again" from "offline" without reading a message.
#[derive(Debug, Clone)]
pub struct Refusal {
    /// The step that was refused: `authenticate`, `connect_request`, `pair`.
    pub step: String,
    pub code: crate::protocol::ErrorCode,
    pub message: String,
    pub retry_after_secs: Option<u64>,
}

impl Refusal {
    /// What to do about it, appended to the message: each code names what
    /// failed, so a row never says only "not connected" (`machines.rs`).
    pub fn hint(&self) -> &'static str {
        use crate::protocol::ErrorCode;
        match self.code {
            code if code.revoked_pairing() => "; pairing revoked — pair with the machine again",
            code if code.needs_new_pairing() => "; pair with the machine again",
            ErrorCode::UnauthorizedAccess => {
                "; this computer is not allowed to use that machine's threads — on that machine, \
                 run `rc remote devices allow <device>`"
            }
            ErrorCode::UnsupportedVersion => {
                "; that machine speaks another RustCode remote protocol version — update RustCode \
                 on both machines so they match"
            }
            ErrorCode::Internal => {
                "; no RustCode engine is running there to relay to — open RustCode on that \
                 machine, or run `rc server run` on it"
            }
            _ => "",
        }
    }
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "the machine refused {} ({}): {}{}{}",
            self.step,
            self.code,
            self.message,
            self.retry_after_secs
                .map(|seconds| format!(" (retry in {seconds}s)"))
                .unwrap_or_default(),
            self.hint(),
        )
    }
}

impl std::error::Error for Refusal {}

/// Every route failed. `refused` carries the gateway code that a new pairing
/// would fix, when one of them refused the token rather than not answering.
#[derive(Debug, Clone)]
pub struct Unreachable {
    pub machine: String,
    /// One line per route: the address and what happened.
    pub attempts: Vec<String>,
    pub refused: Option<crate::protocol::ErrorCode>,
    /// The address of the route whose refusal that was: it answered, so the
    /// machine is up there even though it would not let this computer in.
    pub answered: Option<String>,
}

impl Unreachable {
    /// Whether pairing again is what would fix this.
    pub fn needs_new_pairing(&self) -> bool {
        self.refused.is_some_and(|code| code.needs_new_pairing())
    }
}

impl std::fmt::Display for Unreachable {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "{} {}: {}",
            if self.refused.is_some() {
                "handshake failed with"
            } else {
                "could not reach"
            },
            self.machine,
            self.attempts.join("; ")
        )
    }
}

impl std::error::Error for Unreachable {}

/// Another machine answered on a route, or one that cannot prove it is the
/// machine: nothing was sent to it, and what it says does not count.
#[derive(Debug, Clone)]
pub struct NotThisMachine {
    pub address: String,
    /// The saved machine's name.
    pub machine: String,
    /// Who answered instead, by name or id. `None` when it could not say:
    /// an older RustCode where this machine always says who it is.
    pub answered: Option<String>,
}

impl std::fmt::Display for NotThisMachine {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.answered {
            Some(answered) => write!(
                formatter,
                "{} answers as {answered}, not {}; its token was not sent",
                self.address, self.machine
            ),
            None => write!(
                formatter,
                "{} answers without saying which machine it is, and {} always says; its token \
                 was not sent",
                self.address, self.machine
            ),
        }
    }
}

impl std::error::Error for NotThisMachine {}

/// Why the pairing with a machine is gone on this side.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairingLostReason {
    /// This computer holds no token for the machine.
    NoToken,
    /// The machine authenticated this computer's token as another device
    /// record: it was paired again from here meanwhile.
    DeviceReplaced,
}

/// The pairing is gone and pairing again is the fix: a typed reason, so a
/// caller never reads it out of the message (#B8).
#[derive(Debug, Clone)]
pub struct PairingLost {
    pub machine: String,
    pub reason: PairingLostReason,
}

impl PairingLost {
    pub fn new(machine: &Machine, reason: PairingLostReason) -> Self {
        Self {
            machine: machine.name.clone(),
            reason,
        }
    }
}

impl std::fmt::Display for PairingLost {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.reason {
            PairingLostReason::NoToken => write!(
                formatter,
                "the initiating computer has no saved credential for {} in the selected store. Check the pairing account, profile and token store. If the original credential cannot be recovered, pair with it again",
                self.machine
            ),
            PairingLostReason::DeviceReplaced => write!(
                formatter,
                "{} replaced this computer's device record; pair with it again",
                self.machine
            ),
        }
    }
}

impl std::error::Error for PairingLost {}

/// Whether pairing again is what fixes `error`: a refusal from the machine
/// itself that a new pairing fixes, or a pairing gone on this side. Read from
/// the types, never from the message.
pub fn needs_new_pairing(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<Unreachable>()
        .is_some_and(Unreachable::needs_new_pairing)
        || error.downcast_ref::<PairingLost>().is_some()
        || error
            .downcast_ref::<Refusal>()
            .is_some_and(|refusal| refusal.code.needs_new_pairing())
}

/// Digits only: a code typed as `4821-9034` is the same code as `48219034`.
pub fn normalize_code(code: &str) -> String {
    code.chars().filter(char::is_ascii_digit).collect()
}

/// A machine record built from a pairing: the route it paired over, the
/// machine's name and the device record the token belongs to.
pub fn machine_from_pairing(welcome: &Welcome, route: Route, name: Option<String>) -> Machine {
    let mut machine = Machine::new(
        &welcome.gateway_id,
        name.unwrap_or_else(|| welcome.machine_name()),
        // A gateway that predates the field reports nothing: `unknown` is
        // honest, and a connection to a newer one fills it in.
        welcome.platform.as_deref().unwrap_or("unknown"),
        &welcome.device_id,
        route,
        chrono::Utc::now(),
    );
    for learned in &welcome.routes {
        machine.learn_route(learned.clone());
    }
    machine.tls_fingerprint = welcome.tls_fingerprint.clone();
    machine
}

/// The handshake's `routes` as saved routes: the address, the machine's kind
/// and, when it named one, the mesh product. A public address is left out: a
/// credential is never sent over one, so saving it would only add a route
/// that always refuses.
fn learned_routes(reported: &[HostRoute]) -> Vec<Route> {
    let mut routes: Vec<Route> = Vec::new();
    for reported in reported {
        let route = Route::reported(
            reported.address.clone(),
            &reported.kind,
            reported.provider.as_deref(),
        );
        if route.kind == RouteKind::Public
            || routes.iter().any(|known| known.address == route.address)
        {
            continue;
        }
        routes.push(route);
    }
    routes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_device_name_is_the_first_usable_candidate() {
        assert_eq!(
            pick_device_name([None, Some("  \n".into()), Some("Ada's MacBook\n".into())]),
            Some("Ada's MacBook".into())
        );
        assert_eq!(
            pick_device_name([Some("studio.local".into()), Some("other".into())]),
            Some("studio".into())
        );
        assert_eq!(pick_device_name([None, None]), None);
        let long = "x".repeat(100);
        assert_eq!(pick_device_name([Some(long)]).unwrap().len(), 64);
    }

    fn config_dir() -> tempfile::TempDir {
        tempfile::tempdir_in("/tmp").unwrap()
    }

    /// A route is tested by a plain connect: a listener is reachable with its
    /// latency, a closed port is refused, and a public route is never dialled.
    #[tokio::test]
    async fn probing_routes_tells_reachable_from_refused() {
        let dir = config_dir();
        let connector = Connector::new(dir.path(), ClientKind::Cli).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let open = listener.local_addr().unwrap().to_string();
        let closed = {
            let spare = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            spare.local_addr().unwrap().to_string()
        };
        let mut machine = Machine::new(
            "gw-a",
            "A",
            "macos",
            "device-1",
            Route::with_kind(RouteKind::Lan, open.clone()),
            chrono::Utc::now(),
        );
        machine
            .routes
            .push(Route::with_kind(RouteKind::Lan, closed.clone()));
        machine
            .routes
            .push(Route::with_kind(RouteKind::Public, "203.0.113.9:17879"));
        let probes = connector.probe_routes(&machine).await;
        assert_eq!(probes.len(), 2, "the public route is not dialled");
        assert_eq!(probes[0].address, open);
        assert_eq!(probes[0].outcome, ProbeOutcome::Reachable);
        assert!(probes[0].latency_ms.is_some());
        assert_eq!(probes[1].address, closed);
        assert_eq!(probes[1].outcome, ProbeOutcome::Refused);
    }

    /// A public address never receives the code or the token: the guard runs
    /// before a socket is opened, so a black-holed address fails at once
    /// instead of after a connect timeout.
    #[tokio::test]
    async fn a_public_address_is_refused_before_any_socket_is_opened() {
        let dir = config_dir();
        let connector = Connector::new(dir.path(), ClientKind::Cli).unwrap();
        let public = "203.0.113.9:17879";
        let error = connector.ask(public).await.unwrap_err();
        let message = format!("{error:#}");
        assert!(message.contains("#2651"), "{message}");
        assert!(message.contains(public), "{message}");

        let machine = Machine::new(
            "gw-a",
            "A",
            "macos",
            "device-1",
            Route::with_kind(crate::registry::RouteKind::Public, public),
            chrono::Utc::now(),
        );
        let token = Secret::new("token");
        let tokens = TokenStore::in_file(dir.path()).unwrap();
        tokens.set(&machine.host_id, &token).unwrap();
        let error = connector
            .authenticate(public, &machine, &tokens)
            .await
            .unwrap_err();
        assert!(format!("{error:#}").contains("#2651"), "{error:#}");

        let error = connector.connect(&machine, &tokens).await.unwrap_err();
        assert!(
            format!("{error:#}").contains("#2651"),
            "a machine reachable only over a public plain-ws route says why: {error:#}"
        );
    }

    /// The guard is about the address, not the saved label: a route saved as
    /// `public` but pointing at a LAN address is still dialled.
    #[tokio::test]
    async fn a_lan_address_is_not_refused_for_a_public_label() {
        let dir = config_dir();
        let connector = Connector::new(dir.path(), ClientKind::Cli).unwrap();
        let machine = Machine::new(
            "gw-a",
            "A",
            "macos",
            "device-1",
            Route::with_kind(crate::registry::RouteKind::Public, "127.0.0.1:1"),
            chrono::Utc::now(),
        );
        let tokens = TokenStore::in_file(dir.path()).unwrap();
        tokens.set(&machine.host_id, &Secret::new("token")).unwrap();
        let error = connector
            .authenticate("127.0.0.1:1", &machine, &tokens)
            .await
            .unwrap_err();
        assert!(
            !format!("{error:#}").contains("#2651"),
            "a loopback address is not a public one: {error:#}"
        );
    }

    #[test]
    fn a_code_is_compared_as_digits() {
        assert_eq!(normalize_code("4821-9034"), "48219034");
        assert_eq!(normalize_code(" 4821 9034 "), "48219034");
        assert_eq!(normalize_code("48219034"), "48219034");
        assert_eq!(normalize_code("nothing"), "");
    }

    /// The three `authenticate` frames are the shapes the contract documents:
    /// an access token asks for nothing, a refresh token names the capability,
    /// and the pre-rotation form puts the token under `token`.
    #[test]
    fn the_authenticate_frames_are_the_ones_the_contract_documents() {
        let machine = Machine::new(
            "gw-a",
            "A",
            "macos",
            "0011223344556677",
            Route::new("10.0.0.2"),
            chrono::Utc::now(),
        );
        let expected = |credential: &str, capability: bool| {
            let mut frame = serde_json::json!({
                "type": "authenticate",
                "protocol_version": 1,
                "device_id": "0011223344556677",
            });
            frame[credential] = serde_json::json!("the-token");
            if capability {
                frame["capabilities"] = serde_json::json!([CAPABILITY_TOKEN_ROTATION]);
            }
            frame
        };
        let token = Secret::new("the-token");
        assert_eq!(
            serde_json::to_value(authenticate_access(&machine, &token, None)).unwrap(),
            expected("access_token", false)
        );
        assert_eq!(
            serde_json::to_value(authenticate_refresh(&machine, &token, None)).unwrap(),
            expected("refresh_token", true)
        );
        assert_eq!(
            serde_json::to_value(authenticate_static(&machine, &token, None)).unwrap(),
            expected("token", false)
        );
    }

    /// Only a real future instant is an expiry: an absent or unreadable one
    /// means the access token is not kept, and the refresh token reconnects.
    #[test]
    fn an_access_expiry_is_read_leniently() {
        assert!(parse_expiry(None).is_none());
        assert!(parse_expiry(Some("soon")).is_none());
        assert!(parse_expiry(Some("2026-08-22")).is_none());
        let instant = parse_expiry(Some("2026-08-22T09:15:00Z")).expect("RFC 3339");
        assert_eq!(instant.to_rfc3339(), "2026-08-22T09:15:00+00:00");
        let access = Access::new(Secret::new("a1"), instant);
        assert!(access.is_valid_at(instant - chrono::Duration::seconds(1)));
        assert!(!access.is_valid_at(instant));
        assert!(!format!("{access:?}").contains("a1"));
    }

    #[test]
    fn the_identity_is_created_once_and_reused() {
        let dir = config_dir();
        let first = Identity::load(dir.path()).unwrap();
        assert!(usable_id(&first.host_id), "{}", first.host_id);
        assert_eq!(first.host_id.len(), 32);
        assert!(usable_id(&first.install_id));
        assert!(!first.device_name.is_empty());
        let second = Identity::load(dir.path()).unwrap();
        assert_eq!(second.host_id, first.host_id);
        assert_eq!(second.install_id, first.install_id);
    }

    /// The identity of the local gateway is this computer's identity, so a
    /// machine this one pairs with and this one's own gateway agree.
    #[test]
    fn the_local_gateway_identity_is_preferred() {
        let dir = config_dir();
        std::fs::create_dir_all(dir.path().join("remote")).unwrap();
        std::fs::write(
            dir.path().join("remote/gateway.json"),
            br#"{"gateway_id":"gw-0123456789abcdef"}"#,
        )
        .unwrap();
        let identity = Identity::load(dir.path()).unwrap();
        assert_eq!(identity.host_id, "gw-0123456789abcdef");
        // A malformed or unusable one falls back to this crate's own file.
        std::fs::write(dir.path().join("remote/gateway.json"), b"{}").unwrap();
        let identity = Identity::load(dir.path()).unwrap();
        assert_eq!(identity.host_id.len(), 32);
    }

    #[cfg(unix)]
    #[test]
    fn identity_files_are_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = config_dir();
        Identity::load(dir.path()).unwrap();
        for name in ["host-id", "install-id"] {
            let path = crate::config::machines_dir(dir.path()).join(name);
            let mode = std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "{name}");
        }
    }

    #[test]
    fn a_pairing_builds_the_machine_record() {
        let welcome = Welcome {
            gateway_id: "gw-8e1f4b7a".into(),
            instance_id: "inst-1".into(),
            device_id: "device-9".into(),
            device_name: "box".into(),
            host_name: Some("Studio".into()),
            expires_at: None,
            wire_names: None,
            version: None,
            platform: None,
            routes: vec![
                Route::with_kind(RouteKind::Vpn, "100.90.16.237:17879"),
                Route::with_kind(RouteKind::Lan, "192.168.1.20:17879"),
            ],
            tls_fingerprint: None,
        };
        let mut machine = machine_from_pairing(&welcome, Route::new("192.168.1.20:17879"), None);
        assert_eq!(machine.host_id, "gw-8e1f4b7a");
        assert_eq!(machine.name, "Studio");
        // A gateway that does not report its platform keeps `unknown`.
        assert_eq!(machine.platform, "unknown");
        assert_eq!(machine.device_id, "device-9");
        // One that does report it is saved with it (#3418).
        let reported = Welcome {
            platform: Some("macos".into()),
            ..welcome.clone()
        };
        machine = machine_from_pairing(&reported, Route::new("192.168.1.20:17879"), None);
        assert_eq!(machine.platform, "macos");
        // An explicit name wins over the machine's own.
        let named = machine_from_pairing(
            &welcome,
            Route::new("192.168.1.20:17879"),
            Some("the Mac".into()),
        );
        assert_eq!(named.name, "the Mac");
        assert_eq!(named.tls_fingerprint, None);
        // A pairing over the machine's own TLS pins its certificate.
        let pinned = Welcome {
            tls_fingerprint: Some("ab".repeat(32)),
            ..welcome.clone()
        };
        let machine = machine_from_pairing(&pinned, Route::new("192.168.1.20:17879"), None);
        assert_eq!(machine.tls_fingerprint, Some("ab".repeat(32)));
    }

    #[test]
    fn a_session_must_belong_to_the_saved_machine() {
        let welcome = Welcome {
            gateway_id: "gw-a".into(),
            instance_id: "inst-1".into(),
            device_id: "device-9".into(),
            device_name: "box".into(),
            host_name: None,
            expires_at: None,
            wire_names: None,
            version: None,
            platform: None,
            routes: Vec::new(),
            tls_fingerprint: None,
        };
        let mut machine = Machine::new(
            "gw-a",
            "Studio",
            "macos",
            "device-9",
            Route::new("10.0.0.2"),
            chrono::Utc::now(),
        );
        let check = |welcome: &Welcome, machine: &Machine| -> Result<()> {
            // `Session::check` without a socket behind it.
            if welcome.gateway_id != machine.host_id {
                bail!("that address answers as {}", welcome.machine_name());
            }
            if welcome.device_id != machine.device_id {
                bail!("{} replaced this computer's device record", machine.name);
            }
            Ok(())
        };
        assert!(check(&welcome, &machine).is_ok());
        machine.device_id = "device-other".into();
        assert!(check(&welcome, &machine).is_err());
        machine.device_id = "device-9".into();
        machine.host_id = "gw-b".into();
        assert!(check(&welcome, &machine).is_err());
    }

    /// Every refusal names the step that failed and, where one exists, what to
    /// do about it: a machine row never shows only "Not connected" (#3341).
    #[test]
    fn a_refusal_names_what_to_do_about_it() {
        use crate::protocol::ErrorCode;
        let refusal = |code| Refusal {
            step: "acp_open".to_owned(),
            code,
            message: "connection closed".to_owned(),
            retry_after_secs: None,
        };
        let no_engine = refusal(ErrorCode::Internal).to_string();
        assert!(no_engine.contains("acp_open"), "{no_engine}");
        assert!(
            no_engine.contains("no RustCode engine is running"),
            "{no_engine}"
        );
        let not_allowed = refusal(ErrorCode::UnauthorizedAccess).to_string();
        assert!(
            not_allowed.contains("rc remote devices allow"),
            "{not_allowed}"
        );
        let revoked = refusal(ErrorCode::Revoked).to_string();
        assert!(revoked.contains("pair with the machine again"), "{revoked}");
        // A code with nothing to add says only what happened.
        let quiet = refusal(ErrorCode::IdleTimeout).to_string();
        assert!(!quiet.contains(';'), "{quiet}");
    }
}
