//! OS-level shell hardening at desktop startup and runtime:
//! raising the Unix open-file soft limit before spawning harnesses,
//! guarding Linux WebKitGTK against COLRv1 emoji font aborts,
//! restricting Linux webview data directory permissions to owner-only,
//! and auto-reloading macOS WKWebView when its WebContent process terminates.

use std::collections::HashMap;

/// Window during which repeated WKWebView content-process crashes count toward the reload budget.
pub const WEB_CRASH_WINDOW_MS: u64 = 60_000;
/// Maximum automatic reloads per webview inside [`WEB_CRASH_WINDOW_MS`].
pub const MAX_WEB_RELOADS: usize = 3;

#[cfg(any(target_os = "linux", test))]
const COLRV1_FONTCONFIG_XML: &str = r#"<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <include ignore_missing="yes">/etc/fonts/fonts.conf</include>
  <selectfont><rejectfont><glob>*COLRv1*.ttf</glob></rejectfont></selectfont>
</fontconfig>
"#;

/// Prepares process-level OS limits and environment before Tauri/WebKit initializes.
/// Must run once at startup while the process is still single-threaded.
pub fn prepare_process() {
    raise_open_file_limit();
    #[cfg(target_os = "linux")]
    hide_colrv1_fonts();
}

/// Raises the Unix `RLIMIT_NOFILE` soft limit so macOS Finder launches do not hit FD exhaustion
/// when running multiple harnesses, MCP servers, and file watchers concurrently.
pub fn raise_open_file_limit() {
    #[cfg(unix)]
    {
        let mut limit = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
            eprintln!(
                "rustcode: could not read open-file limit: {}",
                std::io::Error::last_os_error()
            );
            return;
        }
        let targets = open_file_targets(limit.rlim_cur, limit.rlim_max);
        let raised = targets.iter().any(|target| {
            let wanted = libc::rlimit {
                rlim_cur: *target,
                rlim_max: limit.rlim_max,
            };
            unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &wanted) == 0 }
        });
        if !raised && !targets.is_empty() {
            eprintln!(
                "rustcode: could not raise open-file limit from {}: {}",
                limit.rlim_cur,
                std::io::Error::last_os_error()
            );
        }
    }
}

#[cfg(unix)]
fn open_file_targets(soft: libc::rlim_t, hard: libc::rlim_t) -> Vec<libc::rlim_t> {
    std::iter::successors(Some(hard.min(65_536)), |target| Some(target / 2))
        .take_while(|target| *target > soft)
        .collect()
}

/// Points `FONTCONFIG_FILE` at a cache config rejecting COLRv1 emoji fonts on Linux,
/// preventing WebKitGTK aborts when encountering COLRv1 glyphs.
#[cfg(target_os = "linux")]
fn hide_colrv1_fonts() {
    use std::path::PathBuf;
    if std::env::var_os("FONTCONFIG_FILE").is_some() {
        return;
    }
    let Some(base) = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".cache")))
    else {
        return;
    };
    let dir = base.join("rustcode-desktop");
    let file = dir.join("fonts.conf");
    if std::fs::create_dir_all(&dir)
        .and_then(|_| std::fs::write(&file, COLRV1_FONTCONFIG_XML))
        .is_ok()
    {
        std::env::set_var("FONTCONFIG_FILE", &file);
    }
}

/// Ensures the Linux webview local-data directory exists with owner-only (`0700`) permissions,
/// refusing to follow a symlink at the target path.
#[cfg(target_os = "linux")]
pub fn harden_webview_data_dir(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Ok(dir) = app.path().app_local_data_dir() {
        let _ = restrict_dir_mode(&dir);
    }
}

/// No-op outside Linux where webview storage is already sandboxed by the OS profile.
#[cfg(not(target_os = "linux"))]
pub fn harden_webview_data_dir(_app: &tauri::AppHandle) {}

#[cfg(any(target_os = "linux", all(test, unix)))]
fn restrict_dir_mode(dir: &std::path::Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    match std::fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
                return Ok(());
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir_all(dir)?;
        }
        Err(err) => return Err(err),
    }
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn in_crash_window(at_ms: u64, now_ms: u64) -> bool {
    at_ms <= now_ms && now_ms - at_ms < WEB_CRASH_WINDOW_MS
}

/// Computes the retained termination timestamps and whether the webview should auto-reload.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(crate) fn should_reload_webview(history: &[u64], now_ms: u64) -> (Vec<u64>, bool) {
    let mut recent: Vec<u64> = history
        .iter()
        .copied()
        .filter(|at_ms| in_crash_window(*at_ms, now_ms))
        .collect();
    let reload = recent.len() < MAX_WEB_RELOADS;
    recent.push(now_ms);
    (recent, reload)
}

/// Tracks per-webview content-process terminations, pruning stale entries outside the window.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(crate) fn record_termination(
    budgets: &mut HashMap<String, Vec<u64>>,
    label: &str,
    now_ms: u64,
) -> bool {
    budgets.retain(|_, history| history.iter().any(|at_ms| in_crash_window(*at_ms, now_ms)));
    let history = budgets.entry(label.to_owned()).or_default();
    let (next, reload) = should_reload_webview(history, now_ms);
    *history = next;
    reload
}

