//! macOS desktop control: Accessibility for reading and acting by ref,
//! events posted to the target process behind the user's windows for keys,
//! scrolls and pixel clicks, ScreenCaptureKit for window screenshots, and
//! AppKit for the agent's cursor.

mod ax;
mod background;
mod capture;
mod ffi;
mod input;
pub mod signature;
mod skylight;
mod ui;

use super::{MAX_ELEMENTS, Op, drag, keys, side_limit};
use ffi::{CGPoint, CGRect};
use objc2::msg_send;
use objc2::rc::{Retained, autoreleasepool};
use objc2::runtime::{AnyClass, AnyObject};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::HashMap;

pub use ui::run_main_thread;

/// The geometry of the latest screenshot of one window: its bounds in points
/// and its size in pixels, to turn screenshot pixels back into points.
#[derive(Clone)]
struct ShotGeometry {
    view: crate::region::View,
    title: Option<String>,
    bounds: CGRect,
    width: f64,
    height: f64,
}

#[derive(Default)]
struct State {
    refs: HashMap<i32, Vec<ax::Element>>,
    shots: HashMap<(i32, u32), ShotGeometry>,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::default());
}

/// Answer one request. Runs on the worker's request thread.
pub fn handle(op: Op) -> Result<Value, String> {
    autoreleasepool(|_| dispatch(op))
}

fn dispatch(op: Op) -> Result<Value, String> {
    match op {
        Op::Status => Ok(status(false)),
        Op::RequestPermissions => Ok(status(true)),
        Op::Windows => Ok(json!({
            "windows": capture::windows().iter().filter(|window| window.is_listable()).map(capture::Window::json).collect::<Vec<_>>(),
        })),
        Op::App { pid } => app(pid),
        Op::Screenshot {
            pid,
            window_id,
            max_side,
        } => screenshot(pid, window_id, side_limit(max_side), None),
        Op::ScreenshotRegion {
            pid,
            window_id,
            region,
        } => screenshot(pid, window_id, crate::region::CAPTURE_SIDE, Some(region)),
        Op::Snapshot {
            pid,
            window_id,
            max_elements,
            query,
        } => {
            needs_accessibility()?;
            let limit = max_elements.unwrap_or(300).clamp(1, MAX_ELEMENTS);
            let (answer, refs) = ax::snapshot(pid, window_id, limit, query.as_deref())?;
            STATE.with(|state| state.borrow_mut().refs.insert(pid, refs));
            Ok(answer)
        }
        Op::Click {
            pid,
            element,
            window_id,
            x,
            y,
            button,
            count,
            foreground,
        } => {
            needs_accessibility()?;
            let right = match button.as_deref() {
                None | Some("left") => false,
                Some("right") => true,
                Some(other) => return Err(format!("unknown button '{other}'")),
            };
            let target = input_target(pid, foreground)?;
            click(
                target,
                pid,
                element,
                window_id,
                (x, y),
                right,
                count.unwrap_or(1),
            )
        }
        Op::Type {
            pid,
            element,
            window_id,
            text,
            direct,
            foreground,
        } => {
            needs_accessibility()?;
            let target = input_target(pid, foreground)?;
            type_text(target, pid, element, window_id, &text, direct)
        }
        Op::Key {
            pid,
            key,
            window_id,
            foreground,
        } => {
            needs_accessibility()?;
            let combo = keys::parse(&key)?;
            let target = input_target(pid, foreground)?;
            let window = window_id.or_else(|| {
                ax::Element::app(pid)
                    .ok()
                    .and_then(|app| app.main_window_id())
            });
            let session = background::Session::begin(target, pid);
            background::Session::prepare(&session, window);
            input::key(target, combo)?;
            Ok(json!({"pressed": key, "how": how(foreground), "window_id": window}))
        }
        Op::Scroll {
            pid,
            element,
            window_id,
            x,
            y,
            dx,
            dy,
            foreground,
        } => {
            needs_accessibility()?;
            let (point, window) = target_point(pid, element.as_deref(), window_id, x, y)?;
            let target = input_target(pid, foreground)?;
            ui::glide(point);
            let _session = background::Session::begin(target, pid);
            let pointer = input::PointerReturn::hold(target);
            input::scroll(target, point, dx, dy)?;
            drop(pointer);
            Ok(
                json!({"scrolled": {"dx": dx, "dy": dy}, "how": how(foreground), "window_id": window}),
            )
        }
        Op::BackgroundDrag(request) => {
            needs_accessibility()?;
            background_drag(&request)
        }
        Op::Drag(request) => {
            needs_accessibility()?;
            drag_between(&request)
        }
        Op::DragEnd { drop } => drag::end(drop),
        Op::Open(request) => super::open::run(&request),
    }
}

