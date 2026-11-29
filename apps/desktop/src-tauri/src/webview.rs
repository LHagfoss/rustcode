//! The native web view's frame rate (docs/desktop.md › Native frame rate) and its text helpers
//! (docs/desktop.md › Native text fields).
//!
//! WebKit's "Prefer Page Rendering Updates near 60fps" feature is on by
//! default, so on a 120 Hz (ProMotion) display a WKWebView runs
//! requestAnimationFrame, CSS animations and its rendering updates at 60 fps.
//! Safari turns it off on high-refresh displays; this does the same for the
//! app's web view. The setting is private WebKit API, reached through the
//! `_WKFeature` list, and every step checks the selector exists first, so a
//! WebKit without it leaves the web view as it was instead of crashing.
//!
//! WebKit reads it when the page is created: changed on a live web view it
//! does nothing until the page is recreated. So the main window is built here
//! (`"create": false` in tauri.conf.json) on a configuration that already has it.
//!
//! Low Power Mode is a separate cap (30 fps) WebKit applies whatever this
//! says; `display_info` reports it so the dev overlay can tell the two apart.
//!
//! Writing Tools, autocorrection and the inline text helpers are turned off on
//! that same configuration (macOS 15+) and in the app's own defaults domain for
//! the rest: the fields in this app hold prompts, paths and branch names, where
//! a system that rewrites the words is noise.

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{Emitter, Manager};

/// Event emitted when the primary app window changes after an attach or close.
pub const PRIMARY_WINDOW_EVENT: &str = "window:primary";

/// Logical offset applied to newly opened secondary windows so they cascade visibly.
const CASCADE_OFFSET: f64 = 28.0;

static NEXT_WINDOW_ID: AtomicU64 = AtomicU64::new(2);

/// What closing a window should do given the OS and how many windows are visible.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CloseAction {
    Hide,
    Close,
}

/// Generates a stable label for an additional app window.
pub(crate) fn next_window_label(counter: u64) -> String {
    format!("window-{counter}")
}

/// Decides whether closing a window should hide it (macOS last visible window) or close it.
pub(crate) fn close_action(is_macos: bool, visible_windows: usize) -> CloseAction {
    if is_macos && visible_windows <= 1 {
        CloseAction::Hide
    } else {
        CloseAction::Close
    }
}

/// Offsets a secondary window from the currently active window's outer position.
pub(crate) fn cascade_position(x: f64, y: f64) -> (f64, f64) {
    (x + CASCADE_OFFSET, y + CASCADE_OFFSET)
}

/// File name under app config dir where a window's last logical size is stored.
pub(crate) fn window_size_file_name(label: &str) -> String {
    if label == "main" {
        return "window.json".to_owned();
    }
    let safe: String = label
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
        .collect();
    if safe.is_empty() {
        "window.json".to_owned()
    } else if safe.starts_with("window-") {
        format!("{safe}.json")
    } else {
        format!("window-{safe}.json")
    }
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DisplayInfo {
    /// The refresh rate of the screen the window is on (0 when unknown).
    pub max_fps: i64,
    /// macOS Low Power Mode, under which WebKit renders at 30 fps.
    pub low_power_mode: bool,
    /// Whether the web view still prefers rendering near 60 fps (None when unknown).
    pub near_60fps: Option<bool>,
}

/// The window size as the app last closed with (docs/desktop.md), so a restart opens the same
/// shape instead of the config's default. Only the size: position, screens and fullscreen do not
/// belong to the window's own state here.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
struct WindowSize {
    width: f64,
    height: f64,
}

/// The smallest window the config allows, so a bad file cannot open something unusable.
const MIN_SIZE: (f64, f64) = (640.0, 480.0);
/// A window larger than any display is as wrong as one too small to use.
const MAX_SIZE: (f64, f64) = (8192.0, 8192.0);

fn size_file_for(app: &tauri::AppHandle, label: &str) -> Option<std::path::PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join(window_size_file_name(label)))
}

fn clamped(width: f64, height: f64) -> (f64, f64) {
    let fit = |value: f64, (min, max): (f64, f64)| {
        if value.is_finite() {
            value.clamp(min, max)
        } else {
            min
        }
    };
    (
        fit(width, (MIN_SIZE.0, MAX_SIZE.0)),
        fit(height, (MIN_SIZE.1, MAX_SIZE.1)),
    )
}

