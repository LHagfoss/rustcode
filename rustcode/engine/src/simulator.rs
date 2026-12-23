//! iOS Simulators and Android emulators on this machine, for the app's
//! Simulator panel and for agents (`docs/simulators.md`).
//!
//! iOS uses Xcode's `simctl` to list, boot and capture devices and AXe (an
//! optional Homebrew CLI on Apple's simulator HID interface) for touches,
//! typing and buttons, so it needs a Mac with Xcode. Android uses the SDK's
//! `emulator` and `adb`, on any platform the SDK runs on. Nothing is bundled:
//! a machine without the tools reports why in [`Status`].
//!
//! Input coordinates are fractions of the screen (0 to 1 from the top left),
//! so the panel and the agent tools need not know a device's resolution.

pub(crate) mod agent;
mod android;
mod describe;
mod frames;
mod ios;

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

pub(crate) use frames::Frame;

/// How a user installs AXe, the tool iOS touch input needs.
pub(crate) const AXE_INSTALL: &str = "brew install cameroncooke/axe/axe";
/// The longest text one `type` input sends.
pub(crate) const MAX_TEXT_CHARS: usize = 2000;
/// The longest a press or swipe may last.
const MAX_GESTURE_MS: u64 = 10_000;
const QUICK: Duration = Duration::from_secs(20);
const BOOT: Duration = Duration::from_secs(240);
/// The most of a failing tool's error output an answer repeats.
const MAX_ERROR_CHARS: usize = 600;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Platform {
    Ios,
    Android,
}

/// One simulator or emulator this machine can show.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Device {
    /// A simulator's UDID, a running Android device's adb serial, or
    /// `avd:<name>` for an Android virtual device that is not running.
    pub id: String,
    pub name: String,
    pub platform: Platform,
    /// `iOS 18.2`, `Android 15`, or empty when unknown.
    pub runtime: String,
    pub booted: bool,
    /// A phone or tablet plugged in over adb rather than an emulator.
    pub physical: bool,
}

/// What this machine can run, and why not when it cannot.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    pub ios: bool,
    pub ios_reason: Option<String>,
    /// AXe is installed, so iOS simulators take touches and typing.
    pub axe: bool,
    pub axe_install: &'static str,
    pub android: bool,
    pub android_reason: Option<String>,
}

/// One action on a device's screen. `x` and `y` are fractions of the screen.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub(crate) enum Input {
    Tap {
        x: f64,
        y: f64,
    },
    LongPress {
        x: f64,
        y: f64,
        #[serde(default, rename = "durationMs")]
        duration_ms: Option<u64>,
    },
    Swipe {
        x: f64,
        y: f64,
        #[serde(rename = "endX")]
        end_x: f64,
        #[serde(rename = "endY")]
        end_y: f64,
        #[serde(default, rename = "durationMs")]
        duration_ms: Option<u64>,
    },
    Type {
        text: String,
    },
    Key {
        key: String,
    },
    Button {
        button: String,
    },
}

/// Keys every platform maps, by the names inputs use.
pub(crate) const KEYS: [&str; 9] = [
    "return", "delete", "escape", "tab", "space", "up", "down", "left", "right",
];
/// Hardware buttons by the names inputs use; `back` and `recents` are Android's.
pub(crate) const BUTTONS: [&str; 6] = [
    "home",
    "lock",
    "back",
    "recents",
    "volume_up",
    "volume_down",
];

