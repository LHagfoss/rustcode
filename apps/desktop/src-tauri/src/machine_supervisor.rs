use super::*;

// ---------------------------------------------------------------- backoff

/// Cheap jitter without a dependency: the sub-second clock, spread over one.
fn jitter() -> f64 {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|since| since.subsec_nanos())
        .unwrap_or(0);
    f64::from(nanos % 1_000_000) / 1_000_000.0
}

/// This computer's own interface addresses, which is what a network change
/// shows up in: a VPN's address appears or goes away, another Wi-Fi hands out
/// a lease (#3436).
///
/// Loopback and link-local addresses are left out: neither is a network
/// another machine can be reached over.
fn local_addresses() -> Vec<IpAddr> {
    let Ok(interfaces) = if_addrs::get_if_addrs() else {
        return Vec::new();
    };
    interfaces
        .into_iter()
        .filter(|interface| interface.is_oper_up() && !interface.is_loopback())
        .map(|interface| interface.ip())
        .filter(|address| {
            !address.is_loopback()
                && !address.is_unspecified()
                && !match address {
                    IpAddr::V4(ip) => ip.is_link_local(),
                    IpAddr::V6(ip) => ip.is_unicast_link_local(),
                }
        })
        .collect()
}

// ---------------------------------------------------------------- supervisor

/// How one attempt ended.
enum End {
    /// The machine closed the channel, or this side did.
    Closed,
    /// The machine could not be reached, or the ACP channel could not open.
    /// The route is the one that answered, when one did: the handshake went
    /// through, or the machine refused it.
    Failed(Error, Option<Route>),
    /// The machine is no longer saved; nobody is waiting for it.
    Removed,
}

