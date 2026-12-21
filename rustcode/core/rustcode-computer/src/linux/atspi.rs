//! The accessibility tree on Linux, read over AT-SPI2's own D-Bus bus: the
//! session bus names its address, the registry lists one accessible
//! application per connection, and each connection's process id ties an
//! application to the pid a window carries.

use super::x11::{Rect, Window};
use crate::MAX_ELEMENTS;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::sync::OnceLock;
use std::time::Duration;
use zbus::blocking::Connection;
use zbus::zvariant::{DynamicType, OwnedObjectPath, OwnedValue, Type};

const REGISTRY: &str = "org.a11y.atspi.Registry";
const ROOT: &str = "/org/a11y/atspi/accessible/root";
const ACCESSIBLE: &str = "org.a11y.atspi.Accessible";
const COMPONENT: &str = "org.a11y.atspi.Component";
const ACTION: &str = "org.a11y.atspi.Action";
const TEXT: &str = "org.a11y.atspi.Text";
const EDITABLE: &str = "org.a11y.atspi.EditableText";
const VALUE: &str = "org.a11y.atspi.Value";
const SCREEN: u32 = 0;
const WINDOW: u32 = 1;
const ENABLED: u32 = 8;
const FOCUSED: u32 = 12;
const SENSITIVE: u32 = 24;
const SHOWING: u32 = 25;
const MAX_TEXT: usize = 160;
const MAX_VISITED: usize = 6000;
const MAX_DEPTH: usize = 48;
const CALL_TIMEOUT: Duration = Duration::from_secs(3);
const QUIET: [&str; 5] = ["filler", "panel", "section", "unknown", "redundant object"];
const TOP_LEVEL: [&str; 5] = ["frame", "window", "dialog", "alert", "file chooser"];
const PRESS_NAMES: [&str; 6] = ["click", "press", "activate", "toggle", "jump", "open"];

fn bus() -> Result<&'static Connection, String> {
    static BUS: OnceLock<Result<Connection, String>> = OnceLock::new();
    BUS.get_or_init(connect).as_ref().map_err(Clone::clone)
}

fn connect() -> Result<Connection, String> {
    let unavailable =
        |e: zbus::Error| format!("The accessibility bus (AT-SPI2) is not reachable: {e}");
    let session = Connection::session().map_err(unavailable)?;
    let _ = session.call_method(
        Some("org.a11y.Bus"),
        "/org/a11y/bus",
        Some("org.freedesktop.DBus.Properties"),
        "Set",
        &(
            "org.a11y.Status",
            "IsEnabled",
            zbus::zvariant::Value::from(true),
        ),
    );
    let address: String = session
        .call_method(
            Some("org.a11y.Bus"),
            "/org/a11y/bus",
            Some("org.a11y.Bus"),
            "GetAddress",
            &(),
        )
        .map_err(unavailable)?
        .body()
        .deserialize()
        .map_err(unavailable)?;
    zbus::blocking::connection::Builder::address(address.as_str())
        .map_err(unavailable)?
        .method_timeout(CALL_TIMEOUT)
        .build()
        .map_err(unavailable)
}

/// Whether the accessibility bus answers, as `status` reports it.
pub fn available() -> bool {
    bus().is_ok()
}

/// One accessible object: its application's connection and its path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Node {
    bus: String,
    path: OwnedObjectPath,
}

impl Node {
    fn call<B, R>(&self, interface: &str, method: &str, body: &B) -> Result<R, String>
    where
        B: serde::Serialize + DynamicType,
        R: DeserializeOwned + Type,
    {
        let failed = |e: zbus::Error| format!("{method}: {e}");
        bus()?
            .call_method(
                Some(self.bus.as_str()),
                self.path.as_str(),
                Some(interface),
                method,
                body,
            )
            .map_err(failed)?
            .body()
            .deserialize()
            .map_err(failed)
    }

    fn property(&self, interface: &str, name: &str) -> Result<OwnedValue, String> {
        self.call("org.freedesktop.DBus.Properties", "Get", &(interface, name))
    }

    fn name(&self) -> Option<String> {
        self.property(ACCESSIBLE, "Name")
            .ok()
            .and_then(|value| String::try_from(value).ok())
            .and_then(nonempty)
    }

