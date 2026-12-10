//! What this app's own processes use, for Settings › Diagnostics › Memory: the
//! app and the processes its web view draws the window in. The engine and the
//! harnesses are the engine's to report (`_rustcode/machine/memory`).

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppMemory {
    app_bytes: u64,
    /// None when the web view's processes could not be found.
    webview_bytes: Option<u64>,
}

#[cfg(target_os = "macos")]
#[tauri::command(async)]
pub fn app_memory(app: tauri::AppHandle) -> AppMemory {
    let (app_bytes, webview_bytes) = crate::webview_watch::footprints(&app);
    AppMemory {
        app_bytes,
        webview_bytes,
    }
}

#[cfg(not(target_os = "macos"))]
#[tauri::command(async)]
pub fn app_memory() -> AppMemory {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing().with_memory().without_tasks(),
    );
    let own = std::process::id();
    let procs: Vec<Proc> = system
        .processes()
        .iter()
        .map(|(pid, process)| Proc {
            pid: pid.as_u32(),
            parent: process.parent().map(Pid::as_u32),
            name: process.name().to_string_lossy().into_owned(),
            bytes: process.memory(),
        })
        .collect();
    AppMemory {
        app_bytes: system
            .process(Pid::from_u32(own))
            .map_or(0, |process| process.memory()),
        webview_bytes: webview_bytes(own, &procs),
    }
}

#[cfg(not(target_os = "macos"))]
struct Proc {
    pid: u32,
    parent: Option<u32>,
    name: String,
    bytes: u64,
}

/// The memory of the web view processes (WebKitGTK's, WebView2's) `own`
/// started, and of those they started.
#[cfg(not(target_os = "macos"))]
fn webview_bytes(own: u32, procs: &[Proc]) -> Option<u64> {
    let mut found = std::collections::HashSet::from([own]);
    let mut total = None;
    loop {
        let before = found.len();
        for proc in procs {
            let webview = proc.name.starts_with("WebKit")
                || proc.name.eq_ignore_ascii_case("msedgewebview2.exe");
            let below = proc.parent.is_some_and(|parent| found.contains(&parent));
            if webview && below && found.insert(proc.pid) {
                total = Some(total.unwrap_or(0) + proc.bytes);
            }
        }
        if found.len() == before {
            return total;
        }
    }
}

#[cfg(all(test, not(target_os = "macos")))]
mod tests {
    use super::*;

    #[test]
    fn only_this_apps_web_view_processes_count() {
        let procs = [
            (12, 11, "msedgewebview2.exe", 30),
            (10, 1, "rustcode-desktop", 1),
            (11, 10, "msedgewebview2.exe", 20),
            (13, 10, "rc", 400),
            (21, 20, "WebKitWebProcess", 5_000),
        ]
        .map(|(pid, parent, name, bytes)| Proc {
            pid,
            parent: Some(parent),
            name: name.to_owned(),
            bytes,
        });
        assert_eq!(webview_bytes(10, &procs), Some(50));
        assert_eq!(webview_bytes(99, &procs), None);
    }
}
