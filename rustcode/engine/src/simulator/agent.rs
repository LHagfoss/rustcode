//! The `simulator_*` tools: an agent lists, sees, reads and drives the
//! simulators and emulators on this computer, or on a paired one named by
//! `machine`, which the app forwards to that machine's engine
//! (`_rustcode/simulator/call`). Coordinates are pixels of the screenshot the
//! agent was shown, turned into fractions of the screen here.

use super::{AXE_INSTALL, BUTTONS, Input, KEYS, Platform, android, describe, frames, ios};
use crate::orchestration::tool_socket::{CallAnswer, CallRequest};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

pub(crate) const DEVICES: &str = "simulator_devices";
pub(crate) const SCREENSHOT: &str = "simulator_screenshot";
pub(crate) const DESCRIBE: &str = "simulator_describe";
pub(crate) const CONTROL: &str = "simulator_control";
pub(crate) const NAMES: [&str; 4] = [DEVICES, SCREENSHOT, DESCRIBE, CONTROL];

/// The actions `simulator_control` takes.
pub(crate) const ACTIONS: [&str; 10] = [
    "tap",
    "long_press",
    "swipe",
    "type",
    "key",
    "button",
    "open_url",
    "launch",
    "boot",
    "shutdown",
];

/// The longest a call forwarded to another machine may take: a boot waits
/// for the device to come up.
const REMOTE_TIMEOUT: Duration = Duration::from_secs(300);
/// How long an action's screen is given to settle before the screenshot
/// after it.
const SETTLE: Duration = Duration::from_millis(500);

pub(crate) fn is_tool(name: &str) -> bool {
    NAMES.contains(&name)
}

fn property(kind: &str, description: &str) -> Value {
    json!({"type": kind, "description": description})
}

/// Every simulator tool's listing, `machine` included.
pub(crate) fn all_tools() -> Vec<Value> {
    let machine = property(
        "string",
        "Paired machine id or name from list_machines whose simulators to use, such as a Mac with Xcode; omit for this computer",
    );
    let device = property(
        "string",
        "A device id from simulator_devices, or its exact name",
    );
    let pixel = |what: &str| {
        property(
            "number",
            &format!("{what}, in pixels of simulator_screenshot's image"),
        )
    };
    [
        (
            DEVICES,
            "List simulators",
            true,
            "List the iOS Simulators and Android emulators on this computer or a paired `machine` (iOS needs a Mac with Xcode), whether each is running, and what is missing when a platform is unavailable. Start here, then boot one with simulator_control.",
            json!({"machine": machine}),
            json!([]),
        ),
        (
            SCREENSHOT,
            "See a simulator",
            true,
            "See a running simulator or emulator's screen as an image. x and y for simulator_control are pixels of this image.",
            json!({"device": device, "machine": machine}),
            json!(["device"]),
        ),
        (
            DESCRIBE,
            "Read a simulator's screen",
            true,
            "Read a running simulator or emulator's screen as text: each labelled or tappable element with its role, label, value, id and centre in simulator_screenshot pixels. Cheaper than a screenshot for finding what to tap. iOS needs AXe on that Mac.",
            json!({"device": device, "machine": machine}),
            json!(["device"]),
        ),
        (
            CONTROL,
            "Use a simulator",
            false,
            "Act on a simulator or emulator: tap, long_press, swipe, type, key, button, open_url, launch an installed app, boot or shutdown. Answers with the screen after the action unless after is false. iOS input needs AXe on that Mac.",
            json!({
                "device": device,
                "action": {"type": "string", "enum": ACTIONS},
                "x": pixel("Where to tap, press or start a swipe, across"),
                "y": pixel("Where to tap, press or start a swipe, down"),
                "end_x": pixel("Where a swipe ends, across"),
                "end_y": pixel("Where a swipe ends, down"),
                "duration_ms": property("integer", "How long a long_press or swipe lasts"),
                "text": property("string", "The text to type into the focused field"),
                "key": {"type": "string", "enum": KEYS},
                "button": {"type": "string", "enum": BUTTONS, "description": "back and recents are Android's"},
                "url": property("string", "The URL or deep link to open"),
                "app": property("string", "A bundle id (iOS) or package name (Android) to launch"),
                "after": property("boolean", "false to skip the screenshot after the action"),
                "machine": machine,
            }),
            json!(["device", "action"]),
        ),
    ]
    .into_iter()
    .map(|(name, title, reads, description, properties, required)| {
        json!({"name": name, "title": title, "description": description,
            "annotations": {"readOnlyHint": reads, "openWorldHint": false},
            "inputSchema": {"type": "object", "properties": properties, "required": required, "additionalProperties": false}})
    })
    .collect()
}

/// The input schema of the tool `name`.
pub(crate) fn schema(name: &str) -> Value {
    all_tools()
        .into_iter()
        .find(|tool| tool["name"] == name)
        .map(|tool| tool["inputSchema"].clone())
        .unwrap_or_else(|| json!({"type": "object", "properties": {}}))
}