/// Keep one machine connected: connect, relay, and try again with backoff.
///
/// A machine that refused this computer's pairing is not retried: nothing
/// changes until it is paired again, so the page says that instead of
/// spending attempts.
pub(super) async fn supervise(
    machines: Arc<Machines>,
    id: String,
    machine: Machine,
    channel: Arc<Link>,
    mut inbox: tokio::sync::mpsc::Receiver<String>,
    wake: Arc<Notify>,
) {
    let config_dir = match config_dir() {
        Ok(dir) => dir,
        Err(error) => {
            set_state(
                &machines,
                &id,
                MachineState::NeedsPairing,
                Some(error.clone()),
                None,
            );
            emit_closed(&channel, &error);
            return;
        }
    };
    let mut attempt: u32 = 0;
    // What to run when a tunnel RustCode does not own is why the machine is
    // away ([`stalled_forward`]). It stays on the row while the next attempt
    // runs, so it does not flicker away every few seconds.
    let mut stalled: Option<Stalled> = None;
    let mut took_over_forward_once = false;
    let mut repeats = Repeats::default();
    loop {
        set_state(
            &machines,
            &id,
            MachineState::Connecting,
            stalled.as_ref().map(|stalled| stalled.advice.clone()),
            None,
        );
        let started = (Instant::now(), SystemTime::now());
        // Why this attempt did not stay up, in the words the row shows. The
        // countdown is the chip (`retryInSecs`), never the detail, so a reason
        // is not replaced by "Retrying in N s" (#3341).
        let (cause, answered, reason) =
            match relay_once(&machines, &config_dir, &id, &channel, &mut inbox).await {
                End::Removed => return,
                End::Closed => {
                    stalled = None;
                    (
                        Cause::Dropped,
                        None,
                        "The machine closed the connection.".to_owned(),
                    )
                }
                End::Failed(error, answered) => {
                    let message = format!("{error:#}");
                    if needs_pairing(&error) {
                        set_failure(&machines, &id, Cause::RejectedToken, answered);
                        set_state(
                            &machines,
                            &id,
                            MachineState::NeedsPairing,
                            Some(message),
                            None,
                        );
                        emit_closed(&channel, "The machine's pairing is no longer valid.");
                        return;
                    }
                    let cause = attempt_cause(&error, answered.is_some());
                    stalled = if cause == Cause::Unreachable {
                        stalled_forward(&config_dir, &id).await
                    } else {
                        None
                    };
                    if let Some(found) = stalled.as_ref().filter(|stalled| stalled.offer) {
                        if let (Some(owner), false) = (found.owner.clone(), took_over_forward_once)
                        {
                            took_over_forward_once = true;
                            let route = Route::ssh(owner);
                            match take_over_forward(&config_dir, &id, &found.address, route).await {
                                Ok(()) => {
                                    emit_log(
                                        &channel,
                                        format!(
                                            "desktop: RustCode now manages the tunnel to {} \
                                             instead of the forwarded port {}",
                                            machine.name, found.address
                                        ),
                                    );
                                    stalled = None;
                                    set_stalled(&machines, &id, None);
                                    attempt = 0;
                                    continue;
                                }
                                Err(why) => emit_log(
                                    &channel,
                                    format!(
                                        "desktop: could not take over the tunnel to {}: {why}",
                                        machine.name
                                    ),
                                ),
                            }
                        }
                    }
                    emit_log(
                        &channel,
                        format!(
                            "desktop: {} is not connected ({}): {message}",
                            machine.name,
                            cause.as_str()
                        ),
                    );
                    (cause, answered, message)
                }
            };
        let lasted = lasted(started);
        if let Some(line) = repeats.line(cause, &reason) {
            crate::update_log::record_connection(
                "machine.disconnected",
                &format!(
                    "{} after {} s ({}): {line}",
                    machine.name,
                    lasted.as_secs(),
                    cause.as_str()
                ),
            );
        }
        // A connection that worked for a while deserves a fresh schedule.
        if lasted >= STABLE_AFTER {
            attempt = 0;
        }
        let delay = backoff_delay_for(attempt, jitter(), machines.foreground());
        attempt = attempt.saturating_add(1);
        let secs = delay.as_secs().max(1);
        set_failure(&machines, &id, cause, answered);
        // A machine that answered and would not serve is not "offline": the
        // row and `list_machines` say what it said.
        let state = if cause.reachable() {
            MachineState::Unavailable
        } else {
            MachineState::Offline
        };
        set_stalled(&machines, &id, stalled.clone());
        let detail = stalled
            .as_ref()
            .map_or(reason, |stalled| stalled.advice.clone());
        set_state(&machines, &id, state, Some(detail), Some(secs));
        emit_closed(&channel, &format!("Waiting {secs} s before trying again."));
        wait_out(&machines, &id, &channel, &wake, delay).await;
    }
}

/// Why one attempt failed. A failure after the handshake went through that
/// names no refusal is a connection that came up and then ended, not a
/// machine that did not answer.
pub(super) fn attempt_cause(error: &Error, answered: bool) -> Cause {
    match Cause::of(error) {
        Cause::Unreachable if answered => Cause::Dropped,
        cause => cause,
    }
}

/// Record why the last attempt failed and which route answered in it.
fn set_failure(machines: &Arc<Machines>, id: &str, cause: Cause, answered: Option<Route>) {
    let mut live = machines.live.lock().unwrap();
    if let Some(entry) = live.get_mut(id) {
        entry.cause = Some(cause);
        // A route that answered once stays the one shown until another does:
        // a later timeout on every route says nothing about where it was.
        if answered.is_some() {
            entry.answered = answered;
        }
    }
}

/// The one scan of this computer's interfaces every machine's supervisor
/// reads. Each of them used to list the interfaces itself every
/// [`NETWORK_POLL`]; with five machines that is five scans per poll for one
/// answer.
static NETWORK: Mutex<Option<Arc<tokio::sync::watch::Sender<Vec<IpAddr>>>>> = Mutex::new(None);

