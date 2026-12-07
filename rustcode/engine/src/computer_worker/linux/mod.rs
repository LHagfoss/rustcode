//! Linux desktop control on an X11 session: AT-SPI2 for reading and acting
//! by ref in the background, X11 for the window list and screenshots, and
//! XTEST for pointer and keyboard input. X11 offers no way to send input to
//! a window behind the user's that apps accept, so input other than a ref
//! action needs `foreground: true`, which is approved separately.

mod atspi;
mod input;
mod x11;

use super::{MAX_ELEMENTS, Op, side_limit};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Mutex;
use x11::{Rect, Window};

const BACKGROUND_INPUT: &str = "On Linux only ref actions run behind your windows (a click that presses the element, typing into an editable field). Pass foreground: true to use the pointer and keyboard; it brings the window to the front and moves the pointer for the action.";

#[derive(Clone, Copy)]
struct ShotGeometry {
    bounds: Rect,
    width: f64,
    height: f64,
}

struct Snapshot {
    window_id: u32,
    elements: Vec<atspi::Element>,
}

#[derive(Default)]
struct State {
    refs: HashMap<i32, Snapshot>,
    shots: HashMap<(i32, u32), ShotGeometry>,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);

fn with_state<T>(act: impl FnOnce(&mut State) -> T) -> T {
    let mut guard = STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    act(guard.get_or_insert_with(State::default))
}

/// Why this session cannot be driven, from its session type and `DISPLAY`.
pub fn reason(session_type: Option<&str>, display: Option<&str>) -> Option<&'static str> {
    if session_type.is_some_and(|kind| kind.eq_ignore_ascii_case("wayland")) {
        return Some(
            "Desktop control on Linux needs an X11 session for now; Wayland follows (docs/adr/0011-os-computer-use.md).",
        );
    }
    if display.is_none_or(|value| value.trim().is_empty()) {
        return Some(
            "Desktop control on Linux needs an X11 desktop, and DISPLAY is not set here (a server without a desktop has none).",
        );
    }
    None
}

pub fn current_reason() -> Option<&'static str> {
    reason(
        std::env::var("XDG_SESSION_TYPE").ok().as_deref(),
        std::env::var("DISPLAY").ok().as_deref(),
    )
}

pub fn status() -> Value {
    let reason = current_reason();
    json!({
        "platform": "linux",
        "supported": reason.is_none(),
        "reason": reason,
        "accessibility": reason.is_none() && atspi::available(),
        "screen_recording": reason.is_none(),
        "executable": std::env::current_exe().ok().map(|path| path.display().to_string()),
    })
}

/// Answer one request.
pub fn handle(op: Op) -> Result<Value, String> {
    if !matches!(op, Op::Status | Op::RequestPermissions)
        && let Some(reason) = current_reason()
    {
        return Err(reason.to_owned());
    }
    match op {
        Op::Status | Op::RequestPermissions => Ok(status()),
        Op::Windows => Ok(json!({
            "windows": x11::windows()?.iter().map(Window::json).collect::<Vec<_>>(),
        })),
        Op::App { pid } => app(pid),
        Op::Screenshot {
            pid,
            window_id,
            max_side,
        } => screenshot(pid, window_id, side_limit(max_side)),
        Op::Snapshot {
            pid,
            window_id,
            max_elements,
            query,
        } => {
            let window = window_of(pid, window_id)?;
            let limit = max_elements.unwrap_or(300).clamp(1, MAX_ELEMENTS);
            let (answer, elements) = atspi::snapshot(&window, limit, query.as_deref())?;
            with_state(|state| {
                state.refs.insert(
                    pid,
                    Snapshot {
                        window_id: window.window_id,
                        elements,
                    },
                )
            });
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
            let right = match button.as_deref() {
                None | Some("left") => false,
                Some("right") => true,
                Some(other) => return Err(format!("unknown button '{other}'")),
            };
            let count = count.unwrap_or(1);
            if let Some(element) = &element
                && !foreground
                && !right
                && count == 1
                && with_ref(pid, element, atspi::Element::press)?
            {
                return Ok(json!({"clicked": element, "how": "accessibility"}));
            }
            foreground_only(foreground)?;
            let (point, window) = target_point(pid, element.as_deref(), window_id, x, y)?;
            input::bring_to_front(window)?;
            input::click(point, right, count)?;
            Ok(json!({
                "clicked": element.unwrap_or_else(|| format!("{},{}", point.0, point.1)),
                "how": "foreground",
            }))
        }
        Op::Type {
            pid,
            element,
            window_id,
            text,
            foreground,
        } => type_text(pid, element, window_id, &text, foreground),
        Op::Key {
            pid,
            key,
            window_id,
            foreground,
        } => {
            let combo = input::parse(&key)?;
            foreground_only(foreground)?;
            let window = window_of(pid, window_id)?.window_id;
            input::bring_to_front(window)?;
            input::key(&combo)?;
            Ok(json!({"pressed": key, "how": "foreground", "window_id": window}))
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
            foreground_only(foreground)?;
            let (point, window) = target_point(pid, element.as_deref(), window_id, x, y)?;
            input::bring_to_front(window)?;
            input::scroll(point, dx, dy)?;
            Ok(json!({"scrolled": {"dx": dx, "dy": dy}, "how": "foreground"}))
        }
    }
}

