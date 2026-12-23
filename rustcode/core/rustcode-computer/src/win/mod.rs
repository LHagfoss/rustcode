//! Windows desktop control: UI Automation for reading and acting by ref,
//! messages posted to the target window for keys, typing, scrolls and pixel
//! clicks, and `PrintWindow` for window screenshots. Windows asks for no
//! permission; it only keeps a normal process from sending input to an app
//! that runs as administrator.

mod capture;
mod cursor;
mod input;
mod keys;
mod listing;
mod uia;

use super::{MAX_ELEMENTS, Op, drag, side_limit};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::Path;
use windows::Win32::Foundation::{HWND, POINT, RECT};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GA_ROOT, GetAncestor, GetWindowThreadProcessId, IsWindow,
};

/// The geometry of the latest screenshot of one window: its frame in
/// physical pixels and the image's size, to turn image pixels back into
/// screen pixels.
#[derive(Clone, Copy)]
struct ShotGeometry {
    view: crate::region::View,
    bounds: RECT,
    width: f64,
    height: f64,
}

struct Snapshot {
    window: HWND,
    elements: Vec<uia::Element>,
}

#[derive(Default)]
struct State {
    refs: HashMap<i32, Snapshot>,
    shots: HashMap<(i32, u32), ShotGeometry>,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::default());
}

/// Make this process see physical pixels on every monitor, so window
/// bounds, screenshots and input points agree on mixed-DPI setups.
pub fn prepare() {
    // SAFETY: called once at start, before any window call.
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
}