/// The size the window last had, when one was saved and it still makes sense.
fn read_size(path: &std::path::Path) -> Option<(f64, f64)> {
    let text = std::fs::read_to_string(path).ok()?;
    let saved: WindowSize = serde_json::from_str(&text).ok()?;
    Some(clamped(saved.width, saved.height))
}

fn saved_size_for(app: &tauri::AppHandle, label: &str) -> Option<(f64, f64)> {
    size_file_for(app, label)
        .and_then(|path| read_size(&path))
        .or_else(|| size_file_for(app, "main").and_then(|path| read_size(&path)))
}

fn write_window_size(app: &tauri::AppHandle, file_label: &str, window: &tauri::WebviewWindow) {
    let Ok(size) = window.inner_size() else {
        return;
    };
    let scale = window.scale_factor().unwrap_or(1.0);
    let (width, height) = clamped(
        f64::from(size.width) / scale,
        f64::from(size.height) / scale,
    );
    let (Some(path), Ok(text)) = (
        size_file_for(app, file_label),
        serde_json::to_string(&WindowSize { width, height }),
    ) else {
        return;
    };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(path, text);
}

/// Remember a specific window's size for the next launch.
pub fn remember_size_for(app: &tauri::AppHandle, label: &str) {
    let Some(window) = app.get_webview_window(label) else {
        return;
    };
    write_window_size(app, label, &window);
    if label != "main" && app.get_webview_window("main").is_none() {
        write_window_size(app, "main", &window);
    }
}

fn visible_window_count(app: &tauri::AppHandle) -> usize {
    app.webview_windows()
        .values()
        .filter(|window| window.is_visible().unwrap_or(true))
        .count()
}

fn any_other_window_focused(app: &tauri::AppHandle, except: &str) -> bool {
    app.webview_windows()
        .iter()
        .any(|(label, window)| label != except && window.is_focused().unwrap_or(false))
}

/// Returns the focused window if any, else `"main"`, else any open app window.
pub fn primary_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    let windows = app.webview_windows();
    if let Some(focused) = windows
        .values()
        .find(|window| window.is_focused().unwrap_or(false))
    {
        return Some(focused.clone());
    }
    if let Some(main) = windows.get("main") {
        return Some(main.clone());
    }
    windows.into_values().next()
}

/// Shows, unminimizes and focuses the best target window, returning it when one exists.
pub fn focus_any_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    let window = primary_window(app)?;
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    Some(window)
}

/// Builds an app window from the main window's tauri.conf.json template with full refresh rate.
pub fn build_window(app: &tauri::AppHandle, label: &str) -> tauri::Result<tauri::WebviewWindow> {
    let mut config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .cloned()
        .unwrap_or_default();
    config.label = label.to_owned();
    config.create = false;
    let anchor = (label != "main").then(|| primary_window(app)).flatten();
    let mut builder = tauri::WebviewWindowBuilder::from_config(app, &config)?;
    if let Some((width, height)) = saved_size_for(app, label) {
        builder = builder.inner_size(width, height);
    }
    if let Some((anchor_window, pos)) = anchor.and_then(|w| w.outer_position().ok().map(|p| (w, p)))
    {
        let scale = anchor_window.scale_factor().unwrap_or(1.0);
        let (x, y) = cascade_position(f64::from(pos.x) / scale, f64::from(pos.y) / scale);
        builder = builder.position(x, y);
    }
    #[cfg(target_os = "macos")]
    macos::quiet_text_helpers();
    #[cfg(target_os = "macos")]
    let builder = match macos::window_configuration() {
        Some(configuration) => builder.with_webview_configuration(configuration),
        None => builder,
    };
    let window = builder.build()?;
    apply_material(&window);
    let handle = app.clone();
    let window_label = label.to_owned();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::Focused(focused) = event {
            if let Some(machines) = handle.try_state::<Arc<crate::machines::Machines>>() {
                let foreground = *focused || any_other_window_focused(&handle, &window_label);
                machines.set_foreground(foreground);
            }
        }
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            remember_size_for(&handle, &window_label);
            let visible = visible_window_count(&handle);
            if close_action(cfg!(target_os = "macos"), visible) == CloseAction::Hide {
                api.prevent_close();
                if let Some(window) = handle.get_webview_window(&window_label) {
                    let _ = window.hide();
                }
            }
        }
        if let tauri::WindowEvent::Destroyed = event {
            if let Some(machines) = handle.try_state::<Arc<crate::machines::Machines>>() {
                machines.detach_window(&window_label, None);
            }
            let next_primary = handle
                .try_state::<Arc<crate::engine::Engine>>()
                .and_then(|engine| engine.detach(&window_label));
            if let Some(primary) = next_primary {
                let _ = handle.emit(PRIMARY_WINDOW_EVENT, primary);
            }
        }
    });
    Ok(window)
}

