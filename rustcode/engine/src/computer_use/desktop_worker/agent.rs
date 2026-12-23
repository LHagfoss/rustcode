//! Per-thread private displays. Only an approved Open can start one. PIDs
//! come from that display's window list, never from a caller's choice of backend.

use super::{Command, Op, Worker, exchange, piped};
use crate::computer_worker::{AGENT_SESSION_ARG, WORKER_ARG};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

const IDLE: Duration = Duration::from_secs(30 * 60);
const MAX_DISPLAYS: usize = 4;

type Slot = Arc<tokio::sync::Mutex<Desktop>>;
static DESKTOPS: LazyLock<Mutex<HashMap<String, Slot>>> = LazyLock::new(Mutex::default);

#[derive(Default)]
struct Desktop {
    worker: Option<Worker>,
    pids: HashSet<i32>,
}

fn desktops() -> std::sync::MutexGuard<'static, HashMap<String, Slot>> {
    DESKTOPS.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn close(session: Option<&str>) {
    if let Some(id) = session {
        desktops().remove(id);
    } else {
        desktops().clear();
    }
}

pub(super) fn expire() {
    desktops().retain(|_, slot| {
        if Arc::strong_count(slot) > 1 {
            return true;
        }
        slot.try_lock().map_or(true, |mut desktop| {
            desktop
                .worker
                .as_mut()
                .is_some_and(|worker| !worker.exited() && worker.last_used.elapsed() < IDLE)
        })
    });
}

impl Desktop {
    fn start(&mut self) -> Result<(), String> {
        let executable = crate::platform::running_executable().map_err(|e| e.to_string())?;
        let mut command = Command::new(executable);
        command
            .args([WORKER_ARG, AGENT_SESSION_ARG])
            .stderr(std::process::Stdio::null());
        self.worker = Some(piped(&mut command, false)?);
        Ok(())
    }

    fn owns(&self, op: &Op) -> bool {
        match op {
            Op::Open(_) | Op::Windows | Op::DragEnd { .. } => true,
            Op::App { pid } => self.pids.contains(pid),
            _ => super::super::desktop::pid_of(op).is_some_and(|pid| self.pids.contains(&pid)),
        }
    }

    fn remember(&mut self, result: &mut Value) {
        if let Some(windows) = result["windows"].as_array_mut() {
            self.pids.clear();
            for window in windows {
                window["desktop"] = json!("agent");
                if let Some(pid) = window["pid"].as_i64().and_then(|p| i32::try_from(p).ok()) {
                    self.pids.insert(pid);
                }
            }
        }
    }
}

pub(super) async fn route(
    session: &str,
    op: &Op,
    limit: Duration,
    cancel: &CancellationToken,
) -> Result<Option<Value>, String> {
    let open = matches!(op, Op::Open(_));
    let slot = {
        let mut all = desktops();
        if let Some(slot) = all.get(session) {
            slot.clone()
        } else if !open {
            return Ok(None);
        } else {
            if all.len() >= MAX_DISPLAYS {
                return Err(
                    "Four private desktops are active. Close an unused thread's desktop first."
                        .into(),
                );
            }
            super::watch();
            all.entry(session.to_owned()).or_default().clone()
        }
    };
    let mut desktop = slot.lock().await;
    if !desktop.owns(op) {
        return Ok(None);
    }
    if let Op::Drag(request) = op
        && !desktop.pids.contains(&request.target_pid())
    {
        return Err("A drag cannot leave the private desktop".into());
    }
    if desktop.worker.is_none() {
        if !open {
            return if matches!(op, Op::Windows) {
                Ok(None)
            } else {
                Err("The private desktop stopped. List windows before continuing.".into())
            };
        }
        desktop.start()?;
    }
    let result = exchange(&mut desktop.worker, op.clone(), limit, cancel).await;
    if result.is_err() && open && desktop.pids.is_empty() {
        desktop.worker = None;
    }
    let mut result = result?;
    if matches!(op, Op::Windows) {
        let had_windows = !desktop.pids.is_empty();
        desktop.remember(&mut result);
        if had_windows && desktop.pids.is_empty() {
            desktop.worker = None;
        }
    }
    Ok(Some(result))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_known_private_pids_route_to_this_thread() {
        let mut first = Desktop::default();
        let second = Desktop::default();
        let mut list = json!({"windows":[{"pid":123,"window_id":9}]});
        first.remember(&mut list);
        assert_eq!(list["windows"][0]["desktop"], "agent");
        let app = Op::App { pid: 123 };
        assert!(first.owns(&app));
        assert!(!second.owns(&app));
        assert!(!first.owns(&Op::App { pid: 7 }));
        first.remember(&mut json!({"windows":[]}));
        assert!(!first.owns(&app));
    }
}
