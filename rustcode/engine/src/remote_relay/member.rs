//! A machine's side of the relay: the registration it keeps and the control
//! connection that answers each dial with a fresh pipe.
//!
//! `rc machines relay join <link>` saves the link and a key of the
//! machine's own in `relay-link.json` (private: the link carries the secret
//! that admits members). The gateway reads it, registers over TLS pinned to
//! the relay's certificate, tells the relay which device keys may dial it,
//! and hands every pipe the relay asks for to its own connection handling,
//! where the device's pinned TLS and sign-in run as on any other route. It
//! reconnects with a backoff while the relay is down and lets go when the
//! file goes away.

mod connect;
mod grants;

use super::pin::{pinned_connector, server_name};
use super::protocol::{
    JoinLink, PROTOCOL_VERSION, Reply, Request, Role, read_frame, signed_message, write_frame,
};
use crate::daemon::private_files::{publish_private_json, read_private_json, remove_if_exists};
use anyhow::{Context, Result, bail};
use aws_lc_rs::signature::{Ed25519KeyPair, KeyPair as _};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::BufReader;
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

/// How often a machine looks for a registration, or rereads the one it has and
/// its allowed keys.
const REFRESH: Duration = Duration::from_secs(5);
/// The relay pings every 20 s; this long without a word is a dead link.
const SILENCE: Duration = Duration::from_secs(65);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const FIRST_RETRY: Duration = Duration::from_secs(1);
const LAST_RETRY: Duration = Duration::from_secs(60);
const RETRY_JITTER: f64 = 0.2;
const MAX_LINK_BYTES: u64 = 16 * 1024;

/// Aborts the control reader task when the link ends or is cancelled.
struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// `relay-link.json`: the relay this machine registers with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayLink {
    /// The join link `rc remote relay` printed, secret included.
    pub link: String,
    /// This machine's relay key, unpadded base64url of its PKCS#8 document.
    /// The relay binds the machine id to it on first registration, so it is
    /// kept when the machine joins another relay.
    key: String,
    /// The hub (its host id) that handed this machine the link, when it came
    /// over the hub link rather than from `rc machines relay join`. The hub
    /// replaces or drops a link it gave; one the owner joined stays.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hub: Option<String>,
}

impl RelayLink {
    pub fn path(config_dir: &Path) -> PathBuf {
        config_dir.join("relay-link.json")
    }