/// Answer one request. Runs on the worker's request thread.
pub fn handle(op: Op) -> Result<Value, String> {
    match op {
        Op::Status | Op::RequestPermissions => Ok(status()),
        Op::Windows => Ok(json!({
            "windows": listing::windows().iter().map(listing::Window::json).collect::<Vec<_>>(),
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
            let (answer, elements) = uia::snapshot(
                window,
                pid,
                listing::window_id(window),
                limit,
                query.as_deref(),
            )?;
            STATE.with(|state| {
                state
                    .borrow_mut()
                    .refs
                    .insert(pid, Snapshot { window, elements })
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
            click(
                pid,
                element,
                window_id,
                (x, y),
                right,
                count.unwrap_or(1),
                foreground,
            )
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
            let combo = keys::parse(&key, input::layout)?;
            let window = window_of(pid, window_id)?;
            input::key(target(window, foreground)?, &combo)?;
            Ok(json!({
                "pressed": key,
                "how": how(foreground),
                "window_id": listing::window_id(window),
            }))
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
            if let Some(element) = &element
                && !foreground
                && with_ref(pid, element, |found| {
                    if let Some(rect) = found.rect() {
                        cursor::glide(center(rect));
                        found.check()?;
                    }
                    found.scroll(dx, dy)
                })?
            {
                return Ok(json!({"scrolled": {"dx": dx, "dy": dy}, "how": "accessibility"}));
            }
            let (point, window) = target_point(pid, element.as_deref(), window_id, x, y)?;
            cursor::glide(point);
            ensure_live(window, pid)?;
            input::scroll(target(window, foreground)?, point, dx, dy)?;
            Ok(json!({"scrolled": {"dx": dx, "dy": dy}, "how": how(foreground)}))
        }
        Op::Drag(request) => drag_between(&request),
        Op::BackgroundDrag(request) => background_drag(&request),
        Op::DragEnd { drop } => drag::end(drop),
        Op::Open(request) => super::open::run(&request),
    }
}

fn background_drag(request: &drag::DragRequest) -> Result<Value, String> {
    request.background(drag::BackgroundPlatform::Windows, Some(false))?;
    let locate = |place: &drag::Place, window| {
        target_point(
            request.pid,
            place.element.as_deref(),
            window,
            place.x,
            place.y,
        )
    };
    let (from, from_window) = locate(&request.from, request.from_window())?;
    let (to, to_window) = locate(&request.to, request.to_window())?;
    if from_window != to_window {
        return Err("Dragging across windows requires foreground: true".into());
    }
    let check_bounds = || -> Result<(), String> {
        ensure_live(from_window, request.pid)?;
        let bounds = listing::frame(from_window)
            .or_else(|| listing::outer(from_window))
            .ok_or("That window is gone; list windows again")?;
        if !holds(bounds, from) || !holds(bounds, to) {
            return Err(
                "Both points must be inside the same app window. Take a fresh screenshot".into(),
            );
        }
        Ok(())
    };
    check_bounds()?;
    let screen = |point: POINT| (f64::from(point.x), f64::from(point.y));
    let plan = request.plan_for(
        screen(from),
        screen(to),
        Some(listing::window_id(from_window)),
        true,
    );
    cursor::start_drag(from);
    check_bounds()?;
    drag::run(
        Box::new(input::BackgroundDragMouse::new(from_window, from)),
        plan,
    )
}

fn drag_between(request: &drag::DragRequest) -> Result<Value, String> {
    let combo = keys::parse(&request.cancel_combo(), |_| None)?;
    let target_pid = request.target_pid();
    let locate = |pid, place: &drag::Place, window| {
        target_point(pid, place.element.as_deref(), window, place.x, place.y)
    };
    let (from, from_window) = locate(request.pid, &request.from, request.from_window())?;
    let (to, to_window) = locate(target_pid, &request.to, request.to_window())?;
    if to_window != from_window {
        input::bring_to_front(to_window)?;
    }
    input::bring_to_front(from_window)?;
    let listed = listing::windows();
    for (end, pid, point) in [("from", request.pid, from), ("to", target_pid, to)] {
        let top = listed.iter().find(|window| holds(window.bounds, point));
        if let Some(top) = top.filter(|top| top.pid != pid) {
            return Err(drag::covered(end, &top.app));
        }
    }
    let screen = |point: POINT| (f64::from(point.x), f64::from(point.y));
    cursor::glide(from);
    ensure_live(from_window, request.pid)?;
    ensure_live(to_window, target_pid)?;
    drag::run(
        Box::new(input::DragMouse::new(combo)),
        request.plan(
            screen(from),
            screen(to),
            Some(listing::window_id(to_window)),
        ),
    )
}

fn holds(bounds: RECT, point: POINT) -> bool {
    (bounds.left..bounds.right).contains(&point.x) && (bounds.top..bounds.bottom).contains(&point.y)
}

pub fn status() -> Value {
    json!({
        "platform": "windows",
        "supported": true,
        "reason": Value::Null,
        "accessibility": true,
        "screen_recording": true,
        "executable": std::env::current_exe().ok().map(|path| path.display().to_string()),
    })
}

fn how(foreground: bool) -> &'static str {
    if foreground { "foreground" } else { "event" }
}

fn target(window: HWND, foreground: bool) -> Result<input::Target, String> {
    if foreground {
        input::bring_to_front(window)?;
        Ok(input::Target::Foreground)
    } else {
        Ok(input::Target::Background(window))
    }
}

/// The app's identity: `bundle_id` is its executable's file name in lower
/// case (such as `chrome.exe`), what grants and the always-ask list match.
fn app(pid: i32) -> Result<Value, String> {
    let path = listing::image_path(pid).ok_or_else(|| format!("No app runs with pid {pid}"))?;
    let file = Path::new(&path)
        .file_name()
        .map(|name| name.to_string_lossy().to_lowercase());
    Ok(json!({
        "pid": pid,
        "name": listing::display_name(&path),
        "bundle_id": file,
    }))
}

/// A window of the app: the one named, which must be its, or its frontmost.
fn window_of(pid: i32, window_id: Option<u32>) -> Result<HWND, String> {
    let listed = listing::windows();
    match window_id {
        Some(id) => {
            let window = listed
                .into_iter()
                .find(|window| window.window_id == id)
                .ok_or_else(|| format!("Window {id} is not on screen; list windows again"))?;
            if window.pid != pid {
                return Err(format!("Window {id} belongs to another app"));
            }
            Ok(window.hwnd)
        }
        None => listed
            .into_iter()
            .find(|window| window.pid == pid)
            .map(|window| window.hwnd)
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
    let mut shot = capture::screenshot(window, max_side)?;
    let view = crate::region::crop(&mut shot.png, &mut shot.width, &mut shot.height, region)?;
    STATE.with(|state| {
        state.borrow_mut().shots.insert(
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
    act: impl FnOnce(&uia::Element) -> Result<T, String>,
) -> Result<T, String> {
    let index = element
        .strip_prefix('e')
        .and_then(|n| n.parse::<usize>().ok())
        .filter(|n| *n > 0)
        .ok_or_else(|| format!("'{element}' is not a ref such as e12"))?;
    let found = STATE.with(|state| {
        let state = state.borrow();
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

fn snapshot_window(pid: i32) -> Option<HWND> {
    STATE.with(|state| {
        state
            .borrow()
            .refs
            .get(&pid)
            .map(|snapshot| snapshot.window)
    })
}

fn center(rect: RECT) -> POINT {
    POINT {
        x: rect.left + (rect.right - rect.left) / 2,
        y: rect.top + (rect.bottom - rect.top) / 2,
    }
}

/// The screen point an action targets and the top-level window it lands in.
fn target_point(
    pid: i32,
    element: Option<&str>,
    window_id: Option<u32>,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<(POINT, HWND), String> {
    if let Some(element) = element {
        let rect = with_ref(pid, element, |found| {
            found
                .rect()
                .ok_or_else(|| "That element has no position on screen".to_owned())
        })?;
        let window = match snapshot_window(pid) {
            Some(window) if live(window, pid) => window,
            _ => window_of(pid, None)?,
        };
        return Ok((center(rect), window));
    }
    let (Some(x), Some(y)) = (x, y) else {
        return Err("Pass a ref from computer_snapshot, or x and y with window_id".into());
    };
    let window_id =
        window_id.ok_or("x and y need the window_id of the screenshot they come from")?;
    let shot = STATE
        .with(|state| state.borrow().shots.get(&(pid, window_id)).copied())
        .ok_or("Take a computer_screenshot of that window first; x and y are its pixels")?;
    if !(0.0..=shot.width).contains(&x) || !(0.0..=shot.height).contains(&y) {
        return Err(format!(
            "x and y must be inside the {}x{} screenshot",
            shot.width, shot.height
        ));
    }
    let (x, y) = shot.view.point(x / shot.width, y / shot.height);
    let window = window_of(pid, Some(window_id))?;
    let frame_width = f64::from(shot.bounds.right - shot.bounds.left);
    let frame_height = f64::from(shot.bounds.bottom - shot.bounds.top);
    Ok((
        POINT {
            x: shot.bounds.left + (x * frame_width).round() as i32,
            y: shot.bounds.top + (y * frame_height).round() as i32,
        },
        window,
    ))
}

fn live(window: HWND, pid: i32) -> bool {
    let mut owner = 0u32;
    // SAFETY: window calls on a handle that may be stale; they then fail.
    unsafe {
        if !IsWindow(Some(window)).as_bool() {
            return false;
        }
        GetWindowThreadProcessId(GetAncestor(window, GA_ROOT), Some(&mut owner));
    }
    owner as i32 == pid
}

fn ensure_live(window: HWND, pid: i32) -> Result<(), String> {
    if live(window, pid) {
        Ok(())
    } else {
        Err("That window is gone; list windows again".into())
    }
}

fn click(
    pid: i32,
    element: Option<String>,
    window_id: Option<u32>,
    (x, y): (Option<f64>, Option<f64>),
    right: bool,
    count: u8,
    foreground: bool,
) -> Result<Value, String> {
    let mut cursor_pressed = false;
    if let Some(element) = &element
        && !foreground
        && !right
        && count == 1
        && with_ref(pid, element, |found| {
            if let Some(rect) = found.rect() {
                cursor::glide(center(rect));
                cursor::press();
                cursor_pressed = true;
                found.check()?;
            }
            found.press()
        })?
    {
        return Ok(json!({"clicked": element, "how": "accessibility"}));
    }
    let (point, window) = target_point(pid, element.as_deref(), window_id, x, y)?;
    if !cursor_pressed {
        cursor::glide(point);
        cursor::press();
    }
    ensure_live(window, pid)?;
    input::click(target(window, foreground)?, point, right, count)?;
    Ok(json!({
        "clicked": element.unwrap_or_else(|| format!("{},{}", point.x, point.y)),
        "how": how(foreground),
    }))
}

fn type_text(
    pid: i32,
    element: Option<String>,
    window_id: Option<u32>,
    text: &str,
    foreground: bool,
) -> Result<Value, String> {
    let mut into = None;
    if let Some(element) = &element {
        let appended = with_ref(pid, element, |found| {
            if found.is_secure() {
                return Err("That is a password field; hand it to the user instead".to_owned());
            }
            if foreground {
                return Ok(false);
            }
            if found.append_value(text)? {
                return Ok(true);
            }
            into = found.native_window();
            Ok(false)
        })?;
        if appended {
            let capture_window = window_id.or_else(|| snapshot_window(pid).map(listing::window_id));
            return Ok(json!({
                "typed": text.chars().count(),
                "how": "accessibility",
                "window_id": capture_window,
            }));
        }
        if foreground {
            let (point, window) = target_point(pid, Some(element), window_id, None, None)?;
            let target = target(window, true)?;
            input::click(target, point, false, 1)?;
            input::type_text(target, None, text)?;
            return Ok(json!({
                "typed": text.chars().count(),
                "how": how(true),
                "window_id": listing::window_id(window),
            }));
        }
    }
    let window = if window_id.is_some() {
        window_of(pid, window_id)?
    } else {
        match element.as_ref().and(snapshot_window(pid)) {
            Some(window) if live(window, pid) => window,
            _ => window_of(pid, None)?,
        }
    };
    let target = target(window, foreground)?;
    let focused_secure = match target {
        input::Target::Background(top) => {
            uia::window_is_password(into.unwrap_or_else(|| input::focus_of(top)))
        }
        input::Target::Foreground => uia::focused_is_password(),
    };
    if focused_secure {
        return Err("The focused field is a password field; hand it to the user instead".into());
    }
    input::type_text(target, into, text)?;
    Ok(json!({
        "typed": text.chars().count(),
        "how": how(foreground),
        "window_id": listing::window_id(window),
    }))
}