    fn role(&self) -> String {
        let name: String = self
            .call(ACCESSIBLE, "GetRoleName", &())
            .unwrap_or_else(|_| "unknown".into());
        if !name.is_empty() {
            return name;
        }
        role_name(self.call::<_, u32>(ACCESSIBLE, "GetRole", &()).ok()).into()
    }

    fn states(&self) -> u32 {
        self.call::<_, Vec<u32>>(ACCESSIBLE, "GetState", &())
            .ok()
            .and_then(|words| words.first().copied())
            .unwrap_or(0)
    }

    fn children(&self) -> Vec<Node> {
        self.call::<_, Vec<(String, OwnedObjectPath)>>(ACCESSIBLE, "GetChildren", &())
            .unwrap_or_default()
            .into_iter()
            .map(|(bus, path)| Node { bus, path })
            .collect()
    }

    fn interfaces(&self) -> Vec<String> {
        self.call(ACCESSIBLE, "GetInterfaces", &())
            .unwrap_or_default()
    }

    fn extents(&self) -> Option<Rect> {
        self.extents_in(SCREEN)
    }

    fn extents_in(&self, origin: u32) -> Option<Rect> {
        let (x, y, width, height): (i32, i32, i32, i32) =
            self.call(COMPONENT, "GetExtents", &(origin,)).ok()?;
        (width > 0 && height > 0).then_some(Rect {
            x,
            y,
            width,
            height,
        })
    }

    fn text(&self) -> Option<String> {
        let text: String = self.call(TEXT, "GetText", &(0i32, MAX_TEXT as i32)).ok()?;
        nonempty(text)
    }

    fn value(&self) -> Option<String> {
        let value = f64::try_from(self.property(VALUE, "CurrentValue").ok()?).ok()?;
        Some(if value.fract() == 0.0 {
            format!("{value:.0}")
        } else {
            format!("{value}")
        })
    }
}

/// AT-SPI2's role names by number (`AtspiRole`), for apps such as WebKitGTK
/// that answer `GetRole` but leave `GetRoleName` empty.
const ROLES: [&str; 130] = [
    "invalid",
    "accelerator label",
    "alert",
    "animation",
    "arrow",
    "calendar",
    "canvas",
    "check box",
    "check menu item",
    "color chooser",
    "column header",
    "combo box",
    "date editor",
    "desktop icon",
    "desktop frame",
    "dial",
    "dialog",
    "directory pane",
    "drawing area",
    "file chooser",
    "filler",
    "focus traversable",
    "font chooser",
    "frame",
    "glass pane",
    "html container",
    "icon",
    "image",
    "internal frame",
    "label",
    "layered pane",
    "list",
    "list item",
    "menu",
    "menu bar",
    "menu item",
    "option pane",
    "page tab",
    "page tab list",
    "panel",
    "password text",
    "popup menu",
    "progress bar",
    "push button",
    "radio button",
    "radio menu item",
    "root pane",
    "row header",
    "scroll bar",
    "scroll pane",
    "separator",
    "slider",
    "spin button",
    "split pane",
    "status bar",
    "table",
    "table cell",
    "table column header",
    "table row header",
    "tearoff menu item",
    "terminal",
    "text",
    "toggle button",
    "tool bar",
    "tool tip",
    "tree",
    "tree table",
    "unknown",
    "viewport",
    "window",
    "extended",
    "header",
    "footer",
    "paragraph",
    "ruler",
    "application",
    "autocomplete",
    "editbar",
    "embedded",
    "entry",
    "chart",
    "caption",
    "document frame",
    "heading",
    "page",
    "section",
    "redundant object",
    "form",
    "link",
    "input method window",
    "table row",
    "tree item",
    "document spreadsheet",
    "document presentation",
    "document text",
    "document web",
    "document email",
    "comment",
    "list box",
    "grouping",
    "image map",
    "notification",
    "info bar",
    "level bar",
    "title bar",
    "block quote",
    "audio",
    "video",
    "definition",
    "article",
    "landmark",
    "log",
    "marquee",
    "math",
    "rating",
    "timer",
    "static",
    "math fraction",
    "math root",
    "subscript",
    "superscript",
    "description list",
    "description term",
    "description value",
    "footnote",
    "content deletion",
    "content insertion",
    "mark",
    "suggestion",
    "push button menu",
];

