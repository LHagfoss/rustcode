//! The per-thread record of desktop actions (ADR 0011 › Audit): one
//! `computer_use.action` event per `computer_*` call, which the data store
//! keeps for `read_activity`, and, when the user turned on
//! `keep_screenshots`, each window screenshot saved under the thread's
//! `artifacts/computer/` with its file name on the event.

use base64::Engine as _;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

/// The folder under a thread's artifacts that holds kept screenshots.
pub const SCREENSHOT_DIR: &str = "computer";

/// One finished desktop action, before it is recorded.
pub(super) struct Action<'a> {
    pub session_id: &'a str,
    pub tool: &'a str,
    pub app: &'a str,
    pub succeeded: bool,
    pub remote_machine: Option<&'a str>,
    /// How long the worker took to carry the action out.
    pub action_ms: u128,
    /// How long capturing the window afterwards took, when it was captured.
    pub after_ms: Option<u128>,
}

/// Record `action`; `result` is the worker's answer, kept as a screenshot
/// file when `keep_screenshots` is on and the action captured one.
pub(super) fn action(action: Action<'_>, result: Option<&Value>, keep_screenshots: bool) {
    let mut fields = json!({
        "session_id": action.session_id,
        "tool": action.tool,
        "app": action.app,
        "outcome": if action.succeeded { "ok" } else { "failed" },
        "action_ms": action.action_ms,
    });
    if let Some(after_ms) = action.after_ms {
        fields["after_ms"] = json!(after_ms);
    }
    if let Some(from) = action.remote_machine {
        fields["remote_machine"] = json!(from);
    }
    let kept = result
        .filter(|_| keep_screenshots && action.tool == "computer_screenshot")
        .and_then(|result| {
            let dir = crate::sessions::get_active_session_artifacts_dir(action.session_id)?;
            save_screenshot(&dir.join(SCREENSHOT_DIR), result)
        });
    if let Some(name) = kept {
        fields["screenshot"] = json!(name);
    }
    crate::logger::operational_event("computer_use.action", fields);
}

/// Write the screenshot in `result` (`data` in base64, `mime_type`) into
/// `dir` and answer its file name, or `None` when there is none or it
/// cannot be written.
pub(super) fn save_screenshot(dir: &Path, result: &Value) -> Option<String> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let raw = base64::engine::general_purpose::STANDARD
        .decode(result.get("data")?.as_str()?)
        .ok()?;
    let extension = match result.get("mime_type").and_then(Value::as_str) {
        Some("image/jpeg") => "jpg",
        _ => "png",
    };
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or_default();
    let name = format!(
        "{millis}-{}.{extension}",
        NEXT.fetch_add(1, Ordering::Relaxed)
    );
    std::fs::create_dir_all(dir).ok()?;
    std::fs::write(dir.join(&name), raw).ok()?;
    Some(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_screenshot_is_saved_with_its_image_type_and_other_results_are_not() {
        let dir = tempfile::tempdir().unwrap();
        let data = base64::engine::general_purpose::STANDARD.encode(b"image bytes");
        let jpeg = save_screenshot(
            dir.path(),
            &json!({"data": data, "mime_type": "image/jpeg"}),
        )
        .unwrap();
        assert!(jpeg.ends_with(".jpg"));
        assert_eq!(
            std::fs::read(dir.path().join(&jpeg)).unwrap(),
            b"image bytes"
        );
        let png = save_screenshot(dir.path(), &json!({"data": data})).unwrap();
        assert!(png.ends_with(".png") && png != jpeg);
        assert!(save_screenshot(dir.path(), &json!({"elements": "x"})).is_none());
        assert!(save_screenshot(dir.path(), &json!({"data": "not base64!"})).is_none());
    }
}
