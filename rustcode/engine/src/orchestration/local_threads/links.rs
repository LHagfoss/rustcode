//! Slot reservations, link book persistence, turn delivery, and notices.

use std::sync::LazyLock;
use std::time::Duration;

use agent_client_protocol::schema::v1::{LoadSessionRequest, StopReason};
use serde_json::{Value, json};

use super::super::local::project_of;
use super::engine::{Engine, LOAD_TIMEOUT};
use super::policy::{Access, access_of, failed};

/// The most active links one thread has, and the machine as a whole, when the
/// app has not written its own numbers: the app's defaults.
const DEFAULT_PER_THREAD: u64 = 8;
const DEFAULT_TOTAL: u64 = 16;
/// The events one link keeps, as the app bounds them.
pub(super) const MAX_LINK_EVENTS: usize = 12;

/// The calls that open a link run one at a time, as the app's `withLinkGate`
/// does: each checks the slots and only then records its link, so two calls
/// arriving together would both see the same free slot.
pub(super) fn link_gate() -> &'static tokio::sync::Mutex<()> {
    static GATE: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(|| tokio::sync::Mutex::new(()));
    &GATE
}

/// Slots a call has checked and not yet turned into links, by caller. Counted
/// with the book's active links, so calls that start threads side by side
/// cannot overshoot a limit while the threads are still starting.
fn reservations() -> &'static std::sync::Mutex<std::collections::HashMap<String, u64>> {
    static RESERVED: LazyLock<std::sync::Mutex<std::collections::HashMap<String, u64>>> =
        LazyLock::new(Default::default);
    &RESERVED
}

pub(super) fn reserved(caller: &str) -> (u64, u64) {
    let held = reservations()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    (
        held.get(caller).copied().unwrap_or(0),
        held.values().sum::<u64>(),
    )
}

/// `count` slots held for `caller` until each becomes a link or the call ends.
#[derive(Debug)]
pub(super) struct Reservation {
    caller: String,
    left: std::sync::Mutex<u64>,
}

impl Reservation {
    pub(super) fn release_one(&self) {
        let mut left = self.left.lock().unwrap_or_else(|error| error.into_inner());
        if *left > 0 {
            *left -= 1;
            self.give_back(1);
        }
    }

    fn give_back(&self, count: u64) {
        let mut held = reservations()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if let Some(mine) = held.get_mut(&self.caller) {
            *mine = mine.saturating_sub(count);
            if *mine == 0 {
                held.remove(&self.caller);
            }
        }
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        let left = std::mem::take(
            self.left
                .get_mut()
                .unwrap_or_else(|error| error.into_inner()),
        );
        if left > 0 {
            self.give_back(left);
        }
    }
}

/// Check that `count` more delegates fit and hold their slots. Only this check
/// runs under the gate; starting the threads does not.
pub(super) async fn reserve(caller: &str, count: u64) -> Result<Reservation, Value> {
    let _gate = link_gate().lock().await;
    if let Some(refusal) = slot_refusal(caller, count) {
        return Err(refusal);
    }
    reservations()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .entry(caller.to_owned())
        .and_modify(|held| *held += count)
        .or_insert(count);
    Ok(Reservation {
        caller: caller.to_owned(),
        left: std::sync::Mutex::new(count),
    })
}

/// Run `text` as the thread's next turn, in the background, and settle `link`
/// with what it answered.
pub(super) fn deliver(engine: Engine, session_id: String, text: String, link: Option<String>) {
    tokio::spawn(async move {
        let outcome = engine.prompt(&session_id, &text).await;
        let Some(link) = link else {
            return;
        };
        settle(&link, &session_id, outcome);
        super::super::local_wake::link_settled(&link);
    });
}

/// Deliver a background merge outcome after the originating turn releases the thread.
pub(in super::super) async fn merge_notice(caller: &str, number: u64, result: Value) {
    // Keep the outcome even if the thread cannot be resumed (a removed
    // harness or an engine shutdown must not erase what GitHub reported).
    let receipt = crate::sessions::get_active_session_dir(caller)
        .map(|dir| dir.join(format!("merge-{number}.json")));
    if let Some(path) = &receipt
        && let Err(why) = crate::atomic_file::write_atomic(path, result.to_string().as_bytes())
    {
        crate::dbg_log!("merge outcome for {caller} could not be saved: {why}");
    }
    let summary = result
        .get("detail")
        .and_then(Value::as_str)
        .or_else(|| result.pointer("/error/message").and_then(Value::as_str))
        .unwrap_or("Merge finished");
    let text = format!("Pull request #{number}: {summary}\n\n{result}\n\n<!-- rustcode:pull -->");
    if let Err(why) = deliver_notice(caller, &text).await {
        crate::dbg_log!("merge outcome for {caller} could not be delivered: {why}; {result}");
    }
}