fn role_name(number: Option<u32>) -> &'static str {
    number
        .and_then(|number| ROLES.get(number as usize))
        .copied()
        .unwrap_or("unknown")
}

/// Containers walked into even when they do not say they are showing:
/// WebKitGTK's scroll pane around a page never does, yet its page is shown.
const PASS_THROUGH: [&str; 8] = [
    "filler",
    "panel",
    "section",
    "scroll pane",
    "viewport",
    "embedded",
    "redundant object",
    "unknown",
];

fn has(states: u32, state: u32) -> bool {
    states & (1 << state) != 0
}

/// Whether a node is on screen. A node that reports no states at all is
/// passed through rather than hidden: GTK 4 puts such placeholders between
/// a window and a WebKit view's content, which lives in another process.
fn shown(states: u32) -> bool {
    states == 0 || has(states, SHOWING)
}

fn nonempty(text: String) -> Option<String> {
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    let mut short: String = text.chars().take(MAX_TEXT).collect();
    if short.len() < text.len() {
        short.push('…');
    }
    Some(short.replace('\n', " "))
}

/// "push button" as `PushButton`, the way the other platforms name roles.
fn role_title(role: &str) -> String {
    role.split([' ', '-', '_'])
        .filter(|word| !word.is_empty())
        .map(|word| {
            let mut chars = word.chars();
            chars
                .next()
                .map(|first| first.to_uppercase().chain(chars).collect::<String>())
                .unwrap_or_default()
        })
        .collect()
}

fn process_id(name: &str) -> Option<i32> {
    let pid: u32 = bus()
        .ok()?
        .call_method(
            Some("org.freedesktop.DBus"),
            "/org/freedesktop/DBus",
            Some("org.freedesktop.DBus"),
            "GetConnectionUnixProcessID",
            &(name,),
        )
        .ok()?
        .body()
        .deserialize()
        .ok()?;
    i32::try_from(pid).ok()
}

fn applications() -> Result<Vec<Node>, String> {
    let root = Node {
        bus: REGISTRY.into(),
        path: OwnedObjectPath::try_from(ROOT).map_err(|e| e.to_string())?,
    };
    bus()?;
    Ok(root.children())
}

fn window_id(node: &Node) -> u32 {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut hash = DefaultHasher::new();
    (&node.bus, node.path.as_str()).hash(&mut hash);
    (hash.finish() as u32).max(1)
}

pub fn windows() -> Result<Vec<Window>, String> {
    let mut windows = Vec::new();
    for app in applications()? {
        let Some(pid) = process_id(&app.bus) else {
            continue;
        };
        for node in app.children() {
            if !TOP_LEVEL.contains(&node.role().as_str()) || !shown(node.states()) {
                continue;
            }
            let bounds = node.extents_in(WINDOW).unwrap_or(Rect {
                x: 0,
                y: 0,
                width: 0,
                height: 0,
            });
            windows.push(Window {
                window_id: window_id(&node),
                pid,
                app: super::x11::display_name(pid),
                title: node.name().unwrap_or_default(),
                bounds,
            });
        }
    }
    Ok(windows)
}

fn application(pid: i32) -> Result<Node, String> {
    applications()?
        .into_iter()
        .find(|app| process_id(&app.bus) == Some(pid))
        .ok_or_else(|| {
            format!(
                "The app with pid {pid} shows no accessibility tree (AT-SPI2). Chrome and Electron apps read the accessibility switch when they start: ask the user to restart the app once. Until then use computer_screenshot"
            )
        })
}