fn background_drag(request: &drag::DragRequest) -> Result<Value, String> {
    request.background(drag::BackgroundPlatform::MacOs, Some(false))?;
    let pid = request.pid;
    let target = input::Target::Background(pid);
    let _session = background::Session::begin(target, pid);
    if let (Some(element), Some(value)) = (&request.from.element, request.to.value) {
        return with_ref(pid, element, |found| {
            let id = found.window().and_then(|window| window.window_id());
            if request
                .from_window()
                .or(request.to_window())
                .is_some_and(|expected| Some(expected) != id)
            {
                return Err(
                    "The slider belongs to a different window. Take a fresh snapshot".into(),
                );
            }
            let actual = found.set_slider(value)?;
            Ok(
                json!({"how":"accessibility", "pid":pid, "window_id":id, "requested":value, "value":actual}),
            )
        });
    }
    let locate = |place: &drag::Place, window| {
        let (point, resolved) =
            target_point(pid, place.element.as_deref(), window, place.x, place.y)?;
        let id = resolved
            .filter(|id| window.is_none_or(|expected| expected == *id))
            .ok_or("Could not confirm the drag window. Take a fresh snapshot or screenshot")?;
        Ok::<_, String>((point, id))
    };
    let (from, id) = locate(&request.from, request.from_window())?;
    let (to, end) = locate(&request.to, request.to_window())?;
    if id != end {
        return Err("Dragging across windows requires foreground: true".into());
    }
    let listed = capture::windows()
        .into_iter()
        .find(|w| w.pid == pid && w.window_id == id && holds(w.bounds, from) && holds(w.bounds, to))
        .ok_or("Both points must be inside the same app window. Take a fresh screenshot")?;
    let window = input::Window {
        id,
        origin: listed.bounds.origin,
    };
    let plan = request.plan_for((from.x, from.y), (to.x, to.y), Some(id), true);
    ui::start_drag(from);
    drag::run(
        Box::new(input::DragMouse::new(0, target, Some(window))),
        plan,
    )
}

fn drag_between(request: &drag::DragRequest) -> Result<Value, String> {
    let flags = keys::parse(&request.cancel_combo())?.flags;
    let target_pid = request.target_pid();
    if target_pid != request.pid {
        input_target(target_pid, true)?;
    }
    input_target(request.pid, true)?;
    let locate = |pid, place: &drag::Place, window| {
        target_point(pid, place.element.as_deref(), window, place.x, place.y)
    };
    let (from, _) = locate(request.pid, &request.from, request.from_window())?;
    let (to, window) = locate(target_pid, &request.to, request.to_window())?;
    let listed = capture::windows();
    for (end, pid, point) in [("from", request.pid, from), ("to", target_pid, to)] {
        let top = listed
            .iter()
            .find(|window| window.is_listable() && holds(window.bounds, point));
        if let Some(top) = top.filter(|top| top.pid != pid) {
            return Err(drag::covered(end, &top.app));
        }
    }
    ui::glide(from);
    drag::run(
        Box::new(input::DragMouse::new(
            flags,
            input::Target::Foreground,
            None,
        )),
        request.plan((from.x, from.y), (to.x, to.y), window),
    )
}

fn holds(bounds: CGRect, point: CGPoint) -> bool {
    (bounds.origin.x..bounds.origin.x + bounds.size.width).contains(&point.x)
        && (bounds.origin.y..bounds.origin.y + bounds.size.height).contains(&point.y)
}

/// The longest wait for a raised app to become the frontmost one.
const FRONT_LIMIT: std::time::Duration = std::time::Duration::from_millis(250);
const FRONT_POLL: std::time::Duration = std::time::Duration::from_millis(15);
/// A moment for WindowServer to route input to the app once it is in front.
const FRONT_GRACE: std::time::Duration = std::time::Duration::from_millis(40);

/// Where an action's input goes; in the foreground, the app is brought to
/// the front first so the system's input stream reaches it.
fn input_target(pid: i32, foreground: bool) -> Result<input::Target, String> {
    if !foreground {
        return Ok(input::Target::Background(pid));
    }
    ax::Element::app(pid)?.bring_to_front()?;
    crate::wait_until(FRONT_LIMIT, FRONT_POLL, || {
        background::frontmost_pid() == Some(pid)
    });
    std::thread::sleep(FRONT_GRACE);
    if background::frontmost_pid() != Some(pid) {
        return Err("The target did not keep focus. No foreground input was sent.".into());
    }
    Ok(input::Target::Foreground)
}

