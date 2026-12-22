//! The window as it looks right after a click, typing, a key, a scroll or a drag,
//! returned with the action, so the agent and the user see what it did
//! without another `computer_screenshot` call.

use super::desktop_worker;
use crate::computer_worker::Op;
use base64::Engine as _;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

/// The wait before the first capture, so the app has taken the input.
const FIRST: Duration = Duration::from_millis(60);
/// The gap between later captures.
const POLL: Duration = Duration::from_millis(150);
/// How long frames must agree before the window counts as settled.
const SETTLE: Duration = Duration::from_millis(300);
const LIMIT: Duration = Duration::from_secs(3);
/// Thumbnail side used to compare frames, so a blinking caret or a small
/// spinner does not keep the window from settling.
const THUMB_SIDE: u32 = 64;
/// A thumbnail pixel this much brighter or darker counts as changed.
const PIXEL_TOLERANCE: u8 = 24;
/// Frames that differ in at most this many thumbnail pixels are the same.
const CHANGED_PIXELS_ALLOWED: usize = 2;

/// The tools whose answer carries the window after the action.
pub const ACTIONS: [&str; 7] = [
    "computer_click",
    "computer_type",
    "computer_key",
    "computer_scroll",
    "computer_drag",
    "computer_drag_end",
    "computer_batch",
];

/// The longest side of the `after` capture: smaller than a
/// `computer_screenshot`'s, since it only has to show what the action did.
/// The worker scales the capture itself and keys the next x and y to its
/// size, so a click or scroll that follows still lands where it aimed.
pub const AFTER_SIDE: u32 = 1024;

/// The request that captures the window one action went to.
fn capture_op(pid: i32, window_id: u32) -> Op {
    Op::Screenshot {
        pid,
        window_id,
        max_side: Some(AFTER_SIDE),
    }
}

/// Whether `tool`'s answer may carry a screenshot under `after`: a desktop
/// action's, or any simulator tool's.
pub fn carries_image(tool: &str) -> bool {
    ACTIONS.contains(&tool) || crate::simulator::agent::is_tool(tool)
}

/// Add `after`, a screenshot of the window the action went to, to its
/// result. Nothing is added when the window cannot be captured.
pub(super) async fn attach(op: &Op, result: &mut Value, cancel: &CancellationToken) {
    let (pid, window_id) = match op {
        Op::Click { pid, window_id, .. }
        | Op::Scroll { pid, window_id, .. }
        | Op::Type { pid, window_id, .. }
        | Op::Key { pid, window_id, .. } => (*pid, *window_id),
        Op::Drag(request) | Op::BackgroundDrag(request) => {
            (request.target_pid(), request.to_window())
        }
        Op::DragEnd { .. } => {
            let Some(pid) = result["pid"].as_i64().and_then(|pid| pid.try_into().ok()) else {
                return;
            };
            (pid, None)
        }
        _ => return,
    };
    if !result.is_object() {
        return;
    }
    let mut latest = None;
    let mut settled = false;
    let capture = async {
        let window_id = window_id.or_else(|| result.get("window_id")?.as_u64()?.try_into().ok());
        let window_id = match window_id {
            Some(id) => id,
            None => match main_window(pid, cancel).await {
                Some(id) => id,
                None => return,
            },
        };
        let mut stable_since = tokio::time::Instant::now();
        let mut previous: Option<Frame> = None;
        loop {
            let wait = if latest.is_none() { FIRST } else { POLL };
            tokio::time::sleep(wait).await;
            let Ok(shot) = desktop_worker::call(capture_op(pid, window_id), LIMIT, cancel).await
            else {
                return;
            };
            if shot.get("data").and_then(Value::as_str).is_none() {
                return;
            }
            let frame = Frame::of(&shot);
            let stable = previous
                .as_ref()
                .is_some_and(|previous| previous.matches(&frame));
            previous = Some(frame);
            latest = Some(shot);
            if !stable {
                stable_since = tokio::time::Instant::now();
            } else if stable_since.elapsed() >= SETTLE {
                settled = true;
                return;
            }
        }
    };
    tokio::select! {
        _ = cancel.cancelled() => return,
        _ = tokio::time::timeout(LIMIT, capture) => {}
    }
    if let Some(mut shot) = latest {
        shot["settled"] = Value::Bool(settled);
        result["after"] = shot;
    }
}

