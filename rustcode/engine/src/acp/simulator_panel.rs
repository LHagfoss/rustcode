//! `_rustcode/simulator/*`: this machine's iOS Simulators and Android
//! emulators for the app's Simulator panel, local or from a paired computer
//! (`docs/simulators.md`). While a client streams a device, its screen is
//! captured a few times a second and pushed as `_rustcode/simulator/frame`
//! notifications, only when it changed.

use agent_client_protocol::UntypedMessage;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

use super::clients::ClientId;

/// Notification method carrying one device's newest screen.
pub(crate) const FRAME_NOTIFICATION: &str = "_rustcode/simulator/frame";
/// The quickest a stream captures again after the last capture began.
const FRAME_INTERVAL: Duration = Duration::from_millis(250);
/// How long a stream waits after a failed capture before trying again.
const RETRY_INTERVAL: Duration = Duration::from_secs(2);

macro_rules! simulator_request {
    ($(#[$doc:meta])* $name:ident, $method:literal { $($field:ident : $ty:ty),* $(,)? }) => {
        $(#[$doc])*
        #[derive(
            Debug,
            Clone,
            serde::Serialize,
            serde::Deserialize,
            agent_client_protocol::JsonRpcRequest,
        )]
        #[request(method = $method, response = serde_json::Value)]
        #[serde(rename_all = "camelCase")]
        pub(crate) struct $name {
            $(pub $field: $ty,)*
        }
    };
}

simulator_request!(
    /// What this machine can run, and its devices.
    DevicesRequest, "_rustcode/simulator/devices" {}
);
simulator_request!(
    /// Boot a device and wait until its screen can be shown.
    BootRequest, "_rustcode/simulator/boot" { device_id: String }
);
simulator_request!(
    /// Shut a device down.
    ShutdownRequest, "_rustcode/simulator/shutdown" { device_id: String }
);
simulator_request!(
    /// Start or stop this client's stream of a device's screen.
    StreamRequest, "_rustcode/simulator/stream" { device_id: String, active: bool }
);
simulator_request!(
    /// One tap, swipe, press, key or typed text on a device.
    InputRequest, "_rustcode/simulator/input" { device_id: String, input: Value }
);
simulator_request!(
    /// The device's screen now, as one frame.
    ScreenshotRequest, "_rustcode/simulator/screenshot" { device_id: String }
);
simulator_request!(
    /// One `simulator_*` agent tool call another machine's thread sent here
    /// through the app, run on this machine's devices.
    CallRequest, "_rustcode/simulator/call" { tool: String, args: Value }
);

type StreamKey = (String, ClientId);

fn streams() -> std::sync::MutexGuard<'static, HashMap<StreamKey, CancellationToken>> {
    static STREAMS: OnceLock<Mutex<HashMap<StreamKey, CancellationToken>>> = OnceLock::new();
    STREAMS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Replace `key`'s stream with one cancelled by the returned token.
fn start_stream(key: StreamKey) -> CancellationToken {
    let token = CancellationToken::new();
    if let Some(previous) = streams().insert(key, token.clone()) {
        previous.cancel();
    }
    token
}

fn stop_stream(key: &StreamKey) {
    if let Some(token) = streams().remove(key) {
        token.cancel();
    }
}

/// Stop every stream the closed connection `client_id` started.
pub(super) fn client_closed(client_id: ClientId) {
    streams().retain(|(_, owner), token| {
        let keep = *owner != client_id;
        if !keep {
            token.cancel();
        }
        keep
    });
}

fn digest(bytes: &[u8]) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    bytes.hash(&mut hasher);
    hasher.finish()
}

fn notify(
    connection: &agent_client_protocol::ConnectionTo<agent_client_protocol::Client>,
    params: Value,
) -> bool {
    UntypedMessage::new(FRAME_NOTIFICATION, params)
        .ok()
        .is_some_and(|message| connection.send_notification(message).is_ok())
}

/// Capture `device_id` until `token` is cancelled or the client is gone,
/// sending a frame each time the screen changed and an error when a capture
/// fails.
async fn stream_frames(
    device_id: String,
    token: CancellationToken,
    connection: agent_client_protocol::ConnectionTo<agent_client_protocol::Client>,
) {
    let mut last: Option<u64> = None;
    loop {
        let started = tokio::time::Instant::now();
        let wait = match crate::simulator::capture_png(&device_id).await {
            Ok(png) => {
                let hash = digest(&png);
                if last != Some(hash) {
                    let id = device_id.clone();
                    let encoded = tokio::task::spawn_blocking(move || {
                        crate::simulator::encode_png(&id, &png)
                    })
                    .await;
                    let params = match encoded {
                        Ok(Ok(frame)) => {
                            last = Some(hash);
                            json!({ "deviceId": device_id, "frame": frame })
                        }
                        Ok(Err(error)) => json!({ "deviceId": device_id, "error": error }),
                        Err(error) => json!({ "deviceId": device_id, "error": error.to_string() }),
                    };
                    if !notify(&connection, params) {
                        break;
                    }
                }
                FRAME_INTERVAL
            }
            Err(error) => {
                last = None;
                if !notify(
                    &connection,
                    json!({ "deviceId": device_id, "error": error }),
                ) {
                    break;
                }
                RETRY_INTERVAL
            }
        };
        tokio::select! {
            _ = token.cancelled() => break,
            _ = tokio::time::sleep_until(started + wait) => {}
        }
    }
}