/// Subscribe to this computer's addresses. The first subscriber starts the
/// scan and the last one to go ends it, so an app with no machine scans
/// nothing. A new value is sent only when the network changed
/// ([`rustcode_client::network_changed`]).
fn network() -> tokio::sync::watch::Receiver<Vec<IpAddr>> {
    let mut shared = NETWORK.lock().unwrap();
    if let Some(sender) = shared.as_ref() {
        return sender.subscribe();
    }
    let (sender, receiver) = tokio::sync::watch::channel(local_addresses());
    let sender = Arc::new(sender);
    *shared = Some(sender.clone());
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(NETWORK_POLL).await;
            {
                // Decided under the lock a subscriber takes, so none joins a
                // scan that is about to end.
                let mut shared = NETWORK.lock().unwrap();
                if sender.receiver_count() == 0 {
                    *shared = None;
                    return;
                }
            }
            let current = local_addresses();
            sender.send_if_modified(|known| {
                let changed = rustcode_client::network_changed(known, &current);
                // An empty list says nothing about the network: keep the last
                // one that did, unless there was none.
                if changed || known.is_empty() {
                    *known = current;
                }
                changed
            });
        }
    });
    receiver
}

/// Whether the network changed since this subscriber last asked.
fn network_moved(network: &mut tokio::sync::watch::Receiver<Vec<IpAddr>>) -> bool {
    let changed = network.has_changed().unwrap_or(false);
    if changed {
        network.borrow_and_update();
    }
    changed
}

/// Wait out the backoff, ending the wait as soon as this computer's own
/// network changes: a machine that went away because the VPN dropped is
/// reachable again the moment it is back, without waiting out the minute
/// (#3436). The wait is spent in [`NETWORK_POLL`] slices so a change is
/// noticed in seconds. It also ends when this computer wakes from sleep, and
/// when `wake` fires: the app came to the front, a probe found a route that
/// answers, or an agent asked for the machine.
async fn wait_out(
    machines: &Arc<Machines>,
    id: &str,
    channel: &Link,
    wake: &Notify,
    delay: Duration,
) {
    let mut network = network();
    let mut left = delay;
    while !left.is_zero() {
        let slice = left.min(NETWORK_POLL);
        let (started, wall) = (Instant::now(), SystemTime::now());
        tokio::select! {
            () = tokio::time::sleep(slice) => {}
            () = wake.notified() => {
                emit_log(channel, "desktop: trying the machine again now, as asked.".to_owned());
                set_state(machines, id, MachineState::Connecting, None, None);
                return;
            }
        }
        left = left.saturating_sub(slice);
        let walled = SystemTime::now().duration_since(wall).unwrap_or_default();
        if rustcode_client::slept(started.elapsed(), walled) {
            emit_log(
                channel,
                "desktop: this computer woke from sleep; trying the machine again now.".to_owned(),
            );
            set_state(machines, id, MachineState::Connecting, None, None);
            return;
        }
        if network_moved(&mut network) {
            emit_log(
                channel,
                "desktop: this computer's network changed; trying the machine again now."
                    .to_owned(),
            );
            set_state(machines, id, MachineState::Connecting, None, None);
            return;
        }
    }
}

