//! Pointer and keyboard input on Hyprland through the virtual pointer and
//! keyboard protocols. Like XTEST it is the user's own pointer and focus, so
//! an action brings its window to the front, and puts the pointer back only
//! once it is over: with focus following the mouse, moving it earlier would
//! send the rest of the action to another window.

use super::hyprland::{self, Layout};
use super::hyprland_keys::{self as keys, Stroke};
use super::input::{self, Combo};
use super::x11::{Rect, Window};
use crate::computer_worker::drag;
use std::io::Write;
use std::os::fd::AsFd;
use std::time::{Duration, Instant};
use wayland_client::globals::{GlobalListContents, registry_queue_init};
use wayland_client::protocol::{wl_pointer, wl_registry, wl_seat};
use wayland_client::{Connection, Dispatch, EventQueue, QueueHandle, delegate_noop};
use wayland_protocols_misc::zwp_virtual_keyboard_v1::client::{
    zwp_virtual_keyboard_manager_v1::ZwpVirtualKeyboardManagerV1,
    zwp_virtual_keyboard_v1::ZwpVirtualKeyboardV1,
};
use wayland_protocols_wlr::virtual_pointer::v1::client::{
    zwlr_virtual_pointer_manager_v1::ZwlrVirtualPointerManagerV1,
    zwlr_virtual_pointer_v1::ZwlrVirtualPointerV1,
};

const BTN_LEFT: u32 = 0x110;
const BTN_RIGHT: u32 = 0x111;
const WHEEL_STEP: f64 = 15.0;
const XKB_V1: u32 = 1;

struct Quiet;

fn pause(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms));
}

/// The pointer and keyboard while one window has them.
pub struct Hands {
    queue: EventQueue<Quiet>,
    pointer: ZwlrVirtualPointerV1,
    keyboard: ZwpVirtualKeyboardV1,
    layout: Layout,
    start: Instant,
    before: Option<(i32, i32)>,
    window: u32,
    pid: i32,
    raised: bool,
}

impl Hands {
    /// Bring `window` to the front and take the pointer and keyboard.
    pub fn on(window: &Window) -> Result<Self, String> {
        if hyprland::locked()? {
            return Err("The screen is locked; the user has to unlock it first".into());
        }
        let unsupported = |what: &str| format!("This compositor does not offer {what}");
        let connection = Connection::connect_to_env().map_err(hyprland::wl_error)?;
        let (globals, queue) =
            registry_queue_init::<Quiet>(&connection).map_err(hyprland::wl_error)?;
        let qh = queue.handle();
        let seat: wl_seat::WlSeat = globals
            .bind(&qh, 1..=1, ())
            .map_err(|_| unsupported("a seat"))?;
        let pointers: ZwlrVirtualPointerManagerV1 = globals
            .bind(&qh, 1..=1, ())
            .map_err(|_| unsupported("zwlr_virtual_pointer_manager_v1"))?;
        let keyboards: ZwpVirtualKeyboardManagerV1 = globals
            .bind(&qh, 1..=1, ())
            .map_err(|_| unsupported("zwp_virtual_keyboard_manager_v1"))?;
        let mut hands = Self {
            pointer: pointers.create_virtual_pointer(Some(&seat), &qh, ()),
            keyboard: keyboards.create_virtual_keyboard(&seat, &qh, ()),
            queue,
            layout: hyprland::layout()?,
            start: Instant::now(),
            before: hyprland::cursor().ok(),
            window: window.window_id,
            pid: window.pid,
            raised: false,
        };
        hands.upload(&[])?;
        hands.raised = hyprland::focus(window.window_id)?;
        pause(50);
        if hyprland::bounds(window.window_id)? != window.bounds {
            return Err(hyprland::MOVED.into());
        }
        Ok(hands)
    }

    fn time(&self) -> u32 {
        self.start.elapsed().as_millis() as u32
    }

    fn sync(&mut self) -> Result<(), String> {
        self.queue
            .roundtrip(&mut Quiet)
            .map(|_| ())
            .map_err(hyprland::wl_error)
    }

    fn move_to(&mut self, point: (i32, i32)) -> Result<(), String> {
        let (x, y) = self.layout.offset(point);
        let (width, height) = self.layout.extent();
        self.pointer
            .motion_absolute(self.time(), x, y, width, height);
        self.pointer.frame();
        self.sync()
    }

