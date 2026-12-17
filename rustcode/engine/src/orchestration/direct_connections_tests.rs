use super::{Backend, Job, Peer, Worker, request, supervise};
use anyhow::{Result, anyhow};
use rustcode_client::machine::Refusal;
use rustcode_client::protocol::ErrorCode;
use rustcode_client::{Machine, Route};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::{Notify, Semaphore, mpsc, oneshot};
use tokio::time::Instant;

#[derive(Debug, PartialEq, Eq)]
enum Event {
    Attempt(usize, Option<String>),
    Inventory,
    Closed,
    Backoff(u32),
}

struct FakePeer {
    frames: mpsc::UnboundedReceiver<Result<Option<String>>>,
    replies: VecDeque<Result<Vec<Value>>>,
    events: mpsc::UnboundedSender<Event>,
    inventories: Arc<AtomicUsize>,
    gate: Option<Arc<Notify>>,
}

impl Peer for FakePeer {
    async fn inventory(&mut self) -> Result<Vec<Value>> {
        self.inventories.fetch_add(1, Ordering::SeqCst);
        self.events.send(Event::Inventory).unwrap();
        if let Some(gate) = self.gate.take() {
            gate.notified().await;
        }
        self.replies.pop_front().expect("an inventory reply")
    }

    async fn next(&mut self) -> Result<Option<String>> {
        let frame = self.frames.recv().await.unwrap_or(Ok(None));
        if !matches!(&frame, Ok(Some(_))) {
            self.events.send(Event::Closed).unwrap();
        }
        frame
    }

    async fn ping(&mut self) -> Result<()> {
        Ok(())
    }

    fn last_heard(&self) -> Instant {
        Instant::now()
    }
}

#[derive(Clone)]
struct FakeBackend {
    machine: Arc<Mutex<Option<Machine>>>,
    plans: Arc<Mutex<VecDeque<Result<FakePeer>>>>,
    attempts: Arc<AtomicUsize>,
    retry: Arc<Notify>,
    events: mpsc::UnboundedSender<Event>,
}

impl Backend for FakeBackend {
    type Channel = FakePeer;

    fn current(&self) -> std::result::Result<Machine, String> {
        self.machine
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| "pairing removed".to_owned())
    }

    async fn connect(
        &self,
        _machine: Machine,
        preferred: Option<String>,
    ) -> Result<(FakePeer, Route)> {
        let attempt = self.attempts.fetch_add(1, Ordering::SeqCst) + 1;
        self.events
            .send(Event::Attempt(attempt, preferred))
            .unwrap();
        let plan = self.plans.lock().unwrap().pop_front().expect("a dial plan");
        plan.map(|peer| (peer, Route::new("127.0.0.1:17879")))
    }

    async fn backoff(&self, attempt: u32) {
        self.events.send(Event::Backoff(attempt)).unwrap();
        self.retry.notified().await;
    }
}

fn machine() -> Machine {
    Machine::new(
        "0123456789abcdef0123456789abcdef",
        "Laptop",
        "macos",
        "0123456789abcdef",
        Route::new("127.0.0.1:17879"),
        chrono::Utc::now(),
    )
}

fn peer(
    events: &mpsc::UnboundedSender<Event>,
    replies: Vec<Result<Vec<Value>>>,
) -> (
    FakePeer,
    mpsc::UnboundedSender<Result<Option<String>>>,
    Arc<AtomicUsize>,
) {
    let (frames, receiver) = mpsc::unbounded_channel();
    let inventories = Arc::new(AtomicUsize::new(0));
    (
        FakePeer {
            frames: receiver,
            replies: replies.into(),
            events: events.clone(),
            inventories: inventories.clone(),
            gate: None,
        },
        frames,
        inventories,
    )
}

fn fake_backend(
    events: &mpsc::UnboundedSender<Event>,
    plans: Vec<Result<FakePeer>>,
) -> FakeBackend {
    FakeBackend {
        machine: Arc::new(Mutex::new(Some(machine()))),
        plans: Arc::new(Mutex::new(plans.into())),
        attempts: Arc::new(AtomicUsize::new(0)),
        retry: Arc::new(Notify::new()),
        events: events.clone(),
    }
}

fn start(backend: FakeBackend) -> (mpsc::Sender<Job>, tokio::task::JoinHandle<()>) {
    let (sender, receiver) = mpsc::channel(16);
    (sender, tokio::spawn(supervise(backend, receiver)))
}

async fn call(sender: &mpsc::Sender<Job>) -> std::result::Result<Vec<Value>, String> {
    let (reply, result) = oneshot::channel();
    let permit = Arc::new(Semaphore::new(1)).try_acquire_owned().unwrap();
    sender
        .send(Job {
            reply,
            _permit: permit,
        })
        .await
        .map_err(|_| "worker stopped".to_owned())?;
    result.await.map_err(|_| "worker stopped".to_owned())?
}

async fn wait_for(events: &mut mpsc::UnboundedReceiver<Event>, wanted: Event) {
    loop {
        if events.recv().await.expect("the worker is running") == wanted {
            return;
        }
    }
}

