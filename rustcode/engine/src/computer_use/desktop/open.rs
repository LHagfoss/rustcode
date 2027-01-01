//! `computer_open`: Full access covers HTTPS pages. No launch creates a grant.

use super::{ACTION_LIMIT, App, Op, drag::Subject};
use crate::computer_use::desktop_worker;
use crate::computer_worker::open::{OpenRequest, Target};
use serde_json::Value;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

pub(super) const TOOL: &str = "computer_open";
/// Marks what was opened in grants and records, where apps have ids.
pub(super) const KEY_PREFIX: &str = "open:";
const POLL: Duration = Duration::from_millis(300);
const WINDOW_LIMIT: Duration = Duration::from_secs(3);

/// What the user approves. The record names an app but never a page, whose
/// address may be private.
pub(super) fn subject(request: &OpenRequest) -> Result<Subject, String> {
    let target = request
        .target()
        .map_err(|e| format!("{e}. Nothing was opened."))?;
    let app = |key: &str| App {
        key: format!("{KEY_PREFIX}{key}"),
        name: target.text().to_owned(),
        sensitive: true,
    };
    let recorded = match &target {
        Target::Url(_) => app("url"),
        Target::App(name) => app(&name.to_lowercase()),
    };
    let mut approval = app(target.text());
    if crate::computer_worker::hyprland_session() {
        approval
            .name
            .push_str(" on a private desktop (temporary profile)");
    }
    Ok(Subject {
        apps: vec![recorded],
        approval: Some(approval),
    })
}

/// Open it, then answer with the windows on screen once they change.
pub(super) async fn run(op: &Op, cancel: &CancellationToken) -> Result<Value, String> {
    let private = crate::computer_worker::hyprland_session();
    let before = windows(cancel, private).await;
    let mut result = desktop_worker::call(op.clone(), ACTION_LIMIT, cancel).await?;
    let started = Instant::now();
    loop {
        tokio::select! {
            _ = cancel.cancelled() => return Err("Cancelled".into()),
            _ = tokio::time::sleep(POLL) => {}
        }
        let now = windows(cancel, private).await;
        let expired = started.elapsed() >= WINDOW_LIMIT;
        let changed = now != before;
        if private {
            if now
                .as_ref()
                .and_then(Value::as_array)
                .is_none_or(Vec::is_empty)
            {
                if expired {
                    return Err("No private window appeared. Check computer_windows for a late launch. No host fallback was attempted.".into());
                }
                continue;
            }
            if expired && !changed {
                result["warning"] = Value::String("The private window list did not change. Check the existing window before retrying.".into());
            }
        }
        if changed || expired {
            if let (Some(now), Some(fields)) = (now, result.as_object_mut()) {
                fields.insert("windows".into(), now);
            }
            return Ok(result);
        }
    }
}

async fn windows(cancel: &CancellationToken, private: bool) -> Option<Value> {
    let mut windows = desktop_worker::call(Op::Windows, ACTION_LIMIT, cancel)
        .await
        .ok()?
        .get_mut("windows")
        .map(Value::take)?;
    if private {
        windows.as_array_mut()?.retain(|w| w["desktop"] == "agent");
    }
    Some(windows)
}

#[cfg(test)]
mod tests {
    use super::super::{has_grant, op_for};
    use super::*;
    use serde_json::json;

    fn opening(args: Value) -> Subject {
        let Op::Open(request) = op_for(TOOL, &args).unwrap() else {
            panic!("not an open request");
        };
        subject(&request).unwrap()
    }

    #[test]
    fn opening_names_what_opens_without_a_persistent_grant() {
        let page = opening(json!({"url": "https://Example.com/reset?token=abc", "purpose": "x"}));
        let approval = page.approval.unwrap();
        assert!(
            approval
                .name
                .starts_with("https://example.com/reset?token=abc")
        );
        assert!(approval.sensitive);
        assert!(!has_grant("thread-open", &approval));
        assert_eq!(page.apps[0].key, "open:url");
        let app = opening(json!({"app": "Notes"}));
        assert_eq!(app.apps[0].key, "open:notes");
        assert!(app.approval.unwrap().name.starts_with("Notes"));
    }

    #[test]
    fn full_access_covers_only_validated_https_pages() {
        for (args, covered) in [
            (json!({"url":"HTTPS://example.com/settings"}), true),
            (
                json!({"url":"http://example.com/https://example.com"}),
                false,
            ),
            (json!({"app":"Notes"}), false),
        ] {
            let approval = opening(args.clone()).approval.unwrap();
            let op = op_for(TOOL, &args).unwrap();
            assert_eq!(approval.covered_by_full_access(&op), covered);
            assert!(!has_grant("thread-open", &approval));
        }
    }

    #[test]
    fn one_approval_never_covers_another_page() {
        let key = |url: &str| opening(json!({"url": url})).approval.unwrap().key;
        assert_ne!(key("https://example.com/a"), key("https://example.com/b"));
    }

    #[test]
    fn two_threads_can_open_pages_at_once() {
        let page = || opening(json!({"url": "https://example.com"}));
        assert!(page().claim("thread-open-a").is_ok());
        assert!(page().claim("thread-open-b").is_ok());
    }
}
