//! `rc computer-worker`: the process that sees and drives this computer's
//! desktop for the `computer_*` tools (ADR 0011).
//!
//! The engine starts it on the first desktop call and talks to it over
//! stdin/stdout, one JSON request per line and one JSON answer per line. The
//! worker holds the operating system's permissions (Accessibility and Screen
//! Recording on macOS; Windows and Linux ask for none), shows the agent's own cursor
//! on macOS, and runs only actions
//! the engine already approved. Stopping it is a
//! kill; a closed stdin ends it.

pub mod cursor_dismiss;
pub mod cursor_image;
pub mod cursor_motion;
pub mod drag;
#[cfg(unix)]
pub mod hosted;
pub mod keys;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
pub const AGENT_SESSION_ARG: &str = "--agent-session";

pub fn hyprland_session() -> bool {
    #[cfg(target_os = "linux")]
    return linux::hyprland_session();
    #[cfg(not(target_os = "linux"))]
    false
}
#[cfg(target_os = "macos")]
mod macos;
pub mod open;
mod region;
#[cfg(any(test, target_os = "macos"))]
mod text_edit;
#[cfg(windows)]
mod win;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::{BufRead, Write};

/// The first argument that turns `rc` (or `rustcode`) into the worker.
pub const WORKER_ARG: &str = "computer-worker";

/// The most elements one snapshot lists.
pub const MAX_ELEMENTS: usize = 1000;

/// The longest side of a screenshot, in pixels, so it fits a model's image
/// input.
pub const MAX_SIDE: u32 = 1600;

pub fn validate_region([x, y, w, h]: [u32; 4]) -> Result<(), String> {
    if x >= 100 || y >= 100 || w == 0 || h == 0 || w > 100 - x || h > 100 - y {
        return Err("region must be [left, top, width, height] in whole percentages inside the window with positive size".into());
    }
    Ok(())
}

/// The shortest longest side a capture is scaled to, so no request can shrink
/// a screenshot past what a click can aim at.
pub const MIN_SIDE: u32 = 320;

/// The longest side to capture at: `max_side` when given, within
/// [`MIN_SIDE`]..=[`MAX_SIDE`]. Coordinates an action takes are pixels of the
/// capture the engine asked for, so the worker scales rather than the engine.
pub fn side_limit(max_side: Option<u32>) -> u32 {
    max_side.unwrap_or(MAX_SIDE).clamp(MIN_SIDE, MAX_SIDE)
}

/// Wait until `ready` holds, checking every `step`, for at most `limit`;
/// answer whether it held. Used instead of a fixed sleep after raising a
/// window, so foreground input goes out as soon as the window is in front.
pub(crate) fn wait_until(
    limit: std::time::Duration,
    step: std::time::Duration,
    mut ready: impl FnMut() -> bool,
) -> bool {
    let started = std::time::Instant::now();
    loop {
        if ready() {
            return true;
        }
        if started.elapsed() >= limit {
            return false;
        }
        std::thread::sleep(step);
    }
}

#[cfg_attr(
    not(any(target_os = "macos", windows, target_os = "linux")),
    allow(dead_code)
)]
fn normalize_query_text(text: &str) -> String {
    icu_normalizer::ComposingNormalizer::new_nfkc()
        .normalize(text)
        .to_lowercase()
}

/// Whether an accessibility node matches an optional case-insensitive
/// substring `query` against its role, label or value, using Unicode NFKC
/// normalization without altering display text.
#[cfg_attr(
    not(any(target_os = "macos", windows, target_os = "linux")),
    allow(dead_code)
)]
pub(crate) fn matches_query(
    query: Option<&str>,
    role: &str,
    label: Option<&str>,
    value: Option<&str>,
) -> bool {
    let Some(needle) = query.map(str::trim).filter(|q| !q.is_empty()) else {
        return true;
    };
    let needle = normalize_query_text(needle);
    let needle = needle.trim();
    if needle.is_empty() {
        return false;
    }
    normalize_query_text(role).contains(needle)
        || label.is_some_and(|text| normalize_query_text(text).contains(needle))
        || value.is_some_and(|text| normalize_query_text(text).contains(needle))
}