fn foreground_only(foreground: bool) -> Result<(), String> {
    if foreground {
        Ok(())
    } else {
        Err(BACKGROUND_INPUT.into())
    }
}

/// The app's identity: `bundle_id` is its executable's file name (such as
/// `firefox`), what grants and the always-ask list match.
fn app(pid: i32) -> Result<Value, String> {
    let executable = x11::executable(pid).ok_or_else(|| format!("No app runs with pid {pid}"))?;
    Ok(json!({
        "pid": pid,
        "name": x11::display_name(pid),
        "bundle_id": executable,
    }))
}

/// A window of the app: the one named, which must be its, or its frontmost.
fn window_of(pid: i32, window_id: Option<u32>) -> Result<Window, String> {
    let listed = x11::windows()?;
    match window_id {
        Some(id) => {
            let window = listed
                .into_iter()
                .find(|window| window.window_id == id)
                .ok_or_else(|| format!("Window {id} is not on screen; list windows again"))?;
            if window.pid != pid {
                return Err(format!("Window {id} belongs to another app"));
            }
            Ok(window)
        }
        None => listed
            .into_iter()
            .find(|window| window.pid == pid)
            .ok_or_else(|| format!("The app with pid {pid} has no window on screen")),
    }
}

fn screenshot(pid: i32, window_id: u32, max_side: u32) -> Result<Value, String> {
    let window = window_of(pid, Some(window_id))?;
    let shot = x11::screenshot(window.window_id, max_side)?;
    with_state(|state| {
        state.shots.insert(
            (pid, window_id),
            ShotGeometry {
                bounds: shot.bounds,
                width: f64::from(shot.width),
                height: f64::from(shot.height),
            },
        )
    });
    Ok(shot.json(pid, window_id))
}

fn with_ref<T>(
    pid: i32,
    element: &str,
    act: impl FnOnce(&atspi::Element) -> Result<T, String>,
) -> Result<T, String> {
    let index = element
        .strip_prefix('e')
        .and_then(|n| n.parse::<usize>().ok())
        .filter(|n| *n > 0)
        .ok_or_else(|| format!("'{element}' is not a ref such as e12"))?;
    let found = with_state(|state| {
        let snapshot = state
            .refs
            .get(&pid)
            .ok_or("Take a computer_snapshot of that app first")?;
        snapshot
            .elements
            .get(index - 1)
            .cloned()
            .ok_or_else(|| format!("{element} is not in the latest snapshot"))
    })?;
    found.check()?;
    act(&found)
}

/// Map a point in a screenshot of `bounds` scaled to `width` x `height`
/// back to the screen.
fn screen_point(shot: ShotGeometry, x: f64, y: f64) -> Result<(i32, i32), String> {
    if !(0.0..=shot.width).contains(&x) || !(0.0..=shot.height).contains(&y) {
        return Err(format!(
            "x and y must be inside the {}x{} screenshot",
            shot.width, shot.height
        ));
    }
    Ok((
        shot.bounds.x + (x / shot.width * f64::from(shot.bounds.width)).round() as i32,
        shot.bounds.y + (y / shot.height * f64::from(shot.bounds.height)).round() as i32,
    ))
}

