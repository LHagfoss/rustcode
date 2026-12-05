//! iOS Simulators through Xcode's `simctl`, with touches, typing and buttons
//! through AXe.

use super::{AXE_INSTALL, BOOT, Device, Input, Platform, QUICK, run, scaled};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

const XCRUN: &str = "/usr/bin/xcrun";
const RUNTIME_PREFIX: &str = "com.apple.CoreSimulator.SimRuntime.";

/// A simulator UDID: 36 characters of hex digits in 8-4-4-4-12 groups.
pub(super) fn is_udid(id: &str) -> bool {
    let groups: Vec<&str> = id.split('-').collect();
    groups.len() == 5
        && groups
            .iter()
            .zip([8, 4, 4, 4, 12])
            .all(|(group, len)| group.len() == len && group.bytes().all(|b| b.is_ascii_hexdigit()))
}

pub(super) async fn available() -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Err("iOS Simulators need a Mac with Xcode; pair one to use its simulators".into());
    }
    if !Path::new(XCRUN).is_file() {
        return Err("Xcode is not installed on this Mac".into());
    }
    run(Path::new(XCRUN), &["--find", "simctl"], QUICK)
        .await
        .map(|_| ())
        .map_err(|_| {
            "Xcode's simulator tools were not found: install Xcode, open it once, and select it with `xcode-select`".into()
        })
}

/// AXe from the PATH or a Homebrew prefix; an app started from the Dock
/// does not inherit the shell's PATH.
pub(super) fn xcrun_present() -> bool {
    cfg!(target_os = "macos") && Path::new(XCRUN).exists()
}

pub(super) fn axe_path() -> Option<PathBuf> {
    let found = crate::platform::resolve_bin("axe");
    found.is_absolute().then_some(found)
}

async fn simctl(args: &[&str], limit: Duration) -> Result<Vec<u8>, String> {
    let mut all = vec!["simctl"];
    all.extend_from_slice(args);
    run(Path::new(XCRUN), &all, limit).await
}

async fn axe(args: &[&str]) -> Result<(), String> {
    let path = axe_path().ok_or_else(|| {
        format!("Touches and typing on iOS Simulators need AXe. Install it with `{AXE_INSTALL}`.")
    })?;
    run(&path, args, Duration::from_secs(60)).await.map(|_| ())
}

pub(super) async fn devices() -> Result<Vec<Device>, String> {
    let output = simctl(&["list", "devices", "available", "-j"], QUICK).await?;
    let value: Value = serde_json::from_slice(&output)
        .map_err(|error| format!("simctl listed devices in an unexpected form: {error}"))?;
    Ok(parse_devices(&value))
}

/// The iOS and iPadOS simulators in `simctl list devices -j` output.
pub(super) fn parse_devices(value: &Value) -> Vec<Device> {
    let Some(runtimes) = value["devices"].as_object() else {
        return Vec::new();
    };
    runtimes
        .iter()
        .filter_map(|(key, list)| Some((runtime_label(key)?, list.as_array()?)))
        .flat_map(|(runtime, list)| {
            list.iter().filter_map(move |entry| {
                if entry["isAvailable"].as_bool() == Some(false) {
                    return None;
                }
                Some(Device {
                    id: entry["udid"].as_str()?.to_owned(),
                    name: entry["name"].as_str()?.to_owned(),
                    platform: Platform::Ios,
                    runtime: runtime.clone(),
                    booted: entry["state"].as_str() == Some("Booted"),
                    physical: false,
                })
            })
        })
        .collect()
}

/// `iOS 18.2` for `com.apple.CoreSimulator.SimRuntime.iOS-18-2`; `None` for
/// watchOS, tvOS and visionOS runtimes.
pub(super) fn runtime_label(key: &str) -> Option<String> {
    let rest = key.strip_prefix(RUNTIME_PREFIX)?;
    let version = rest.strip_prefix("iOS-")?;
    Some(format!("iOS {}", version.replace('-', ".")))
}

pub(super) async fn boot(udid: &str) -> Result<(), String> {
    simctl(&["bootstatus", udid, "-b"], BOOT).await.map(|_| ())
}

pub(super) async fn shutdown(udid: &str) -> Result<(), String> {
    match simctl(&["shutdown", udid], QUICK).await {
        Err(error) if error.contains("current state: Shutdown") => Ok(()),
        other => other.map(|_| ()),
    }
}