/// One visited accessibility node passed to [`SnapshotCollector`].
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) struct SnapshotNode<'a> {
    pub depth: usize,
    pub role: &'a str,
    pub label: Option<&'a str>,
    pub value: Option<&'a str>,
    pub secure: bool,
    pub enabled: bool,
    pub focused: bool,
    pub quiet: bool,
}

/// Collects matching snapshot lines and refs while distinguishing an empty or
/// unavailable accessibility tree from a populated tree with no query matches.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) struct SnapshotCollector<T> {
    max_elements: usize,
    max_visited: usize,
    query: Option<String>,
    lines: Vec<String>,
    refs: Vec<T>,
    visited: usize,
    tree_elements: usize,
    has_descendant: bool,
    truncated: bool,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl<T> SnapshotCollector<T> {
    pub(crate) fn new(max_elements: usize, max_visited: usize, query: Option<&str>) -> Self {
        let query = query
            .map(str::trim)
            .filter(|q| !q.is_empty())
            .map(str::to_owned);
        Self {
            max_elements,
            max_visited,
            query,
            lines: Vec::new(),
            refs: Vec::new(),
            visited: 0,
            tree_elements: 0,
            has_descendant: false,
            truncated: false,
        }
    }

    pub(crate) fn begin_visit(&mut self) -> bool {
        self.visited += 1;
        if self.visited > self.max_visited || self.refs.len() >= self.max_elements {
            self.truncated = true;
            return false;
        }
        true
    }

    pub(crate) fn visit(&mut self, node: SnapshotNode<'_>, element: T) {
        if node.quiet {
            return;
        }
        self.tree_elements += 1;
        if self.visited > 1 {
            self.has_descendant = true;
        }
        let value = if node.secure { None } else { node.value };
        if !matches_query(self.query.as_deref(), node.role, node.label, value) {
            return;
        }
        let mut line = format!(
            "{}[e{}] {}",
            "  ".repeat(node.depth),
            self.refs.len() + 1,
            node.role
        );
        if let Some(label) = node.label {
            line.push_str(&format!(" \"{label}\""));
        }
        if let Some(value) = value
            && Some(value) != node.label
        {
            line.push_str(&format!(" value=\"{value}\""));
        }
        if node.secure {
            line.push_str(" (password)");
        }
        if !node.enabled {
            line.push_str(" (disabled)");
        }
        if node.focused {
            line.push_str(" (focused)");
        }
        self.lines.push(line);
        self.refs.push(element);
    }

    pub(crate) fn finish(self, pid: i32, window_id: u32) -> (Value, Vec<T>) {
        let tree_empty = !self.truncated && !self.has_descendant;
        let tree_state = if tree_empty { "empty" } else { "populated" };
        let suggestion = if tree_empty {
            Some(
                "Accessibility tree is empty or unavailable (no child controls exposed). Wait and retry computer_snapshot without a query, or take a cropped computer_screenshot with region (for example, the sidebar)."
                    .to_owned(),
            )
        } else if self.refs.is_empty() && self.query.is_some() {
            if self.truncated {
                Some(format!(
                    "Accessibility scan was truncated after checking {} elements without finding a match. Retry computer_snapshot with a narrower window or different query, or take a cropped computer_screenshot with region (for example, the sidebar).",
                    self.tree_elements
                ))
            } else {
                Some(format!(
                    "Accessibility tree is populated ({} elements) and none matched the query. Retry computer_snapshot with a broader query or without a query, or take a cropped computer_screenshot with region (for example, the sidebar).",
                    self.tree_elements
                ))
            }
        } else {
            None
        };
        let mut answer = json!({
            "pid": pid,
            "window_id": window_id,
            "elements": self.lines.join("\n"),
            "count": self.refs.len(),
            "truncated": self.truncated,
            "tree_state": tree_state,
            "available_elements": self.tree_elements,
        });
        if let Some(suggestion) = suggestion {
            answer["suggestion"] = json!(suggestion);
        }
        (answer, self.refs)
    }
}