fn answer(outcome: Result<Value, String>) -> Value {
    outcome.unwrap_or_else(|error| json!({ "error": error }))
}

/// Dispatch `_rustcode/simulator/*`, passing anything else on to
/// `memory::dispatch`.
pub(super) fn dispatch(
    client_id: ClientId,
    method: String,
    params: Value,
    responder: agent_client_protocol::Responder,
    connection: agent_client_protocol::ConnectionTo<agent_client_protocol::Client>,
    unhandled: &mut Option<agent_client_protocol::Dispatch>,
) -> Result<(), agent_client_protocol::Error> {
    match method.as_str() {
        "_rustcode/simulator/devices" => {
            let _: Option<DevicesRequest> = super::parse_params(params).ok();
            connection.spawn(async move {
                let status = crate::simulator::status().await;
                let devices = if status.ios || status.android {
                    crate::simulator::devices().await
                } else {
                    Ok(Vec::new())
                };
                let value = match devices {
                    Ok(devices) => json!({ "status": status, "devices": devices }),
                    Err(error) => json!({ "status": status, "devices": [], "error": error }),
                };
                responder.respond(value)?;
                Ok(())
            })
        }
        "_rustcode/simulator/boot" => {
            let request: BootRequest = super::parse_params(params)?;
            connection.spawn(async move {
                let outcome = crate::simulator::boot(&request.device_id)
                    .await
                    .map(|device| json!({ "device": device }));
                responder.respond(answer(outcome))?;
                Ok(())
            })
        }
        "_rustcode/simulator/shutdown" => {
            let request: ShutdownRequest = super::parse_params(params)?;
            connection.spawn(async move {
                let outcome = crate::simulator::shutdown(&request.device_id)
                    .await
                    .map(|()| json!({ "ok": true }));
                responder.respond(answer(outcome))?;
                Ok(())
            })
        }
        "_rustcode/simulator/stream" => {
            let request: StreamRequest = super::parse_params(params)?;
            let key = (request.device_id.clone(), client_id);
            if request.active {
                let token = start_stream(key);
                tokio::spawn(stream_frames(request.device_id, token, connection.clone()));
            } else {
                stop_stream(&key);
            }
            responder.respond(json!({ "streaming": request.active }))
        }
        "_rustcode/simulator/input" => {
            let request: InputRequest = super::parse_params(params)?;
            connection.spawn(async move {
                let outcome = match serde_json::from_value::<crate::simulator::Input>(request.input)
                {
                    Ok(input) => crate::simulator::input(&request.device_id, &input)
                        .await
                        .map(|()| json!({ "ok": true })),
                    Err(error) => Err(format!("Not an input this panel sends: {error}")),
                };
                responder.respond(answer(outcome))?;
                Ok(())
            })
        }
        "_rustcode/simulator/screenshot" => {
            let request: ScreenshotRequest = super::parse_params(params)?;
            connection.spawn(async move {
                let outcome = crate::simulator::capture(&request.device_id)
                    .await
                    .map(|frame| json!({ "frame": frame }));
                responder.respond(answer(outcome))?;
                Ok(())
            })
        }
        "_rustcode/simulator/call" => {
            let request: CallRequest = super::parse_params(params)?;
            connection.spawn(async move {
                let outcome = if crate::simulator::agent::is_tool(&request.tool) {
                    crate::simulator::agent::run(&request.tool, &request.args).await
                } else {
                    Err(format!("{} is not a simulator tool", request.tool))
                };
                responder.respond(answer(outcome))?;
                Ok(())
            })
        }
        _ => super::memory::dispatch(method, params, responder, connection, unhandled),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_read_the_panels_camel_case_fields() {
        let input: InputRequest = serde_json::from_value(json!({
            "deviceId": "emulator-5554",
            "input": {"action": "tap", "x": 0.5, "y": 0.5}
        }))
        .unwrap();
        assert_eq!(input.device_id, "emulator-5554");
        let stream: StreamRequest =
            serde_json::from_value(json!({"deviceId": "avd:Pixel", "active": true})).unwrap();
        assert!(stream.active);
    }

    #[test]
    fn a_closed_client_stops_only_its_own_streams() {
        let mine = start_stream(("sim-a".into(), 901));
        let theirs = start_stream(("sim-a".into(), 902));
        client_closed(901);
        assert!(mine.is_cancelled());
        assert!(!theirs.is_cancelled());
        stop_stream(&("sim-a".into(), 902));
        assert!(theirs.is_cancelled());
    }

    #[test]
    fn restarting_a_stream_cancels_the_one_it_replaces() {
        let first = start_stream(("sim-b".into(), 903));
        let second = start_stream(("sim-b".into(), 903));
        assert!(first.is_cancelled());
        assert!(!second.is_cancelled());
        stop_stream(&("sim-b".into(), 903));
    }
}
