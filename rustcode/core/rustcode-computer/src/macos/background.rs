//! Acting on an app behind the user's windows: its window is made key without
//! being raised before the input, and if the app brings itself to the front
//! anyway, the app the user was in is put back in front after.

use super::ffi::CGPoint;
use super::{ax, capture, input, skylight};
use objc2::msg_send;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject};
use std::time::{Duration, Instant};

const FOCUS_SETTLE: Duration = Duration::from_millis(50);

/// One background action: what was in front before it.
pub struct Session {
    pid: i32,
    front_before: Option<i32>,
    started: Instant,
    top_window: Option<u32>,
}

impl Session {
    /// Get `pid`'s window ready for background input. Does nothing for input
    /// sent in the foreground.
    pub fn begin(target: input::Target, pid: i32) -> Option<Session> {
        if target == input::Target::Foreground {
            return None;
        }
        let started = Instant::now();
        let front_before = frontmost_pid();
        let top_window = front_before
            .filter(|&front| front != pid)
            .and_then(|front| {
                let top = capture::windows().into_iter().find(|w| w.is_listable())?;
                (top.pid == front).then_some(top.window_id)
            });
        Some(Session {
            pid,
            started,
            front_before,
            top_window,
        })
    }

    pub fn prepare(session: &Option<Self>, window: Option<u32>) {
        let Some(&Session {
            pid, front_before, ..
        }) = session.as_ref()
        else {
            return;
        };
        if front_before != Some(pid)
            && let Some(window) = window.or_else(|| key_window(pid))
            && skylight::focus_without_raise(pid, window)
        {
            std::thread::sleep(FOCUS_SETTLE);
        }
    }
}

impl Drop for Session {
    /// Put the user's app back in front if the target took it.
    fn drop(&mut self) {
        let Some(before) = self.front_before.filter(|before| *before != self.pid) else {
            return;
        };
        std::thread::sleep(FOCUS_SETTLE);
        if user_switched(self.started) {
            return;
        }
        let Some(front) = frontmost_pid() else { return };
        if front == self.pid
            && let Ok(app) = ax::Element::app(before)
        {
            if frontmost_pid() == Some(self.pid) && !user_switched(self.started) {
                let _ = app.bring_to_front();
            }
        } else if front == before
            && let Some(id) = self.top_window
            && covered_by_target(&capture::windows(), id, self.pid)
            && let Ok(app) = ax::Element::app(before)
            && let Ok(window) = ax::root(&app, Some(id))
            && frontmost_pid() == Some(before)
            && !user_switched(self.started)
        {
            let _ = window.perform("AXRaise");
        }
    }
}

fn covered_by_target(windows: &[capture::Window], id: u32, pid: i32) -> bool {
    let Some(user) = windows.iter().find(|w| w.window_id == id) else {
        return false;
    };
    let a = user.bounds;
    windows.iter().take_while(|w| w.window_id != id).any(|w| {
        let b = w.bounds;
        w.pid == pid
            && w.is_listable()
            && a.origin.x < b.origin.x + b.size.width
            && b.origin.x < a.origin.x + a.size.width
            && a.origin.y < b.origin.y + b.size.height
            && b.origin.y < a.origin.y + a.size.height
    })
}

fn user_switched(started: Instant) -> bool {
    const HID_SYSTEM_STATE: i32 = 1;
    const MOUSE_DOWN_AND_FLAGS_CHANGED: [u32; 4] = [1, 3, 25, 12];
    MOUSE_DOWN_AND_FLAGS_CHANGED.into_iter().any(|kind| {
        let age =
            unsafe { super::ffi::CGEventSourceSecondsSinceLastEventType(HID_SYSTEM_STATE, kind) };
        age <= started.elapsed().as_secs_f64()
    })
}

/// The window an action lands in, with its top-left corner: `window` when
/// given, else the app's focused window.
pub fn window(pid: i32, window: Option<u32>) -> Option<input::Window> {
    let id = window.or_else(|| key_window(pid))?;
    let bounds = capture::windows()
        .into_iter()
        .find(|found| found.window_id == id)?
        .bounds;
    Some(input::Window {
        id,
        origin: CGPoint {
            x: bounds.origin.x,
            y: bounds.origin.y,
        },
    })
}

fn key_window(pid: i32) -> Option<u32> {
    let listed = capture::windows();
    let app = ax::Element::app(pid).ok();
    app.as_ref()
        .and_then(ax::Element::focused)
        .and_then(|element| element.window())
        .and_then(|window| window.window_id())
        .filter(|&id| {
            listed
                .iter()
                .any(|window| window.window_id == id && window.is_listable())
        })
        .or_else(|| app.as_ref().and_then(ax::Element::main_window_id))
        .or_else(|| capture::largest_window_id(&listed, pid))
}

pub(super) fn frontmost_pid() -> Option<i32> {
    let class = AnyClass::get(c"NSWorkspace")?;
    // SAFETY: NSWorkspace's selectors; a nil application is handled.
    unsafe {
        let workspace: Retained<AnyObject> = msg_send![class, sharedWorkspace];
        let app: Option<Retained<AnyObject>> = msg_send![&workspace, frontmostApplication];
        let pid: i32 = msg_send![&app?, processIdentifier];
        Some(pid)
    }
}

#[cfg(test)]
mod tests {
    use super::super::ffi::CGRect;
    use super::*;

    #[test]
    fn only_a_target_above_and_overlapping_the_original_window_covers_it() {
        let window = |pid, window_id, x| capture::Window {
            pid,
            window_id,
            app: String::new(),
            title: None,
            bounds: CGRect::new(x, 0.0, 100.0, 100.0),
        };
        let user = || window(10, 1, 0.0);
        let target = || window(20, 2, 20.0);
        assert!(covered_by_target(&[target(), user()], 1, 20));
        assert!(!covered_by_target(&[user(), target()], 1, 20));
        assert!(!covered_by_target(&[window(20, 2, 100.0), user()], 1, 20));
        assert!(!covered_by_target(&[target(), user()], 1, 30));
        assert!(!covered_by_target(&[target()], 1, 20));
    }
}