/// What the engine asks the worker to do. Coordinates are pixels of the
/// latest screenshot of the same window; refs come from the latest snapshot
/// of the same app.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Op {
    Status,
    RequestPermissions,
    Windows,
    App {
        pid: i32,
    },
    ScreenshotRegion {
        pid: i32,
        window_id: u32,
        region: [u32; 4],
    },
    Screenshot {
        pid: i32,
        window_id: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_side: Option<u32>,
    },
    Snapshot {
        pid: i32,
        #[serde(default)]
        window_id: Option<u32>,
        #[serde(default)]
        max_elements: Option<usize>,
        #[serde(default)]
        query: Option<String>,
    },
    Click {
        pid: i32,
        #[serde(default, rename = "ref")]
        element: Option<String>,
        #[serde(default)]
        window_id: Option<u32>,
        #[serde(default)]
        x: Option<f64>,
        #[serde(default)]
        y: Option<f64>,
        #[serde(default)]
        button: Option<String>,
        #[serde(default)]
        count: Option<u8>,
        #[serde(default)]
        foreground: bool,
    },
    Type {
        pid: i32,
        #[serde(default, rename = "ref")]
        element: Option<String>,
        #[serde(default)]
        window_id: Option<u32>,
        text: String,
        #[serde(default)]
        direct: bool,
        #[serde(default)]
        foreground: bool,
    },
    Key {
        pid: i32,
        key: String,
        #[serde(default)]
        window_id: Option<u32>,
        #[serde(default)]
        foreground: bool,
    },
    Scroll {
        pid: i32,
        #[serde(default, rename = "ref")]
        element: Option<String>,
        #[serde(default)]
        window_id: Option<u32>,
        #[serde(default)]
        x: Option<f64>,
        #[serde(default)]
        y: Option<f64>,
        #[serde(default)]
        dx: i32,
        #[serde(default)]
        dy: i32,
        #[serde(default)]
        foreground: bool,
    },
    Drag(drag::DragRequest),
    BackgroundDrag(drag::DragRequest),
    /// Drop, or cancel, the drag left hovering.
    DragEnd {
        drop: bool,
    },
    Open(open::OpenRequest),
}

impl Op {
    /// Whether the action brings the app to the front and uses the system's
    /// own input, for apps that ignore input sent to them in the background.
    pub fn foreground(&self) -> bool {
        match self {
            Op::Click { foreground, .. }
            | Op::Type { foreground, .. }
            | Op::Key { foreground, .. }
            | Op::Scroll { foreground, .. } => *foreground,
            Op::Drag(_) | Op::DragEnd { .. } => true,
            _ => false,
        }
    }

    /// Whether the action sends input, which a drag left hovering refuses.
    fn sends_input(&self) -> bool {
        matches!(
            self,
            Op::Click { .. }
                | Op::Type { .. }
                | Op::Key { .. }
                | Op::Scroll { .. }
                | Op::Drag(_)
                | Op::BackgroundDrag(_)
                | Op::Open(_)
        )
    }
}

/// One request line.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Request {
    pub id: u64,
    #[serde(flatten)]
    pub op: Op,
}

/// One answer line: `result` on success, `error` otherwise.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Reply {
    pub id: u64,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub result: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl Reply {
    fn from(id: u64, outcome: Result<Value, String>) -> Self {
        match outcome {
            Ok(result) => Self {
                id,
                ok: true,
                result,
                error: None,
            },
            Err(error) => Self {
                id,
                ok: false,
                result: Value::Null,
                error: Some(error),
            },
        }
    }
}

/// Whether this process was started as the worker.
pub fn requested() -> bool {
    std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == WORKER_ARG)
}

