//! Persistent, authenticated inventory connections to paired machines.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use anyhow::{Context, Result, anyhow};
use rustcode_client::reconnect::{self, Cause};
use rustcode_client::{AcpChannel, ClientKind, Connector, Machine, MachineRegistry, Route};
use serde_json::{Value, json};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot};
use tokio::time::Instant;

pub(super) async fn open_store(dir: &Path) -> Result<rustcode_client::tokens::TokenStore> {
    rustcode_client::tokens::open_bounded(dir, rustcode_client::tokens::STORE_TIMEOUT)
        .await.with_context(|| format!("The initiating RustCode service on {} could not open its machine credential store. Check the service account, profile and RUSTCODE_MACHINE_TOKEN_STORE in the service environment, then restart that service after any change", super::local::local_name()))
}

pub(super) fn missing_credential(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<rustcode_client::PairingLost>()
        .is_some_and(|lost| lost.reason == rustcode_client::PairingLostReason::NoToken)
}

const MAX_PEERS: usize = 64;
const INVENTORY_TIMEOUT: Duration = Duration::from_secs(120);
struct Job {
    reply: oneshot::Sender<std::result::Result<Vec<Value>, String>>,
    _permit: OwnedSemaphorePermit,
}

impl Job {
    fn finish(self, result: std::result::Result<Vec<Value>, String>) {
        let Self { reply, _permit } = self;
        drop(_permit);
        let _ = reply.send(result);
    }
}

trait Peer: Send {
    fn inventory(&mut self) -> impl Future<Output = Result<Vec<Value>>> + Send;
    fn next(&mut self) -> impl Future<Output = Result<Option<String>>> + Send;
    fn ping(&mut self) -> impl Future<Output = Result<()>> + Send;
    fn last_heard(&self) -> Instant;
}

impl Peer for AcpChannel {
    async fn inventory(&mut self) -> Result<Vec<Value>> {
        rustcode_client::inventory::sessions_initialized(self).await
    }

    async fn next(&mut self) -> Result<Option<String>> {
        self.next_text().await
    }

    async fn ping(&mut self) -> Result<()> {
        AcpChannel::ping(self).await
    }

    fn last_heard(&self) -> Instant {
        AcpChannel::last_heard(self)
    }
}

trait Backend: Send + Sync + 'static {
    type Channel: Peer + 'static;

    fn current(&self) -> std::result::Result<Machine, String>;
    fn connect(
        &self,
        machine: Machine,
        preferred: Option<String>,
    ) -> impl Future<Output = Result<(Self::Channel, Route)>> + Send;
    fn backoff(&self, attempt: u32) -> impl Future<Output = ()> + Send;
}

struct DirectBackend {
    dir: PathBuf,
    host_id: String,
}

impl Backend for DirectBackend {
    type Channel = AcpChannel;

    fn current(&self) -> std::result::Result<Machine, String> {
        super::direct_threads::guard_direct(&self.dir, &self.host_id)?;
        let registry = MachineRegistry::load(&self.dir)
            .map_err(|error| format!("Could not read saved machines: {error:#}"))?;
        let machine = registry
            .get(&self.host_id)
            .ok_or_else(|| "The saved pairing was removed".to_owned())?;
        if machine.paused {
            return Err(format!("{} is paused", machine.display()));
        }
        Ok(machine.clone())
    }

    async fn connect(
        &self,
        mut machine: Machine,
        preferred: Option<String>,
    ) -> Result<(AcpChannel, Route)> {
        machine.routes = reconnect::prefer_last_working(&machine.routes, preferred.as_deref());
        let tokens = open_store(&self.dir).await?;
        let connector = Connector::new(&self.dir, ClientKind::Desktop)?;
        let connected = connector.connect_raced(&machine, &tokens).await?;
        let mut channel = connected.session.acp().await?;
        channel
            .request(1, "initialize", json!({"protocolVersion":1}))
            .await
            .context("the machine refused the ACP handshake")?;
        Ok((channel, connected.route))
    }