fn how(foreground: bool) -> &'static str {
    if foreground { "foreground" } else { "event" }
}

pub(super) fn status(prompt: bool) -> Value {
    let accessibility = ax::trusted(prompt);
    // SAFETY: neither call has preconditions.
    let screen_recording = unsafe {
        if prompt && !ffi::CGPreflightScreenCaptureAccess() {
            ffi::CGRequestScreenCaptureAccess()
        } else {
            ffi::CGPreflightScreenCaptureAccess()
        }
    };
    json!({
        "platform": "macos",
        "supported": true,
        "reason": Value::Null,
        "accessibility": accessibility,
        "screen_recording": screen_recording,
        "executable": std::env::current_exe().ok().map(|path| path.display().to_string()),
    })
}

fn needs_accessibility() -> Result<(), String> {
    if ax::trusted(false) {
        Ok(())
    } else {
        Err(ax::describe(-25211))
    }
}

fn app(pid: i32) -> Result<Value, String> {
    let class = AnyClass::get(c"NSRunningApplication").ok_or("AppKit is unavailable")?;
    // SAFETY: the selectors are NSRunningApplication's; nil answers are handled.
    unsafe {
        let running: Option<Retained<AnyObject>> =
            msg_send![class, runningApplicationWithProcessIdentifier: pid];
        let running = running.ok_or_else(|| format!("No app runs with pid {pid}"))?;
        let name: Option<Retained<AnyObject>> = msg_send![&running, localizedName];
        let bundle: Option<Retained<AnyObject>> = msg_send![&running, bundleIdentifier];
        Ok(json!({
            "pid": pid,
            "name": name.as_deref().map(capture::ns_text),
            "bundle_id": bundle.as_deref().map(capture::ns_text),
        }))
    }
}

fn screenshot(
    pid: i32,
    window_id: u32,
    max_side: u32,
    region: Option<[u32; 4]>,
) -> Result<Value, String> {
    let listed = capture::windows()
        .into_iter()
        .find(|window| window.window_id == window_id)
        .ok_or_else(|| format!("Window {window_id} is not on screen; list windows again"))?;
    if listed.pid != pid {
        return Err(format!("Window {window_id} belongs to another app"));
    }
    let mut shot = capture::screenshot(window_id, f64::from(max_side))?;
    let view = crate::region::crop(&mut shot.png, &mut shot.width, &mut shot.height, region)?;
    STATE.with(|state| {
        state.borrow_mut().shots.insert(
            (pid, window_id),
            ShotGeometry {
                view,
                title: listed.title,
                bounds: shot.bounds,
                width: f64::from(shot.width),
                height: f64::from(shot.height),
            },
        )
    });
    let mut result = shot.json(pid, window_id);
    if let Some(rect) = region {
        result["region"] = json!(rect);
    }
    Ok(result)
}

fn with_ref<T>(
    pid: i32,
    element: &str,
    act: impl FnOnce(&ax::Element) -> Result<T, String>,
) -> Result<T, String> {
    let index = element
        .strip_prefix('e')
        .and_then(|n| n.parse::<usize>().ok())
        .filter(|n| *n > 0)
        .ok_or_else(|| format!("'{element}' is not a ref such as e12"))?;
    STATE.with(|state| {
        let state = state.borrow();
        let refs = state
            .refs
            .get(&pid)
            .ok_or("Take a computer_snapshot of that app first")?;
        let found = refs
            .get(index - 1)
            .ok_or_else(|| format!("{element} is not in the latest snapshot"))?;
        found.role()?;
        act(found)
    })
}