/// Run the worker until stdin closes or the user stops it. Never returns.
#[cfg(target_os = "macos")]
pub fn run() -> ! {
    std::thread::spawn(|| {
        if hosted::listening() {
            hosted::listen(macos::handle)
        }
        serve(macos::handle);
    });
    macos::run_main_thread(hosted::listening())
}

/// Run the worker until stdin closes. Never returns.
#[cfg(windows)]
pub fn run() -> ! {
    win::prepare();
    serve(win::handle)
}

/// Run the worker until stdin closes. Never returns.
#[cfg(target_os = "linux")]
pub fn run() -> ! {
    if std::env::args_os()
        .nth(2)
        .is_some_and(|arg| arg == AGENT_SESSION_ARG)
    {
        linux::agent::supervise()
    }
    if hosted::listening() {
        hosted::listen(linux::handle)
    }
    serve(linux::handle)
}

/// Run the worker until stdin closes. Never returns.
#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
pub fn run() -> ! {
    #[cfg(unix)]
    if hosted::listening() {
        hosted::listen(unsupported)
    }
    serve(unsupported)
}

fn serve(handle: fn(Op) -> Result<Value, String>) -> ! {
    serve_lines(std::io::stdin().lock(), std::io::stdout(), handle);
    let _ = drag::end(false);
    std::process::exit(0)
}

/// Answer request lines from `input` on `out` until either side closes.
fn serve_lines(input: impl BufRead, mut out: impl Write, handle: fn(Op) -> Result<Value, String>) {
    for line in input.lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Request>(&line) {
            Ok(request) if request.op.sends_input() && drag::is_held() => {
                Reply::from(request.id, Err(drag::BUSY.into()))
            }
            Ok(request) => Reply::from(request.id, handle(request.op)),
            Err(error) => {
                let id = serde_json::from_str::<Value>(&line)
                    .ok()
                    .and_then(|value| value["id"].as_u64())
                    .unwrap_or(0);
                Reply::from(id, Err(format!("invalid request: {error}")))
            }
        };
        let Ok(text) = serde_json::to_string(&reply) else {
            continue;
        };
        if writeln!(out, "{text}").and_then(|()| out.flush()).is_err() {
            break;
        }
    }
}

/// The platform this worker runs on, as `status` reports it.
pub fn platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(windows) {
        "windows"
    } else {
        "linux"
    }
}

/// Why desktop control cannot run on this platform yet, if it cannot.
pub fn unsupported_reason() -> Option<&'static str> {
    #[cfg(target_os = "linux")]
    return linux::current_reason();
    #[cfg(not(target_os = "linux"))]
    if cfg!(any(target_os = "macos", windows)) {
        None
    } else {
        Some(
            "Desktop control runs on macOS, Windows and Linux (X11 or Hyprland) for now (docs/adr/0011-os-computer-use.md).",
        )
    }
}