/// The tools a thread's MCP server lists: every one once the client can
/// forward a call to a paired machine, else only where this computer may
/// have the tools itself.
pub(crate) fn listed(version: u8) -> Vec<Value> {
    if version >= crate::orchestration::SIMULATOR_VERSION || super::maybe_available() {
        all_tools()
    } else {
        Vec::new()
    }
}

/// Answer one call from a thread's harness: here, or through the app on the
/// paired machine `machine` names.
pub(crate) async fn answer(
    request: &CallRequest,
    client: Option<Arc<dyn crate::preview::PreviewClient>>,
    version: u8,
    cancel: &CancellationToken,
) -> CallAnswer {
    let elsewhere = crate::computer_use::desktop::requested_machine(&request.args)
        .filter(|machine| !crate::computer_use::desktop::targets_this_machine(machine));
    if let Some(machine) = elsewhere {
        return forward(client, version, request, machine, cancel).await;
    }
    let outcome = tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(format!("{} was cancelled", request.tool)),
        outcome = run(&request.tool, &request.args) => outcome,
    };
    match outcome {
        Ok(value) => CallAnswer {
            success: true,
            content: value.to_string(),
        },
        Err(error) => CallAnswer::failure(format!("error: {}: {error}", request.tool)),
    }
}

fn next_call_id() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    format!("simulator-call-{}", NEXT.fetch_add(1, Ordering::Relaxed))
}

async fn forward(
    client: Option<Arc<dyn crate::preview::PreviewClient>>,
    version: u8,
    request: &CallRequest,
    machine: &str,
    cancel: &CancellationToken,
) -> CallAnswer {
    let tool = &request.tool;
    let Some(client) = client else {
        return CallAnswer::failure(format!(
            "error: {tool} on {machine} goes through the RustCode app, and none is connected to this thread. Nothing was run."
        ));
    };
    if version < crate::orchestration::SIMULATOR_VERSION {
        return CallAnswer::failure(format!(
            "error: {tool} with machine needs a newer RustCode app. Nothing was run."
        ));
    }
    let call_id = next_call_id();
    let pending = client.request(json!({"tool": tool, "args": request.args, "callId": call_id}));
    let outcome = tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            client.call_cancelled(&call_id);
            return CallAnswer::failure(format!("error: {tool} was cancelled before {machine} answered."));
        }
        outcome = tokio::time::timeout(REMOTE_TIMEOUT, pending) => outcome,
    };
    match outcome {
        Err(_) => {
            client.call_cancelled(&call_id);
            CallAnswer::failure(format!("error: {machine} did not answer {tool} in time."))
        }
        Ok(Err(error)) => CallAnswer::failure(format!("error: {tool} failed: {error}")),
        Ok(Ok(value)) => match value.get("error") {
            Some(error) => {
                let message = error
                    .get("message")
                    .and_then(Value::as_str)
                    .or_else(|| error.as_str())
                    .unwrap_or("the app refused the call");
                CallAnswer::failure(format!("error: {tool} on {machine}: {message}"))
            }
            None => CallAnswer {
                success: true,
                content: value.to_string(),
            },
        },
    }
}

/// Run one call on this computer's own devices.
pub(crate) async fn run(tool: &str, args: &Value) -> Result<Value, String> {
    match tool {
        DEVICES => devices().await,
        SCREENSHOT => screen(&device(args).await?).await,
        DESCRIBE => describe_screen(&device(args).await?).await,
        CONTROL => control(args).await,
        _ => Err(format!("{tool} is not a simulator tool")),
    }
}

async fn devices() -> Result<Value, String> {
    let status = super::status().await;
    let mut answer = json!({"ios": status.ios, "android": status.android});
    if let Some(reason) = status.ios_reason {
        answer["ios_unavailable"] = json!(reason);
    }
    if let Some(reason) = status.android_reason {
        answer["android_unavailable"] = json!(reason);
    }
    if status.ios && !status.axe {
        answer["axe_missing"] = json!(format!(
            "iOS taps, typing and simulator_describe need AXe; the user can install it with `{AXE_INSTALL}`"
        ));
    }
    if !status.ios && !status.android {
        answer["devices"] = json!([]);
        return Ok(answer);
    }
    match super::devices().await {
        Ok(listed) => answer["devices"] = json!(listed),
        Err(error) => {
            answer["devices"] = json!([]);
            answer["error"] = json!(error);
        }
    }
    Ok(answer)
}

/// The device `args` names: an id as is, or a listed device's id or name.
async fn device(args: &Value) -> Result<String, String> {
    let asked = args
        .get("device")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if asked.is_empty() {
        return Err("device is required: an id or name from simulator_devices".into());
    }
    if ios::is_udid(asked) || asked.starts_with("emulator-") || asked.starts_with("avd:") {
        return Ok(asked.to_owned());
    }
    let listed = super::devices().await?;
    listed
        .iter()
        .find(|device| device.id == asked)
        .or_else(|| {
            listed
                .iter()
                .find(|device| device.name.eq_ignore_ascii_case(asked))
        })
        .map(|device| device.id.clone())
        .ok_or_else(|| format!("No device {asked:?}; list them with simulator_devices"))
}