    fn button(&mut self, button: u32, down: bool) -> Result<(), String> {
        let state = if down {
            wl_pointer::ButtonState::Pressed
        } else {
            wl_pointer::ButtonState::Released
        };
        self.pointer.button(self.time(), button, state);
        self.pointer.frame();
        self.sync()
    }

    /// Refuse a point another app's window covers: it would get the input
    /// instead of the app the user allowed.
    fn clear(&self, point: (i32, i32)) -> Result<(), String> {
        match hyprland::covering(self.window, point, self.raised)? {
            Some(app) => Err(format!(
                "A window of {app} covers that point, so nothing was sent. Act by ref, or move the windows apart and take a fresh screenshot."
            )),
            None => Ok(()),
        }
    }

    pub fn click(&mut self, point: (i32, i32), right: bool, count: u8) -> Result<(), String> {
        self.clear(point)?;
        self.move_to(point)?;
        pause(30);
        let button = if right { BTN_RIGHT } else { BTN_LEFT };
        for press in 0..count.clamp(1, 3) {
            if press > 0 {
                pause(60);
            }
            self.button(button, true)?;
            pause(10);
            self.button(button, false)?;
        }
        pause(30);
        Ok(())
    }

    /// Scroll by wheel steps: positive `dy` scrolls down, positive `dx` right.
    pub fn scroll(&mut self, point: (i32, i32), dx: i32, dy: i32) -> Result<(), String> {
        self.clear(point)?;
        self.move_to(point)?;
        pause(30);
        for (amount, axis) in [
            (dy, wl_pointer::Axis::VerticalScroll),
            (dx, wl_pointer::Axis::HorizontalScroll),
        ] {
            let step = amount.signum();
            for _ in 0..amount.unsigned_abs().min(50) {
                self.pointer
                    .axis_discrete(self.time(), axis, f64::from(step) * WHEEL_STEP, step);
                self.pointer.axis_source(wl_pointer::AxisSource::Wheel);
                self.pointer.frame();
                self.sync()?;
                pause(4);
            }
        }
        pause(30);
        Ok(())
    }

    fn upload(&mut self, extras: &[u32]) -> Result<(), String> {
        let failed = |e: std::io::Error| format!("Could not make the keymap: {e}");
        let mut text = keys::keymap(extras).into_bytes();
        text.push(0);
        let mut file = match std::env::var_os("XDG_RUNTIME_DIR") {
            Some(dir) => tempfile::tempfile_in(dir),
            None => tempfile::tempfile(),
        }
        .map_err(failed)?;
        file.write_all(&text).map_err(failed)?;
        self.keyboard
            .keymap(XKB_V1, file.as_fd(), text.len() as u32);
        self.sync()
    }

    /// Refuse keys once another app's window has the focus.
    fn focused(&self) -> Result<(), String> {
        if hyprland::locked()? {
            return Err("The screen is locked; the user has to unlock it first".into());
        }
        if hyprland::focused_pid()? == Some(self.pid) {
            return Ok(());
        }
        Err("Another app's window took the focus, so nothing was typed. Take a fresh screenshot and retry.".into())
    }

    fn press(&mut self, code: u32, down: bool) {
        self.keyboard.key(self.time(), code, u32::from(down));
    }

    fn mask(&mut self, mask: u32) {
        self.keyboard.modifiers(mask, 0, 0, 0);
    }

    fn hold(&mut self, held: &[(u32, u32)], down: bool) {
        let all = held.iter().fold(0, |all, (_, mask)| all | mask);
        for &(code, _) in held {
            self.press(code, down);
        }
        self.mask(if down { all } else { 0 });
    }

    fn tap(&mut self, stroke: Stroke, held: &[(u32, u32)]) -> Result<(), String> {
        let mut held = held.to_vec();
        if stroke.shift && !held.iter().any(|&(code, _)| code == keys::SHIFT) {
            held.push((keys::SHIFT, 1));
        }
        self.hold(&held, true);
        self.press(stroke.code, true);
        self.press(stroke.code, false);
        self.hold(&held, false);
        self.sync()?;
        pause(4);
        Ok(())
    }

    fn strokes(&mut self, syms: &[u32], held: &[(u32, u32)]) -> Result<(), String> {
        let batches = keys::batches(syms)?;
        self.focused()?;
        for batch in batches {
            self.upload(&batch.extras)?;
            for stroke in batch.strokes {
                self.tap(stroke, held)?;
            }
        }
        Ok(())
    }

