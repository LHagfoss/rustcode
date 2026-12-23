//! Input for one window. In the background, mouse and keyboard messages are
//! posted to the window (or its child under the point, or its focused
//! control), so the user's pointer, focus and front window stay theirs. In
//! the foreground, the window is brought to the front and `SendInput` feeds
//! the system's own input stream.

use super::keys::{self, Combo};
use crate::drag;
use windows::Win32::Foundation::{ERROR_ACCESS_DENIED, HWND, LPARAM, POINT, WPARAM};
use windows::Win32::Graphics::Gdi::ScreenToClient;
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::*;

const WHEEL_STEP: i32 = 120;
/// `MK_LBUTTON` and `MK_RBUTTON`: the button held during a mouse message.
const HELD_LEFT: usize = 0x0001;
const HELD_RIGHT: usize = 0x0002;
/// The longest wait for a raised window to become the foreground one.
const FRONT_LIMIT: std::time::Duration = std::time::Duration::from_millis(250);
const FRONT_POLL: std::time::Duration = std::time::Duration::from_millis(15);
/// A moment for the window's thread to take the activation before input.
const FRONT_GRACE: std::time::Duration = std::time::Duration::from_millis(30);
const ELEVATED: &str = "That app runs as administrator, and Windows keeps other apps from sending it input; hand it to the user instead";

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Target {
    Background(HWND),
    Foreground,
}

/// Bring a window to the front for foreground input.
pub fn bring_to_front(hwnd: HWND) -> Result<(), String> {
    // SAFETY: window calls on a handle that may be stale (they then fail);
    // the input attachment is undone before returning.
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        let front = GetForegroundWindow();
        let front_thread = GetWindowThreadProcessId(front, None);
        let own_thread = GetCurrentThreadId();
        let attached = front_thread != 0
            && front_thread != own_thread
            && AttachThreadInput(own_thread, front_thread, true).as_bool();
        let _ = BringWindowToTop(hwnd);
        let raised = SetForegroundWindow(hwnd).as_bool();
        if attached {
            let _ = AttachThreadInput(own_thread, front_thread, false);
        }
        let in_front = crate::wait_until(FRONT_LIMIT, FRONT_POLL, || {
            GetAncestor(GetForegroundWindow(), GA_ROOT) == hwnd
        });
        if in_front {
            std::thread::sleep(FRONT_GRACE);
        }
        let now = GetAncestor(GetForegroundWindow(), GA_ROOT);
        if !raised && now != hwnd {
            return Err(
                "Windows kept another window in front; ask the user to click the app once".into(),
            );
        }
    }
    Ok(())
}

/// The deepest visible child of `top` under a screen point.
pub fn child_at(top: HWND, point: POINT) -> HWND {
    let mut current = top;
    // SAFETY: window calls on live or stale handles; a stale one ends the walk.
    unsafe {
        for _ in 0..32 {
            let mut local = point;
            if !ScreenToClient(current, &mut local).as_bool() {
                break;
            }
            let child = ChildWindowFromPointEx(
                current,
                local,
                CWP_SKIPINVISIBLE | CWP_SKIPTRANSPARENT | CWP_SKIPDISABLED,
            );
            if child.is_invalid() || child == current {
                break;
            }
            current = child;
        }
    }
    current
}