async fn screen(id: &str) -> Result<Value, String> {
    let frame = super::capture(id).await?;
    Ok(json!({
        "device": id,
        "width": frame.width,
        "height": frame.height,
        "after": {"data": frame.data, "mime_type": frame.mime_type},
    }))
}

/// The screenshot size of `id` and the factor from its pixels to the
/// screenshot's.
async fn screenshot_size(id: &str) -> Result<((u32, u32), (u32, u32), f64), String> {
    let pixels = super::pixel_size(id).await?;
    let shown = frames::fitted(pixels.0, pixels.1);
    Ok((pixels, shown, shown.0 as f64 / pixels.0.max(1) as f64))
}

async fn describe_screen(id: &str) -> Result<Value, String> {
    let (pixels, shown, factor) = screenshot_size(id).await?;
    let elements = match super::platform_of(id) {
        Platform::Ios => describe::ios_elements(
            &ios::describe(id).await?,
            ios::scale_for(pixels.0.min(pixels.1)),
        ),
        Platform::Android => describe::android_elements(&android::describe(id).await?),
    };
    Ok(json!({
        "device": id,
        "width": shown.0,
        "height": shown.1,
        "elements": describe::render(&elements, factor),
    }))
}

fn text_arg<'a>(args: &'a Value, name: &str) -> Result<&'a str, String> {
    args.get(name)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("{name} is required for this action"))
}

/// A pixel coordinate of a `extent`-pixel-long screenshot as a fraction.
fn fraction(args: &Value, name: &str, extent: u32) -> Result<f64, String> {
    let value = args
        .get(name)
        .and_then(Value::as_f64)
        .ok_or_else(|| format!("{name} is required for this action"))?;
    if !(0.0..=extent as f64).contains(&value) {
        return Err(format!(
            "{name} must be within the screenshot's 0 to {extent} pixels"
        ));
    }
    Ok((value / extent.max(1) as f64).min(1.0))
}

/// The input `action` stands for, its coordinates in a `shown`-sized
/// screenshot.
pub(super) fn input_for(action: &str, args: &Value, shown: (u32, u32)) -> Result<Input, String> {
    let duration_ms = args.get("duration_ms").and_then(Value::as_u64);
    let input = match action {
        "tap" => Input::Tap {
            x: fraction(args, "x", shown.0)?,
            y: fraction(args, "y", shown.1)?,
        },
        "long_press" => Input::LongPress {
            x: fraction(args, "x", shown.0)?,
            y: fraction(args, "y", shown.1)?,
            duration_ms,
        },
        "swipe" => Input::Swipe {
            x: fraction(args, "x", shown.0)?,
            y: fraction(args, "y", shown.1)?,
            end_x: fraction(args, "end_x", shown.0)?,
            end_y: fraction(args, "end_y", shown.1)?,
            duration_ms,
        },
        "type" => Input::Type {
            text: args
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
        },
        "key" => Input::Key {
            key: text_arg(args, "key")?.to_owned(),
        },
        "button" => Input::Button {
            button: text_arg(args, "button")?.to_owned(),
        },
        other => {
            return Err(format!("unknown action {other:?}; use one of {ACTIONS:?}"));
        }
    };
    input.check()?;
    Ok(input)
}

/// Whether `app` looks like a bundle id or package name, so it cannot carry
/// anything else into the device's shell.
pub(super) fn is_app_id(app: &str) -> bool {
    !app.is_empty()
        && app
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
}

async fn control(args: &Value) -> Result<Value, String> {
    let mut id = device(args).await?;
    let action = text_arg(args, "action")?;
    let mut answer = json!({"device": id, "action": action, "ok": true});
    match action {
        "boot" => {
            let booted = super::boot(&id).await?;
            id = booted.id.clone();
            answer["device"] = json!(booted);
        }
        "shutdown" => {
            super::shutdown(&id).await?;
            return Ok(answer);
        }
        "open_url" => {
            let url = text_arg(args, "url")?;
            if !url.contains(':') {
                return Err("url needs a scheme, such as https:// or myapp://".into());
            }
            match super::platform_of(&id) {
                Platform::Ios => ios::open_url(&id, url).await?,
                Platform::Android => android::open_url(&id, url).await?,
            }
        }
        "launch" => {
            let app = text_arg(args, "app")?;
            if !is_app_id(app) {
                return Err(
                    "app must be a bundle id or package name, such as com.example.app".into(),
                );
            }
            match super::platform_of(&id) {
                Platform::Ios => ios::launch(&id, app).await?,
                Platform::Android => android::launch(&id, app).await?,
            }
        }
        _ => {
            let (_, shown, _) = screenshot_size(&id).await?;
            let input = input_for(action, args, shown)?;
            super::input(&id, &input).await?;
        }
    }
    if args.get("after").and_then(Value::as_bool) != Some(false) {
        tokio::time::sleep(SETTLE).await;
        match screen(&id).await {
            Ok(shot) => {
                answer["width"] = shot["width"].clone();
                answer["height"] = shot["height"].clone();
                answer["after"] = shot["after"].clone();
            }
            Err(error) => answer["after_error"] = json!(error),
        }
    }
    Ok(answer)
}