/// The screen point an action targets and the window it lands in.
fn target_point(
    pid: i32,
    element: Option<&str>,
    window_id: Option<u32>,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<((i32, i32), u32), String> {
    if let Some(element) = element {
        let rect = with_ref(pid, element, |found| {
            found
                .rect()
                .ok_or_else(|| "That element has no position on screen".to_owned())
        })?;
        let window = with_state(|state| state.refs.get(&pid).map(|snapshot| snapshot.window_id));
        let window = match window {
            Some(id) => window_of(pid, Some(id)).or_else(|_| window_of(pid, None))?,
            None => window_of(pid, None)?,
        };
        return Ok((rect.center(), window.window_id));
    }
    let (Some(x), Some(y)) = (x, y) else {
        return Err("Pass a ref from computer_snapshot, or x and y with window_id".into());
    };
    let window_id =
        window_id.ok_or("x and y need the window_id of the screenshot they come from")?;
    let shot = with_state(|state| state.shots.get(&(pid, window_id)).copied())
        .ok_or("Take a computer_screenshot of that window first; x and y are its pixels")?;
    let window = window_of(pid, Some(window_id))?;
    Ok((screen_point(shot, x, y)?, window.window_id))
}

fn type_text(
    pid: i32,
    element: Option<String>,
    window_id: Option<u32>,
    text: &str,
    foreground: bool,
) -> Result<Value, String> {
    let capture_window;
    if let Some(element) = &element {
        let appended = with_ref(pid, element, |found| {
            if found.is_secure() {
                return Err("That is a password field; hand it to the user instead".to_owned());
            }
            if foreground {
                return Ok(false);
            }
            found.append_value(text)
        })?;
        if appended {
            let target_window = window_id
                .or_else(|| with_state(|state| state.refs.get(&pid).map(|snap| snap.window_id)));
            return Ok(json!({
                "typed": text.chars().count(),
                "how": "accessibility",
                "window_id": target_window,
            }));
        }
        foreground_only(foreground)?;
        let (point, window) = target_point(pid, Some(element), window_id, None, None)?;
        capture_window = window;
        input::bring_to_front(window)?;
        input::click(point, false, 1)?;
    } else {
        foreground_only(foreground)?;
        let window = window_of(pid, window_id)?.window_id;
        capture_window = window;
        input::bring_to_front(window)?;
    }
    if atspi::focused_is_password(pid) {
        return Err("The focused field is a password field; hand it to the user instead".into());
    }
    input::type_text(text)?;
    Ok(json!({
        "typed": text.chars().count(),
        "how": "foreground",
        "window_id": capture_window,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_x11_session_with_a_display_is_driven() {
        assert!(reason(Some("x11"), Some(":0")).is_none());
        assert!(reason(None, Some(":1")).is_none());
        assert!(
            reason(Some("wayland"), Some(":0"))
                .unwrap()
                .contains("Wayland")
        );
        assert!(reason(Some("x11"), None).unwrap().contains("DISPLAY"));
        assert!(reason(None, Some(" ")).unwrap().contains("DISPLAY"));
    }

    #[test]
    fn screenshot_pixels_map_back_to_the_screen() {
        let shot = ShotGeometry {
            bounds: Rect {
                x: 100,
                y: 50,
                width: 3200,
                height: 1600,
            },
            width: 1600.0,
            height: 800.0,
        };
        assert_eq!(screen_point(shot, 800.0, 400.0).unwrap(), (1700, 850));
        assert!(screen_point(shot, 1601.0, 0.0).is_err());
    }

    #[test]
    fn a_smaller_capture_still_maps_a_click_to_the_same_screen_point() {
        let bounds = Rect {
            x: 100,
            y: 50,
            width: 3200,
            height: 1600,
        };
        let full = ShotGeometry {
            bounds,
            width: 1600.0,
            height: 800.0,
        };
        let after = ShotGeometry {
            bounds,
            width: 1024.0,
            height: 512.0,
        };
        assert_eq!(screen_point(full, 800.0, 400.0).unwrap(), (1700, 850));
        assert_eq!(screen_point(after, 512.0, 256.0).unwrap(), (1700, 850));
        assert!(screen_point(after, 1100.0, 0.0).is_err());
    }

    #[test]
    fn background_input_points_to_foreground() {
        assert!(foreground_only(true).is_ok());
        assert!(
            foreground_only(false)
                .unwrap_err()
                .contains("foreground: true")
        );
    }
}
