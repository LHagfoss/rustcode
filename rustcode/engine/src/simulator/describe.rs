//! A device's screen as a short list of the elements an agent can read or
//! act on, from AXe's accessibility tree on iOS and `uiautomator dump` on
//! Android.

use serde_json::Value;

/// The most elements one description lists.
pub(super) const MAX_ELEMENTS: usize = 400;

/// One element on screen; its frame is in the device's own pixels.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Element {
    pub role: String,
    pub label: String,
    pub value: String,
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Element {
    fn worth_listing(&self, actionable: bool) -> bool {
        self.width > 0.0
            && self.height > 0.0
            && (actionable
                || !self.label.is_empty()
                || !self.value.is_empty()
                || !self.id.is_empty())
    }
}

/// Roles an iOS element is listed for even without a label.
const IOS_ACTIONABLE: [&str; 8] = [
    "Button",
    "TextField",
    "SecureTextField",
    "SearchField",
    "Switch",
    "Slider",
    "Cell",
    "Link",
];

/// The elements in AXe's `describe-ui` JSON, with points scaled by `scale`
/// into pixels.
pub(super) fn ios_elements(tree: &Value, scale: f64) -> Vec<Element> {
    let mut found = Vec::new();
    walk_ios(tree, scale, &mut found);
    found
}

fn walk_ios(node: &Value, scale: f64, found: &mut Vec<Element>) {
    match node {
        Value::Array(nodes) => nodes.iter().for_each(|node| walk_ios(node, scale, found)),
        Value::Object(fields) => {
            let text = |key: &str| {
                fields
                    .get(key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or_default()
                    .to_owned()
            };
            let frame = fields.get("frame");
            let number = |key: &str| {
                frame
                    .and_then(|frame| frame.get(key))
                    .and_then(Value::as_f64)
                    .unwrap_or_default()
                    * scale
            };
            let mut role = text("type");
            if role.is_empty() {
                role = text("role").trim_start_matches("AX").to_owned();
            }
            let element = Element {
                role,
                label: text("AXLabel"),
                value: text("AXValue"),
                id: text("AXUniqueId"),
                x: number("x"),
                y: number("y"),
                width: number("width"),
                height: number("height"),
            };
            if element.worth_listing(IOS_ACTIONABLE.contains(&element.role.as_str())) {
                found.push(element);
            }
            if let Some(children) = fields.get("children") {
                walk_ios(children, scale, found);
            }
        }
        _ => {}
    }
}

/// The elements in `uiautomator dump` XML.
pub(super) fn android_elements(xml: &str) -> Vec<Element> {
    xml.split("<node ")
        .skip(1)
        .filter_map(|node| {
            let tag = node.split('>').next()?;
            let bounds = parse_bounds(&attribute(tag, "bounds"))?;
            let class = attribute(tag, "class");
            let role = class.rsplit('.').next().unwrap_or_default().to_owned();
            let element = Element {
                role,
                label: attribute(tag, "content-desc"),
                value: attribute(tag, "text"),
                id: attribute(tag, "resource-id"),
                x: bounds.0,
                y: bounds.1,
                width: bounds.2 - bounds.0,
                height: bounds.3 - bounds.1,
            };
            let actionable = attribute(tag, "clickable") == "true"
                || attribute(tag, "checkable") == "true"
                || role_is_editable(&element.role);
            element.worth_listing(actionable).then_some(element)
        })
        .collect()
}

fn role_is_editable(role: &str) -> bool {
    role.contains("EditText")
}

fn attribute(tag: &str, name: &str) -> String {
    let needle = format!(" {name}=\"");
    let padded = format!(" {tag}");
    let Some(start) = padded.find(&needle) else {
        return String::new();
    };
    let rest = &padded[start + needle.len()..];
    let raw = rest.split('"').next().unwrap_or_default();
    unescape(raw).trim().to_owned()
}

fn unescape(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#10;", " ")
        .replace("&amp;", "&")
}

/// `[x1,y1][x2,y2]` as its four numbers.
fn parse_bounds(text: &str) -> Option<(f64, f64, f64, f64)> {
    let numbers: Vec<f64> = text
        .split(|ch: char| !ch.is_ascii_digit() && ch != '-')
        .filter(|part| !part.is_empty())
        .filter_map(|part| part.parse().ok())
        .collect();
    match numbers.as_slice() {
        [x1, y1, x2, y2] => Some((*x1, *y1, *x2, *y2)),
        _ => None,
    }
}

/// The elements as lines an agent reads, each with its centre in a
/// screenshot `factor` times the device's pixel size.
pub(super) fn render(elements: &[Element], factor: f64) -> String {
    let mut lines: Vec<String> = elements
        .iter()
        .take(MAX_ELEMENTS)
        .map(|element| {
            let mut line = if element.role.is_empty() {
                "Element".to_owned()
            } else {
                element.role.clone()
            };
            if !element.label.is_empty() {
                line.push_str(&format!(" {:?}", element.label));
            }
            if !element.value.is_empty() && element.value != element.label {
                line.push_str(&format!(" value={:?}", element.value));
            }
            if !element.id.is_empty() {
                line.push_str(&format!(" id={}", element.id));
            }
            let centre_x = (element.x + element.width / 2.0) * factor;
            let centre_y = (element.y + element.height / 2.0) * factor;
            line.push_str(&format!(
                " at {centre_x:.0},{centre_y:.0} size {:.0}x{:.0}",
                element.width * factor,
                element.height * factor
            ));
            line
        })
        .collect();
    if elements.len() > MAX_ELEMENTS {
        lines.push(format!(
            "… {} more elements not listed",
            elements.len() - MAX_ELEMENTS
        ));
    }
    if lines.is_empty() {
        return "No labelled or tappable elements were found; take a simulator_screenshot instead"
            .into();
    }
    lines.join("\n")
}
