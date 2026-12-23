//! Input on X11 through the XTEST extension: it goes through the X server's
//! own input stream, so it moves the user's pointer and lands in the focused
//! window. Each action brings its window to the front first, and a click or
//! scroll puts the pointer back where the user left it.

use super::x11::{Display, display, x_error};
use crate::drag;
use std::time::Duration;
use x11rb::CURRENT_TIME;
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{
    BUTTON_PRESS_EVENT, BUTTON_RELEASE_EVENT, ClientMessageEvent, ConnectionExt as _, EventMask,
    InputFocus, KEY_PRESS_EVENT, KEY_RELEASE_EVENT, Keycode, Keysym, MOTION_NOTIFY_EVENT,
};
use x11rb::protocol::xtest::ConnectionExt as _;

const SHIFT_L: Keysym = 0xffe1;
const CONTROL_L: Keysym = 0xffe3;
const ALT_L: Keysym = 0xffe9;
const SUPER_L: Keysym = 0xffeb;
const RETURN: Keysym = 0xff0d;
const TAB: Keysym = 0xff09;
const MAX_TEXT: usize = 10_000;

/// One parsed combo: the keysyms of the modifiers, in the order they go
/// down, and of the key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Combo {
    pub modifiers: Vec<Keysym>,
    pub key: Keysym,
}

/// Parse "ctrl+shift+t". `cmd` means Ctrl, so a combo written for macOS does
/// the same thing; `super` (or `win`, `meta`) is the Super key.
pub fn parse(combo: &str) -> Result<Combo, String> {
    let parts: Vec<String> = combo
        .split('+')
        .map(|part| part.trim().to_ascii_lowercase())
        .collect();
    let Some((key, names)) = parts.split_last() else {
        return Err("key is empty".into());
    };
    let mut modifiers = Vec::new();
    for name in names {
        let modifier = match name.as_str() {
            "cmd" | "command" | "ctrl" | "control" => CONTROL_L,
            "shift" => SHIFT_L,
            "alt" | "option" | "opt" => ALT_L,
            "super" | "win" | "windows" | "meta" => SUPER_L,
            other => return Err(format!("unknown modifier '{other}'")),
        };
        if !modifiers.contains(&modifier) {
            modifiers.push(modifier);
        }
    }
    let key = named(key)
        .or_else(|| {
            let mut chars = key.chars();
            match (chars.next(), chars.next()) {
                (Some(single), None) => Some(keysym(single)),
                _ => None,
            }
        })
        .ok_or_else(|| format!("unknown key '{key}'"))?;
    Ok(Combo { modifiers, key })
}

fn named(key: &str) -> Option<Keysym> {
    Some(match key {
        "return" | "enter" => RETURN,
        "tab" => TAB,
        "space" => 0x20,
        "delete" | "backspace" => 0xff08,
        "escape" | "esc" => 0xff1b,
        "forwarddelete" => 0xffff,
        "home" => 0xff50,
        "end" => 0xff57,
        "pageup" => 0xff55,
        "pagedown" => 0xff56,
        "left" => 0xff51,
        "up" => 0xff52,
        "right" => 0xff53,
        "down" => 0xff54,
        _ => {
            let number: u32 = key.strip_prefix('f')?.parse().ok()?;
            if !(1..=12).contains(&number) {
                return None;
            }
            0xffbd + number
        }
    })
}

/// The keysym that types `c`: Latin-1 keysyms are the code point, others
/// are 0x0100_0000 plus it.
pub fn keysym(c: char) -> Keysym {
    match c {
        '\n' | '\r' => RETURN,
        '\t' => TAB,
        ' '..='~' | '\u{a0}'..='\u{ff}' => c as u32,
        _ => 0x0100_0000 + c as u32,
    }
}

/// The keyboard mapping: which keycode (and whether Shift) types a keysym,
/// and a spare keycode to map any other keysym onto while typing it.
struct Keymap {
    min: Keycode,
    per: u8,
    syms: Vec<Keysym>,
}

impl Keymap {
    fn load(display: &Display) -> Result<Self, String> {
        let setup = display.conn.setup();
        let (min, max) = (setup.min_keycode, setup.max_keycode);
        let reply = display
            .conn
            .get_keyboard_mapping(min, max - min + 1)
            .map_err(x_error)?
            .reply()
            .map_err(x_error)?;
        Ok(Self {
            min,
            per: reply.keysyms_per_keycode,
            syms: reply.keysyms,
        })
    }