pub fn read_only_wayland() -> bool {
    #[cfg(target_os = "linux")]
    {
        linux::portal()
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

pub fn check_desktop_op(op: &Op) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    if linux::portal() {
        return linux::portal::check(op);
    }
    let _ = op;
    Ok(())
}

/// Desktop control's permissions here, as Settings shows them; `prompt`
/// asks the operating system to show its permission prompts. The worker the
/// RustCode app hosts answers when it runs, as its grants are the ones the
/// tools use; `hosted` says which answered.
#[cfg(target_os = "macos")]
pub fn permissions(prompt: bool) -> Value {
    let op = if prompt {
        Op::RequestPermissions
    } else {
        Op::Status
    };
    let (mut value, hosted) = match hosted::ask(op) {
        Some(value) => (value, true),
        None => (macos::status(prompt), false),
    };
    value["hosted"] = json!(hosted);
    value
}

/// Desktop control's permissions on Windows: it asks for none.
#[cfg(windows)]
pub fn permissions(_prompt: bool) -> Value {
    win::status()
}

/// Desktop control's permissions on Linux: X11 asks for none; AT-SPI2 must
/// be running for the accessibility tree.
#[cfg(target_os = "linux")]
pub fn permissions(_prompt: bool) -> Value {
    linux::status()
}

/// Desktop control's permissions here: none apply where it is not supported.
#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
pub fn permissions(_prompt: bool) -> Value {
    unsupported(Op::Status).unwrap_or_default()
}

#[cfg_attr(
    any(target_os = "macos", windows, target_os = "linux"),
    allow(dead_code)
)]
fn unsupported(op: Op) -> Result<Value, String> {
    match op {
        Op::Status | Op::RequestPermissions => Ok(json!({
            "platform": platform(),
            "supported": false,
            "reason": unsupported_reason(),
            "accessibility": Value::Null,
            "screen_recording": Value::Null,
        })),
        _ => Err(unsupported_reason()
            .unwrap_or("Desktop control is not available here")
            .to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wait_until_answers_whether_the_condition_held() {
        let step = std::time::Duration::ZERO;
        assert!(wait_until(std::time::Duration::ZERO, step, || true));
        assert!(!wait_until(std::time::Duration::ZERO, step, || false));
        let mut checks = 0;
        assert!(wait_until(std::time::Duration::from_secs(5), step, || {
            checks += 1;
            checks == 3
        }));
        assert_eq!(checks, 3);
    }

    #[test]
    fn requests_parse_with_their_op_and_id() {
        let request: Request =
            serde_json::from_str(r#"{"id":7,"op":"click","pid":42,"ref":"e3","count":2}"#).unwrap();
        assert_eq!(request.id, 7);
        assert_eq!(
            request.op,
            Op::Click {
                pid: 42,
                element: Some("e3".into()),
                window_id: None,
                x: None,
                y: None,
                button: None,
                count: Some(2),
                foreground: false,
            }
        );
        let status: Request = serde_json::from_str(r#"{"id":1,"op":"status"}"#).unwrap();
        assert_eq!(status.op, Op::Status);
        let shot: Request =
            serde_json::from_str(r#"{"id":11,"op":"screenshot","pid":42,"window_id":7}"#).unwrap();
        assert_eq!(
            shot.op,
            Op::Screenshot {
                pid: 42,
                window_id: 7,
                max_side: None,
            }
        );
        let small: Request = serde_json::from_str(
            r#"{"id":12,"op":"screenshot","pid":42,"window_id":7,"max_side":1024}"#,
        )
        .unwrap();
        assert_eq!(
            small.op,
            Op::Screenshot {
                pid: 42,
                window_id: 7,
                max_side: Some(1024),
            }
        );
        let snap: Request =
            serde_json::from_str(r#"{"id":8,"op":"snapshot","pid":42,"query":"Accept"}"#).unwrap();
        assert_eq!(
            snap.op,
            Op::Snapshot {
                pid: 42,
                window_id: None,
                max_elements: None,
                query: Some("Accept".into()),
            }
        );
        let typed: Request =
            serde_json::from_str(r#"{"id":9,"op":"type","pid":42,"window_id":100,"text":"hello"}"#)
                .unwrap();
        assert_eq!(
            typed.op,
            Op::Type {
                pid: 42,
                element: None,
                window_id: Some(100),
                text: "hello".into(),
                direct: false,
                foreground: false,
            }
        );
        let key: Request =
            serde_json::from_str(r#"{"id":10,"op":"key","pid":42,"window_id":100,"key":"cmd+l"}"#)
                .unwrap();
        assert_eq!(
            key.op,
            Op::Key {
                pid: 42,
                key: "cmd+l".into(),
                window_id: Some(100),
                foreground: false,
            }
        );
    }

    #[test]
    fn a_capture_side_defaults_to_1600_and_stays_within_its_limits() {
        assert_eq!(side_limit(None), MAX_SIDE);
        assert_eq!(side_limit(Some(1024)), 1024);
        assert_eq!(side_limit(Some(0)), MIN_SIDE);
        assert_eq!(side_limit(Some(4000)), MAX_SIDE);
    }

    #[test]
    fn snapshot_query_matches_role_label_or_value_case_insensitively() {
        assert!(matches_query(None, "AXButton", Some("Accept"), None));
        assert!(matches_query(Some("   "), "AXButton", Some("Accept"), None));
        assert!(matches_query(
            Some("accept"),
            "AXButton",
            Some("Accept permissions"),
            None
        ));
        assert!(matches_query(Some("button"), "AXButton", None, None));
        assert!(matches_query(
            Some("example.com"),
            "AXTextField",
            Some("Address"),
            Some("https://example.com")
        ));
        assert!(!matches_query(
            Some("cancel"),
            "AXButton",
            Some("Accept"),
            None
        ));
    }

    #[test]
    fn snapshot_query_matches_nfkc_styled_unicode_and_preserves_literal_names() {
        for styled in ["𝑻𝒆𝒔𝒕", "𝐓𝐞𝐬𝐭", "𝑇𝑒𝑠𝑡", "𝒯𝑒𝓈𝓉", "𝕋𝕖𝕤𝕥", "Ｔｅｓｔ", "Ⓣⓔⓢⓣ"]
        {
            assert!(
                matches_query(Some("Test"), "ListItem", Some(styled), None),
                "plain query should match {styled}"
            );
            assert!(
                matches_query(Some(styled), "ListItem", Some("Test"), None),
                "styled query {styled} should match plain label"
            );
        }
        assert!(matches_query(
            Some("hello 42"),
            "ListItem",
            Some("ℎ𝑒𝑙𝑙𝑜\u{3000}𝟒𝟐"),
            None
        ));
        assert!(matches_query(Some("chirz"), "Text", Some("ℭℌℑℜℨ"), None));
        assert!(matches_query(
            Some("Café"),
            "ListItem",
            Some("Cafe\u{0301}"),
            None
        ));
        assert!(matches_query(
            Some("cafe\u{0301}"),
            "ListItem",
            Some("Café"),
            None
        ));
        assert!(!matches_query(
            Some("Cafe"),
            "ListItem",
            Some("Cafe\u{0301}"),
            None
        ));
        assert!(!matches_query(
            Some("ab"),
            "ListItem",
            Some("a\u{200D}b"),
            None
        ));
        assert!(!matches_query(
            Some("\u{200B}"),
            "ListItem",
            Some("Test"),
            None
        ));
        assert!(!matches_query(
            Some("\u{0301}"),
            "ListItem",
            Some("Test"),
            None
        ));
        assert!(!matches_query(
            Some("other"),
            "ListItem",
            Some("𝑻𝒆𝒔𝒕"),
            None
        ));
    }

    #[test]
    fn snapshot_collector_preserves_styled_labels_and_distinct_refs() {
        let mut collector = SnapshotCollector::new(12, 100, Some("Test"));
        let nodes = [
            (0, "Window", Some("ChatApp"), None, false, false, "root"),
            (1, "ListItem", Some("𝑻𝒆𝒔𝒕"), None, false, false, "styled-dm"),
            (1, "ListItem", Some("Test"), None, false, false, "plain-dm"),
            (1, "ListItem", Some("Other"), None, false, false, "other-dm"),
        ];
        for (depth, role, label, value, secure, quiet, id) in nodes {
            assert!(collector.begin_visit());
            collector.visit(
                SnapshotNode {
                    depth,
                    role,
                    label,
                    value,
                    secure,
                    enabled: true,
                    focused: false,
                    quiet,
                },
                id,
            );
        }
        let (answer, refs) = collector.finish(42, 7);
        assert_eq!(answer["count"], 2);
        assert_eq!(answer["truncated"], false);
        assert_eq!(answer["tree_state"], "populated");
        assert_eq!(answer["available_elements"], 4);
        assert!(answer.get("suggestion").is_none());
        assert_eq!(
            answer["elements"],
            "  [e1] ListItem \"𝑻𝒆𝒔𝒕\"\n  [e2] ListItem \"Test\""
        );
        assert_eq!(refs, vec!["styled-dm", "plain-dm"]);
    }

    #[test]
    fn snapshot_collector_distinguishes_empty_tree_populated_unmatched_and_truncated() {
        let mut empty = SnapshotCollector::new(12, 100, Some("Test"));
        assert!(empty.begin_visit());
        empty.visit(
            SnapshotNode {
                depth: 0,
                role: "Window",
                label: Some("ChatApp"),
                value: None,
                secure: false,
                enabled: true,
                focused: false,
                quiet: false,
            },
            "root",
        );
        assert!(empty.begin_visit());
        empty.visit(
            SnapshotNode {
                depth: 1,
                role: "Pane",
                label: None,
                value: None,
                secure: false,
                enabled: true,
                focused: false,
                quiet: true,
            },
            "pane",
        );
        let (empty_answer, empty_refs) = empty.finish(42, 7);
        assert_eq!(empty_answer["count"], 0);
        assert_eq!(empty_answer["tree_state"], "empty");
        assert_eq!(empty_answer["available_elements"], 1);
        assert!(empty_refs.is_empty());
        let empty_suggestion = empty_answer["suggestion"].as_str().unwrap();
        assert!(empty_suggestion.contains("empty or unavailable"));
        assert!(empty_suggestion.contains("region"));

        let mut quiet_root = SnapshotCollector::new(12, 100, Some("Missing"));
        assert!(quiet_root.begin_visit());
        quiet_root.visit(
            SnapshotNode {
                depth: 0,
                role: "Pane",
                label: None,
                value: None,
                secure: false,
                enabled: true,
                focused: false,
                quiet: true,
            },
            "quiet-root",
        );
        assert!(quiet_root.begin_visit());
        quiet_root.visit(
            SnapshotNode {
                depth: 0,
                role: "Button",
                label: Some("Send"),
                value: None,
                secure: false,
                enabled: true,
                focused: false,
                quiet: false,
            },
            "child-at-depth-0",
        );
        let (quiet_root_answer, _) = quiet_root.finish(42, 7);
        assert_eq!(quiet_root_answer["tree_state"], "populated");
        assert_eq!(quiet_root_answer["available_elements"], 1);

        let mut populated = SnapshotCollector::new(12, 100, Some("Missing"));
        for (depth, role, label, id) in [
            (0, "Window", Some("ChatApp"), "root"),
            (1, "ListItem", Some("Alpha"), "alpha"),
            (1, "ListItem", Some("Beta"), "beta"),
        ] {
            assert!(populated.begin_visit());
            populated.visit(
                SnapshotNode {
                    depth,
                    role,
                    label,
                    value: None,
                    secure: false,
                    enabled: true,
                    focused: false,
                    quiet: false,
                },
                id,
            );
        }
        let (pop_answer, pop_refs) = populated.finish(42, 7);
        assert_eq!(pop_answer["count"], 0);
        assert_eq!(pop_answer["tree_state"], "populated");
        assert_eq!(pop_answer["available_elements"], 3);
        assert!(pop_refs.is_empty());
        let pop_suggestion = pop_answer["suggestion"].as_str().unwrap();
        assert!(pop_suggestion.contains("populated (3 elements)"));
        assert!(pop_suggestion.contains("region"));

        let mut truncated = SnapshotCollector::new(12, 2, Some("Missing"));
        assert!(truncated.begin_visit());
        truncated.visit(
            SnapshotNode {
                depth: 0,
                role: "Window",
                label: Some("ChatApp"),
                value: None,
                secure: false,
                enabled: true,
                focused: false,
                quiet: false,
            },
            "root",
        );
        assert!(truncated.begin_visit());
        truncated.visit(
            SnapshotNode {
                depth: 1,
                role: "ListItem",
                label: Some("Alpha"),
                value: None,
                secure: false,
                enabled: true,
                focused: false,
                quiet: false,
            },
            "alpha",
        );
        assert!(!truncated.begin_visit());
        let (trunc_answer, trunc_refs) = truncated.finish(42, 7);
        assert_eq!(trunc_answer["count"], 0);
        assert_eq!(trunc_answer["truncated"], true);
        assert_eq!(trunc_answer["tree_state"], "populated");
        assert!(trunc_refs.is_empty());
        let trunc_suggestion = trunc_answer["suggestion"].as_str().unwrap();
        assert!(trunc_suggestion.contains("truncated"));
        assert!(!trunc_suggestion.contains("none matched"));
    }

    #[test]
    fn snapshot_collector_keeps_secure_control_values_private() {
        let mut by_secret = SnapshotCollector::new(12, 100, Some("hunter2"));
        assert!(by_secret.begin_visit());
        by_secret.visit(
            SnapshotNode {
                depth: 1,
                role: "Edit",
                label: Some("Password"),
                value: Some("hunter2"),
                secure: true,
                enabled: true,
                focused: true,
                quiet: false,
            },
            "pw",
        );
        let (secret_answer, secret_refs) = by_secret.finish(42, 7);
        assert_eq!(secret_answer["count"], 0);
        assert!(secret_refs.is_empty());

        let mut by_label = SnapshotCollector::new(12, 100, Some("Password"));
        assert!(by_label.begin_visit());
        by_label.visit(
            SnapshotNode {
                depth: 1,
                role: "Edit",
                label: Some("Password"),
                value: Some("hunter2"),
                secure: true,
                enabled: true,
                focused: true,
                quiet: false,
            },
            "pw",
        );
        let (label_answer, label_refs) = by_label.finish(42, 7);
        assert_eq!(label_answer["count"], 1);
        assert_eq!(label_refs, vec!["pw"]);
        let text = label_answer["elements"].as_str().unwrap();
        assert_eq!(text, "  [e1] Edit \"Password\" (password) (focused)");
        assert!(!text.contains("hunter2"));
    }

    #[test]
    fn a_reply_carries_either_a_result_or_an_error() {
        let ok = serde_json::to_value(Reply::from(3, Ok(json!({"a":1})))).unwrap();
        assert_eq!(ok, json!({"id":3,"ok":true,"result":{"a":1}}));
        let failed = serde_json::to_value(Reply::from(4, Err("no".into()))).unwrap();
        assert_eq!(failed, json!({"id":4,"ok":false,"error":"no"}));
    }

    #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
    #[test]
    fn other_platforms_report_status_and_refuse_actions() {
        let status = unsupported(Op::Status).unwrap();
        assert_eq!(status["supported"], false);
        assert!(unsupported(Op::Windows).unwrap_err().contains("for now"));
    }
}

/// Resolve RustCode's configuration directory for worker runtime files
/// (such as the hosted socket and saved macOS cursor position).
#[cfg_attr(not(any(unix, target_os = "macos")), allow(dead_code))]
pub(crate) fn config_dir() -> Option<std::path::PathBuf> {
    if let Ok(override_dir) = std::env::var("RUSTCODE_CONFIG_DIR")
        && !override_dir.trim().is_empty()
    {
        let dir = std::path::PathBuf::from(override_dir);
        let _ = std::fs::create_dir_all(&dir);
        return Some(dir);
    }
    #[cfg(windows)]
    let config_root = std::env::var_os("APPDATA")
        .or_else(|| std::env::var_os("LOCALAPPDATA"))
        .map(std::path::PathBuf::from)?;
    #[cfg(not(windows))]
    let config_root = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|path| !path.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME").map(|home| std::path::PathBuf::from(home).join(".config"))
        })?;
    let dir = config_root.join("rustcode");
    let _ = std::fs::create_dir_all(&dir);
    Some(dir)
}