    pub fn key(&mut self, combo: &Combo) -> Result<(), String> {
        self.strokes(&[combo.key], &modifiers(combo))
    }

    pub fn type_text(&mut self, text: &str) -> Result<(), String> {
        input::check_length(text)?;
        let syms: Vec<u32> = text.chars().map(input::keysym).collect();
        self.strokes(&syms, &[])
    }
}

impl Drop for Hands {
    fn drop(&mut self) {
        if let Some(before) = self.before
            && hyprland::cursor().is_ok_and(|now| now != before)
        {
            pause(30);
            let _ = self.move_to(before);
        }
        self.pointer.destroy();
        self.keyboard.destroy();
        let _ = self.sync();
    }
}

fn modifiers(combo: &Combo) -> Vec<(u32, u32)> {
    combo
        .modifiers
        .iter()
        .filter_map(|&sym| keys::modifier(sym))
        .collect()
}

/// The real pointer during a drag.
pub struct DragMouse {
    hands: Hands,
    modifiers: Vec<(u32, u32)>,
    escape: Stroke,
    held: bool,
}

impl DragMouse {
    /// Take the pointer for a drag out of the window `hands` has in front, to
    /// a point in `target`. `cancel` is the drag's modifiers with the key
    /// that cancels it.
    pub fn new(
        hands: Hands,
        from: (i32, i32),
        target: &Window,
        to: (i32, i32),
        cancel: &Combo,
    ) -> Result<Self, String> {
        let across = target.window_id != hands.window;
        if across && hyprland::bounds(target.window_id)? != target.bounds {
            return Err(hyprland::MOVED.into());
        }
        for (end, window, point, raised) in [
            ("from", hands.window, from, hands.raised),
            ("to", target.window_id, to, hands.raised && !across),
        ] {
            if let Some(app) = hyprland::covering(window, point, raised)? {
                return Err(drag::covered(end, &app));
            }
        }
        let escape = keys::batches(&[cancel.key])?
            .first()
            .and_then(|batch| batch.strokes.first().copied())
            .ok_or("The drag has no key to cancel it with")?;
        Ok(Self {
            hands,
            modifiers: modifiers(cancel),
            escape,
            held: false,
        })
    }
}

fn pixel(at: drag::Point) -> (i32, i32) {
    (at.0.round() as i32, at.1.round() as i32)
}

impl drag::Mouse for DragMouse {
    fn move_to(&mut self, at: drag::Point, _pressed: bool) -> Result<(), String> {
        self.hands.move_to(pixel(at))
    }

    fn button(&mut self, at: drag::Point, down: bool) -> Result<(), String> {
        self.hands.move_to(pixel(at))?;
        self.hands.button(BTN_LEFT, down)
    }

    fn modifiers(&mut self, down: bool) -> Result<(), String> {
        if self.held == down || self.modifiers.is_empty() {
            return Ok(());
        }
        self.held = down;
        let held = self.modifiers.clone();
        self.hands.hold(&held, down);
        self.hands.sync()
    }

    fn escape(&mut self) -> Result<(), String> {
        self.hands.tap(self.escape, &[])
    }
}

/// Where an element sits on screen: Wayland apps do not know where their
/// window is, so `within` is measured from the window's corner.
pub fn on_screen(within: Rect, window: Rect) -> Option<Rect> {
    let placed = Rect {
        x: window.x.checked_add(within.x)?,
        y: window.y.checked_add(within.y)?,
        ..within
    };
    let (x, y) = placed.center();
    super::holds(window, (x, y)).then_some(placed)
}

impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for Quiet {
    fn event(
        _: &mut Self,
        _: &wl_registry::WlRegistry,
        _: wl_registry::Event,
        _: &GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

delegate_noop!(Quiet: ignore wl_seat::WlSeat);
delegate_noop!(Quiet: ZwlrVirtualPointerManagerV1);
delegate_noop!(Quiet: ZwlrVirtualPointerV1);
delegate_noop!(Quiet: ZwpVirtualKeyboardManagerV1);
delegate_noop!(Quiet: ZwpVirtualKeyboardV1);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_element_is_placed_from_its_window() {
        let rect = |x, y, width, height| Rect {
            x,
            y,
            width,
            height,
        };
        let window = rect(-1000, 40, 800, 600);
        assert_eq!(
            on_screen(rect(10, 20, 100, 30), window),
            Some(rect(-990, 60, 100, 30))
        );
        assert_eq!(on_screen(rect(900, 20, 100, 30), window), None);
    }
}