/// Run `text` as `thread`'s next turn once its current turn ends: the engine
/// waits, not the model, and never interrupts the turn that is running.
pub(in super::super) async fn deliver_notice(thread: &str, text: &str) -> Result<(), String> {
    while crate::threads::status::is_active(thread) {
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    let engine = Engine::open(access_of(thread))
        .await
        .map_err(|why| why.to_string())?;
    let meta = crate::sessions::session_meta_by_id(thread).ok_or("thread no longer exists")?;
    let cwd = meta
        .workspace_cwd
        .clone()
        .unwrap_or_else(|| project_of(thread, &meta).into());
    engine
        .request(
            LoadSessionRequest::new(thread.to_owned(), cwd),
            LOAD_TIMEOUT,
        )
        .await?;
    engine.prompt(thread, text).await?;
    Ok(())
}

/// Whether a wake may run as a turn of `thread` with no app: not at Ask
/// access, where nobody could approve what the turn asks.
pub(in super::super) fn wakes_without_app(thread: &str) -> bool {
    access_of(thread) != Access::Ask
}

/// Whether another thread started work in `thread`.
pub(crate) fn is_delegate(thread: &str) -> bool {
    link_book()
        .get("links")
        .and_then(Value::as_array)
        .is_some_and(|links| {
            links
                .iter()
                .any(|link| link.get("target").and_then(Value::as_str) == Some(thread))
        })
}

/// What a turn's end writes into its link.
pub(super) fn settle(link: &str, target: &str, outcome: Result<StopReason, String>) {
    let at = now();
    let worked = worked_ms(link, at);
    let change = match outcome {
        Ok(StopReason::Cancelled) => json!({
            "state": "cancelled",
            "settledAt": at,
            "workedMs": worked,
        }),
        Ok(_) => {
            let mut change = json!({
                "state": "done",
                "settledAt": at,
                "workedMs": worked,
            });
            if let Some((text, truncated)) = super::super::local::last_reply_cut(target) {
                change["answer"] = json!(text);
                if truncated {
                    change["truncated"] = json!(true);
                }
            }
            change
        }
        Err(reason) => json!({
            "state": "failed",
            "error": reason,
            "settledAt": at,
            "workedMs": worked,
        }),
    };
    update_link(link, change);
    // The turn is over and the book says so: the app owns the link again.
    crate::data_store::engine_link_ended(link);
}

fn worked_ms(link: &str, at: i64) -> i64 {
    let started = link_book()
        .get("links")
        .and_then(Value::as_array)
        .and_then(|links| {
            links
                .iter()
                .find(|row| row.get("id").and_then(Value::as_str) == Some(link))
        })
        .and_then(|row| row.get("startedAt").and_then(Value::as_i64))
        .unwrap_or(at);
    (at - started).max(0)
}

/// A link's `state`, one of the app's `LinkState`s.
pub(super) fn is_active(state: &str) -> bool {
    matches!(state, "queued" | "working" | "needs_user")
}

pub(super) fn empty_book() -> Value {
    json!({ "links": [], "grants": {}, "counters": {}, "fanOuts": [] })
}

/// The app's book, read from the same store it reads.
pub(in super::super) fn link_book() -> Value {
    crate::data_store::load_link_book()
        .ok()
        .and_then(|stored| stored.get("book").cloned())
        .filter(Value::is_object)
        .unwrap_or_else(empty_book)
}

/// Stop the running turns of `targets` on this engine over one connection.
pub(in super::super) async fn cancel_turns(targets: &[String]) -> Result<(), Value> {
    let engine = Engine::open(Access::Ask).await?;
    for target in targets {
        engine
            .cancel(target)
            .map_err(|reason| failed(format!("the stop did not reach the engine: {reason}")))?;
    }
    Ok(())
}

/// Settle link `id` as stopped, already heard, as the app's stop does.
pub(in super::super) fn stop_link(id: &str) {
    let at = now();
    let _ = crate::data_store::change_link(id, |link| {
        if link
            .get("state")
            .and_then(Value::as_str)
            .is_some_and(is_active)
        {
            link_after(
                link,
                &json!({"state": "cancelled", "settledAt": at, "notifiedAt": at}),
                at,
            )
        } else {
            link
        }
    });
}

/// Abandon links a settled sender was waiting on, without interrupting their targets.
pub(crate) fn clear_waiting_links(sender: &str) {
    let book = link_book();
    if let Some(links) = book.get("links").and_then(Value::as_array) {
        for link in links {
            if link.get("orchestrator").and_then(Value::as_str) != Some(sender) {
                continue;
            }
            if let Some(id) = link.get("id").and_then(Value::as_str) {
                let at = now();
                let _ = crate::data_store::change_link(id, |link| {
                    if !link
                        .get("state")
                        .and_then(Value::as_str)
                        .is_some_and(is_active)
                    {
                        return link;
                    }
                    link_after(
                        link,
                        &json!({"state": "cancelled", "settledAt": at, "notifiedAt": at}),
                        at,
                    )
                });
            }
        }
    }
}

/// Change one link in the store, in one transaction of its own: the engine
/// never reads the whole book and writes it back, so it cannot undo what the
/// app saved meanwhile, and the app's whole-book save cannot undo this
/// (`data_store::save_link_book`).
fn update_link(id: &str, change: Value) {
    let at = now();
    match crate::data_store::change_link(id, |link| {
        if link.get("state").and_then(Value::as_str) == Some("cancelled") {
            link
        } else {
            link_after(link, &change, at)
        }
    }) {
        Ok(true) => {}
        Ok(false) => crate::dbg_log!("local orchestration: link {id} is no longer in the book"),
        Err(reason) => crate::dbg_log!("local orchestration: link {id} was not saved: {reason}"),
    }
}

/// One link with `change`, keeping a bounded list of events as the app does.
pub(super) fn link_after(mut link: Value, change: &Value, at: i64) -> Value {
    let Some(change) = change.as_object() else {
        return link;
    };
    let before = link
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    for (key, value) in change {
        link[key] = value.clone();
    }
    let state = link
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let kind = match (before == state, state.as_str()) {
        (true, _) => None,
        (_, "queued") => Some("queued"),
        (_, "working") => Some("working"),
        (_, "needs_user") => Some("asking"),
        (_, "done") => Some("answered"),
        (_, "failed") => Some("failed"),
        (_, "cancelled") => Some("stopped"),
        _ => None,
    };
    if let Some(kind) = kind {
        note_event(&mut link, kind, at, None);
    }
    link
}

pub(super) fn note_event(link: &mut Value, kind: &str, at: i64, detail: Option<String>) {
    let mut events = link
        .get("events")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if events.iter().any(|event| {
        event.get("kind").and_then(Value::as_str) == Some(kind)
            && event.get("at").and_then(Value::as_i64) == Some(at)
    }) {
        return;
    }
    let mut event = json!({ "kind": kind, "at": at });
    if let Some(detail) = detail {
        event["detail"] = json!(detail);
    }
    events.push(event);
    if events.len() > MAX_LINK_EVENTS {
        let drop = events.len() - MAX_LINK_EVENTS;
        events.drain(0..drop);
    }
    link["events"] = Value::Array(events);
}

/// Record a link to `target` in the app's book and answer its id. The link
/// carries `"engine": true` and is live in this process until its turn ends:
/// an app that attaches meanwhile neither interrupts it nor saves over it.
#[allow(clippy::too_many_arguments)]
pub(super) fn record_link(
    caller: &str,
    caller_title: &str,
    target: &str,
    target_title: &str,
    message: &str,
    harness: &str,
    harness_name: &str,
    model: Option<&str>,
    account: Option<&str>,
    fan_out: Option<&str>,
    started: bool,
) -> Result<String, String> {
    let at = now();
    let marked = std::cell::RefCell::new(None::<String>);
    let link = crate::data_store::open_link(caller, |counter| {
        let id = format!("{caller}/{counter}");
        let mut link = json!({
            "id": id,
            "orchestrator": caller,
            "target": target,
            "orchestratorTitle": caller_title,
            "targetTitle": target_title,
            "message": message,
            "state": "working",
            "started": started,
            "engine": true,
            "engineOwner": crate::data_store::engine_owner(),
            "engineBeat": at,
            "harness": harness,
            "harnessName": harness_name,
            "createdAt": at,
            "startedAt": at,
        });
        if let Some(model) = model {
            link["model"] = json!(model);
        }
        if let Some(account) = account {
            link["account"] = json!(account);
        }
        if let Some(fan_out) = fan_out {
            link["fanOut"] = json!(fan_out);
        }
        let meta = [harness_name, model.unwrap_or("")]
            .iter()
            .filter(|part| !part.is_empty())
            .copied()
            .collect::<Vec<_>>()
            .join(" · ");
        let kind = if started { "started" } else { "message" };
        note_event(&mut link, kind, at, (!meta.is_empty()).then_some(meta));
        note_event(&mut link, "working", at, None);
        // Live before it is stored, so no save of the book can see it unowned.
        crate::data_store::engine_link_started(&id);
        *marked.borrow_mut() = Some(id);
        link
    })
    .inspect_err(|_| {
        if let Some(id) = marked.borrow().as_deref() {
            crate::data_store::engine_link_ended(id);
        }
    })?;
    keep_beating();
    link.get("id")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| "the link has no id".to_owned())
}