    fn find(&self, sym: Keysym) -> Option<(Keycode, bool)> {
        let per = usize::from(self.per).max(1);
        self.syms.chunks(per).enumerate().find_map(|(index, row)| {
            let column = row.iter().take(2).position(|&found| found == sym)?;
            Some((self.min + index as u8, column == 1))
        })
    }

    fn spare(&self) -> Option<Keycode> {
        let per = usize::from(self.per).max(1);
        self.syms
            .chunks(per)
            .enumerate()
            .rev()
            .find(|(_, row)| row.iter().all(|&sym| sym == 0))
            .map(|(index, _)| self.min + index as u8)
    }
}

fn fake(display: &Display, kind: u8, detail: u8, x: i16, y: i16) -> Result<(), String> {
    display
        .conn
        .xtest_fake_input(kind, detail, CURRENT_TIME, display.root, x, y, 0)
        .map_err(|e| format!("XTEST is not available: {e}"))?;
    Ok(())
}

fn sync(display: &Display) -> Result<(), String> {
    display
        .conn
        .get_input_focus()
        .map_err(x_error)?
        .reply()
        .map_err(x_error)?;
    Ok(())
}

fn pause(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms));
}

fn active(display: &Display) -> Option<u32> {
    let reply = display
        .conn
        .get_property(
            false,
            display.root,
            display.atoms._NET_ACTIVE_WINDOW,
            x11rb::protocol::xproto::AtomEnum::WINDOW,
            0,
            1,
        )
        .ok()?
        .reply()
        .ok()?;
    reply.value32()?.next()
}

/// Ask the window manager to raise and focus `window`, and wait until it
/// has (or give it the input focus directly when it does not answer).
pub fn bring_to_front(window: u32) -> Result<(), String> {
    let display = display()?;
    if super::agent::private() {
        use x11rb::protocol::xproto::{ConfigureWindowAux, StackMode};
        display
            .conn
            .configure_window(
                window,
                &ConfigureWindowAux::new().stack_mode(StackMode::ABOVE),
            )
            .map_err(x_error)?
            .check()
            .map_err(x_error)?;
        display
            .conn
            .set_input_focus(InputFocus::PARENT, window, CURRENT_TIME)
            .map_err(x_error)?
            .check()
            .map_err(x_error)?;
        let focus = display
            .conn
            .get_input_focus()
            .map_err(x_error)?
            .reply()
            .map_err(x_error)?;
        return (focus.focus == window)
            .then_some(())
            .ok_or_else(|| "The private desktop could not focus that window".into());
    }
    if active(display) == Some(window) {
        return Ok(());
    }
    let event = ClientMessageEvent::new(
        32,
        window,
        display.atoms._NET_ACTIVE_WINDOW,
        [2, CURRENT_TIME, 0, 0, 0],
    );
    display
        .conn
        .send_event(
            false,
            display.root,
            EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY,
            event,
        )
        .map_err(x_error)?;
    display.conn.flush().map_err(x_error)?;
    let in_front = crate::wait_until(
        Duration::from_millis(600),
        Duration::from_millis(20),
        || active(display) == Some(window),
    );
    if in_front {
        pause(50);
        return Ok(());
    }
    display
        .conn
        .set_input_focus(InputFocus::PARENT, window, CURRENT_TIME)
        .map_err(x_error)?;
    sync(display)?;
    pause(50);
    Ok(())
}

pub(super) fn pointer(display: &Display) -> Option<(i16, i16)> {
    let reply = display
        .conn
        .query_pointer(display.root)
        .ok()?
        .reply()
        .ok()?;
    Some((reply.root_x, reply.root_y))
}

fn at_point(
    point: (i32, i32),
    act: impl FnOnce(&Display, i16, i16) -> Result<(), String>,
) -> Result<(), String> {
    let display = display()?;
    let before = (!super::agent::private())
        .then(|| pointer(display))
        .flatten();
    let (x, y) = (point.0 as i16, point.1 as i16);
    fake(display, MOTION_NOTIFY_EVENT, 0, x, y)?;
    sync(display)?;
    pause(30);
    let outcome = act(display, x, y);
    sync(display)?;
    if let Some((x, y)) = before {
        pause(30);
        fake(display, MOTION_NOTIFY_EVENT, 0, x, y)?;
        sync(display)?;
    }
    outcome
}

