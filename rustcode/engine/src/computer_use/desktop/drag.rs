//! Who a drag belongs to. A drag acts on the app it starts in and the app it
//! ends in, so both are approved and held together; one left hovering
//! belongs to the thread that started it, which ends it without asking again
//! (a card would need the pointer the drag is using).

use super::{App, DesktopSettings, Op, claim, identify, open, pid_of};
use crate::computer_worker::drag::HELD_LIMIT;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

pub(super) const KEY_SEPARATOR: &str = "\n";
pub(super) const AGENT_PREFIX: &str = "agent/";
const MARGIN: Duration = Duration::from_secs(20);

/// The apps one call acts on, and what the user must have approved for it.
pub(super) struct Subject {
    pub apps: Vec<App>,
    pub approval: Option<App>,
}

impl Subject {
    pub fn app(&self) -> &App {
        &self.apps[0]
    }

    pub fn claim(&self, session_id: &str) -> Result<(), String> {
        self.apps
            .iter()
            .filter(|app| {
                app.key != "wayland:windows"
                    && !app.key.starts_with(open::KEY_PREFIX)
                    && !app.key.starts_with(AGENT_PREFIX)
            })
            .try_for_each(|app| claim(session_id, &app.key, &app.name))
    }
}

/// The keys of the apps one approval covers.
pub(super) fn keys(app: &App) -> impl Iterator<Item = &str> {
    app.key.split(KEY_SEPARATOR)
}

fn joined(apps: &[App]) -> App {
    let join = |part: fn(&App) -> &str, between: &str| {
        apps.iter().map(part).collect::<Vec<_>>().join(between)
    };
    App {
        key: join(|app| &app.key, KEY_SEPARATOR),
        name: join(|app| &app.name, " and "),
        sensitive: apps.iter().any(|app| app.sensitive),
    }
}

/// What `op` acts on; `None` for a call about no app in particular.
pub(super) async fn subject(
    op: &Op,
    session_id: &str,
    settings: &DesktopSettings,
    cancel: &CancellationToken,
) -> Result<Option<Subject>, String> {
    crate::computer_worker::check_desktop_op(op)?;
    if crate::computer_worker::read_only_wayland() && matches!(op, Op::Windows) {
        let app = App {
            key: "wayland:windows".into(),
            name: "Wayland window list".into(),
            sensitive: true,
        };
        return Ok(Some(Subject {
            apps: vec![app.clone()],
            approval: Some(app),
        }));
    }
    if let Op::Open(request) = op {
        return open::subject(request).map(Some);
    }
    if let Op::DragEnd { .. } = op {
        return Ok(Some(Subject {
            apps: owned(session_id)?,
            approval: None,
        }));
    }
    let Some(pid) = pid_of(op) else {
        return Ok(None);
    };
    let mut apps = vec![identify(pid, settings, cancel).await?];
    if let Op::Drag(request) = op
        && request.target_pid() != pid
    {
        let target = identify(request.target_pid(), settings, cancel).await?;
        if target.key != apps[0].key {
            apps.push(target);
        }
    }
    if crate::computer_worker::read_only_wayland() {
        apps[0].sensitive = true;
    }
    if crate::computer_worker::hyprland_session()
        && op.foreground()
        && apps.iter().any(|app| !app.key.starts_with(AGENT_PREFIX))
    {
        return Err("Hyprland keeps your pointer and keyboard. Use an accessibility ref or use computer_open for a private desktop.".into());
    }
    let approval = Some(joined(&apps).approval_for(op));
    settings.check_input(approval.as_ref())?;
    Ok(Some(Subject { apps, approval }))
}

struct Hovering {
    session_id: String,
    apps: Vec<App>,
    until: Instant,
}

static HOVERING: Mutex<Option<Hovering>> = Mutex::new(None);

fn hovering() -> MutexGuard<'static, Option<Hovering>> {
    let mut slot = HOVERING.lock().unwrap_or_else(|e| e.into_inner());
    if slot
        .as_ref()
        .is_some_and(|drag| drag.until <= Instant::now())
    {
        *slot = None;
    }
    slot
}