/// While this process runs any link, stamp them every few seconds, so a reader
/// can tell them from the links of an engine that died.
fn keep_beating() {
    use std::sync::atomic::{AtomicBool, Ordering};
    static BEATING: AtomicBool = AtomicBool::new(false);
    if BEATING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        BEATING.store(false, Ordering::SeqCst);
        return;
    };
    runtime.spawn(async move {
        loop {
            tokio::time::sleep(crate::data_store::ENGINE_BEAT_EVERY).await;
            if crate::data_store::engine_live_links().is_empty() {
                BEATING.store(false, Ordering::SeqCst);
                // A link opened between the check and the store would find
                // the loop still marked running: take it up again.
                if crate::data_store::engine_live_links().is_empty()
                    || BEATING
                        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                        .is_err()
                {
                    break;
                }
                continue;
            }
            let _ = tokio::task::spawn_blocking(crate::data_store::beat_engine_links).await;
        }
    });
}

pub(super) fn record_fan_out(
    caller: &str,
    fan_id: &str,
    title: &str,
    prompt: &str,
    links: &[String],
) {
    let group = json!({
        "id": fan_id,
        "orchestrator": caller,
        "title": title,
        "prompt": prompt,
        "links": links,
        "createdAt": now(),
    });
    if let Err(reason) = crate::data_store::add_fan_out(group) {
        crate::dbg_log!("local orchestration: the fan-out was not saved: {reason}");
    }
}