#[tokio::test]
async fn headless_inventories_share_a_connection_and_skip_cancelled_calls() {
    let (events, _received) = mpsc::unbounded_channel();
    let (peer, _frames, inventories) = peer(
        &events,
        vec![
            Ok(vec![json!({"sessionId":"one"})]),
            Ok(vec![json!({"sessionId":"two"})]),
        ],
    );
    let backend = fake_backend(&events, vec![Ok(peer)]);
    let (sender, task) = start(backend.clone());
    let (reply, cancelled) = oneshot::channel();
    drop(cancelled);
    let permit = Arc::new(Semaphore::new(1)).try_acquire_owned().unwrap();
    sender
        .send(Job {
            reply,
            _permit: permit,
        })
        .await
        .unwrap();
    assert_eq!(call(&sender).await.unwrap()[0]["sessionId"], "one");
    assert_eq!(call(&sender).await.unwrap()[0]["sessionId"], "two");
    assert_eq!(backend.attempts.load(Ordering::SeqCst), 1);
    assert_eq!(inventories.load(Ordering::SeqCst), 2);
    drop(sender);
    task.await.unwrap();
}

#[tokio::test]
async fn cancelled_inventory_disconnects_and_does_not_queue_another_call() {
    let (events, mut received) = mpsc::unbounded_channel();
    let (mut first_peer, _first_frames, inventories) =
        peer(&events, vec![Ok(vec![json!({"sessionId":"one"})])]);
    let (second_peer, _second_frames, _) =
        peer(&events, vec![Ok(vec![json!({"sessionId":"two"})])]);
    let gate = Arc::new(Notify::new());
    first_peer.gate = Some(gate);
    let backend = fake_backend(&events, vec![Ok(first_peer), Ok(second_peer)]);
    let (sender, task) = start(backend);
    let worker = Worker {
        sender,
        slot: Arc::new(Semaphore::new(1)),
    };
    let first_worker = worker.clone();
    let first = tokio::spawn(async move { request(&first_worker).await });
    wait_for(&mut received, Event::Inventory).await;
    assert!(
        request(&worker)
            .await
            .unwrap_err()
            .contains("already in progress")
    );
    first.abort();
    let _ = first.await;
    wait_for(&mut received, Event::Attempt(2, None)).await;
    assert_eq!(request(&worker).await.unwrap()[0]["sessionId"], "two");
    assert_eq!(inventories.load(Ordering::SeqCst), 1);
    drop(worker);
    task.await.unwrap();
}

#[tokio::test]
async fn an_offline_peer_reconnects_with_backoff_and_no_local_result() {
    let (events, mut received) = mpsc::unbounded_channel();
    let (first, frames, _) = peer(&events, vec![Ok(vec![json!({"sessionId":"remote"})])]);
    let (second, _frames, _) = peer(&events, vec![Ok(vec![json!({"sessionId":"after"})])]);
    let backend = fake_backend(
        &events,
        vec![Ok(first), Err(anyhow!("unreachable")), Ok(second)],
    );
    let (sender, task) = start(backend.clone());
    assert_eq!(call(&sender).await.unwrap()[0]["sessionId"], "remote");
    frames.send(Ok(None)).unwrap();
    wait_for(&mut received, Event::Backoff(0)).await;
    assert!(call(&sender).await.unwrap_err().contains("closed"));
    backend.retry.notify_one();
    wait_for(&mut received, Event::Backoff(1)).await;
    assert!(call(&sender).await.unwrap_err().contains("unreachable"));
    backend.retry.notify_one();
    wait_for(
        &mut received,
        Event::Attempt(3, Some("127.0.0.1:17879".to_owned())),
    )
    .await;
    assert_eq!(call(&sender).await.unwrap()[0]["sessionId"], "after");
    drop(sender);
    task.await.unwrap();
}

#[tokio::test]
async fn revocation_stops_retrying_until_the_saved_pairing_changes() {
    let (events, mut received) = mpsc::unbounded_channel();
    let (first, frames, _) = peer(&events, vec![Ok(vec![json!({"sessionId":"before"})])]);
    let (second, _frames, _) = peer(&events, vec![Ok(vec![json!({"sessionId":"after"})])]);
    let backend = fake_backend(&events, vec![Ok(first), Ok(second)]);
    let (sender, task) = start(backend.clone());
    assert!(call(&sender).await.is_ok());
    frames
        .send(Err(anyhow!(Refusal {
            step: "acp".to_owned(),
            code: ErrorCode::Revoked,
            message: "device revoked".to_owned(),
            retry_after_secs: None,
        })))
        .unwrap();
    wait_for(&mut received, Event::Closed).await;
    assert!(call(&sender).await.unwrap_err().contains("revoked"));
    assert_eq!(backend.attempts.load(Ordering::SeqCst), 1);
    backend.machine.lock().unwrap().as_mut().unwrap().routes = vec![Route::new("127.0.0.1:17880")];
    assert!(call(&sender).await.unwrap_err().contains("revoked"));
    assert_eq!(backend.attempts.load(Ordering::SeqCst), 1);
    backend.machine.lock().unwrap().as_mut().unwrap().device_id = "new-device".to_owned();
    let result = call(&sender).await;
    wait_for(&mut received, Event::Attempt(2, None)).await;
    let rows = match result {
        Ok(rows) => rows,
        Err(error) => {
            assert!(error.contains("reconnect"));
            call(&sender).await.unwrap()
        }
    };
    assert_eq!(rows[0]["sessionId"], "after");
    drop(sender);
    task.await.unwrap();
}