/// The application's top-level accessible for `window`: the one with its
/// title, else the one at its place, else the first shown.
fn top_level(app: &Node, window: &Window) -> Result<Node, String> {
    let tops: Vec<(Node, Option<String>, u32)> = app
        .children()
        .into_iter()
        .filter(|node| TOP_LEVEL.contains(&node.role().as_str()))
        .map(|node| {
            let name = node.name();
            let states = node.states();
            (node, name, states)
        })
        .collect();
    if super::portal() {
        return tops
            .into_iter()
            .find(|(node, _, _)| window_id(node) == window.window_id)
            .map(|(node, _, _)| node)
            .ok_or_else(|| "Window changed. List windows again.".into());
    }
    let near = |rect: Rect| {
        (rect.x - window.bounds.x).abs() < 80
            && (rect.y - window.bounds.y).abs() < 80
            && (rect.width - window.bounds.width).abs() < 80
            && (rect.height - window.bounds.height).abs() < 80
    };
    tops.iter()
        .find(|(_, name, _)| {
            !window.title.is_empty() && name.as_deref() == Some(window.title.as_str())
        })
        .or_else(|| {
            tops.iter()
                .find(|(node, _, _)| node.extents().is_some_and(near))
        })
        .or_else(|| tops.iter().find(|(_, _, states)| has(*states, SHOWING)))
        .or_else(|| tops.first())
        .map(|(node, _, _)| node.clone())
        .ok_or_else(|| "That window has no accessibility tree; use computer_screenshot".into())
}

/// An element a snapshot listed, kept so a ref can act on it.
#[derive(Debug, Clone)]
pub struct Element {
    node: Node,
    secure: bool,
}

/// Read `window`'s tree as indented lines with a ref per element.
pub fn snapshot(
    window: &Window,
    max_elements: usize,
    query: Option<&str>,
) -> Result<(Value, Vec<Element>), String> {
    let app = application(window.pid)?;
    let root = top_level(&app, window)?;
    let max_elements = max_elements.min(MAX_ELEMENTS);
    let mut lines = Vec::new();
    let mut refs = Vec::new();
    let mut visited = 0usize;
    let mut truncated = false;
    let mut stack = vec![(root, 0usize)];
    while let Some((node, depth)) = stack.pop() {
        visited += 1;
        if visited > MAX_VISITED || refs.len() >= max_elements {
            truncated = true;
            break;
        }
        let states = node.states();
        let role = node.role();
        if depth > 0 && !shown(states) {
            if PASS_THROUGH.contains(&role.as_str()) && depth < MAX_DEPTH {
                for child in node.children().into_iter().rev() {
                    stack.push((child, depth));
                }
            }
            continue;
        }
        let secure = role == "password text";
        let label = node.name();
        let interfaces = node.interfaces();
        let value = if secure {
            None
        } else if interfaces.iter().any(|name| name == TEXT) {
            node.text()
        } else if interfaces.iter().any(|name| name == VALUE) {
            node.value()
        } else {
            None
        };
        let quiet = QUIET.contains(&role.as_str()) && label.is_none() && value.is_none();
        let child_depth = if quiet { depth } else { depth + 1 };
        let title = role_title(&role);
        if !quiet && crate::matches_query(query, &title, label.as_deref(), value.as_deref()) {
            let mut line = format!("{}[e{}] {}", "  ".repeat(depth), refs.len() + 1, title);
            if let Some(label) = &label {
                line.push_str(&format!(" \"{label}\""));
            }
            if let Some(value) = &value
                && Some(value) != label.as_ref()
            {
                line.push_str(&format!(" value=\"{value}\""));
            }
            if secure {
                line.push_str(" (password)");
            }
            if !has(states, ENABLED) && !has(states, SENSITIVE) {
                line.push_str(" (disabled)");
            }
            if has(states, FOCUSED) {
                line.push_str(" (focused)");
            }
            lines.push(line);
            refs.push(Element {
                node: node.clone(),
                secure,
            });
        }
        if depth < MAX_DEPTH {
            for child in node.children().into_iter().rev() {
                stack.push((child, child_depth));
            }
        }
    }
    let answer = json!({
        "pid": window.pid,
        "window_id": window.window_id,
        "elements": lines.join("\n"),
        "count": refs.len(),
        "truncated": truncated,
    });
    Ok((answer, refs))
}

