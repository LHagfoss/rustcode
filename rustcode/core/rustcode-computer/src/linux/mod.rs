//! Linux desktop control on an X11 session: AT-SPI2 for reading and acting
//! by ref in the background, X11 for the window list and screenshots, and
//! XTEST for pointer and keyboard input. X11 offers no way to send input to
//! a window behind the user's that apps accept, so input other than a ref
//! action needs `foreground: true`, which is approved separately.
//!
//! On a Hyprland (Wayland) session the window list and screenshots come from
//! Hyprland instead (`hyprland.rs`). Host actions are limited to AT-SPI2
//! refs. The private X server in `agent.rs` owns raw input for new windows.

pub(crate) mod agent;
mod atspi;
mod hyprland;
mod hyprland_input;
mod hyprland_keys;
mod input;
pub(super) mod portal;
mod x11;

use super::{MAX_ELEMENTS, Op, drag, side_limit};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Mutex;
use x11::{Rect, Window};

const BACKGROUND_INPUT: &str = "On Linux only ref actions run behind your windows (a click that presses the element, typing into an editable field). Pass foreground: true to use the pointer and keyboard; it brings the window to the front and moves the pointer for the action.";

#[derive(Clone, Copy)]
struct ShotGeometry {
    view: crate::region::View,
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

/// Which desktop this worker drives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Backend {
    X11,
    Hyprland,
    Portal,
}

impl Backend {
    fn name(self) -> &'static str {
        match self {
            Backend::X11 => "x11",
            Backend::Hyprland => "hyprland",
            Backend::Portal => "wayland-portal",
        }
    }
}

/// The desktop to drive, from the session type, `DISPLAY` and
/// `HYPRLAND_INSTANCE_SIGNATURE`, or why this session cannot be driven.
fn backend(
    session_type: Option<&str>,
    display: Option<&str>,
    hyprland: Option<&str>,
    desktop: Option<&str>,
) -> Result<Backend, &'static str> {
    if hyprland::detected(hyprland) {
        return Ok(Backend::Hyprland);
    }
    if session_type.is_some_and(|kind| kind.eq_ignore_ascii_case("wayland")) {
        if desktop.is_some_and(|names| {
            names
                .split(':')
                .any(|name| name.eq_ignore_ascii_case("GNOME") || name.eq_ignore_ascii_case("KDE"))
        }) {
            return Ok(Backend::Portal);
        }
        return Err(
            "Desktop control on Wayland supports Hyprland and read-only access on GNOME and KDE (docs/computer-use.md). An X11 session works too.",
        );
    }
    if display.is_none_or(|value| value.trim().is_empty()) {
        return Err(
            "Desktop control on Linux needs a supported Wayland session or an X11 desktop with DISPLAY set.",
        );
    }
    Ok(Backend::X11)
}

fn current_backend() -> Result<Backend, &'static str> {
    backend(
        std::env::var("XDG_SESSION_TYPE").ok().as_deref(),
        std::env::var("DISPLAY").ok().as_deref(),
        std::env::var("HYPRLAND_INSTANCE_SIGNATURE").ok().as_deref(),
        std::env::var("XDG_CURRENT_DESKTOP").ok().as_deref(),
    )
}

pub fn hyprland_session() -> bool {
    current_backend() == Ok(Backend::Hyprland)
}

pub fn portal() -> bool {
    current_backend() == Ok(Backend::Portal)
}

pub fn current_reason() -> Option<&'static str> {
    current_backend().err()
}

pub fn status() -> Value {
    let backend = current_backend();
    let reason = backend.err();
    json!({
        "platform": "linux",
        "backend": backend.ok().map(Backend::name),
        "supported": reason.is_none(),
        "reason": reason,
        "accessibility": reason.is_none() && atspi::available(),
        "screen_recording": reason.is_none() && backend != Ok(Backend::Portal),
        "executable": std::env::current_exe().ok().map(|path| path.display().to_string()),
    })
}