    /// The saved registration, or `None` when this machine has none.
    pub fn load(config_dir: &Path) -> Result<Option<Self>> {
        match read_private_json::<Self>(&Self::path(config_dir), MAX_LINK_BYTES) {
            Ok(link) => Ok(Some(link)),
            Err(error)
                if error
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound) =>
            {
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    /// Save `link` as the relay to register with, keeping the key of an
    /// earlier registration.
    pub fn join(config_dir: &Path, link: &JoinLink) -> Result<Self> {
        Self::save(config_dir, link, None)
    }

    /// Follow the relay the hub `hub` runs: save its link, or drop the one it
    /// gave when it runs none. True when the registration changed. A link the
    /// owner joined is kept either way.
    pub fn follow_hub(config_dir: &Path, hub: &str, link: Option<&str>) -> Result<bool> {
        let saved = Self::load(config_dir)?;
        if saved.as_ref().is_some_and(|saved| saved.hub.is_none()) {
            return Ok(false);
        }
        let Some(text) = link else {
            return Self::forget_hub(config_dir);
        };
        let link = JoinLink::parse(text)?;
        if saved.as_ref().is_some_and(|saved| {
            saved.hub.as_deref() == Some(hub) && saved.join_link().ok().as_ref() == Some(&link)
        }) {
            return Ok(false);
        }
        Self::save(config_dir, &link, Some(hub.to_owned()))?;
        Ok(true)
    }

    /// Drop a link a hub gave, once this machine is in no hub. True when one
    /// was dropped.
    pub fn forget_hub(config_dir: &Path) -> Result<bool> {
        match Self::load(config_dir)? {
            Some(saved) if saved.hub.is_some() => Self::leave(config_dir),
            _ => Ok(false),
        }
    }

    fn save(config_dir: &Path, link: &JoinLink, hub: Option<String>) -> Result<Self> {
        Self::save_link(config_dir, link.to_string(), hub)
    }

    pub fn enable_connect(config_dir: &Path) -> Result<Self> {
        if let Some(saved) = Self::load(config_dir)? {
            if saved.is_connect() {
                return Ok(saved);
            }
            bail!("already registered with a relay; leave it before enabling Connect");
        }
        Self::save_link(config_dir, rustcode_client::connect::ROUTE.to_owned(), None)
    }

    pub fn is_connect(&self) -> bool {
        self.link == rustcode_client::connect::ROUTE
    }

    pub fn public_key(&self) -> Result<String> {
        Ok(URL_SAFE_NO_PAD.encode(self.key_pair()?.public_key().as_ref()))
    }

    fn save_link(config_dir: &Path, link: String, hub: Option<String>) -> Result<Self> {
        let key = match Self::load(config_dir)? {
            Some(saved) => saved.key,
            None => {
                let document =
                    Ed25519KeyPair::generate_pkcs8(&aws_lc_rs::rand::SystemRandom::new()).map_err(
                        |_| anyhow::anyhow!("could not generate this machine's relay key"),
                    )?;
                URL_SAFE_NO_PAD.encode(document.as_ref())
            }
        };
        let saved = Self { link, key, hub };
        publish_private_json(&Self::path(config_dir), &saved)?;
        Ok(saved)
    }

    /// Forget the registration. False when there was none.
    pub fn leave(config_dir: &Path) -> Result<bool> {
        let path = Self::path(config_dir);
        let existed = path.exists();
        remove_if_exists(&path)?;
        Ok(existed)
    }

    pub fn join_link(&self) -> Result<JoinLink> {
        JoinLink::parse(&self.link)
    }

    fn key_pair(&self) -> Result<Ed25519KeyPair> {
        let document = URL_SAFE_NO_PAD
            .decode(&self.key)
            .context("this machine's relay key is not readable")?;
        Ed25519KeyPair::from_pkcs8(&document)
            .map_err(|_| anyhow::anyhow!("this machine's relay key is not a valid key"))
    }
}

/// What the member needs from the gateway it runs in.
pub trait Host: Send + Sync + 'static {
    /// The public keys of the devices that may dial this machine.
    fn allowed_keys(&self) -> Vec<String>;
    /// Serve `pipe` as a connection that arrived through the relay.
    fn deliver(&self, pipe: TcpStream);
    /// The route devices dial while registered, or `None` once not.
    fn set_route(&self, route: Option<String>);
    /// Signalled when the allowed device keys change so the relay learns them right away.
    fn keys_changed(&self) -> Option<Arc<tokio::sync::Notify>> {
        None
    }
}

struct RetryBackoff {
    current: Duration,
}

impl RetryBackoff {
    fn new() -> Self {
        Self {
            current: FIRST_RETRY,
        }
    }

    fn reset(&mut self) {
        self.current = FIRST_RETRY;
    }

    fn next_delay(&mut self, established: bool, jitter_unit: f64) -> Duration {
        if established {
            self.current = FIRST_RETRY;
        }
        let base = self.current;
        self.current = (self.current * 2).min(LAST_RETRY);
        let unit = jitter_unit.clamp(0.0, 1.0);
        let factor = 1.0 + RETRY_JITTER * (2.0 * unit - 1.0);
        let secs = (base.as_secs_f64() * factor).clamp(0.0, LAST_RETRY.as_secs_f64());
        Duration::from_secs_f64(secs)
    }
}

fn jitter_unit() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0.5, |elapsed| {
            f64::from(elapsed.subsec_nanos() % 1000) / 999.0
        })
}

async fn wait_notify(notify: Option<&tokio::sync::Notify>) {
    match notify {
        Some(notify) => notify.notified().await,
        None => std::future::pending().await,
    }
}

/// Keep `machine_id` registered with the relay in `config_dir`'s
/// `relay-link.json` until `stop` is cancelled.
pub async fn run<H: Host>(
    config_dir: PathBuf,
    machine_id: String,
    host: Arc<H>,
    stop: CancellationToken,
) {
    let mut retry = RetryBackoff::new();
    loop {
        let wait = match RelayLink::load(&config_dir) {
            Ok(None) => {
                retry.reset();
                REFRESH
            }
            Err(error) => {
                crate::dbg_log!("relay link: {error:#}");
                REFRESH
            }
            Ok(Some(saved)) => {
                let mut established = false;
                let outcome = link_once(
                    &config_dir,
                    &saved,
                    &machine_id,
                    &host,
                    &stop,
                    &mut established,
                )
                .await;
                host.set_route(None);
                match outcome {
                    Ok(()) => {
                        retry.reset();
                        Duration::ZERO
                    }
                    Err(error) => {
                        let wait = retry.next_delay(established, jitter_unit());
                        crate::dbg_log!(
                            "relay link: {error:#}; trying again in {:.1}s",
                            wait.as_secs_f64()
                        );
                        wait
                    }
                }
            }
        };
        tokio::select! {
            _ = stop.cancelled() => return,
            _ = tokio::time::sleep(wait) => {}
        }
    }
}