/// The app's limits: one thread's delegates, and the machine's total.
pub(super) fn slot_limits() -> (u64, u64) {
    let read = |key: &str, fallback: u64| {
        crate::acp::settings::value(key)
            .and_then(|value| value.as_u64())
            .unwrap_or(fallback)
    };
    (
        read("delegates-per-thread", DEFAULT_PER_THREAD).max(1),
        read("delegates-total", DEFAULT_TOTAL).max(1),
    )
}

pub(super) fn active_links(caller: &str) -> (u64, u64) {
    let book = link_book();
    let links = book
        .get("links")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut mine = 0;
    let mut all = 0;
    for link in links {
        let state = link.get("state").and_then(Value::as_str).unwrap_or("");
        if !is_active(state) {
            continue;
        }
        all += 1;
        if link.get("orchestrator").and_then(Value::as_str) == Some(caller) {
            mine += 1;
        }
    }
    // Slots a start has checked and not yet recorded.
    let (held_mine, held_all) = reserved(caller);
    (mine + held_mine, all + held_all)
}

pub(super) fn links_left(caller: &str) -> u64 {
    let (per_thread, total) = slot_limits();
    let (mine, all) = active_links(caller);
    per_thread
        .saturating_sub(mine)
        .min(total.saturating_sub(all))
}

/// Refuse a call that would open more delegates than the settings allow,
/// naming how many are left so the answer is actionable.
pub(super) fn slot_refusal(caller: &str, count: u64) -> Option<Value> {
    let left = links_left(caller);
    if left >= count {
        return None;
    }
    let (per_thread, total) = slot_limits();
    Some(json!({
        "error": {
            "code": "busy",
            "message": format!(
                "this thread can open {left} more delegate(s) right now (Settings › Harnesses: {per_thread} per thread, {total} at once); wait for one to finish, or ask the user to raise the limit. Nothing was sent."
            ),
            "links_left": left,
        }
    }))
}

pub(super) fn fan_id() -> String {
    format!("fan-{}-{}", now(), std::process::id())
}

pub(super) fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