/// The control that has keyboard focus in the window's thread, or the window.
pub fn focus_of(top: HWND) -> HWND {
    // SAFETY: `info` is sized as GetGUIThreadInfo requires.
    unsafe {
        let thread = GetWindowThreadProcessId(top, None);
        let mut info = GUITHREADINFO {
            cbSize: size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        if thread != 0
            && GetGUIThreadInfo(thread, &mut info).is_ok()
            && !info.hwndFocus.is_invalid()
        {
            return info.hwndFocus;
        }
    }
    top
}

fn post(hwnd: HWND, message: u32, wparam: usize, lparam: isize) -> Result<(), String> {
    // SAFETY: posting a message copies its parameters; nothing points into this process.
    unsafe { PostMessageW(Some(hwnd), message, WPARAM(wparam), LPARAM(lparam)) }.map_err(|error| {
        if error.code() == ERROR_ACCESS_DENIED.to_hresult() {
            ELEVATED.to_owned()
        } else {
            format!("Could not send input to that window: {}", error.message())
        }
    })
}

fn pack(x: i32, y: i32) -> isize {
    ((y as u16 as u32) << 16 | x as u16 as u32) as i32 as isize
}

/// Click at a screen point.
pub fn click(target: Target, point: POINT, right: bool, count: u8) -> Result<(), String> {
    let count = count.clamp(1, 3);
    match target {
        Target::Background(top) => {
            let window = child_at(top, point);
            let mut local = point;
            // SAFETY: `local` is a live POINT.
            unsafe {
                let _ = ScreenToClient(window, &mut local);
            }
            let at = pack(local.x, local.y);
            let (down, up, double, held) = if right {
                (WM_RBUTTONDOWN, WM_RBUTTONUP, WM_RBUTTONDBLCLK, HELD_RIGHT)
            } else {
                (WM_LBUTTONDOWN, WM_LBUTTONUP, WM_LBUTTONDBLCLK, HELD_LEFT)
            };
            post(window, WM_MOUSEMOVE, 0, at)?;
            for press in 0..count {
                post(window, if press == 1 { double } else { down }, held, at)?;
                post(window, up, 0, at)?;
            }
            Ok(())
        }
        Target::Foreground => {
            move_pointer(point)?;
            let (down, up) = if right {
                (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)
            } else {
                (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)
            };
            let mut events = Vec::new();
            for _ in 0..count {
                events.push(mouse(down, 0));
                events.push(mouse(up, 0));
            }
            send(&events)
        }
    }
}

/// Scroll at a screen point: `dy` lines down, `dx` lines right.
pub fn scroll(target: Target, point: POINT, dx: i32, dy: i32) -> Result<(), String> {
    let dy = dy.clamp(-50, 50);
    let dx = dx.clamp(-50, 50);
    match target {
        Target::Background(top) => {
            let window = child_at(top, point);
            let at = pack(point.x, point.y);
            if dy != 0 {
                post(window, WM_MOUSEWHEEL, wheel(-dy * WHEEL_STEP), at)?;
            }
            if dx != 0 {
                post(window, WM_MOUSEHWHEEL, wheel(dx * WHEEL_STEP), at)?;
            }
            Ok(())
        }
        Target::Foreground => {
            move_pointer(point)?;
            let mut events = Vec::new();
            if dy != 0 {
                events.push(mouse(MOUSEEVENTF_WHEEL, -dy * WHEEL_STEP));
            }
            if dx != 0 {
                events.push(mouse(MOUSEEVENTF_HWHEEL, dx * WHEEL_STEP));
            }
            send(&events)
        }
    }
}

fn wheel(delta: i32) -> usize {
    ((delta as i16 as u16 as u32) << 16) as usize
}

/// Type text into the window's focused control.
pub fn type_text(target: Target, into: Option<HWND>, text: &str) -> Result<(), String> {
    let units: Vec<u16> = text
        .replace("\r\n", "\r")
        .replace('\n', "\r")
        .encode_utf16()
        .collect();
    match target {
        Target::Background(top) => {
            let window = into.unwrap_or_else(|| focus_of(top));
            for unit in units {
                post(window, WM_CHAR, usize::from(unit), 1)?;
            }
            Ok(())
        }
        Target::Foreground => {
            let mut events = Vec::with_capacity(units.len() * 2);
            for unit in units {
                events.push(keyboard(0, unit, KEYEVENTF_UNICODE));
                events.push(keyboard(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
            }
            send(&events)
        }
    }
}

/// Press one key combo.
pub fn key(target: Target, combo: &Combo) -> Result<(), String> {
    let mut sequence: Vec<(u16, bool)> = combo.modifiers.iter().map(|&key| (key, true)).collect();
    sequence.push((combo.key, true));
    sequence.push((combo.key, false));
    sequence.extend(combo.modifiers.iter().rev().map(|&key| (key, false)));
    match target {
        Target::Background(top) => {
            let window = focus_of(top);
            let alt = combo.modifiers.contains(&keys::VK_MENU);
            for (key, down) in sequence {
                let message = match (alt, down) {
                    (true, true) => WM_SYSKEYDOWN,
                    (true, false) => WM_SYSKEYUP,
                    (false, true) => WM_KEYDOWN,
                    (false, false) => WM_KEYUP,
                };
                post(
                    window,
                    message,
                    usize::from(key),
                    key_lparam(key, down, alt),
                )?;
            }
            Ok(())
        }
        Target::Foreground => {
            let events: Vec<INPUT> = sequence
                .into_iter()
                .map(|(key, down)| {
                    let mut flags = if keys::extended(key) {
                        KEYEVENTF_EXTENDEDKEY
                    } else {
                        KEYBD_EVENT_FLAGS(0)
                    };
                    if !down {
                        flags |= KEYEVENTF_KEYUP;
                    }
                    keyboard(key, scan(key), flags)
                })
                .collect();
            send(&events)
        }
    }
}

fn scan(key: u16) -> u16 {
    // SAFETY: a pure lookup in the current keyboard layout.
    unsafe { MapVirtualKeyW(u32::from(key), MAPVK_VK_TO_VSC) as u16 }
}

fn key_lparam(key: u16, down: bool, alt: bool) -> isize {
    let mut value: u32 = 1 | u32::from(scan(key)) << 16;
    if keys::extended(key) {
        value |= 1 << 24;
    }
    if alt {
        value |= 1 << 29;
    }
    if !down {
        value |= 1 << 30 | 1 << 31;
    }
    value as i32 as isize
}

/// The virtual key and Shift state the current layout types a character with.
pub fn layout(character: char) -> Option<(u16, bool)> {
    let mut units = [0u16; 2];
    let [unit] = character.encode_utf16(&mut units) else {
        return None;
    };
    // SAFETY: a pure lookup in the current keyboard layout.
    let scanned = unsafe { VkKeyScanW(*unit) };
    if scanned == -1 {
        return None;
    }
    let key = (scanned as u16) & 0xFF;
    let shift = (scanned as u16) >> 8;
    (shift & !1 == 0).then_some((key, shift & 1 == 1))
}

fn move_pointer(point: POINT) -> Result<(), String> {
    // SAFETY: no pointers are passed.
    unsafe { SetCursorPos(point.x, point.y) }
        .map_err(|e| format!("Could not move the pointer: {}", e.message()))
}

fn mouse(flags: MOUSE_EVENT_FLAGS, data: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                mouseData: data as u32,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

fn keyboard(key: u16, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(key),
                wScan: scan,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

fn send(events: &[INPUT]) -> Result<(), String> {
    if events.is_empty() {
        return Ok(());
    }
    // SAFETY: the slice holds INPUT structures of the size passed.
    let sent = unsafe { SendInput(events, size_of::<INPUT>() as i32) };
    if sent as usize == events.len() {
        Ok(())
    } else {
        Err(ELEVATED.to_owned())
    }
}

fn drag_move_wparam(pressed: bool) -> usize {
    if pressed { HELD_LEFT } else { 0 }
}

fn client_lparam(window: HWND, point: POINT) -> isize {
    let mut local = point;
    // SAFETY: `local` is a live POINT.
    unsafe {
        let _ = ScreenToClient(window, &mut local);
    }
    pack(local.x, local.y)
}

fn hwnd_from_raw(raw: isize) -> HWND {
    HWND(raw as *mut std::ffi::c_void)
}

/// A background drag routed via posted mouse messages to one window without
/// moving the user's physical pointer or taking keyboard focus.
pub struct BackgroundDragMouse {
    top: isize,
    window: isize,
    button_down: bool,
    last: POINT,
}

impl BackgroundDragMouse {
    pub fn new(top: HWND, start: POINT) -> Self {
        super::cursor::set_acting(true);
        Self {
            top: top.0 as isize,
            window: child_at(top, start).0 as isize,
            button_down: false,
            last: start,
        }
    }

    fn screen_point(at: drag::Point) -> POINT {
        POINT {
            x: at.0.round() as i32,
            y: at.1.round() as i32,
        }
    }
}

impl Drop for BackgroundDragMouse {
    fn drop(&mut self) {
        if self.button_down {
            let window = hwnd_from_raw(self.window);
            let at = client_lparam(window, self.last);
            let _ = post(window, WM_LBUTTONUP, 0, at);
            self.button_down = false;
        }
        super::cursor::set_acting(false);
    }
}

impl drag::Mouse for BackgroundDragMouse {
    fn move_to(&mut self, at: drag::Point, pressed: bool) -> Result<(), String> {
        let point = Self::screen_point(at);
        self.last = point;
        let window = hwnd_from_raw(self.window);
        let lparam = client_lparam(window, point);
        post(window, WM_MOUSEMOVE, drag_move_wparam(pressed), lparam)?;
        super::cursor::track_drag(point);
        Ok(())
    }

    fn button(&mut self, at: drag::Point, down: bool) -> Result<(), String> {
        let point = Self::screen_point(at);
        self.last = point;
        let window = hwnd_from_raw(self.window);
        let lparam = client_lparam(window, point);
        if down {
            post(window, WM_LBUTTONDOWN, HELD_LEFT, lparam)?;
            self.button_down = true;
        } else {
            self.button_down = false;
            post(window, WM_LBUTTONUP, 0, lparam)?;
        }
        super::cursor::track_drag(point);
        Ok(())
    }

    fn modifiers(&mut self, _down: bool) -> Result<(), String> {
        Ok(())
    }

    fn escape(&mut self) -> Result<(), String> {
        let combo = keys::parse("escape", |_| None)?;
        key(Target::Background(hwnd_from_raw(self.top)), &combo)
    }
}

/// The real pointer during a drag.
pub struct DragMouse {
    cancel: Combo,
    held: bool,
    button_down: bool,
    before: Option<POINT>,
}

impl DragMouse {
    /// `cancel` is the drag's modifiers with the key that cancels it.
    pub fn new(cancel: Combo) -> Self {
        super::cursor::set_acting(true);
        let mut before = POINT::default();
        // SAFETY: `before` is a live POINT.
        let known = unsafe { GetCursorPos(&mut before) }.is_ok();
        Self {
            cancel,
            held: false,
            button_down: false,
            before: known.then_some(before),
        }
    }
}

impl Drop for DragMouse {
    fn drop(&mut self) {
        if self.button_down {
            let _ = send(&[mouse(MOUSEEVENTF_LEFTUP, 0)]);
            self.button_down = false;
        }
        if self.held {
            let events: Vec<INPUT> = self
                .cancel
                .modifiers
                .iter()
                .map(|&key| keyboard(key, scan(key), KEYEVENTF_KEYUP))
                .collect();
            let _ = send(&events);
            self.held = false;
        }
        if let Some(point) = self.before {
            let _ = move_pointer(point);
        }
        super::cursor::set_acting(false);
    }
}

impl drag::Mouse for DragMouse {
    fn move_to(&mut self, at: drag::Point, _pressed: bool) -> Result<(), String> {
        move_pointer(POINT {
            x: at.0.round() as i32,
            y: at.1.round() as i32,
        })?;
        send(&[mouse(MOUSEEVENTF_MOVE, 0)])
    }

    fn button(&mut self, at: drag::Point, down: bool) -> Result<(), String> {
        self.move_to(at, true)?;
        let event = if down {
            MOUSEEVENTF_LEFTDOWN
        } else {
            MOUSEEVENTF_LEFTUP
        };
        if !down {
            self.button_down = false;
        }
        send(&[mouse(event, 0)])?;
        if down {
            self.button_down = true;
        }
        Ok(())
    }

    fn modifiers(&mut self, down: bool) -> Result<(), String> {
        if self.held == down {
            return Ok(());
        }
        self.held = down;
        let flags = if down {
            KEYBD_EVENT_FLAGS(0)
        } else {
            KEYEVENTF_KEYUP
        };
        let events: Vec<INPUT> = self
            .cancel
            .modifiers
            .iter()
            .map(|&key| keyboard(key, scan(key), flags))
            .collect();
        send(&events)
    }

    fn escape(&mut self) -> Result<(), String> {
        let key = self.cancel.key;
        send(&[
            keyboard(key, scan(key), KEYBD_EVENT_FLAGS(0)),
            keyboard(key, scan(key), KEYEVENTF_KEYUP),
        ])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coordinates_and_wheel_deltas_pack_as_windows_reads_them() {
        assert_eq!(pack(10, 20), 0x0014_000A);
        assert_eq!(pack(-1, 0), 0x0000_FFFF);
        assert_eq!(pack(-20, -10), (0xFFF6_FFECu32) as i32 as isize);
        assert_eq!(wheel(-120), 0xFF88_0000);
        assert_eq!(wheel(120), 0x0078_0000);
        assert_eq!(drag_move_wparam(false), 0);
        assert_eq!(drag_move_wparam(true), HELD_LEFT);
    }
}