/// Register once and serve until the link drops, the saved registration
/// changes or `stop` is cancelled. `Ok` means the caller should reread the
/// registration at once.
async fn link_once<H: Host>(
    config_dir: &Path,
    saved: &RelayLink,
    machine_id: &str,
    host: &Arc<H>,
    stop: &CancellationToken,
    established: &mut bool,
) -> Result<()> {
    if saved.is_connect() {
        return connect::serve(config_dir, saved, machine_id, host, stop, established).await;
    }
    let link = saved.join_link()?;
    let key = saved.key_pair()?;
    let address = link.address();
    let tcp = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(&address))
        .await
        .with_context(|| format!("the relay at {address} did not answer in time"))?
        .with_context(|| format!("could not reach the relay at {address}"))?;
    let _ = tcp.set_nodelay(true);
    let tls = tokio::time::timeout(
        CONNECT_TIMEOUT,
        pinned_connector(&link.fingerprint)?.connect(server_name(), tcp),
    )
    .await
    .context("the relay did not finish the TLS handshake in time")?
    .context("the relay did not answer with the certificate its link names")?;
    let (read, mut writer) = tokio::io::split(tls);
    let mut reader = BufReader::new(read);
    let register = Request::Register {
        version: PROTOCOL_VERSION,
        secret: link.secret.clone(),
        machine_id: machine_id.to_owned(),
        public_key: URL_SAFE_NO_PAD.encode(key.public_key().as_ref()),
    };
    send_frame(&mut writer, &register).await?;
    let (challenge, relay_id) = match next(&mut reader).await? {
        Reply::Challenge {
            challenge,
            relay_id,
        } => (challenge, relay_id),
        other => bail!("{}", refusal(other)),
    };
    let message = signed_message(Role::Member, &relay_id, &challenge, machine_id);
    let prove = Request::Prove {
        signature: URL_SAFE_NO_PAD.encode(key.sign(&message).as_ref()),
    };
    send_frame(&mut writer, &prove).await?;
    match next(&mut reader).await? {
        Reply::Registered { .. } => {}
        other => bail!("{}", refusal(other)),
    }
    let mut allowed = host.allowed_keys();
    send_frame(
        &mut writer,
        &Request::AllowedKeys {
            keys: allowed.clone(),
        },
    )
    .await?;
    host.set_route(Some(link.route_address()));
    *established = true;
    crate::dbg_log!("relay link: registered with {address}");

    let (frames, mut received) = mpsc::channel::<Reply>(16);
    let _reading = AbortOnDrop(tokio::spawn(async move {
        while let Ok(Some(frame)) = read_frame::<Reply, _>(&mut reader).await {
            if frames.send(frame).await.is_err() {
                break;
            }
        }
    }));
    let keys_changed = host.keys_changed();
    let mut refresh = tokio::time::interval(REFRESH);
    refresh.tick().await;
    let mut heard = tokio::time::Instant::now();
    loop {
        tokio::select! {
            _ = stop.cancelled() => break Ok(()),
            _ = wait_notify(keys_changed.as_deref()) => {
                let now = host.allowed_keys();
                if now != allowed {
                    allowed = now;
                    let keys = Request::AllowedKeys { keys: allowed.clone() };
                    if let Err(error) = send_frame(&mut writer, &keys).await {
                        break Err(error);
                    }
                }
            }
            frame = received.recv() => {
                heard = tokio::time::Instant::now();
                match frame {
                    None => break Err(anyhow::anyhow!("the relay closed the link")),
                    Some(Reply::Ping) => {
                        if let Err(error) = send_frame(&mut writer, &Request::Pong).await {
                            break Err(error);
                        }
                    }
                    Some(Reply::Open { pipe }) => {
                        tokio::spawn(open_pipe(address.clone(), pipe, Arc::clone(host)));
                    }
                    Some(Reply::Error { message, .. }) => break Err(anyhow::anyhow!("the relay ended the link: {message}")),
                    Some(_) => {}
                }
            }
            _ = refresh.tick() => {
                if heard.elapsed() > SILENCE {
                    break Err(anyhow::anyhow!("the relay went quiet"));
                }
                if RelayLink::load(config_dir).ok().flatten().as_ref() != Some(saved) {
                    break Ok(());
                }
                let now = host.allowed_keys();
                if now != allowed {
                    allowed = now;
                    let keys = Request::AllowedKeys { keys: allowed.clone() };
                    if let Err(error) = send_frame(&mut writer, &keys).await {
                        break Err(error);
                    }
                }
            }
        }
    }
}

