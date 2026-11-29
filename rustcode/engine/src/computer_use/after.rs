//! The window as it looks right after a click, typing, a key or a scroll,
//! returned with the action, so the agent and the user see what it did
//! without another `computer_screenshot` call.

use super::desktop_worker;
use crate::computer_worker::Op;
use serde_json::Value;
use std::path::PathBuf;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

const SETTLE: Duration = Duration::from_millis(400);
const LIMIT: Duration = Duration::from_secs(10);

/// The tools whose answer carries the window after the action.
pub const ACTIONS: [&str; 4] = [
    "computer_click",
    "computer_type",
    "computer_key",
    "computer_scroll",
];

/// Add `after`, a screenshot of the window the action went to, to its
/// result. Nothing is added when the window cannot be captured.
pub(super) async fn attach(op: &Op, result: &mut Value, cancel: &CancellationToken) {
    let (pid, window_id) = match op {
        Op::Click { pid, window_id, .. } | Op::Scroll { pid, window_id, .. } => (*pid, *window_id),
        Op::Type { pid, .. } | Op::Key { pid, .. } => (*pid, None),
        _ => return,
    };
    if !result.is_object() {
        return;
    }
    tokio::select! {
        () = tokio::time::sleep(SETTLE) => {}
        () = cancel.cancelled() => return,
    }
    let window_id = match window_id {
        Some(id) => id,
        None => match first_window(pid, cancel).await {
            Some(id) => id,
            None => return,
        },
    };
    if let Ok(shot) = desktop_worker::call(Op::Screenshot { pid, window_id }, LIMIT, cancel).await
        && shot.get("data").and_then(Value::as_str).is_some()
    {
        result["after"] = shot;
    }
}

async fn first_window(pid: i32, cancel: &CancellationToken) -> Option<u32> {
    let listed = desktop_worker::call(Op::Windows, LIMIT, cancel)
        .await
        .ok()?;
    window_of(&listed, pid)
}

fn window_of(listed: &Value, pid: i32) -> Option<u32> {
    listed
        .get("windows")?
        .as_array()?
        .iter()
        .find(|window| window.get("pid").and_then(Value::as_i64) == Some(i64::from(pid)))
        .and_then(|window| window.get("window_id")?.as_u64())
        .and_then(|id| u32::try_from(id).ok())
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
    fn an_action_without_a_window_id_uses_the_apps_first_window() {
        let listed = json!({"windows": [
            {"pid": 7, "window_id": 11},
            {"pid": 9, "window_id": 21},
            {"pid": 9, "window_id": 22},
        ]});
        assert_eq!(window_of(&listed, 9), Some(21));
        assert_eq!(window_of(&listed, 3), None);
    }

    #[test]
    fn the_answer_splits_into_text_without_pixels_and_the_image() {
        let content = json!({
            "clicked": "e4",
            "how": "accessibility",
            "after": {"pid": 9, "window_id": 21, "width": 800, "height": 600, "data": "iVBORw0K"},
        })
        .to_string();
        let split = split(&content).unwrap();
        assert_eq!(split.data, "iVBORw0K");
        assert_eq!(split.mime_type, "image/png");
        let text: Value = serde_json::from_str(&split.text).unwrap();
        assert_eq!(text["clicked"], "e4");
        assert_eq!(text["after"]["width"], 800);
        assert!(text["after"].get("data").is_none());
    }

    #[test]
    fn an_answer_without_a_screenshot_is_left_alone() {
        assert!(split(r#"{"pressed": "return", "how": "event"}"#).is_none());
        assert!(split("not json").is_none());
    }
}