impl Input {
    /// Refuse an input no device could take before any process starts.
    pub(crate) fn check(&self) -> Result<(), String> {
        let fraction = |value: f64, name: &str| {
            if value.is_finite() && (0.0..=1.0).contains(&value) {
                Ok(())
            } else {
                Err(format!(
                    "{name} must be a fraction of the screen from 0 to 1"
                ))
            }
        };
        let duration = |ms: Option<u64>| match ms {
            Some(ms) if ms > MAX_GESTURE_MS => {
                Err(format!("durationMs must be at most {MAX_GESTURE_MS}"))
            }
            _ => Ok(()),
        };
        match self {
            Input::Tap { x, y } => fraction(*x, "x").and(fraction(*y, "y")),
            Input::LongPress { x, y, duration_ms } => fraction(*x, "x")
                .and(fraction(*y, "y"))
                .and(duration(*duration_ms)),
            Input::Swipe {
                x,
                y,
                end_x,
                end_y,
                duration_ms,
            } => fraction(*x, "x")
                .and(fraction(*y, "y"))
                .and(fraction(*end_x, "endX"))
                .and(fraction(*end_y, "endY"))
                .and(duration(*duration_ms)),
            Input::Type { text } if text.is_empty() => Err("text is empty".into()),
            Input::Type { text } if text.chars().count() > MAX_TEXT_CHARS => {
                Err(format!("text is over {MAX_TEXT_CHARS} characters"))
            }
            Input::Type { .. } => Ok(()),
            Input::Key { key } if KEYS.contains(&key.as_str()) => Ok(()),
            Input::Key { key } => Err(format!("unknown key {key:?}; use one of {KEYS:?}")),
            Input::Button { button } if BUTTONS.contains(&button.as_str()) => Ok(()),
            Input::Button { button } => {
                Err(format!("unknown button {button:?}; use one of {BUTTONS:?}"))
            }
        }
    }
}

/// The platform a device id belongs to: Android ids are adb serials or
/// `avd:` names, and iOS ids are UDIDs.
pub(crate) fn platform_of(id: &str) -> Platform {
    if ios::is_udid(id) {
        Platform::Ios
    } else {
        Platform::Android
    }
}

/// What this machine can run now.
pub(crate) async fn status() -> Status {
    let (ios_ok, ios_reason) = match ios::available().await {
        Ok(()) => (true, None),
        Err(reason) => (false, Some(reason)),
    };
    let (android_ok, android_reason) = match android::available() {
        Ok(()) => (true, None),
        Err(reason) => (false, Some(reason)),
    };
    Status {
        ios: ios_ok,
        ios_reason,
        axe: ios::axe_path().is_some(),
        axe_install: AXE_INSTALL,
        android: android_ok,
        android_reason,
    }
}

/// Every device this machine can show, booted ones first, then by name.
pub(crate) async fn devices() -> Result<Vec<Device>, String> {
    let status = status().await;
    if !status.ios && !status.android {
        return Err(status
            .ios_reason
            .or(status.android_reason)
            .unwrap_or_else(|| "No simulator tools were found on this machine".into()));
    }
    let mut listed = Vec::new();
    let mut errors = Vec::new();
    if status.ios {
        match ios::devices().await {
            Ok(found) => listed.extend(found),
            Err(error) => errors.push(error),
        }
    }
    if status.android {
        match android::devices().await {
            Ok(found) => listed.extend(found),
            Err(error) => errors.push(error),
        }
    }
    if listed.is_empty()
        && let Some(error) = errors.into_iter().next()
    {
        return Err(error);
    }
    sort(&mut listed);
    Ok(listed)
}

fn sort(devices: &mut [Device]) {
    devices.sort_by(|a, b| {
        b.booted
            .cmp(&a.booted)
            .then(a.platform.cmp_key().cmp(&b.platform.cmp_key()))
            .then(a.name.cmp(&b.name))
            .then(b.runtime.cmp(&a.runtime))
    });
}

impl Platform {
    fn cmp_key(self) -> u8 {
        match self {
            Platform::Ios => 0,
            Platform::Android => 1,
        }
    }
}

/// Boot `id` and wait until it can show its screen; a booted device is left
/// as it is. Answers the device as it now is.
pub(crate) async fn boot(id: &str) -> Result<Device, String> {
    match platform_of(id) {
        Platform::Ios => ios::boot(id).await?,
        Platform::Android => return android::boot(id).await,
    }
    find(id).await
}

/// Shut `id` down.
pub(crate) async fn shutdown(id: &str) -> Result<(), String> {
    geometry().remove(id);
    match platform_of(id) {
        Platform::Ios => ios::shutdown(id).await,
        Platform::Android => android::shutdown(id).await,
    }
}