/// The windows on screen, front to back, from the session's desktop.
fn windows() -> Result<Vec<Window>, String> {
    match current_backend()? {
        Backend::X11 => x11::windows(),
        Backend::Hyprland => hyprland::windows(),
        Backend::Portal => atspi::windows(),
    }
}

/// Answer one request.
pub fn handle(op: Op) -> Result<Value, String> {
    if !matches!(op, Op::Status | Op::RequestPermissions)
        && let Some(reason) = current_reason()
    {
        return Err(reason.to_owned());
    }
    if portal() {
        portal::check(&op)?;
    }
    if hyprland_session() && (op.foreground() || matches!(op, Op::Open(_))) {
        return Err(PRIVATE_REQUIRED.into());
    }
    let mut result = dispatch(op)?;
    if agent::private() {
        result["desktop"] = json!("agent");
        if result["how"] == "foreground" {
            result["how"] = json!("agent");
        }
    }
    Ok(result)
}

const PRIVATE_REQUIRED: &str = "Only accessibility clicks and editable field refs are available on your Hyprland desktop. Use computer_open to launch a fresh app on the thread's private desktop. Your pointer and keyboard will not be used.";

fn dispatch(op: Op) -> Result<Value, String> {
    match op {
        Op::Status | Op::RequestPermissions => Ok(status()),
        Op::Windows => Ok(json!({
            "windows": windows()?.iter().map(Window::json).collect::<Vec<_>>(),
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
            Hands::on(&window)?.click(point, right, count)?;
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
            ..
        } => type_text(pid, element, window_id, &text, foreground),
        Op::Key {
            pid,
            key,
            window_id,
            foreground,
        } => {
            let combo = input::parse(&key)?;
            foreground_only(foreground)?;
            let window = window_of(pid, window_id)?;
            Hands::on(&window)?.key(&combo)?;
            Ok(json!({"pressed": key, "how": "foreground", "window_id": window.window_id}))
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
            Hands::on(&window)?.scroll(point, dx, dy)?;
            Ok(json!({"scrolled": {"dx": dx, "dy": dy}, "how": "foreground"}))
        }
        Op::Drag(request) => drag_between(&request),
        Op::BackgroundDrag(_) => Err("Background drags require macOS or Windows".into()),
        Op::DragEnd { drop } => drag::end(drop),
        Op::Open(request) => {
            if agent::private() {
                x11::display()?;
                let _ = atspi::available();
            }
            super::open::run(&request)
        }
    }
}

fn drag_between(request: &drag::DragRequest) -> Result<Value, String> {
    foreground_only(true)?;
    let combo = input::parse(&request.cancel_combo())?;
    let target_pid = request.target_pid();
    let locate = |pid, place: &drag::Place, window| {
        target_point(pid, place.element.as_deref(), window, place.x, place.y)
    };
    let (from, from_window) = locate(request.pid, &request.from, request.from_window())?;
    let (to, to_window) = locate(target_pid, &request.to, request.to_window())?;
    if to_window.window_id != from_window.window_id {
        drop(Hands::on(&to_window)?);
    }
    let mouse: Box<dyn drag::Mouse> = match Hands::on(&from_window)? {
        Hands::X11 => {
            let listed = windows()?;
            for (end, pid, point) in [("from", request.pid, from), ("to", target_pid, to)] {
                let top = listed.iter().find(|window| holds(window.bounds, point));
                if let Some(top) = top.filter(|top| top.pid != pid) {
                    return Err(drag::covered(end, &top.app));
                }
            }
            Box::new(input::DragMouse::new(&combo)?)
        }
        Hands::Hyprland(hands) => Box::new(hyprland_input::DragMouse::new(
            *hands, from, &to_window, to, &combo,
        )?),
    };
    let screen = |(x, y): (i32, i32)| (f64::from(x), f64::from(y));
    drag::run(
        mouse,
        request.plan(screen(from), screen(to), Some(to_window.window_id)),
    )
}

fn holds(bounds: Rect, (x, y): (i32, i32)) -> bool {
    (bounds.x..bounds.x + bounds.width).contains(&x)
        && (bounds.y..bounds.y + bounds.height).contains(&y)
}

fn foreground_only(foreground: bool) -> Result<(), String> {
    input_policy(hyprland_session(), agent::private(), foreground)
}

fn input_policy(hyprland: bool, private: bool, foreground: bool) -> Result<(), String> {
    if hyprland {
        Err(PRIVATE_REQUIRED.into())
    } else if foreground || private {
        Ok(())
    } else {
        Err(BACKGROUND_INPUT.into())
    }
}

/// The pointer and keyboard, with a window brought to the front for them.
enum Hands {
    X11,
    Hyprland(Box<hyprland_input::Hands>),
}

impl Hands {
    fn on(window: &Window) -> Result<Self, String> {
        Ok(match current_backend()? {
            Backend::X11 => {
                input::bring_to_front(window.window_id)?;
                Hands::X11
            }
            Backend::Portal => return Err(portal::READ_ONLY.into()),
            Backend::Hyprland => Hands::Hyprland(Box::new(hyprland_input::Hands::on(window)?)),
        })
    }

    fn click(&mut self, point: (i32, i32), right: bool, count: u8) -> Result<(), String> {
        match self {
            Hands::X11 => input::click(point, right, count),
            Hands::Hyprland(hands) => hands.click(point, right, count),
        }
    }

    fn scroll(&mut self, point: (i32, i32), dx: i32, dy: i32) -> Result<(), String> {
        match self {
            Hands::X11 => input::scroll(point, dx, dy),
            Hands::Hyprland(hands) => hands.scroll(point, dx, dy),
        }
    }

    fn key(&mut self, combo: &input::Combo) -> Result<(), String> {
        match self {
            Hands::X11 => input::key(combo),
            Hands::Hyprland(hands) => hands.key(combo),
        }
    }

    fn type_text(&mut self, text: &str) -> Result<(), String> {
        match self {
            Hands::X11 => input::type_text(text),
            Hands::Hyprland(hands) => hands.type_text(text),
        }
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
    let listed = windows()?;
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

fn screenshot(
    pid: i32,
    window_id: u32,
    max_side: u32,
    region: Option<[u32; 4]>,
) -> Result<Value, String> {
    let window = window_of(pid, Some(window_id))?;
    let mut shot = match current_backend()? {
        Backend::Portal => return portal::capture(max_side, region),
        Backend::X11 => x11::screenshot(window.window_id, max_side)?,
        Backend::Hyprland => hyprland::screenshot(window.window_id, window.bounds, max_side)?,
    };
    let view = crate::region::crop(&mut shot.png, &mut shot.width, &mut shot.height, region)?;
    with_state(|state| {
        state.shots.insert(
            (pid, window_id),
            ShotGeometry {
                view,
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
    let (x, y) = shot.view.point(x / shot.width, y / shot.height);
    Ok((
        shot.bounds.x + (x * f64::from(shot.bounds.width)).round() as i32,
        shot.bounds.y + (y * f64::from(shot.bounds.height)).round() as i32,
    ))
}

/// The screen point an action targets and the window it lands in.
fn target_point(
    pid: i32,
    element: Option<&str>,
    window_id: Option<u32>,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<((i32, i32), Window), String> {
    let backend = current_backend()?;
    if let Some(element) = element {
        let window = with_state(|state| state.refs.get(&pid).map(|snapshot| snapshot.window_id));
        let window = match window {
            Some(id) => window_of(pid, Some(id)).or_else(|_| window_of(pid, None))?,
            None => window_of(pid, None)?,
        };
        let rect = with_ref(pid, element, |found| {
            match backend {
                Backend::Portal => return Err(portal::READ_ONLY.into()),
                Backend::X11 => found.rect(),
                Backend::Hyprland => found
                    .rect_in_window()
                    .and_then(|rect| hyprland_input::on_screen(rect, window.bounds)),
            }
            .ok_or_else(|| "That element has no position on screen".to_owned())
        })?;
        return Ok((rect.center(), window));
    }
    let (Some(x), Some(y)) = (x, y) else {
        return Err("Pass a ref from computer_snapshot, or x and y with window_id".into());
    };
    let window_id =
        window_id.ok_or("x and y need the window_id of the screenshot they come from")?;
    let shot = with_state(|state| state.shots.get(&(pid, window_id)).copied())
        .ok_or("Take a computer_screenshot of that window first; x and y are its pixels")?;
    let window = window_of(pid, Some(window_id))?;
    if (backend == Backend::Hyprland || agent::private()) && shot.bounds != window.bounds {
        return Err(hyprland::MOVED.into());
    }
    Ok((screen_point(shot, x, y)?, window))
}

fn type_text(
    pid: i32,
    element: Option<String>,
    window_id: Option<u32>,
    text: &str,
    foreground: bool,
) -> Result<Value, String> {
    let (mut hands, capture_window) = if let Some(element) = &element {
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
        let mut hands = Hands::on(&window)?;
        hands.click(point, false, 1)?;
        (hands, window.window_id)
    } else {
        foreground_only(foreground)?;
        let window = window_of(pid, window_id)?;
        (Hands::on(&window)?, window.window_id)
    };
    if atspi::focused_is_password(pid) {
        return Err("The focused field is a password field; hand it to the user instead".into());
    }
    hands.type_text(text)?;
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
    fn desktop_session_selects_the_native_backend() {
        for desktop in ["ubuntu:GNOME", "KDE", "gnome"] {
            assert_eq!(
                backend(Some("wayland"), Some(":0"), None, Some(desktop)),
                Ok(Backend::Portal)
            );
        }
        assert!(backend(Some("wayland"), Some(":0"), None, Some("sway")).is_err());

        assert_eq!(
            backend(Some("x11"), Some(":0"), None, None),
            Ok(Backend::X11)
        );
        assert_eq!(backend(None, Some(":1"), None, None), Ok(Backend::X11));
        for kind in [None, Some("x11")] {
            assert_eq!(
                backend(kind, Some(":1"), Some("abc_123_456"), None),
                Ok(Backend::Hyprland)
            );
        }
        assert_eq!(
            backend(
                Some("wayland"),
                Some(":0"),
                Some("abc_123_456"),
                Some("KDE")
            ),
            Ok(Backend::Hyprland)
        );
        assert_eq!(
            backend(Some("wayland"), None, Some("abc_123_456"), None),
            Ok(Backend::Hyprland)
        );
        assert!(
            backend(Some("wayland"), Some(":0"), None, None)
                .unwrap_err()
                .contains("Hyprland")
        );
        assert!(
            backend(Some("x11"), None, None, None)
                .unwrap_err()
                .contains("DISPLAY")
        );
        assert!(
            backend(None, Some(" "), None, None)
                .unwrap_err()
                .contains("DISPLAY")
        );
    }

    #[test]
    fn screenshot_pixels_map_back_to_the_screen() {
        let shot = ShotGeometry {
            view: crate::region::View::FULL,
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
            view: crate::region::View::FULL,
            bounds,
            width: 1600.0,
            height: 800.0,
        };
        let after = ShotGeometry {
            view: crate::region::View::FULL,
            bounds,
            width: 1024.0,
            height: 512.0,
        };
        assert_eq!(screen_point(full, 800.0, 400.0).unwrap(), (1700, 850));
        assert_eq!(screen_point(after, 512.0, 256.0).unwrap(), (1700, 850));
        assert!(screen_point(after, 1100.0, 0.0).is_err());
    }

    #[test]
    fn private_input_never_authorizes_the_host_seat() {
        for foreground in [true, false] {
            assert_eq!(
                input_policy(true, false, foreground),
                Err(PRIVATE_REQUIRED.into())
            );
            assert_eq!(
                input_policy(true, true, foreground),
                Err(PRIVATE_REQUIRED.into())
            );
            assert!(input_policy(false, true, foreground).is_ok());
        }
        assert!(input_policy(false, false, true).is_ok());
        assert!(
            input_policy(false, false, false)
                .unwrap_err()
                .contains("foreground: true")
        );
    }
}