/// What two captures are compared by: the window's bounds, the encoded
/// pixels, and a small grayscale thumbnail of them.
struct Frame {
    bounds: Value,
    data: Option<String>,
    thumb: OnceLock<Option<image::GrayImage>>,
}

impl Frame {
    fn of(shot: &Value) -> Frame {
        let data = shot.get("data").and_then(Value::as_str).map(str::to_owned);
        Frame {
            bounds: shot["bounds"].clone(),
            data,
            thumb: OnceLock::new(),
        }
    }

    fn thumb(&self) -> Option<&image::GrayImage> {
        self.thumb
            .get_or_init(|| self.data.as_deref().and_then(thumbnail))
            .as_ref()
    }

    fn matches(&self, other: &Frame) -> bool {
        if self.bounds != other.bounds {
            return false;
        }
        if self.data == other.data {
            return true;
        }
        match (self.thumb(), other.thumb()) {
            (Some(a), Some(b)) => thumbs_match(a, b),
            _ => false,
        }
    }
}

fn thumbnail(data: &str) -> Option<image::GrayImage> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .ok()?;
    let gray = image::load_from_memory(&bytes).ok()?.to_luma8();
    let (width, height) = gray.dimensions();
    let longest = width.max(height).max(1);
    let scale = f64::from(THUMB_SIDE) / f64::from(longest);
    let side = |length: u32| ((f64::from(length) * scale).round() as u32).max(1);
    Some(image::imageops::thumbnail(&gray, side(width), side(height)))
}

fn thumbs_match(a: &image::GrayImage, b: &image::GrayImage) -> bool {
    if a.dimensions() != b.dimensions() {
        return false;
    }
    let changed = a
        .pixels()
        .zip(b.pixels())
        .filter(|(x, y)| x.0[0].abs_diff(y.0[0]) > PIXEL_TOLERANCE)
        .count();
    changed <= CHANGED_PIXELS_ALLOWED
}

async fn main_window(pid: i32, cancel: &CancellationToken) -> Option<u32> {
    let listed = desktop_worker::call(Op::Windows, LIMIT, cancel)
        .await
        .ok()?;
    window_of(&listed, pid)
}

fn window_of(listed: &Value, pid: i32) -> Option<u32> {
    let mut candidates = listed
        .get("windows")?
        .as_array()?
        .iter()
        .filter(|window| window.get("pid").and_then(Value::as_i64) == Some(i64::from(pid)))
        .filter_map(|window| {
            let id = u32::try_from(window.get("window_id")?.as_u64()?).ok()?;
            let bounds = &window["bounds"];
            let area = bounds["width"].as_f64().unwrap_or_default()
                * bounds["height"].as_f64().unwrap_or_default();
            Some((id, area))
        });
    let first = candidates.next()?;
    let (id, _) = candidates.fold(
        first,
        |best, next| if next.1 > best.1 { next } else { best },
    );
    Some(id)
}

/// An action's answer split into its text, without the image data, and the
/// screenshot taken after it.
pub struct Split {
    pub text: String,
    pub mime_type: String,
    pub data: String,
}

/// Split the answer of one of [`ACTIONS`]; `None` when it has no screenshot.
pub fn split(content: &str) -> Option<Split> {
    let mut body: Value = serde_json::from_str(content).ok()?;
    let after = body.get_mut("after")?.as_object_mut()?;
    let data = after.remove("data")?.as_str()?.to_owned();
    let mime_type = after
        .remove("mime_type")
        .and_then(|mime| mime.as_str().map(str::to_owned))
        .unwrap_or_else(|| "image/png".into());
    Some(Split {
        text: body.to_string(),
        mime_type,
        data,
    })
}

