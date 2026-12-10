//! Access policy, delegation rules, error builders, and message formatting.

use serde_json::{Value, json};

use super::links::{is_active, link_book};

/// How deep delegation goes, as the app bounds it (`docs/orchestrator.md`).
pub(super) const MAX_DEPTH: usize = 2;

/// What a delegate is asked to end with, word for word as the app asks it.
pub(super) const DELEGATE_REPORT: &str = "When you finish, end with a short report for the orchestrator, at most about 12 lines: the outcome, the branch and pull request, the checks you ran and their result, and anything left open. No code, diffs or logs in it; it reads your thread if it needs more.";

pub(super) fn error(code: &str, message: impl Into<String>) -> Value {
    json!({ "error": { "code": code, "message": message.into() } })
}

/// A refusal that names the app, so an agent learns what to do next.
pub(super) fn needs_app(what: &str) -> Value {
    error(
        "unavailable",
        format!(
            "{what} needs the RustCode app open to approve it; this thread runs on a machine whose app is not attached. Open the RustCode app and retry. Nothing was sent."
        ),
    )
}

pub(super) fn failed(message: impl Into<String>) -> Value {
    error("failed", message)
}

pub(super) fn unavailable(message: impl Into<String>) -> Value {
    error("unavailable", message)
}

pub(super) fn not_allowed(message: impl Into<String>) -> Value {
    error("not_allowed", message)
}

/// What this engine can tell about a thread's access without the app.
/// Ordered from least to most a thread may do.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Access {
    Ask,
    Edits,
    Full,
}

impl Access {
    /// The word a prompt's `_meta.rustcode.access` carries.
    pub(super) fn meta(self) -> &'static str {
        match self {
            Self::Ask => "ask",
            Self::Edits => "edits",
            Self::Full => "full",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Ask => "Ask",
            Self::Edits => "Auto-edit",
            Self::Full => "Full access",
        }
    }
}

/// Whether `session_id` may start delegate threads with no app to approve
/// them: only at Full access (`delegation`).
pub(crate) fn starts_threads_without_app(session_id: &str) -> bool {
    access_of(session_id) == Access::Full
}

/// The access a thread runs at, from the records the engine keeps: the access
/// of its last prompt (`sessions::save_session_access`), else its own `/yolo`,
/// else Settings › General › Default access, which the app seeds into
/// `settings.json`. A thread no client has prompted since the engine began
/// keeping the access falls back to the last two, which is the gap
/// `docs/orchestrator.md` names.
pub(super) fn access_of(session_id: &str) -> Access {
    // An outside agent (`outside.rs`) has no thread: its grant says what it
    // may do. Delegating needs Full here, which a delegate or manage grant is
    // the owner's approval for; a read-only grant reads and nothing more.
    if super::super::outside::is_caller(session_id) {
        return match super::super::outside::scope_of_caller(session_id) {
            Some(super::super::outside::Scope::ReadOnly) => Access::Edits,
            Some(_) => Access::Full,
            None => Access::Ask,
        };
    }
    // What a client last ran the thread at: the app sends it with every
    // prompt and the engine keeps it, so a thread narrowed to Ask under a Full
    // default reads as Ask here too.
    if let Some(saved) = crate::sessions::load_session_access(session_id) {
        return match saved.as_str() {
            "full" => Access::Full,
            "edits" => Access::Edits,
            _ => Access::Ask,
        };
    }
    let full = crate::sessions::load_session_yolo(session_id)
        .unwrap_or_else(|| crate::config::load_config().2.yolo);
    if full {
        return Access::Full;
    }
    // The thread's project may set its own default (Settings › Applying to › a project).
    match crate::acp::settings::value_for_session("default-permission-mode", session_id)
        .and_then(|value| value.as_str().map(str::to_owned))
    {
        Some(mode) if mode == "full" => Access::Full,
        Some(mode) if mode == "edits" || mode == "auto_edit" => Access::Edits,
        _ => Access::Ask,
    }
}

/// Whether a read of another thread would have shown the app's approval card:
/// only Ask does; Auto-edit and Full read without one.
pub(in super::super) fn read_needs_approval(session_id: &str) -> bool {
    access_of(session_id) == Access::Ask
}

/// The thread a call acts on, seen from the thread that makes it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Target {
    Own,
    Delegate,
    Unrelated,
}

/// Whether the user's choice of Full access is already the approval for work
/// on `target`. An outside agent is not one of the user's threads, and a
/// thread the caller did not start is the user's own: those still ask.
pub(super) fn approved_by_access(access: Access, outside: bool, target: Target) -> bool {
    !outside && access == Access::Full && target != Target::Unrelated
}

/// [`approved_by_access`] for two threads on this machine.
pub(in super::super) fn caller_approves(caller: &str, target: &str) -> bool {
    let relation = if target == caller {
        Target::Own
    } else if crate::threads::parent::is_delegate_of(target, caller) {
        Target::Delegate
    } else {
        Target::Unrelated
    };
    approved_by_access(
        access_of(caller),
        super::super::outside::is_caller(caller),
        relation,
    )
}