/// Builds the initial main window at startup.
pub fn build_main_window(app: &tauri::App) -> tauri::Result<tauri::WebviewWindow> {
    build_window(app.handle(), "main")
}

/// Opens a new additional window connected to the same local engine and focuses it.
pub fn create_window(app: &tauri::AppHandle) -> Result<String, String> {
    let mut label = next_window_label(NEXT_WINDOW_ID.fetch_add(1, Ordering::Relaxed));
    while app.get_webview_window(&label).is_some() {
        label = next_window_label(NEXT_WINDOW_ID.fetch_add(1, Ordering::Relaxed));
    }
    let window = build_window(app, &label).map_err(|error| error.to_string())?;
    let _ = window.show();
    let _ = window.set_focus();
    Ok(label)
}

/// Command to open an additional RustCode app window.
#[tauri::command]
pub fn open_new_window(app: tauri::AppHandle) -> Result<String, String> {
    create_window(&app)
}

/// Returns the label of the current primary window attached to the local engine.
#[tauri::command]
pub fn primary_window_label(
    engine: tauri::State<'_, Arc<crate::engine::Engine>>,
) -> Option<String> {
    engine.primary_window()
}

/// Shows an existing window (preferring focused or main) or recreates main when none exist.
pub fn show_main_window(app: &tauri::AppHandle) {
    if focus_any_window(app).is_none() {
        let _ = build_window(app, "main");
    }
}

/// The switches that take WebKitGTK's accelerated compositing away, and with it every
/// `backdrop-filter`. They are set to get past a driver or a Wayland session that freezes (Settings
/// › Diagnostics lists them): a web view with one on still answers `CSS.supports("backdrop-filter",
/// …)` with yes and paints no blur, so the page cannot tell by itself (lib/transparency.ts).
const COMPOSITING_OFF: &[&str] = &["WEBKIT_DISABLE_COMPOSITING_MODE"];

/// Whether the web view paints the glass's blur, read from its environment (`std::env::var`).
fn blurs(env: impl Fn(&str) -> Option<String>) -> bool {
    !COMPOSITING_OFF
        .iter()
        .any(|key| matches!(env(key).as_deref(), Some(value) if !value.is_empty() && value != "0"))
}

/// Whether the web view can paint the shared glass's `backdrop-filter` (index.css `glass-filter`).
/// Only Linux can answer no: WebKitGTK draws the filter with the GPU's compositor, and a switch in
/// its environment takes that away. Off Linux the engine draws it, and a web view that has no such
/// property at all is `lib/transparency.ts`'s own question (`CSS.supports`).
#[tauri::command]
pub fn webview_blur() -> bool {
    if cfg!(target_os = "linux") {
        blurs(|key| std::env::var(key).ok())
    } else {
        true
    }
}

/// Whether the window's backdrop material (Mica) took, for the page to let it show through.
static MATERIAL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Windows 11's Mica behind the sidebar (docs/design.md › Platforms). The window is transparent in
/// `tauri.windows.conf.json`, so the page stays opaque until `window_material` says the material is
/// on: Windows 10 has no Mica, and its window would show the desktop through the sidebar.
/// `window_vibrancy::apply_mica` rather than `set_effects`, which returns Ok where nothing took.
#[cfg(target_os = "windows")]
fn apply_material(window: &tauri::WebviewWindow) {
    let applied = window_vibrancy::apply_mica(window, None).is_ok();
    MATERIAL.fetch_or(applied, std::sync::atomic::Ordering::Relaxed);
}

/// Only Windows applies a material here; macOS's comes from `windowEffects` in `tauri.conf.json`.
#[cfg(not(target_os = "windows"))]
fn apply_material(_window: &tauri::WebviewWindow) {}

/// What `window_material` answers for whether the material took.
fn material_name(applied: bool) -> &'static str {
    if applied {
        "mica"
    } else {
        "none"
    }
}

/// `"mica"` when the Windows window has its material, else `"none"` (lib/material.ts).
#[tauri::command]
pub fn window_material() -> &'static str {
    material_name(MATERIAL.load(std::sync::atomic::Ordering::Relaxed))
}