/// For RustCode's own harness: the action's text, and the screenshot after
/// it saved through `save_image` to be attached to the next request.
pub fn split_and_save(
    content: &str,
    save_image: impl FnOnce(&[u8], &str) -> std::io::Result<PathBuf>,
) -> Option<(String, Option<PathBuf>)> {
    let split = split(content)?;
    let image = crate::preview::decode_screenshot(&serde_json::json!({ "data": split.data }))
        .ok()
        .and_then(|(bytes, extension)| save_image(&bytes, extension).ok());
    Some((split.text, image))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_action_without_a_window_id_skips_a_small_popup() {
        let listed = json!({"windows": [
            {"pid": 7, "window_id": 11},
            {"pid": 9, "window_id": 21, "bounds": {"width": 1700, "height": 150}},
            {"pid": 9, "window_id": 22, "bounds": {"width": 1700, "height": 900}},
        ]});
        assert_eq!(window_of(&listed, 9), Some(22));
        assert_eq!(window_of(&listed, 3), None);
    }

    fn png(width: u32, height: u32, paint: impl Fn(u32, u32) -> u8) -> String {
        let image = image::GrayImage::from_fn(width, height, |x, y| image::Luma([paint(x, y)]));
        let mut bytes = Vec::new();
        image
            .write_to(
                &mut std::io::Cursor::new(&mut bytes),
                image::ImageFormat::Png,
            )
            .unwrap();
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    fn frame(data: &str, x: i64) -> Frame {
        Frame::of(&json!({"data": data, "bounds": {"x": x}}))
    }

    #[test]
    fn a_frame_change_includes_pixel_or_window_geometry_changes() {
        let white = png(800, 500, |_, _| 255);
        let half_dark = png(800, 500, |x, _| if x < 400 { 0 } else { 255 });
        let first = frame(&white, 1);
        let second = frame(&white, 1);
        assert!(first.matches(&second));
        assert!(first.thumb.get().is_none() && second.thumb.get().is_none());
        assert!(!frame(&white, 1).matches(&frame(&half_dark, 1)));
        assert!(!frame(&white, 1).matches(&frame(&white, 2)));
    }

    #[test]
    fn a_blinking_caret_does_not_keep_the_window_unsettled() {
        let page = png(1600, 1000, |_, _| 255);
        let caret = png(1600, 1000, |x, y| {
            if (700..702).contains(&x) && (400..420).contains(&y) {
                0
            } else {
                255
            }
        });
        assert!(frame(&page, 1).matches(&frame(&caret, 1)));
    }

    #[test]
    fn undecodable_frames_match_only_when_identical() {
        assert!(frame("same", 1).matches(&frame("same", 1)));
        assert!(!frame("first", 1).matches(&frame("next", 1)));
    }

    #[test]
    fn the_capture_after_an_action_asks_for_the_smaller_side() {
        assert_eq!(
            capture_op(9, 21),
            Op::Screenshot {
                pid: 9,
                window_id: 21,
                max_side: Some(AFTER_SIDE),
            }
        );
        assert_eq!(
            crate::computer_worker::side_limit(Some(AFTER_SIDE)),
            AFTER_SIDE
        );
        assert!(AFTER_SIDE < crate::computer_worker::MAX_SIDE);
    }

    #[test]
    fn the_answer_splits_into_text_without_pixels_and_the_image() {
        let content = json!({
            "clicked": "e4",
            "how": "accessibility",
            "after": {"pid": 9, "window_id": 21, "width": 800, "height": 600, "settled": false, "data": "iVBORw0K"},
        })
        .to_string();
        let split = split(&content).unwrap();
        assert_eq!(split.data, "iVBORw0K");
        assert_eq!(split.mime_type, "image/png");
        let text: Value = serde_json::from_str(&split.text).unwrap();
        assert_eq!(text["clicked"], "e4");
        assert_eq!(text["after"]["width"], 800);
        assert_eq!(text["after"]["settled"], false);
        assert!(text["after"].get("data").is_none());
    }

    #[test]
    fn an_answer_without_a_screenshot_is_left_alone() {
        assert!(split(r#"{"pressed": "return", "how": "event"}"#).is_none());
        assert!(split("not json").is_none());
    }
}