/// The listed device with `id`.
pub(crate) async fn find(id: &str) -> Result<Device, String> {
    devices()
        .await?
        .into_iter()
        .find(|device| device.id == id)
        .ok_or_else(|| format!("No simulator or emulator {id} on this machine; list them again"))
}

/// The screen as PNG bytes straight from the device, in its pixels.
pub(crate) async fn capture_png(id: &str) -> Result<Vec<u8>, String> {
    match platform_of(id) {
        Platform::Ios => ios::screenshot(id).await,
        Platform::Android => android::screenshot(id).await,
    }
}

/// The screen as a frame small enough to stream, and the pixel size it was
/// captured at, which later inputs are mapped through.
pub(crate) async fn capture(id: &str) -> Result<Frame, String> {
    let png = capture_png(id).await?;
    let owned = id.to_owned();
    tokio::task::spawn_blocking(move || encode_png(&owned, &png))
        .await
        .map_err(|error| format!("Could not encode the screen: {error}"))?
}

/// Encode a screen captured from `id` as a frame, and remember its size for
/// the inputs that follow.
pub(crate) fn encode_png(id: &str, png: &[u8]) -> Result<Frame, String> {
    let frame = frames::encode(png)?;
    remember_size(id, (frame.pixel_width, frame.pixel_height));
    Ok(frame)
}

/// Deliver one input to `id`.
pub(crate) async fn input(id: &str, input: &Input) -> Result<(), String> {
    input.check()?;
    let size = pixel_size(id).await?;
    match platform_of(id) {
        Platform::Ios => ios::input(id, size, input).await,
        Platform::Android => android::input(id, size, input).await,
    }
}

/// The screen's size in the device's own pixels, captured once if no frame
/// has said it yet.
pub(crate) async fn pixel_size(id: &str) -> Result<(u32, u32), String> {
    match known_size(id) {
        Some(size) => Ok(size),
        None => capture(id)
            .await
            .map(|frame| (frame.pixel_width, frame.pixel_height)),
    }
}

/// Whether this machine may have simulator tools, without running any:
/// Xcode's `xcrun` on a Mac, or the Android SDK's `adb`.
pub(crate) fn maybe_available() -> bool {
    ios::xcrun_present() || android::adb_present()
}

fn geometry() -> std::sync::MutexGuard<'static, HashMap<String, (u32, u32)>> {
    static SIZES: OnceLock<Mutex<HashMap<String, (u32, u32)>>> = OnceLock::new();
    SIZES
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn remember_size(id: &str, size: (u32, u32)) {
    geometry().insert(id.to_owned(), size);
}

fn known_size(id: &str) -> Option<(u32, u32)> {
    geometry().get(id).copied()
}

/// Run a tool to completion within `limit` and answer its standard output,
/// or why it failed in a sentence that names it.
async fn run(program: &Path, args: &[&str], limit: Duration) -> Result<Vec<u8>, String> {
    let name = program
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| program.display().to_string());
    let mut command = crate::platform::tokio_command(program);
    command
        .args(args)
        .env("PATH", crate::platform::augmented_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let child = command
        .spawn()
        .map_err(|error| format!("Could not start {name}: {error}"))?;
    let output = tokio::time::timeout(limit, child.wait_with_output())
        .await
        .map_err(|_| format!("{name} did not finish within {} s", limit.as_secs()))?
        .map_err(|error| format!("{name} failed: {error}"))?;
    if output.status.success() {
        return Ok(output.stdout);
    }
    let mut why = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    if why.is_empty() {
        why = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    }
    Err(format!(
        "{name} {}: {}",
        args.first().copied().unwrap_or(""),
        clip(&why)
    ))
}

fn clip(text: &str) -> String {
    if text.chars().count() <= MAX_ERROR_CHARS {
        return text.to_owned();
    }
    let mut clipped: String = text.chars().take(MAX_ERROR_CHARS).collect();
    clipped.push('…');
    clipped
}

/// Where `fraction` of a screen `extent` units long falls, in whole units.
fn scaled(fraction: f64, extent: f64) -> String {
    format!(
        "{:.0}",
        (fraction * extent).clamp(0.0, (extent - 1.0).max(0.0))
    )
}

#[cfg(test)]
mod tests;