/// Whether the element the app has focused is a password field, looked up
/// before typing into whatever has focus.
pub fn focused_is_password(pid: i32) -> bool {
    let Ok(app) = application(pid) else {
        return false;
    };
    let mut stack = vec![(app, 0usize)];
    let mut visited = 0usize;
    while let Some((node, depth)) = stack.pop() {
        visited += 1;
        if visited > MAX_VISITED {
            break;
        }
        let states = node.states();
        if depth > 0 && !shown(states) {
            if depth < MAX_DEPTH && PASS_THROUGH.contains(&node.role().as_str()) {
                stack.extend(node.children().into_iter().map(|child| (child, depth + 1)));
            }
            continue;
        }
        if has(states, FOCUSED) {
            return node.role() == "password text";
        }
        if depth < MAX_DEPTH {
            stack.extend(node.children().into_iter().map(|child| (child, depth + 1)));
        }
    }
    false
}

impl Element {
    /// Whether the element is still there, so a stale ref fails clearly.
    pub fn check(&self) -> Result<(), String> {
        self.node
            .call::<_, String>(ACCESSIBLE, "GetRoleName", &())
            .map(|_| ())
            .map_err(|_| "That element is gone; take a new computer_snapshot".to_owned())
    }

    pub fn rect(&self) -> Option<Rect> {
        self.node.extents()
    }

    /// Its position measured from its window's corner.
    pub fn rect_in_window(&self) -> Option<Rect> {
        self.node.extents_in(WINDOW)
    }

    pub fn is_secure(&self) -> bool {
        self.secure
    }

    /// Press it through its click-like action; `false` when it has none.
    pub fn press(&self) -> Result<bool, String> {
        let Ok(count) = self
            .node
            .property(ACTION, "NActions")
            .and_then(|value| i32::try_from(value).map_err(|e| e.to_string()))
        else {
            return Ok(false);
        };
        if count <= 0 {
            return Ok(false);
        }
        let names: Vec<String> = (0..count)
            .map(|index| {
                self.node
                    .call::<_, String>(ACTION, "GetName", &(index,))
                    .unwrap_or_default()
                    .to_lowercase()
            })
            .collect();
        let Some(index) = PRESS_NAMES
            .iter()
            .find_map(|wanted| names.iter().position(|name| name == wanted))
        else {
            return Ok(false);
        };
        self.node
            .call::<_, bool>(ACTION, "DoAction", &(index as i32,))
            .map_err(|e| format!("Could not press that element: {e}"))
    }

    /// Append `text` to an editable field; `false` when it is not one.
    pub fn append_value(&self, text: &str) -> Result<bool, String> {
        if !self.node.interfaces().iter().any(|name| name == EDITABLE) {
            return Ok(false);
        }
        let end = self
            .node
            .property(TEXT, "CharacterCount")
            .ok()
            .and_then(|value| i32::try_from(value).ok())
            .unwrap_or(0);
        let length = text.chars().count() as i32;
        self.node
            .call::<_, bool>(EDITABLE, "InsertText", &(end, text, length))
            .map_err(|e| format!("Could not type into that element: {e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roles_read_like_the_other_platforms() {
        assert_eq!(role_title("push button"), "PushButton");
        assert_eq!(role_title("password text"), "PasswordText");
        assert_eq!(role_title("label"), "Label");
    }

    #[test]
    fn listed_text_is_one_short_line() {
        assert_eq!(nonempty("  ".into()), None);
        assert_eq!(nonempty("a\nb".into()).as_deref(), Some("a b"));
        let long = "x".repeat(MAX_TEXT + 5);
        assert_eq!(nonempty(long).unwrap().chars().count(), MAX_TEXT + 1);
    }

    #[test]
    fn states_are_bits_of_the_first_word() {
        assert!(has(1 << SHOWING, SHOWING));
        assert!(!has(1 << SHOWING, FOCUSED));
    }

    #[test]
    fn numeric_roles_name_what_webkit_leaves_empty() {
        assert_eq!(role_name(Some(40)), "password text");
        assert_eq!(role_name(Some(49)), "scroll pane");
        assert_eq!(role_name(Some(95)), "document web");
        assert_eq!(role_name(Some(129)), "push button menu");
        assert_eq!(role_name(Some(500)), "unknown");
        assert_eq!(role_name(None), "unknown");
    }

    #[test]
    fn a_node_without_states_is_passed_through() {
        assert!(shown(0));
        assert!(shown(1 << SHOWING));
        assert!(!shown(1 << ENABLED));
    }
}