pub(super) async fn screenshot(udid: &str) -> Result<Vec<u8>, String> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let path = std::env::temp_dir().join(format!(
        "rustcode-simulator-{}-{}.png",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let target = path.to_string_lossy().into_owned();
    let taken = simctl(&["io", udid, "screenshot", "--type=png", &target], QUICK).await;
    let read = taken.and_then(|_| {
        std::fs::read(&path).map_err(|error| format!("Could not read the screenshot: {error}"))
    });
    let _ = std::fs::remove_file(&path);
    read
}

/// The simulator's scale for a screen whose shorter side is `short` pixels:
/// iPhones from 1080 to 1320 pixels wide are 3x, every other iPhone and
/// every iPad 2x.
pub(super) fn scale_for(short: u32) -> f64 {
    if (1080..=1320).contains(&short) {
        3.0
    } else {
        2.0
    }
}

/// The AXe arguments for one input on a screen `size` pixels big.
pub(super) fn axe_args(udid: &str, size: (u32, u32), input: &Input) -> Result<Vec<String>, String> {
    let scale = scale_for(size.0.min(size.1));
    let (width, height) = (size.0 as f64 / scale, size.1 as f64 / scale);
    let x = |fraction: f64| scaled(fraction, width);
    let y = |fraction: f64| scaled(fraction, height);
    let seconds = |ms: u64| format!("{:.2}", ms as f64 / 1000.0);
    let mut args: Vec<String> = match input {
        Input::Tap { x: px, y: py } => vec!["tap".into(), "-x".into(), x(*px), "-y".into(), y(*py)],
        Input::LongPress {
            x: px,
            y: py,
            duration_ms,
        } => vec![
            "touch".into(),
            "-x".into(),
            x(*px),
            "-y".into(),
            y(*py),
            "--down".into(),
            "--up".into(),
            "--delay".into(),
            seconds(duration_ms.unwrap_or(800)),
        ],
        Input::Swipe {
            x: sx,
            y: sy,
            end_x,
            end_y,
            duration_ms,
        } => vec![
            "swipe".into(),
            "--start-x".into(),
            x(*sx),
            "--start-y".into(),
            y(*sy),
            "--end-x".into(),
            x(*end_x),
            "--end-y".into(),
            y(*end_y),
            "--duration".into(),
            seconds(duration_ms.unwrap_or(300)),
        ],
        Input::Type { text } => {
            return Ok(vec![
                "type".into(),
                "--udid".into(),
                udid.into(),
                "--".into(),
                text.clone(),
            ]);
        }
        Input::Key { key } => vec!["key".into(), hid_key(key)?.to_string()],
        Input::Button { button } => vec!["button".into(), axe_button(button)?.into()],
    };
    args.extend(["--udid".into(), udid.into()]);
    Ok(args)
}

/// The USB HID usage AXe sends for a key name.
fn hid_key(key: &str) -> Result<u8, String> {
    Ok(match key {
        "return" => 40,
        "escape" => 41,
        "delete" => 42,
        "tab" => 43,
        "space" => 44,
        "right" => 79,
        "left" => 80,
        "down" => 81,
        "up" => 82,
        other => return Err(format!("unknown key {other:?}")),
    })
}

fn axe_button(button: &str) -> Result<&'static str, String> {
    match button {
        "home" => Ok("home"),
        "lock" => Ok("lock"),
        "back" | "recents" => Err(format!(
            "{button} is an Android button; on iOS swipe instead"
        )),
        other => Err(format!("iOS Simulators have no {other} button input")),
    }
}

pub(super) async fn input(udid: &str, size: (u32, u32), input: &Input) -> Result<(), String> {
    let args = axe_args(udid, size, input)?;
    let borrowed: Vec<&str> = args.iter().map(String::as_str).collect();
    axe(&borrowed).await
}

/// The simulator's accessibility tree as AXe's `describe-ui` JSON, its
/// frames in points.
pub(super) async fn describe(udid: &str) -> Result<Value, String> {
    let path = axe_path().ok_or_else(|| {
        format!("Reading an iOS Simulator's screen needs AXe. Install it with `{AXE_INSTALL}`.")
    })?;
    let output = run(&path, &["describe-ui", "--udid", udid], QUICK).await?;
    serde_json::from_slice(&output)
        .map_err(|error| format!("AXe described the screen in something other than JSON: {error}"))
}

/// Open `url` on the simulator, in Safari or the app that claims it.
pub(super) async fn open_url(udid: &str, url: &str) -> Result<(), String> {
    simctl(&["openurl", udid, url], QUICK).await.map(|_| ())
}

/// Launch the installed app with bundle id `app`.
pub(super) async fn launch(udid: &str, app: &str) -> Result<(), String> {
    simctl(&["launch", udid, app], QUICK).await.map(|_| ())
}