/// Open the pipe named `pipe` and hand it over once the relay has it.
async fn open_pipe<H: Host>(address: String, pipe: String, host: Arc<H>) {
    let connected = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(&address)).await;
    let Ok(Ok(mut stream)) = connected else {
        crate::dbg_log!("relay link: could not open a pipe to {address}");
        return;
    };
    let _ = stream.set_nodelay(true);
    if send_frame(&mut stream, &Request::Pipe { pipe })
        .await
        .is_ok()
    {
        host.deliver(stream);
    }
}

async fn send_frame<T, W>(writer: &mut W, frame: &T) -> Result<()>
where
    T: Serialize,
    W: tokio::io::AsyncWrite + Unpin,
{
    tokio::time::timeout(WRITE_TIMEOUT, write_frame(writer, frame))
        .await
        .context("the relay did not accept a frame in time")?
}

async fn next<R>(reader: &mut R) -> Result<Reply>
where
    R: tokio::io::AsyncBufRead + Unpin,
{
    tokio::time::timeout(CONNECT_TIMEOUT, read_frame::<Reply, _>(reader))
        .await
        .context("the relay did not answer in time")??
        .context("the relay closed the connection")
}

fn refusal(reply: Reply) -> String {
    match reply {
        Reply::Error { message, .. } => format!("the relay refused this machine: {message}"),
        other => format!("the relay answered {other:?} out of turn"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_backoff_resets_after_an_established_link_and_caps_with_jitter() {
        let mut backoff = RetryBackoff::new();
        assert_eq!(backoff.next_delay(false, 0.5), Duration::from_secs(1));
        assert_eq!(backoff.next_delay(false, 0.5), Duration::from_secs(2));
        assert_eq!(backoff.next_delay(false, 0.5), Duration::from_secs(4));
        assert_eq!(backoff.next_delay(false, 0.5), Duration::from_secs(8));
        assert_eq!(backoff.next_delay(false, 0.5), Duration::from_secs(16));
        assert_eq!(backoff.next_delay(false, 0.5), Duration::from_secs(32));
        assert_eq!(backoff.next_delay(false, 0.5), LAST_RETRY);
        assert_eq!(backoff.next_delay(false, 1.0), LAST_RETRY);

        let after_drop = backoff.next_delay(true, 0.5);
        assert_eq!(after_drop, FIRST_RETRY);
        let low = backoff.next_delay(false, 0.0);
        let high = backoff.next_delay(false, 1.0);
        assert_eq!(low, Duration::from_millis(1600));
        assert_eq!(high, Duration::from_millis(4800));
    }
}

#[cfg(test)]
mod connect_tests {
    use super::*;

    struct NoDevices;

    impl Host for NoDevices {
        fn allowed_keys(&self) -> Vec<String> {
            Vec::new()
        }

        fn deliver(&self, _pipe: TcpStream) {}

        fn set_route(&self, _route: Option<String>) {}
    }

    #[tokio::test(start_paused = true)]
    async fn a_running_gateway_soon_dials_a_relay_it_is_given() {
        let dir = tempfile::tempdir().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let link = JoinLink::parse(&format!(
            "rustcode-relay://{}?fp={}&secret=s",
            listener.local_addr().unwrap(),
            "ab".repeat(32)
        ))
        .unwrap();
        tokio::spawn(run(
            dir.path().to_owned(),
            "mac".to_owned(),
            Arc::new(NoDevices),
            CancellationToken::new(),
        ));
        tokio::task::yield_now().await;
        RelayLink::join(dir.path(), &link).unwrap();
        let joined = tokio::time::Instant::now();
        listener.accept().await.unwrap();
        let paused_clock_may_skip_the_connect_wait = REFRESH + CONNECT_TIMEOUT;
        assert!(
            joined.elapsed() <= paused_clock_may_skip_the_connect_wait,
            "{:?}",
            joined.elapsed()
        );
    }

    #[test]
    fn connect_is_opt_in_and_does_not_replace_an_existing_relay() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        let link = RelayLink::enable_connect(path).unwrap();
        assert!(link.is_connect());
        assert_eq!(link.public_key().unwrap().len(), 43);
        assert_eq!(RelayLink::enable_connect(path).unwrap(), link);
        assert!(RelayLink::leave(path).unwrap());
        let own = JoinLink::parse(&format!(
            "rustcode-relay://example.org:17880?fp={}&secret=s",
            "ab".repeat(32)
        ))
        .unwrap();
        let saved = RelayLink::join(path, &own).unwrap();
        assert!(RelayLink::enable_connect(path).is_err());
        assert_eq!(RelayLink::load(path).unwrap(), Some(saved));
    }
}