fn owned(session_id: &str) -> Result<Vec<App>, String> {
    hovering()
        .as_ref()
        .filter(|drag| drag.session_id == session_id)
        .map(|drag| drag.apps.clone())
        .ok_or_else(|| {
            format!(
                "This thread holds no drag: start one with computer_drag and release: false. One left hovering is cancelled after {} s",
                HELD_LIMIT.as_secs()
            )
        })
}

/// Note a drag that will be left hovering as `session_id`'s.
pub(super) fn starting(op: &Op, session_id: &str, subject: &Subject) -> Result<(), String> {
    let Op::Drag(request) = op else {
        return Ok(());
    };
    let mut slot = hovering();
    if slot.is_some() {
        return Err(
            "drag_busy: a drag is still held. Finish it with computer_drag_end first.".into(),
        );
    }
    if !request.release {
        *slot = Some(Hovering {
            session_id: session_id.to_owned(),
            apps: subject.apps.clone(),
            until: Instant::now() + HELD_LIMIT + MARGIN,
        });
    }
    Ok(())
}

/// Forget the hovering drag once it ended, or when it never started. A
/// cancelled call may still have started one.
pub(super) fn finished(op: &Op, session_id: &str, succeeded: bool, cancel: &CancellationToken) {
    let over = match op {
        Op::Drag(request) => !request.release && !succeeded && !cancel.is_cancelled(),
        Op::DragEnd { .. } => true,
        _ => false,
    };
    if over {
        forget(session_id);
    }
}

fn forget(session_id: &str) -> bool {
    hovering()
        .take_if(|drag| drag.session_id == session_id)
        .is_some()
}

/// Cancel the drag `session_id` left hovering, if any: its turn ended.
pub(super) fn abandon(session_id: &str) {
    if !forget(session_id) {
        return;
    }
    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
        runtime.spawn(crate::computer_use::desktop_worker::SESSION.scope(
            session_id.to_owned(),
            async {
                let _ = crate::computer_use::desktop_worker::call(
                    Op::DragEnd { drop: false },
                    super::ACTION_LIMIT,
                    &CancellationToken::new(),
                )
                .await;
            },
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::computer_use::desktop::{grants, has_grant, op_for, unregister};
    use serde_json::json;

    fn app(key: &str, name: &str) -> App {
        App {
            key: key.into(),
            name: name.into(),
            sensitive: false,
        }
    }

    fn drag(release: bool) -> Op {
        op_for(
            "computer_drag",
            &json!({"pid": 1, "from": {"ref": "e1"}, "to": {"ref": "e2", "pid": 2}, "release": release, "purpose": "drop the file"}),
        )
        .unwrap()
    }

    #[test]
    fn a_drag_between_apps_needs_both_in_the_foreground() {
        let apps = [app("finder", "Finder"), app("player", "Player")];
        let approval = joined(&apps).approval_for(&drag(true));
        assert!(
            approval
                .name
                .starts_with("Finder and Player in the foreground")
        );
        let thread = "thread-drag-grants";
        let allow = |key: &str| {
            grants()
                .apps
                .entry(thread.into())
                .or_default()
                .insert(key.into());
        };
        allow("finder#foreground");
        allow("player");
        assert!(!has_grant(thread, &approval));
        allow("player#foreground");
        assert!(has_grant(thread, &approval));
        unregister(thread);
    }

    #[test]
    fn only_the_thread_that_left_a_drag_hovering_ends_it() {
        let cancel = CancellationToken::new();
        let end = op_for("computer_drag_end", &json!({"drop": true})).unwrap();
        let subject = Subject {
            apps: vec![app("finder", "Finder")],
            approval: None,
        };
        starting(&drag(false), "drag-a", &subject).unwrap();
        assert!(owned("drag-a").is_ok());
        assert!(owned("drag-b").is_err());
        assert!(starting(&drag(true), "drag-b", &subject).is_err());
        finished(&end, "drag-a", true, &cancel);
        assert!(owned("drag-a").is_err());
        starting(&drag(false), "drag-a", &subject).unwrap();
        finished(&drag(false), "drag-a", false, &cancel);
        assert!(owned("drag-a").is_err());
    }
}