#[tokio::test]
async fn disabled_access_can_reconnect_without_a_new_pairing() {
    let (events, mut received) = mpsc::unbounded_channel();
    let (first, frames, _) = peer(&events, vec![Ok(vec![json!({"sessionId":"before"})])]);
    let (second, _frames, _) = peer(&events, vec![Ok(vec![json!({"sessionId":"after"})])]);
    let backend = fake_backend(&events, vec![Ok(first), Ok(second)]);
    let (sender, task) = start(backend.clone());
    assert!(call(&sender).await.is_ok());
    frames
        .send(Err(anyhow!(Refusal {
            step: "acp".to_owned(),
            code: ErrorCode::UnauthorizedAccess,
            message: "access disabled".to_owned(),
            retry_after_secs: None,
        })))
        .unwrap();
    wait_for(&mut received, Event::Backoff(0)).await;
    assert!(call(&sender).await.unwrap_err().contains("access disabled"));
    backend.retry.notify_one();
    wait_for(
        &mut received,
        Event::Attempt(2, Some("127.0.0.1:17879".to_owned())),
    )
    .await;
    assert_eq!(call(&sender).await.unwrap()[0]["sessionId"], "after");
    drop(sender);
    task.await.unwrap();
}

#[tokio::test]
async fn changed_routes_do_not_use_the_old_connection() {
    let (events, mut received) = mpsc::unbounded_channel();
    let (first, _first_frames, inventories) =
        peer(&events, vec![Ok(vec![json!({"sessionId":"before"})])]);
    let (second, _second_frames, _) = peer(&events, vec![Ok(vec![json!({"sessionId":"after"})])]);
    let backend = fake_backend(&events, vec![Ok(first), Ok(second)]);
    let (sender, task) = start(backend.clone());
    assert!(call(&sender).await.is_ok());
    backend.machine.lock().unwrap().as_mut().unwrap().routes = vec![Route::new("127.0.0.1:17880")];
    let result = call(&sender).await;
    assert_eq!(inventories.load(Ordering::SeqCst), 1);
    wait_for(&mut received, Event::Attempt(2, None)).await;
    let rows = match result {
        Ok(rows) => rows,
        Err(error) => {
            assert!(error.contains("routes changed"));
            call(&sender).await.unwrap()
        }
    };
    assert_eq!(rows[0]["sessionId"], "after");
    drop(sender);
    task.await.unwrap();
}

#[tokio::test]
async fn removed_pairing_and_target_denial_never_return_local_inventory() {
    let (events, _received) = mpsc::unbounded_channel();
    let (first, _frames, inventories) =
        peer(&events, vec![Ok(vec![json!({"sessionId":"remote"})])]);
    let backend = fake_backend(&events, vec![Ok(first)]);
    let (sender, task) = start(backend.clone());
    assert!(call(&sender).await.is_ok());
    *backend.machine.lock().unwrap() = None;
    let error = call(&sender).await.unwrap_err();
    assert!(error.contains("removed") || error.contains("stopped"));
    assert_eq!(inventories.load(Ordering::SeqCst), 1);
    drop(sender);
    task.await.unwrap();

    let (second, _frames, _) = peer(&events, vec![Err(anyhow!("target denied access"))]);
    let backend = fake_backend(&events, vec![Ok(second)]);
    let (sender, task) = start(backend);
    assert!(
        call(&sender)
            .await
            .unwrap_err()
            .contains("target denied access")
    );
    drop(sender);
    task.await.unwrap();
}

#[tokio::test]
async fn restoring_a_missing_local_credential_allows_an_empty_inventory_without_repairing() {
    let (events, mut received) = mpsc::unbounded_channel();
    let (peer, _frames, _) = peer(&events, vec![Ok(vec![])]);
    let missing =
        rustcode_client::PairingLost::new(&machine(), rustcode_client::PairingLostReason::NoToken);
    let backend = fake_backend(&events, vec![Err(missing.into()), Ok(peer)]);
    let (sender, task) = start(backend.clone());
    let error = call(&sender).await.unwrap_err();
    assert!(error.contains("initiating computer"));
    assert_eq!(received.recv().await, Some(Event::Attempt(1, None)));
    assert_eq!(received.recv().await, Some(Event::Backoff(0)));
    backend.retry.notify_one();
    wait_for(&mut received, Event::Attempt(2, None)).await;
    assert!(call(&sender).await.unwrap().is_empty());
    drop(sender);
    task.await.unwrap();
}
