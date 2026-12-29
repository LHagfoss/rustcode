use chrono::{Local, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};
use std::time::Duration;

static FOCUSED: AtomicBool = AtomicBool::new(true);
static PENDING: AtomicBool = AtomicBool::new(false);
#[derive(Clone, Copy)]
enum Probe {
    Main { sent: i64, received: i64 },
    Pause { from: i64, until: i64 },
}

static PROBES: Mutex<VecDeque<Probe>> = Mutex::new(VecDeque::new());
static WRITE: Mutex<()> = Mutex::new(());

pub fn focus(focused: bool) {
    FOCUSED.store(focused, Ordering::Relaxed);
}

pub fn monitor(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let mut last = Utc::now().timestamp_millis();
        loop {
            std::thread::sleep(Duration::from_millis(200));
            let now = Utc::now().timestamp_millis();
            if now - last > 600 {
                save(Probe::Pause {
                    from: last,
                    until: now,
                });
            }
            last = now;
            if !FOCUSED.load(Ordering::Relaxed) || PENDING.swap(true, Ordering::Relaxed) {
                continue;
            }
            if app
                .run_on_main_thread(move || {
                    save(Probe::Main {
                        sent: now,
                        received: Utc::now().timestamp_millis(),
                    });
                    PENDING.store(false, Ordering::Relaxed);
                })
                .is_err()
            {
                break;
            }
        }
    });
}

fn save(probe: Probe) {
    if let Ok(mut probes) = PROBES.lock() {
        if probes.len() >= 150 {
            probes.pop_front();
        }
        probes.push_back(probe);
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum Action {
    Send,
    Queue,
    Steer,
    Navigate,
    Load,
    Prompt,
    SteerRequest,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Mark {
    action: Action,
    age_ms: u64,
    frame_ms: Option<u64>,
    round_trip_ms: Option<u64>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Incident {
    recovered: i64,
    gap_ms: i64,
    running_before: bool,
    running_after: bool,
    streaming_before: bool,
    streaming_after: bool,
    actions: Vec<Mark>,
    render_ms: Option<u64>,
    layout_ms: Option<u64>,
}

#[cfg(target_os = "macos")]
fn pressure() -> Option<i32> {
    let mut value = 0i32;
    let mut len = std::mem::size_of_val(&value);
    let status = unsafe {
        libc::sysctlbyname(
            c"kern.memorystatus_vm_pressure_level".as_ptr(),
            (&mut value as *mut i32).cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    (status == 0).then_some(value)
}

#[cfg(not(target_os = "macos"))]
fn pressure() -> Option<i32> {
    None
}

#[tauri::command(async)]
pub fn record_freeze(app: tauri::AppHandle, incident: Incident) {
    if incident.actions.len() > 12 || incident.gap_ms <= 250 {
        return;
    }
    let Some(start) = incident.recovered.checked_sub(incident.gap_ms) else {
        return;
    };
    let (Some(onset), Some(end)) = (
        Local.timestamp_millis_opt(start).single(),
        Local.timestamp_millis_opt(incident.recovered).single(),
    ) else {
        return;
    };
    let native = match PROBES.lock() {
        Ok(probes) => match native_delay(&probes, start, incident.recovered) {
            Ok(delay) => delay,
            Err(()) => return,
        },
        Err(_) => None,
    };
    #[cfg(target_os = "macos")]
    let memory = crate::app_memory::app_memory(app.clone());
    #[cfg(not(target_os = "macos"))]
    let memory = crate::app_memory::app_memory();
    let detail = serde_json::json!({
        "version":app.package_info().version.to_string(),
        "lastBeat":onset.to_rfc3339(),"recovery":end.to_rfc3339(),"ui":incident,
        "nativeMaxDelayMs":native,"recoveryMemory":memory,"recoveryPressure":pressure()
    });
    if let Ok(_guard) = WRITE.lock() {
        crate::update_log::record_in("freezes.log", "ui.freeze", &detail.to_string());
    }
}

fn native_delay(probes: &VecDeque<Probe>, start: i64, end: i64) -> Result<Option<i64>, ()> {
    let mut peak = None;
    for &probe in probes {
        match probe {
            Probe::Pause { from, until } if from < end && until > start => return Err(()),
            Probe::Main { sent, received }
                if sent <= end && received >= start && received >= sent =>
            {
                peak = Some(peak.unwrap_or(0).max(received - sent));
            }
            _ => {}
        }
    }
    Ok(peak)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_overlapping_probes_count_and_a_suspended_monitor_discards_the_gap() {
        let mut probes = VecDeque::from([
            Probe::Main {
                sent: 0,
                received: 500,
            },
            Probe::Main {
                sent: 800,
                received: 802,
            },
            Probe::Main {
                sent: 1000,
                received: 1300,
            },
        ]);
        assert_eq!(native_delay(&probes, 501, 799), Ok(None));
        assert_eq!(native_delay(&probes, 600, 900), Ok(Some(2)));
        assert_eq!(native_delay(&probes, 750, 1200), Ok(Some(300)));
        probes.push_back(Probe::Pause {
            from: 1100,
            until: 9000,
        });
        assert_eq!(native_delay(&probes, 900, 9100), Err(()));
    }
}