/// Delegating runs work somewhere the caller cannot see, so it needs Full
/// access. With no app attached there is no card to ask for anything less.
pub(in super::super) fn delegation(caller: &str, what: &str) -> Result<(), Value> {
    let access = access_of(caller);
    if access == Access::Full {
        return Ok(());
    }
    let refused = crate::permission_places::refusal(
        &format!("{what} was not run"),
        &format!(
            "this thread's access level ({}): with no RustCode window attached nobody can approve a card, so only Full access starts threads",
            access.label()
        ),
        &format!(
            "set the access to Full in {}, or open this thread in the RustCode app and retry, which asks with a card",
            crate::permission_places::THREAD_ACCESS
        ),
    );
    Err(error("unavailable", format!("{refused} Nothing was sent.")))
}

/// Whether the caller is already as deep as delegation goes: a top-level
/// thread starts children, they start grandchildren, and a grandchild starts
/// none (the app's `MAX_DEPTH`).
pub(super) fn chain_refusal(caller: &str) -> bool {
    let mut current = caller.to_owned();
    let mut depth = 0;
    while depth < MAX_DEPTH {
        let Some(parent) =
            crate::sessions::load_session_parent(&current).and_then(|parent| parent.id)
        else {
            return false;
        };
        depth += 1;
        current = parent;
    }
    depth >= MAX_DEPTH
}

/// The links in the book that point at `target`, from any thread but `caller`,
/// and the threads above `caller`: the app's `checkMessage` rules. A thread
/// another one is working with is not messaged from a second one, and a thread
/// that already works for the caller's own ancestors is not messaged by the
/// ancestor's delegate (the loop).
pub(super) fn loop_or_linked(
    caller: &str,
    target: &str,
    target_meta: &crate::sessions::SessionMeta,
) -> Option<Value> {
    let book = link_book();
    let links = book
        .get("links")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let field = |link: &Value, key: &str| link.get(key).and_then(Value::as_str).map(str::to_owned);
    // Everything above the caller: who started it, by the link book and by the
    // thread's own record.
    let mut above: Vec<String> = Vec::new();
    let mut frontier = vec![caller.to_owned()];
    while let Some(current) = frontier.pop() {
        let mut parents: Vec<String> = links
            .iter()
            .filter(|link| field(link, "target").as_deref() == Some(current.as_str()))
            .filter_map(|link| field(link, "orchestrator"))
            .collect();
        if let Some(parent) =
            crate::sessions::load_session_parent(&current).and_then(|parent| parent.id)
        {
            parents.push(parent);
        }
        for parent in parents {
            if !above.contains(&parent) && above.len() < 64 {
                above.push(parent.clone());
                frontier.push(parent);
            }
        }
    }
    if above.iter().any(|ancestor| ancestor == target) {
        let name = crate::sessions::load_session_title(target)
            .filter(|title| !title.trim().is_empty())
            .unwrap_or_else(|| target_meta.title.clone());
        return Some(not_allowed(format!(
            "“{name}” already works for this thread: messaging it would close a loop"
        )));
    }
    let linked = links.iter().any(|link| {
        field(link, "target").as_deref() == Some(target)
            && field(link, "orchestrator").as_deref() != Some(caller)
            && is_active(link.get("state").and_then(Value::as_str).unwrap_or(""))
    });
    linked.then(|| {
        error(
            "target_linked",
            "another thread is already working with that one",
        )
    })
}

/// Whether `caller` has a live link to `target` already.
pub(super) fn has_active_link(caller: &str, target: &str) -> bool {
    link_book()
        .get("links")
        .and_then(Value::as_array)
        .is_some_and(|links| {
            links.iter().any(|link| {
                link.get("orchestrator").and_then(Value::as_str) == Some(caller)
                    && link.get("target").and_then(Value::as_str) == Some(target)
                    && is_active(link.get("state").and_then(Value::as_str).unwrap_or(""))
            })
        })
}

/// The message as the other thread receives it: who it is from, then the text.
pub(super) fn delivered(text: &str, from: &str) -> String {
    format!("From thread “{from}” (agent):\n\n{text}")
}

/// A message as its target receives it, with the sender's session (and the
/// link it waits on) on the line under the heading, so a reader can tell two
/// senders with the same title apart (`message_origin::delivered_sender`).
pub(super) fn delivered_from(text: &str, from: &str, session: &str, link: Option<&str>) -> String {
    let link = link
        .map(|link| format!(" · link_id {link}"))
        .unwrap_or_default();
    format!("From thread “{from}” (agent):\nsession {session}{link}\n\n{text}")
}

/// A task as a new delegate receives it: attributed, with the report it ends with.
pub(super) fn delegated(text: &str, from: &str) -> String {
    format!("{}\n\n{DELEGATE_REPORT}", delivered(text, from))
}

/// A title from a message's first line that says something, cut at a word and
/// marked with "…" as the app's `titleFrom` cuts it.
pub(super) fn title_from(text: &str, max: usize) -> String {
    let line = text
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("")
        .trim();
    if line.chars().count() <= max {
        return line.to_owned();
    }
    let cut: String = line.chars().take(max - 1).collect();
    let trimmed = match cut.rfind(' ') {
        Some(at) if at > cut.len() / 2 => cut[..at].trim_end(),
        _ => cut.trim_end(),
    };
    format!("{trimmed}…")
}