pub fn click(point: (i32, i32), right: bool, count: u8) -> Result<(), String> {
    let button = if right { 3 } else { 1 };
    at_point(point, |display, x, y| {
        for press in 0..count.clamp(1, 3) {
            if press > 0 {
                pause(60);
            }
            fake(display, BUTTON_PRESS_EVENT, button, x, y)?;
            fake(display, BUTTON_RELEASE_EVENT, button, x, y)?;
        }
        Ok(())
    })
}

/// Scroll by wheel steps: positive `dy` scrolls down, positive `dx` right.
pub fn scroll(point: (i32, i32), dx: i32, dy: i32) -> Result<(), String> {
    at_point(point, |display, x, y| {
        for (amount, back, forward) in [(dy, 4, 5), (dx, 6, 7)] {
            let button = if amount < 0 { back } else { forward };
            for _ in 0..amount.unsigned_abs().min(50) {
                fake(display, BUTTON_PRESS_EVENT, button, x, y)?;
                fake(display, BUTTON_RELEASE_EVENT, button, x, y)?;
            }
        }
        Ok(())
    })
}

/// Type keysyms one by one, each through a key that has it or, failing
/// that, a spare keycode mapped to it for the moment.
struct Typist<'a> {
    display: &'a Display,
    keymap: Keymap,
    spare: Option<Keycode>,
    remapped: bool,
}

impl<'a> Typist<'a> {
    fn new(display: &'a Display) -> Result<Self, String> {
        let keymap = Keymap::load(display)?;
        let spare = keymap.spare();
        Ok(Self {
            display,
            keymap,
            spare,
            remapped: false,
        })
    }

    fn code(&mut self, sym: Keysym) -> Result<(Keycode, bool), String> {
        if let Some(found) = self.keymap.find(sym) {
            return Ok(found);
        }
        let spare = self
            .spare
            .ok_or("The keyboard map has no spare key to type that character with")?;
        let row = vec![sym; usize::from(self.keymap.per).max(1)];
        self.display
            .conn
            .change_keyboard_mapping(1, spare, self.keymap.per.max(1), &row)
            .map_err(x_error)?;
        sync(self.display)?;
        pause(20);
        self.remapped = true;
        Ok((spare, false))
    }

    fn tap(&mut self, sym: Keysym) -> Result<(), String> {
        let (code, shifted) = self.code(sym)?;
        let shift = if shifted {
            Some(self.code(SHIFT_L)?.0)
        } else {
            None
        };
        if let Some(shift) = shift {
            fake(self.display, KEY_PRESS_EVENT, shift, 0, 0)?;
        }
        fake(self.display, KEY_PRESS_EVENT, code, 0, 0)?;
        fake(self.display, KEY_RELEASE_EVENT, code, 0, 0)?;
        if let Some(shift) = shift {
            fake(self.display, KEY_RELEASE_EVENT, shift, 0, 0)?;
        }
        sync(self.display)?;
        pause(if self.remapped { 15 } else { 4 });
        Ok(())
    }

    fn combo(&mut self, combo: &Combo) -> Result<(), String> {
        let mut held = Vec::new();
        for &modifier in &combo.modifiers {
            let code = self.code(modifier)?.0;
            fake(self.display, KEY_PRESS_EVENT, code, 0, 0)?;
            held.push(code);
        }
        let (code, shifted) = self.code(combo.key)?;
        let shift = if shifted && !combo.modifiers.contains(&SHIFT_L) {
            Some(self.code(SHIFT_L)?.0)
        } else {
            None
        };
        if let Some(shift) = shift {
            fake(self.display, KEY_PRESS_EVENT, shift, 0, 0)?;
        }
        fake(self.display, KEY_PRESS_EVENT, code, 0, 0)?;
        fake(self.display, KEY_RELEASE_EVENT, code, 0, 0)?;
        if let Some(shift) = shift {
            fake(self.display, KEY_RELEASE_EVENT, shift, 0, 0)?;
        }
        for code in held.into_iter().rev() {
            fake(self.display, KEY_RELEASE_EVENT, code, 0, 0)?;
        }
        sync(self.display)
    }
}

impl Drop for Typist<'_> {
    fn drop(&mut self) {
        if let (true, Some(spare)) = (self.remapped, self.spare) {
            let row = vec![0; usize::from(self.keymap.per).max(1)];
            let _ =
                self.display
                    .conn
                    .change_keyboard_mapping(1, spare, self.keymap.per.max(1), &row);
            let _ = self.display.conn.flush();
        }
    }
}

pub fn key(combo: &Combo) -> Result<(), String> {
    Typist::new(display()?)?.combo(combo)
}