/// One attempt: authenticate, open ACP, then relay frames until the
/// connection ends.
async fn relay_once(
    machines: &Arc<Machines>,
    config_dir: &Path,
    id: &str,
    channel: &Link,
    inbox: &mut tokio::sync::mpsc::Receiver<String>,
) -> End {
    // Read again every attempt: a machine removed while we waited is gone, and
    // a route learned elsewhere is picked up on the next try.
    let machine = match MachineRegistry::load(config_dir) {
        Ok(registry) => match registry.get(id) {
            Some(machine) => machine.clone(),
            None => return End::Removed,
        },
        Err(error) => return End::Failed(error, None),
    };
    let tokens = match machines.tokens(config_dir).await {
        Ok(tokens) => tokens,
        Err(error) => return End::Failed(anyhow::anyhow!(error), None),
    };
    let connector = match Machines::connector(config_dir) {
        Ok(connector) => connector,
        Err(error) => return End::Failed(anyhow::anyhow!(error), None),
    };
    // The route the machine answered on last time is tried first after a
    // drop; the classes still decide most of the race, so a laptop that comes
    // home dials the LAN before the overlay (#3436).
    let mut machine = machine.clone();
    machine.routes =
        rustcode_client::prefer_last_working(&machine.routes, machine.last_route.as_deref());
    let connected = match connector.connect_raced(&machine, &tokens).await {
        Ok(connected) => connected,
        Err(error) => {
            // A route that refused the handshake answered: show that one.
            let answered = error
                .downcast_ref::<Unreachable>()
                .and_then(|lost| lost.answered.as_deref())
                .and_then(|address| machine.routes.iter().find(|route| route.address == address))
                .cloned();
            return End::Failed(error, answered);
        }
    };
    let route = connected.route.clone();
    let hint = connected.hint(&machine.routes, &rustcode_client::local_addresses());
    let failed = connected.failed.clone();
    let learned = connected.learned.clone();
    let session = connected.session;
    let version = session.welcome().version.clone();
    let platform = session.welcome().platform.clone();
    // One read and one write for everything this connection told us; a
    // machine paired while its gateway reported no platform learns it here
    // (#3418).
    if let Ok(mut registry) = MachineRegistry::load(config_dir) {
        let _ = registry.record_connection(
            &machine.host_id,
            &route.address,
            chrono::Utc::now(),
            &learned,
            version.as_deref(),
            platform.as_deref(),
        );
    }
    let mut acp = match session.acp().await {
        Ok(acp) => acp,
        // The handshake went through on this route, so the machine is there:
        // a gateway whose server is gone refuses ACP here.
        Err(error) => return End::Failed(error, Some(route)),
    };
    set_connected(machines, id, &route);
    crate::update_log::record_connection(
        "machine.connected",
        &format!(
            "{} via {} {}",
            machine.name,
            route.kind.as_str(),
            route.address
        ),
    );
    set_hint(machines, id, hint);
    // A LAN win stops the race before the overlay attempts start. Ask about
    // them in the background, so the row can say why the overlay is not used
    // without holding the connection up.
    schedule_overlay_probe(
        machines,
        config_dir,
        id,
        machine.clone(),
        route.clone(),
        failed,
    );
    // The page writes to this connection only once it has seen `Open`, so a
    // line still queued here was written to the one before. Sent now it would
    // go out ahead of `initialize`, and its answer could settle another
    // request: every connection numbers its requests from 1.
    while inbox.try_recv().is_ok() {}
    let _ = channel.send(EngineEvent::Open {
        engine: format!("{} ({})", machine.name, route.address),
    });
    // Liveness: a link the network dropped without a close is noticed by its
    // silence, and checked at once after a wake from sleep or a network
    // change by a ping the machine has to answer.
    let mut network = network();
    let mut check = tokio::time::interval(NETWORK_POLL);
    check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut clocks = (Instant::now(), SystemTime::now());
    // A ping in flight: when it went out, and when it must have been answered.
    let mut pinged: Option<(tokio::time::Instant, tokio::time::Instant)> = None;
    loop {
        // One step per pass: read the machine's next frame, send a line the
        // webview wrote, or check the link. The read is cancelled when another
        // branch goes first, so the frame branch is polled first and a frame
        // that is already there is never dropped.
        enum Step {
            Frame(Result<Option<String>, Error>),
            Line(Option<String>),
            Check,
        }
        let step = match inbox.try_recv() {
            Ok(line) => Step::Line(Some(line)),
            Err(tokio::sync::mpsc::error::TryRecvError::Disconnected) => Step::Line(None),
            Err(tokio::sync::mpsc::error::TryRecvError::Empty) => {
                let read = acp.next_text();
                tokio::pin!(read);
                tokio::select! {
                    biased;
                    frame = &mut read => Step::Frame(frame),
                    line = inbox.recv() => Step::Line(line),
                    _ = check.tick() => Step::Check,
                }
            }
        };
        match step {
            Step::Check => {
                let now = tokio::time::Instant::now();
                let heard = acp.last_heard();
                let idle = now.duration_since(heard);
                if idle >= rustcode_client::SILENCE_LIMIT {
                    return End::Failed(
                        anyhow::anyhow!(
                            "the machine sent nothing for {} s; the connection is gone",
                            rustcode_client::SILENCE_LIMIT.as_secs()
                        ),
                        Some(route.clone()),
                    );
                }
                if let Some((sent, due)) = pinged {
                    if heard >= sent {
                        pinged = None;
                    } else if now >= due {
                        return End::Failed(
                            anyhow::anyhow!(
                                "the machine did not answer a ping within {} s; the connection is gone",
                                rustcode_client::answer_deadline(&route).as_secs()
                            ),
                            Some(route.clone()),
                        );
                    }
                }
                let (started, wall) = clocks;
                clocks = (Instant::now(), SystemTime::now());
                let walled = clocks.1.duration_since(wall).unwrap_or_default();
                if rustcode_client::slept_past_gateway_idle(started.elapsed(), walled) {
                    return End::Failed(
                        anyhow::anyhow!(
                            "this computer slept for {} s, longer than the machine keeps a quiet connection",
                            walled.as_secs()
                        ),
                        Some(route.clone()),
                    );
                }
                let woke = rustcode_client::slept(started.elapsed(), walled);
                let moved = network_moved(&mut network);
                if (woke || moved || idle >= rustcode_client::IDLE_PROBE_AFTER) && pinged.is_none()
                {
                    if let Err(error) = within_send_timeout(acp.ping()).await {
                        return End::Failed(error, Some(route.clone()));
                    }
                    let sent = tokio::time::Instant::now();
                    pinged = Some((sent, sent + rustcode_client::answer_deadline(&route)));
                    // Check again as soon as the answer is due, not at the
                    // next poll.
                    check.reset_after(rustcode_client::answer_deadline(&route));
                }
            }
            Step::Frame(Ok(Some(frame))) => {
                // Take what the socket already holds with it (a transcript
                // replay, a burst of chunks): one message to the page, and one
                // task there, instead of one per frame.
                let mut batch = Batch::new(frame);
                let mut ended = None;
                while batch.has_room() && inbox.is_empty() {
                    match tokio::time::timeout(Duration::ZERO, acp.next_text()).await {
                        Ok(Ok(Some(frame))) => batch.push(frame),
                        Ok(Ok(None)) => {
                            ended = Some(End::Closed);
                            break;
                        }
                        Ok(Err(error)) => {
                            ended = Some(End::Failed(error, Some(route.clone())));
                            break;
                        }
                        // Nothing more is ready.
                        Err(_) => break,
                    }
                }
                if channel.send(batch.into_event()).is_err() {
                    return End::Closed;
                }
                if let Some(end) = ended {
                    return end;
                }
            }
            Step::Frame(Ok(None)) => return End::Closed,
            Step::Frame(Err(error)) => return End::Failed(error, Some(route.clone())),
            Step::Line(Some(line)) => {
                // A line the webview wrote; only JSON reaches a machine, and
                // it goes as written.
                if serde_json::from_str::<serde::de::IgnoredAny>(&line).is_err() {
                    continue;
                }
                if let Err(error) = within_send_timeout(acp.send_text(line)).await {
                    return End::Failed(error, Some(route.clone()));
                }
            }
            Step::Line(None) => return End::Closed,
        }
    }
}

/// One write to the machine, given up after [`SEND_TIMEOUT`]: the relay's
/// loop reads frames and checks the link between writes, so a write that
/// never returns would stop both.
pub(super) async fn within_send_timeout(
    write: impl std::future::Future<Output = Result<(), Error>>,
) -> Result<(), Error> {
    match tokio::time::timeout(SEND_TIMEOUT, write).await {
        Ok(sent) => sent,
        Err(_) => Err(anyhow::anyhow!(
            "the machine took no data for {} s; the connection is gone",
            SEND_TIMEOUT.as_secs()
        )),
    }
}