/// The theme a mode asks the window for: `None` follows the system.
fn theme_for(mode: Option<&str>) -> Option<tauri::Theme> {
    match mode {
        Some("dark") => Some(tauri::Theme::Dark),
        Some("light") => Some(tauri::Theme::Light),
        _ => None,
    }
}

/// Gives the window the app's own light or dark mode, so the `sidebar` vibrancy behind the page
/// (tauri.conf.json), or Windows' Mica, is drawn in the tone the sidebar is tinted with
/// (lib/material.ts). `None` follows the system again. Linux has no material; there this does nothing.
#[tauri::command]
pub fn window_theme(window: tauri::WebviewWindow, mode: Option<String>) {
    if cfg!(any(target_os = "macos", target_os = "windows")) {
        let _ = window.set_theme(theme_for(mode.as_deref()));
    }
}

/// Save the window's size on quit too, for a quit that does not come from closing the window.
pub fn remember_size_on_exit(handle: &tauri::AppHandle) {
    if handle.get_webview_window("main").is_some() {
        remember_size_for(handle, "main");
    } else if let Some(window) = primary_window(handle) {
        write_window_size(handle, "main", &window);
    }
}

/// The display's refresh rate, Low Power Mode and the web view's frame-rate preference.
#[tauri::command(async)]
pub fn display_info(window: tauri::WebviewWindow) -> DisplayInfo {
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = std::sync::mpsc::channel();
        let ns_window = window.ns_window().map(|w| w as usize).unwrap_or(0);
        let _ = window.with_webview(move |webview| {
            // SAFETY: both pointers are live AppKit/WebKit objects, read on the main thread.
            let info = unsafe {
                DisplayInfo {
                    max_fps: macos::screen_max_fps(ns_window as *mut _),
                    low_power_mode: macos::low_power_mode(),
                    near_60fps: macos::near_60fps(webview.inner().cast()),
                }
            };
            let _ = tx.send(info);
        });
        rx.recv_timeout(std::time::Duration::from_secs(2))
            .unwrap_or_default()
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        DisplayInfo::default()
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Sel};
    use objc2::{msg_send, sel, MainThreadMarker};
    use objc2_web_kit::WKWebViewConfiguration;
    use std::ffi::CStr;

    const FEATURE: &CStr = c"PreferPageRenderingUpdatesNear60FPSEnabled";

    /// `NSWritingToolsBehaviorNone`: Writing Tools ignores the field instead of offering itself on
    /// the selection's context menu (macOS 15+). An `NSInteger`, so `isize`.
    const WRITING_TOOLS_NONE: isize = -1;

    /// The macOS text helpers no field in this app keeps, named once so `quiet_text_helpers` cannot
    /// miss one: autocorrect (`NSAutomaticSpellingCorrectionEnabled`), automatic capitalisation,
    /// smart quotes, dashes and the double-space period, Text Replacement, inline predictions
    /// (Apple Intelligence's completion in the field), and WebKit's own spell and grammar checking,
    /// which draws the red underline and its suggestion.
    pub(crate) const TEXT_HELPERS_OFF: &[&CStr] = &[
        c"NSAutomaticCapitalizationEnabled",
        c"NSAutomaticDashSubstitutionEnabled",
        c"NSAutomaticInlinePredictionEnabled",
        c"NSAutomaticPeriodSubstitutionEnabled",
        c"NSAutomaticQuoteSubstitutionEnabled",
        c"NSAutomaticSpellingCorrectionEnabled",
        c"NSAutomaticTextReplacementEnabled",
        c"WebAutomaticSpellingCorrectionEnabled",
        c"WebAutomaticTextReplacementEnabled",
        c"WebContinuousSpellCheckingEnabled",
        c"WebGrammarCheckingEnabled",
    ];

    unsafe fn responds(object: *mut AnyObject, selector: Sel) -> bool {
        !object.is_null() && msg_send![object, respondsToSelector: selector]
    }

    /// A main window configuration with the 60 fps preference off and Writing Tools off (None
    /// off the main thread, when this WebKit has no such feature, or on a macOS without
    /// Writing Tools).
    pub fn window_configuration() -> Option<Retained<WKWebViewConfiguration>> {
        let mtm = MainThreadMarker::new()?;
        // SAFETY: a new configuration, on the main thread; every call below checks its selector.
        unsafe {
            let configuration = WKWebViewConfiguration::new(mtm);
            quiet_writing_tools(Retained::as_ptr(&configuration) as *mut AnyObject);
            let prefs = Retained::as_ptr(&configuration.preferences()) as *mut AnyObject;
            if let Some((prefs, feature)) = feature(prefs) {
                let _: () = msg_send![prefs, _setEnabled: false, forFeature: feature];
            }
            Some(configuration)
        }
    }

    /// Writing Tools off for the fields this web view draws (`writingToolsBehavior`, macOS 15+).
    unsafe fn quiet_writing_tools(configuration: *mut AnyObject) {
        if !responds(configuration, sel!(setWritingToolsBehavior:)) {
            return;
        }
        let _: () = msg_send![configuration, setWritingToolsBehavior: WRITING_TOOLS_NONE];
    }

    /// Turns the system's text helpers off in the app's own defaults domain. WebKit reads these when
    /// it creates an editor, so this runs before the window exists. `setBool:forKey:` returns
    /// nothing, so a write that a sandbox keeps inside the container rather than in the app's plist
    /// is not something this can see: the attributes on the fields are what remains.
    pub fn quiet_text_helpers() {
        // SAFETY: NSUserDefaults and NSString are always present on macOS, and each is checked.
        unsafe {
            let Some(defaults_class) = AnyClass::get(c"NSUserDefaults") else {
                return;
            };
            let defaults: *mut AnyObject = msg_send![defaults_class, standardUserDefaults];
            if defaults.is_null() {
                return;
            }
            for key in TEXT_HELPERS_OFF {
                let Some(ns_key) = nsstring(key) else {
                    continue;
                };
                // The app's own domain: `standardUserDefaults`, never the global one another app
                // would see.
                let _: () = msg_send![defaults, setBool: false, forKey: ns_key];
            }
        }
    }

    /// An `NSString` for a NUL-terminated key (None when there is no `NSString` class).
    unsafe fn nsstring(text: &CStr) -> Option<*mut AnyObject> {
        let class = AnyClass::get(c"NSString")?;
        let string: *mut AnyObject = msg_send![class, stringWithUTF8String: text.as_ptr()];
        (!string.is_null()).then_some(string)
    }

    /// The WKPreferences of a web view's configuration.
    unsafe fn preferences(web_view: *mut AnyObject) -> *mut AnyObject {
        if !responds(web_view, sel!(configuration)) {
            return std::ptr::null_mut();
        }
        let config: *mut AnyObject = msg_send![web_view, configuration];
        if !responds(config, sel!(preferences)) {
            return std::ptr::null_mut();
        }
        msg_send![config, preferences]
    }

    /// The preferences and the `_WKFeature` for the 60 fps preference (None when this WebKit has
    /// no such feature, which leaves the preference as it was).
    unsafe fn feature(prefs: *mut AnyObject) -> Option<(*mut AnyObject, *mut AnyObject)> {
        let class = AnyClass::get(c"WKPreferences")?;
        let class_object = class as *const AnyClass as *mut AnyObject;
        if !responds(class_object, sel!(_features))
            || !responds(prefs, sel!(_setEnabled:forFeature:))
            || !responds(prefs, sel!(_isEnabledForFeature:))
        {
            return None;
        }
        let features: *mut AnyObject = msg_send![class, _features];
        if features.is_null() {
            return None;
        }
        let count: usize = msg_send![features, count];
        for i in 0..count {
            let item: *mut AnyObject = msg_send![features, objectAtIndex: i];
            if !responds(item, sel!(key)) {
                continue;
            }
            let key: *mut AnyObject = msg_send![item, key];
            if !responds(key, sel!(UTF8String)) {
                continue;
            }
            let chars: *const std::ffi::c_char = msg_send![key, UTF8String];
            if !chars.is_null() && CStr::from_ptr(chars) == FEATURE {
                return Some((prefs, item));
            }
        }
        None
    }

    pub unsafe fn near_60fps(web_view: *mut AnyObject) -> Option<bool> {
        let (prefs, feature) = feature(preferences(web_view))?;
        Some(msg_send![prefs, _isEnabledForFeature: feature])
    }

    pub unsafe fn low_power_mode() -> bool {
        let Some(class) = AnyClass::get(c"NSProcessInfo") else {
            return false;
        };
        let info: *mut AnyObject = msg_send![class, processInfo];
        responds(info, sel!(isLowPowerModeEnabled)) && msg_send![info, isLowPowerModeEnabled]
    }

    pub unsafe fn screen_max_fps(ns_window: *mut AnyObject) -> i64 {
        if !responds(ns_window, sel!(screen)) {
            return 0;
        }
        let screen: *mut AnyObject = msg_send![ns_window, screen];
        if !responds(screen, sel!(maximumFramesPerSecond)) {
            return 0;
        }
        let fps: isize = msg_send![screen, maximumFramesPerSecond];
        fps as i64
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_material_is_only_announced_when_it_took() {
        assert_eq!(material_name(true), "mica");
        assert_eq!(material_name(false), "none");
    }

    fn temp(name: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("rustcode-window-{}-{name}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        dir.join("window.json")
    }

    #[test]
    fn a_saved_size_is_read_back() {
        let path = temp("round-trip");
        std::fs::write(&path, r#"{"width":1512.0,"height":945.0}"#).unwrap();
        assert_eq!(read_size(&path), Some((1512.0, 945.0)));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn a_size_too_small_or_nonsense_is_clamped_or_ignored() {
        let path = temp("small");
        std::fs::write(&path, r#"{"width":100.0,"height":50.0}"#).unwrap();
        assert_eq!(read_size(&path), Some((640.0, 480.0)));
        std::fs::write(&path, r#"{"width":999999.0,"height":999999.0}"#).unwrap();
        assert_eq!(read_size(&path), Some((8192.0, 8192.0)));
        std::fs::write(&path, "not json").unwrap();
        assert_eq!(read_size(&path), None);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_missing_file_is_no_size() {
        assert_eq!(read_size(&temp("missing")), None);
    }

    // The keys the app turns off in its own defaults domain, each named once, and the ones a
    // complaint about the system rewriting a prompt comes down to.
    #[cfg(target_os = "macos")]
    #[test]
    fn every_text_helper_is_turned_off_once() {
        let keys: Vec<&str> = macos::TEXT_HELPERS_OFF
            .iter()
            .map(|key| key.to_str().unwrap())
            .collect();
        for named in [
            "NSAutomaticSpellingCorrectionEnabled",
            "NSAutomaticCapitalizationEnabled",
            "NSAutomaticTextReplacementEnabled",
            "NSAutomaticQuoteSubstitutionEnabled",
            "NSAutomaticDashSubstitutionEnabled",
            "NSAutomaticInlinePredictionEnabled",
            "WebContinuousSpellCheckingEnabled",
        ] {
            assert!(keys.contains(&named), "{named} is not turned off");
        }
        let mut unique = keys.clone();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), keys.len(), "a key is listed twice");
    }

    // The page's mode picks the window's theme; anything else follows the system.
    #[test]
    fn a_mode_picks_the_window_theme() {
        assert_eq!(theme_for(Some("dark")), Some(tauri::Theme::Dark));
        assert_eq!(theme_for(Some("light")), Some(tauri::Theme::Light));
        assert_eq!(theme_for(Some("system")), None);
        assert_eq!(theme_for(None), None);
    }

    // Linux's WebKitGTK paints `backdrop-filter` with accelerated compositing only, and these are
    // the switches that turn it off: the page takes the solid glass instead (lib/transparency.ts).
    #[test]
    fn a_compositing_switch_takes_the_blur_away() {
        assert!(blurs(|_| None));
        assert!(blurs(|key| {
            (key == "WEBKIT_DISABLE_COMPOSITING_MODE").then(|| "0".to_string())
        }));
        assert!(!blurs(|key| {
            (key == "WEBKIT_DISABLE_COMPOSITING_MODE").then(|| "1".to_string())
        }));
        // Only WebKit's compositing switch counts: the DMABUF renderer falls back to another GL
        // path and keeps compositing on.
        assert!(blurs(|key| {
            (key == "WEBKIT_DISABLE_DMABUF_RENDERER").then(|| "1".to_string())
        }));
    }

    #[test]
    fn closing_last_macos_window_hides_while_extra_windows_close() {
        assert_eq!(close_action(true, 1), CloseAction::Hide);
        assert_eq!(close_action(true, 0), CloseAction::Hide);
        assert_eq!(close_action(true, 2), CloseAction::Close);
        assert_eq!(close_action(false, 1), CloseAction::Close);
        assert_eq!(close_action(false, 2), CloseAction::Close);
    }

    #[test]
    fn secondary_window_labels_sizes_and_cascade_positions_are_stable() {
        assert_eq!(next_window_label(2), "window-2");
        assert_eq!(window_size_file_name("main"), "window.json");
        assert_eq!(window_size_file_name("window-2"), "window-2.json");
        assert_eq!(cascade_position(100.0, 80.0), (128.0, 108.0));
    }
}