pub fn check_length(text: &str) -> Result<(), String> {
    if text.chars().count() > MAX_TEXT {
        return Err(format!("Type at most {MAX_TEXT} characters at a time"));
    }
    Ok(())
}

pub fn type_text(text: &str) -> Result<(), String> {
    check_length(text)?;
    let mut typist = Typist::new(display()?)?;
    for c in text.chars() {
        typist.tap(keysym(c))?;
    }
    Ok(())
}

/// The real pointer during a drag.
pub struct DragMouse {
    display: &'static Display,
    modifiers: Vec<Keycode>,
    escape: Keycode,
    held: bool,
    before: Option<(i16, i16)>,
}

impl DragMouse {
    /// `cancel` is the drag's modifiers with the key that cancels it.
    pub fn new(cancel: &Combo) -> Result<Self, String> {
        let display = display()?;
        let keymap = Keymap::load(display)?;
        let code = |sym: Keysym| {
            keymap
                .find(sym)
                .map(|(code, _)| code)
                .ok_or("The keyboard map lacks a key this drag needs")
        };
        Ok(Self {
            display,
            modifiers: cancel
                .modifiers
                .iter()
                .map(|&sym| code(sym))
                .collect::<Result<_, _>>()?,
            escape: code(cancel.key)?,
            held: false,
            before: (!super::agent::private())
                .then(|| pointer(display))
                .flatten(),
        })
    }

    fn mouse(&self, kind: u8, button: u8, at: drag::Point) -> Result<(), String> {
        let (x, y) = (at.0.round() as i16, at.1.round() as i16);
        fake(self.display, kind, button, x, y)?;
        sync(self.display)
    }
}

impl Drop for DragMouse {
    fn drop(&mut self) {
        if let Some((x, y)) = self.before {
            pause(30);
            let _ = fake(self.display, MOTION_NOTIFY_EVENT, 0, x, y);
            let _ = sync(self.display);
        }
    }
}

impl drag::Mouse for DragMouse {
    fn move_to(&mut self, at: drag::Point, _pressed: bool) -> Result<(), String> {
        self.mouse(MOTION_NOTIFY_EVENT, 0, at)
    }

    fn button(&mut self, at: drag::Point, down: bool) -> Result<(), String> {
        self.mouse(MOTION_NOTIFY_EVENT, 0, at)?;
        let kind = if down {
            BUTTON_PRESS_EVENT
        } else {
            BUTTON_RELEASE_EVENT
        };
        self.mouse(kind, 1, at)
    }

    fn modifiers(&mut self, down: bool) -> Result<(), String> {
        if self.held == down {
            return Ok(());
        }
        self.held = down;
        let kind = if down {
            KEY_PRESS_EVENT
        } else {
            KEY_RELEASE_EVENT
        };
        for &code in &self.modifiers {
            fake(self.display, kind, code, 0, 0)?;
        }
        sync(self.display)
    }

    fn escape(&mut self) -> Result<(), String> {
        fake(self.display, KEY_PRESS_EVENT, self.escape, 0, 0)?;
        fake(self.display, KEY_RELEASE_EVENT, self.escape, 0, 0)?;
        sync(self.display)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn combos_parse_to_keysyms_with_cmd_as_ctrl() {
        assert_eq!(
            parse("cmd+shift+T").unwrap(),
            Combo {
                modifiers: vec![CONTROL_L, SHIFT_L],
                key: 't' as u32
            }
        );
        assert_eq!(parse("return").unwrap().key, RETURN);
        assert_eq!(parse("f12").unwrap().key, 0xffc9);
        assert_eq!(parse("super+l").unwrap().modifiers, vec![SUPER_L]);
        assert!(parse("f13").is_err());
        assert!(parse("hyper+a").is_err());
    }

    #[test]
    fn characters_map_to_latin1_or_unicode_keysyms() {
        assert_eq!(keysym('a'), 0x61);
        assert_eq!(keysym('é'), 0xe9);
        assert_eq!(keysym('€'), 0x0100_20ac);
        assert_eq!(keysym('\n'), RETURN);
    }

    #[test]
    fn the_keymap_finds_shifted_keys_and_a_spare_code() {
        let keymap = Keymap {
            min: 8,
            per: 2,
            syms: vec![0x61, 0x41, 0x31, 0x21, 0, 0],
        };
        assert_eq!(keymap.find(0x41), Some((8, true)));
        assert_eq!(keymap.find(0x31), Some((9, false)));
        assert_eq!(keymap.find(0x20ac), None);
        assert_eq!(keymap.spare(), Some(10));
    }
}