    async fn backoff(&self, attempt: u32) {
        let delay = reconnect::backoff_delay(attempt, rand::random());
        tokio::time::sleep(delay).await;
    }
}

#[derive(Clone)]
struct Worker {
    sender: mpsc::Sender<Job>,
    slot: Arc<Semaphore>,
}

type Pool = Mutex<HashMap<(PathBuf, String), Worker>>;
static POOL: OnceLock<Pool> = OnceLock::new();

pub(super) async fn projects(
    dir: &Path,
    machine: &Machine,
) -> std::result::Result<Vec<Value>, String> {
    let worker = {
        let mut pool = POOL
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
            .map_err(|_| "The paired connection pool is unavailable".to_owned())?;
        pool.retain(|_, worker| !worker.sender.is_closed());
        let key = (dir.to_path_buf(), machine.host_id.clone());
        if let Some(worker) = pool.get(&key) {
            worker.clone()
        } else {
            if pool.len() >= MAX_PEERS {
                return Err("Too many paired inventory connections are open".to_owned());
            }
            let (sender, receiver) = mpsc::channel(1);
            let backend = DirectBackend {
                dir: dir.to_path_buf(),
                host_id: machine.host_id.clone(),
            };
            tokio::spawn(supervise(backend, receiver));
            let worker = Worker {
                sender,
                slot: Arc::new(Semaphore::new(1)),
            };
            pool.insert(key, worker.clone());
            worker
        }
    };
    request(&worker).await
}

async fn request(worker: &Worker) -> std::result::Result<Vec<Value>, String> {
    let permit = worker
        .slot
        .clone()
        .try_acquire_owned()
        .map_err(|_| "A paired inventory request is already in progress; retry".to_owned())?;
    let (reply, result) = oneshot::channel();
    worker
        .sender
        .try_send(Job {
            reply,
            _permit: permit,
        })
        .map_err(|_| "The paired inventory connection stopped".to_owned())?;
    result
        .await
        .map_err(|_| "The paired inventory connection stopped".to_owned())?
}

fn same_pairing(a: &Machine, b: &Machine) -> bool {
    a.host_id == b.host_id && a.device_id == b.device_id && a.tls_fingerprint == b.tls_fingerprint
}

fn same_connection(a: &Machine, b: &Machine) -> bool {
    same_pairing(a, b) && a.signs == b.signs && a.describes == b.describes && a.routes == b.routes
}

enum End {
    Shutdown,
    Changed,
    Failed(anyhow::Error),
}

async fn connected<B: Backend>(
    backend: &B,
    machine: &Machine,
    route: &Route,
    mut peer: B::Channel,
    inbox: &mut mpsc::Receiver<Job>,
) -> End {
    let interval = reconnect::IDLE_PROBE_AFTER;
    let mut check = tokio::time::interval_at(Instant::now() + interval, interval);
    loop {
        tokio::select! {
            job = inbox.recv() => {
                let Some(mut job) = job else { return End::Shutdown };
                if job.reply.is_closed() {
                    continue;
                }
                match backend.current() {
                    Err(error) => {
                        job.finish(Err(error));
                        return End::Shutdown;
                    }
                    Ok(current) if !same_connection(machine, &current) => {
                        job.finish(Err("The saved pairing or its routes changed; reconnecting, then retry".to_owned()));
                        return End::Changed;
                    }
                    Ok(_) => {}
                }
                let inventory = tokio::select! {
                    biased;
                    _ = job.reply.closed() => return End::Changed,
                    result = tokio::time::timeout(INVENTORY_TIMEOUT, peer.inventory()) => {
                        match result {
                            Ok(result) => result,
                            Err(_) => Err(anyhow!("The paired inventory timed out")),
                        }
                    }
                };
                match inventory {
                    Ok(rows) => job.finish(Ok(rows)),
                    Err(error) => {
                        job.finish(Err(format!("{error:#}")));
                        return End::Failed(error);
                    }
                }
            }
            frame = peer.next() => match frame {
                Ok(Some(_)) => {}
                Ok(None) => return End::Failed(anyhow!("The paired connection closed")),
                Err(error) => return End::Failed(error),
            },
            _ = check.tick() => {
                match backend.current() {
                    Err(_) => return End::Shutdown,
                    Ok(current) if !same_connection(machine, &current) => return End::Changed,
                    Ok(_) => {}
                }
                if peer.last_heard().elapsed() >= reconnect::SILENCE_LIMIT {
                    return End::Failed(anyhow!("The paired machine stopped responding"));
                }
                if peer.last_heard().elapsed() >= interval {
                    match tokio::time::timeout(reconnect::answer_deadline(route), peer.ping()).await {
                        Ok(Ok(())) => {}
                        Ok(Err(error)) => return End::Failed(error),
                        Err(_) => return End::Failed(anyhow!("The paired machine could not be pinged")),
                    }
                }
            }
        }
    }
}