#[cfg(target_os = "macos")]
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .and_then(|duration| u64::try_from(duration.as_millis()).ok())
        .unwrap_or(0)
}

/// Reloads a macOS WKWebView when its WebContent process terminates unexpectedly,
/// offering a full app restart if the primary window keeps crashing past the reload budget.
#[cfg(target_os = "macos")]
pub fn on_web_content_process_terminate(webview: &tauri::Webview) {
    use std::sync::Mutex;
    static BUDGETS: Mutex<Option<HashMap<String, Vec<u64>>>> = Mutex::new(None);
    let label = webview.label().to_owned();
    let now = now_ms();
    let reload = {
        let mut guard = BUDGETS.lock().unwrap_or_else(|poison| poison.into_inner());
        record_termination(guard.get_or_insert_with(HashMap::new), &label, now)
    };
    if reload {
        eprintln!("rustcode: webview {label:?} content process terminated; reloading");
        if let Err(error) = webview.reload() {
            eprintln!("rustcode: could not reload webview {label:?}: {error}");
        }
    } else {
        eprintln!(
            "rustcode: webview {label:?} content process kept terminating; reload budget exhausted"
        );
        if label == "main" {
            offer_restart(tauri::Manager::app_handle(webview));
        }
    }
}

#[cfg(target_os = "macos")]
fn offer_restart(app: &tauri::AppHandle) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let handle = app.clone();
    app.dialog()
        .message("RustCode's window process stopped unexpectedly several times. Restarting usually recovers it, but interrupts active turns.")
        .title("RustCode needs to restart")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Restart RustCode".into(),
            "Not Now".into(),
        ))
        .show(move |restart| {
            if restart {
                handle.request_restart();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reload_budget_stops_at_limit_and_recovers_after_window() {
        let mut history = Vec::new();
        let mut decisions = Vec::new();
        for at in [0, 1_000, 2_000, 3_000] {
            let (next, reload) = should_reload_webview(&history, at);
            history = next;
            decisions.push(reload);
        }
        assert_eq!(decisions, [true, true, true, false]);
        let (_, recovered) = should_reload_webview(&history, 3_000 + WEB_CRASH_WINDOW_MS);
        assert!(recovered);
    }

    #[test]
    fn record_termination_isolates_labels_and_prunes_stale_entries() {
        let mut budgets = HashMap::new();
        assert!(record_termination(&mut budgets, "main", 1_000));
        assert!(record_termination(&mut budgets, "window-2", 2_000));
        assert!(record_termination(&mut budgets, "main", 3_000));
        assert!(record_termination(&mut budgets, "main", 4_000));
        assert!(!record_termination(&mut budgets, "main", 5_000));
        assert!(record_termination(&mut budgets, "window-2", 5_000));

        assert!(record_termination(
            &mut budgets,
            "window-3",
            5_000 + WEB_CRASH_WINDOW_MS
        ));
        assert!(!budgets.contains_key("main"));
        assert!(!budgets.contains_key("window-2"));
        assert!(budgets.contains_key("window-3"));
    }

    #[test]
    fn colrv1_fontconfig_rejects_colrv1_glob() {
        assert!(COLRV1_FONTCONFIG_XML.contains("*COLRv1*.ttf"));
        assert!(COLRV1_FONTCONFIG_XML.contains("<rejectfont>"));
    }

    #[test]
    fn tauri_csp_locks_object_and_base_uri_without_unsafe_eval() {
        let raw = include_str!("../tauri.conf.json");
        let parsed: serde_json::Value = serde_json::from_str(raw).expect("valid tauri.conf.json");
        let csp = parsed["app"]["security"]["csp"]
            .as_str()
            .expect("csp present");
        assert!(csp.contains("object-src 'none'"));
        assert!(csp.contains("base-uri 'self'"));
        assert!(csp.contains("frame-src rcui: http://rcui.localhost"));
        assert!(!csp.contains("'unsafe-eval'"));
    }

    #[cfg(unix)]
    #[test]
    fn open_file_targets_halve_from_hard_cap_without_lowering_soft() {
        assert_eq!(
            open_file_targets(256, libc::RLIM_INFINITY)[..2],
            [65_536, 32_768]
        );
        assert_eq!(open_file_targets(256, 1_024), [1_024, 512]);
        assert!(open_file_targets(65_536, libc::RLIM_INFINITY).is_empty());
        assert!(open_file_targets(70_000, 80_000).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn restrict_dir_mode_sets_owner_only_and_ignores_symlinks() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("rustcode-shell-hardening-{unique}"));
        let target = root.join("webview");
        restrict_dir_mode(&target).expect("creates and restricts dir");
        let mode = std::fs::metadata(&target).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);

        let real = root.join("real");
        std::fs::create_dir_all(&real).unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o755)).unwrap();
        let link = root.join("link");
        symlink(&real, &link).unwrap();
        restrict_dir_mode(&link).expect("skips symlink");
        let real_mode = std::fs::metadata(&real).unwrap().permissions().mode() & 0o777;
        assert_eq!(real_mode, 0o755);

        let _ = std::fs::remove_dir_all(&root);
    }
}