/// The global point an action targets, and the window it lands in when known.
fn target_point(
    pid: i32,
    element: Option<&str>,
    window_id: Option<u32>,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<(CGPoint, Option<u32>), String> {
    if let Some(element) = element {
        return with_ref(pid, element, |found| {
            let frame = found
                .frame()
                .ok_or("That element has no position on screen")?;
            let window = found.window().and_then(|window| window.window_id());
            Ok((frame.center(), window))
        });
    }
    let (Some(x), Some(y)) = (x, y) else {
        return Err("Pass a ref from computer_snapshot, or x and y with window_id".into());
    };
    let window_id =
        window_id.ok_or("x and y need the window_id of the screenshot they come from")?;
    let shot = STATE
        .with(|state| state.borrow().shots.get(&(pid, window_id)).cloned())
        .ok_or("Take a computer_screenshot of that window first; x and y are its pixels")?;
    let current = capture::windows()
        .into_iter()
        .find(|window| window.pid == pid && window.window_id == window_id)
        .ok_or_else(|| {
            format!("Window {window_id} is no longer on screen; run computer_windows again")
        })?;
    check_bounds(window_id, shot.bounds, current.bounds)?;
    check_title(shot.title.as_deref(), current.title.as_deref())?;
    if !(0.0..=shot.width).contains(&x) || !(0.0..=shot.height).contains(&y) {
        return Err(format!(
            "x and y must be inside the {}x{} screenshot",
            shot.width, shot.height
        ));
    }
    let (x, y) = shot.view.point(x / shot.width, y / shot.height);
    Ok((
        CGPoint {
            x: shot.bounds.origin.x + x * shot.bounds.size.width,
            y: shot.bounds.origin.y + y * shot.bounds.size.height,
        },
        Some(window_id),
    ))
}

fn check_title(previous: Option<&str>, current: Option<&str>) -> Result<(), String> {
    if previous != current {
        return Err("Window title changed since the screenshot. Verify the active tab and take a fresh computer_screenshot before using coordinates.".into());
    }
    Ok(())
}

fn check_bounds(window_id: u32, previous: CGRect, current: CGRect) -> Result<(), String> {
    if previous != current {
        return Err(format!(
            "Window {window_id} moved or resized since the last screenshot (was {}, now {}). Take a fresh computer_screenshot before retrying the click or scroll.",
            capture::rect_json(previous),
            capture::rect_json(current),
        ));
    }
    Ok(())
}

enum PressOutcome {
    Pressed,
    Closed,
    Fallback,
}

fn click(
    target: input::Target,
    pid: i32,
    element: Option<String>,
    window_id: Option<u32>,
    (x, y): (Option<f64>, Option<f64>),
    right: bool,
    count: u8,
) -> Result<Value, String> {
    let (point, window) = target_point(pid, element.as_deref(), window_id, x, y)?;
    ui::glide(point);
    ui::press();
    let session = background::Session::begin(target, pid);
    let foreground = target == input::Target::Foreground;
    if let Some(element) = &element
        && !foreground
        && !right
        && count == 1
    {
        let outcome = with_ref(pid, element, |found| {
            if !found.actions().iter().any(|action| action == "AXPress") {
                return Ok(PressOutcome::Fallback);
            }
            match found.perform("AXPress") {
                Ok(()) => Ok(PressOutcome::Pressed),
                Err(_) if found.role().is_err() => Ok(PressOutcome::Closed),
                Err(_) => Ok(PressOutcome::Fallback),
            }
        })?;
        match outcome {
            PressOutcome::Pressed => {
                return Ok(
                    json!({"clicked": element, "how": "accessibility", "window_id": window}),
                );
            }
            PressOutcome::Closed => {
                return Ok(json!({
                    "clicked": element,
                    "how": "accessibility",
                    "note": "element closed during press; check the after screenshot before retrying",
                    "window_id": window,
                }));
            }
            PressOutcome::Fallback => {}
        }
    }
    let capture_window = window;
    let window = background::window(pid, window);
    background::Session::prepare(&session, window.map(|window| window.id));
    let pointer = input::PointerReturn::hold(target);
    let clicked = input::click(target, point, window, right, count);
    drop(pointer);
    clicked?;
    Ok(json!({
        "clicked": element.unwrap_or_else(|| format!("{:.0},{:.0}", point.x, point.y)),
        "how": how(foreground),
        "window_id": capture_window,
    }))
}

fn type_text(
    target: input::Target,
    pid: i32,
    element: Option<String>,
    window_id: Option<u32>,
    text: &str,
    direct: bool,
) -> Result<Value, String> {
    use crate::text_edit::Direct;
    let session = background::Session::begin(target, pid);
    let foreground = target == input::Target::Foreground;
    let mut element_window = None;
    let mut attempt = Direct::Unavailable;
    if let Some(element) = &element {
        enum Field {
            Inserted(Value),
            Keyboard(Option<u32>, Option<CGPoint>),
        }
        let field = with_ref(pid, element, |found| {
            if found.is_secure() {
                return Err("That is a password field; hand it to the user instead".to_owned());
            }
            let window = found.window().and_then(|window| window.window_id());
            if window_id.zip(window).is_some_and(|(a, b)| a != b) {
                return Err(
                    "The field belongs to a different window. Take a fresh snapshot".into(),
                );
            }
            if direct && !foreground {
                attempt = found.insert_text(text)?;
            }
            if attempt == Direct::Inserted {
                return Ok(Field::Inserted(json!({
                    "typed": text.chars().count(), "how": "accessibility", "verified": true,
                    "target": found.focus_description(), "window_id": window.or(window_id),
                })));
            }
            let focused = found.flag("AXFocused") == Some(true)
                || (found.focus().is_ok() && found.flag("AXFocused") == Some(true));
            let click = if focused {
                None
            } else {
                Some(
                    found
                        .frame()
                        .ok_or("Cannot focus or locate that field")?
                        .center(),
                )
            };
            Ok(Field::Keyboard(window, click))
        })?;
        let (window, click) = match field {
            Field::Inserted(answer) => return Ok(answer),
            Field::Keyboard(window, click) => (window, click),
        };
        element_window = window;
        if let Some(point) = click {
            ui::glide(point);
            let click_window = background::window(pid, window_id.or(element_window));
            background::Session::prepare(&session, click_window.map(|window| window.id));
            let _pointer = input::PointerReturn::hold(target);
            input::click(target, point, click_window, false, 1)?;
        }
    }
    let app = ax::Element::app(pid)?;
    let capture_window = window_id
        .or(element_window)
        .or_else(|| app.main_window_id());
    let focused = app.focused();
    if focused.as_ref().is_some_and(ax::Element::is_secure) {
        return Err("The focused field is a password field; hand it to the user instead".into());
    }
    let focus = focused.as_ref().map(ax::Element::focus_description);
    if let Some(focused) = &focused
        && !foreground
        && element.is_none()
        && direct
        && !skylight::available()
    {
        attempt = focused.insert_text(text)?;
        if attempt == Direct::Inserted {
            return Ok(
                json!({"typed": text.chars().count(), "how": "accessibility", "verified": true, "focus": focus, "window_id": capture_window}),
            );
        }
    }
    let window = window_id
        .or_else(|| {
            focused
                .as_ref()
                .and_then(ax::Element::window)
                .and_then(|window| window.window_id())
        })
        .or(capture_window);
    background::Session::prepare(&session, window);
    let send = |field: &ax::Element| -> Result<bool, String> {
        let current = app
            .focused()
            .ok_or("Cannot confirm keyboard focus. Take a fresh snapshot.")?;
        if !field.same(&current)
            || current.is_secure()
            || window
                .zip(current.window().and_then(|w| w.window_id()))
                .is_some_and(|(a, b)| a != b)
        {
            return Err(
                "Keyboard focus changed. No keystrokes were sent. Take a fresh snapshot.".into(),
            );
        }
        let before = field.field_value();
        if !attempt.can_send_keys(before.as_deref()) {
            return Err(
                "The field changed during background recovery. Inspect it before continuing."
                    .into(),
            );
        }
        input::type_text(target, text)?;
        let Some(before) = before else {
            return Ok(false);
        };
        if !field.verify_text(&before, text)? {
            return Err("The field stayed empty after background typing. Check the target before continuing.".into());
        }
        Ok(true)
    };
    let verified = match (foreground, element.as_deref(), focused.as_ref()) {
        (false, Some(reference), _) => with_ref(pid, reference, send)?,
        (false, None, Some(field))
            if attempt == Direct::StillEmpty || field.field_value().is_some() =>
        {
            send(field)?
        }
        _ => {
            input::type_text(target, text)?;
            false
        }
    };
    Ok(
        json!({"typed": text.chars().count(), "how": how(foreground), "verified": verified, "focus": focus, "window_id": capture_window}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_tab_changes_without_echoing_titles() {
        assert!(check_title(None, None).is_ok());
        assert!(check_title(Some("A"), Some("A")).is_ok());
        assert!(check_title(Some("A"), None).is_err());
        let error = check_title(Some("private"), Some("other")).unwrap_err();
        assert!(!error.contains("private"));
        assert!(!error.contains("other"));
    }

    #[test]
    fn rejects_coordinates_from_before_a_move_or_resize() {
        let mut bounds = CGRect::default();
        bounds.size.width = 2257.0;
        assert!(check_bounds(42, bounds, bounds).is_ok());
        let mut moved = bounds;
        moved.origin.x += 1133.0;
        assert!(
            check_bounds(42, bounds, moved)
                .unwrap_err()
                .contains("moved or resized")
        );
        let mut resized = bounds;
        resized.size.width = 1700.0;
        assert!(
            check_bounds(42, bounds, resized)
                .unwrap_err()
                .contains("computer_screenshot")
        );
    }
}