fn fail_waiting(inbox: &mut mpsc::Receiver<Job>, message: &str) {
    while let Ok(job) = inbox.try_recv() {
        job.finish(Err(message.to_owned()));
    }
}

async fn retry_after<B: Backend>(
    backend: &B,
    inbox: &mut mpsc::Receiver<Job>,
    attempt: u32,
    message: &str,
) -> bool {
    let wait = backend.backoff(attempt);
    tokio::pin!(wait);
    loop {
        tokio::select! {
            () = &mut wait => return true,
            job = inbox.recv() => match job {
                Some(job) => job.finish(Err(message.to_owned())),
                None => return false,
            }
        }
    }
}

async fn await_repair<B: Backend>(
    backend: &B,
    inbox: &mut mpsc::Receiver<Job>,
    old: &Machine,
    message: &str,
) -> bool {
    let interval = reconnect::IDLE_PROBE_AFTER;
    let mut check = tokio::time::interval_at(Instant::now() + interval, interval);
    loop {
        tokio::select! {
            job = inbox.recv() => {
                let Some(job) = job else { return false };
                if job.reply.is_closed() {
                    continue;
                }
                match backend.current() {
                    Err(error) => {
                        job.finish(Err(error));
                        return false;
                    }
                    Ok(current) if !same_pairing(old, &current) => {
                        job.finish(Err("The pairing changed; reconnecting, then retry".to_owned()));
                        return true;
                    }
                    Ok(_) => job.finish(Err(message.to_owned())),
                }
            }
            _ = check.tick() => match backend.current() {
                Err(_) => return false,
                Ok(current) if !same_pairing(old, &current) => return true,
                Ok(_) => {}
            }
        }
    }
}

async fn supervise<B: Backend>(backend: B, mut inbox: mpsc::Receiver<Job>) {
    let mut attempt = 0u32;
    let mut preferred = None;
    loop {
        let machine = match backend.current() {
            Ok(machine) => machine,
            Err(error) => {
                fail_waiting(&mut inbox, &error);
                return;
            }
        };
        let end = match backend.connect(machine.clone(), preferred.clone()).await {
            Ok((peer, route)) => {
                attempt = 0;
                preferred = Some(route.address.clone());
                connected(&backend, &machine, &route, peer, &mut inbox).await
            }
            Err(error) => End::Failed(error),
        };
        match end {
            End::Shutdown => return,
            End::Changed => {
                preferred = None;
                attempt = 0;
            }
            End::Failed(error) => {
                let message = format!("{error:#}");
                fail_waiting(&mut inbox, &message);
                if !missing_credential(&error) && Cause::of(&error) == Cause::RejectedToken {
                    if !await_repair(&backend, &mut inbox, &machine, &message).await {
                        return;
                    }
                    preferred = None;
                    attempt = 0;
                } else {
                    if !retry_after(&backend, &mut inbox, attempt, &message).await {
                        return;
                    }
                    attempt = attempt.saturating_add(1);
                }
            }
        }
    }
}

#[cfg(test)]
#[path = "direct_connections_tests.rs"]
mod tests;
