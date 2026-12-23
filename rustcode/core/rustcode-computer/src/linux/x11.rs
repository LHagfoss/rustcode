//! The X11 side of desktop control on Linux: the display connection, the
//! window manager's window list (EWMH), window geometry and window capture.

use serde_json::{Value, json};
use std::path::Path;
use std::sync::OnceLock;
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{
    Atom, AtomEnum, ConnectionExt as _, ImageFormat, ImageOrder, MapState, Window as XWindow,
};
use x11rb::rust_connection::RustConnection;

x11rb::atom_manager! {
    pub Atoms: AtomsCookie {
        _NET_CLIENT_LIST_STACKING,
        _NET_CLIENT_LIST,
        _NET_WM_PID,
        _NET_WM_NAME,
        _NET_WM_STATE,
        _NET_WM_STATE_HIDDEN,
        _NET_WM_WINDOW_TYPE,
        _NET_WM_WINDOW_TYPE_DOCK,
        _NET_WM_WINDOW_TYPE_DESKTOP,
        _NET_ACTIVE_WINDOW,
        UTF8_STRING,
    }
}

pub struct Display {
    pub conn: RustConnection,
    pub root: XWindow,
    pub atoms: Atoms,
}

pub fn x_error(error: impl std::fmt::Display) -> String {
    format!("X11: {error}")
}

/// The display this worker talks to, opened on first use from `DISPLAY`.
pub fn display() -> Result<&'static Display, String> {
    static DISPLAY: OnceLock<Result<Display, String>> = OnceLock::new();
    DISPLAY.get_or_init(open).as_ref().map_err(Clone::clone)
}

fn open() -> Result<Display, String> {
    let (conn, screen) =
        x11rb::connect(None).map_err(|e| format!("Could not open the X display: {e}"))?;
    let root = conn.setup().roots[screen].root;
    let atoms = Atoms::new(&conn)
        .map_err(x_error)?
        .reply()
        .map_err(x_error)?;
    Ok(Display { conn, root, atoms })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl Rect {
    pub fn json(self) -> Value {
        json!({"x": self.x, "y": self.y, "width": self.width, "height": self.height})
    }

    pub fn center(self) -> (i32, i32) {
        (self.x + self.width / 2, self.y + self.height / 2)
    }

    pub fn intersect(self, other: Rect) -> Option<Rect> {
        let left = self.x.max(other.x);
        let top = self.y.max(other.y);
        let right = (self.x + self.width).min(other.x + other.width);
        let bottom = (self.y + self.height).min(other.y + other.height);
        (right > left && bottom > top).then_some(Rect {
            x: left,
            y: top,
            width: right - left,
            height: bottom - top,
        })
    }
}

#[derive(Debug, Clone)]
pub struct Window {
    pub window_id: u32,
    pub pid: i32,
    pub app: String,
    pub title: String,
    pub bounds: Rect,
}

impl Window {
    pub fn json(&self) -> Value {
        json!({
            "window_id": self.window_id,
            "pid": self.pid,
            "app": self.app,
            "title": self.title,
            "bounds": self.bounds.json(),
        })
    }
}

impl Display {
    fn longs(&self, window: XWindow, property: Atom, kind: impl Into<Atom>) -> Vec<u32> {
        self.conn
            .get_property(false, window, property, kind, 0, 4096)
            .ok()
            .and_then(|cookie| cookie.reply().ok())
            .and_then(|reply| reply.value32().map(Iterator::collect))
            .unwrap_or_default()
    }

    fn text(
        &self,
        window: XWindow,
        property: impl Into<Atom>,
        kind: impl Into<Atom>,
    ) -> Option<String> {
        let reply = self
            .conn
            .get_property(false, window, property, kind, 0, 1024)
            .ok()?
            .reply()
            .ok()?;
        let text = String::from_utf8_lossy(&reply.value)
            .trim_end_matches('\0')
            .trim()
            .to_owned();
        (!text.is_empty()).then_some(text)
    }

    /// The window's content area in root (screen) coordinates.
    pub fn bounds(&self, window: XWindow) -> Option<Rect> {
        let geometry = self.conn.get_geometry(window).ok()?.reply().ok()?;
        let at = self
            .conn
            .translate_coordinates(window, self.root, 0, 0)
            .ok()?
            .reply()
            .ok()?;
        Some(Rect {
            x: i32::from(at.dst_x),
            y: i32::from(at.dst_y),
            width: i32::from(geometry.width),
            height: i32::from(geometry.height),
        })
    }

    fn screen(&self) -> Option<Rect> {
        self.bounds(self.root)
    }

    fn window(&self, id: XWindow) -> Option<Window> {
        let atoms = &self.atoms;
        if self
            .longs(id, atoms._NET_WM_STATE, AtomEnum::ATOM)
            .contains(&atoms._NET_WM_STATE_HIDDEN)
        {
            return None;
        }
        let kinds = self.longs(id, atoms._NET_WM_WINDOW_TYPE, AtomEnum::ATOM);
        if kinds.iter().any(|kind| {
            [
                atoms._NET_WM_WINDOW_TYPE_DOCK,
                atoms._NET_WM_WINDOW_TYPE_DESKTOP,
            ]
            .contains(kind)
        }) {
            return None;
        }
        let attributes = self.conn.get_window_attributes(id).ok()?.reply().ok()?;
        if attributes.map_state != MapState::VIEWABLE {
            return None;
        }
        let pid = *self
            .longs(id, atoms._NET_WM_PID, AtomEnum::CARDINAL)
            .first()? as i32;
        let bounds = self
            .bounds(id)
            .filter(|rect| rect.width > 1 && rect.height > 1)?;
        let title = self
            .text(id, atoms._NET_WM_NAME, atoms.UTF8_STRING)
            .or_else(|| self.text(id, AtomEnum::WM_NAME, AtomEnum::STRING))
            .unwrap_or_default();
        Some(Window {
            window_id: id,
            pid,
            app: display_name(pid),
            title,
            bounds,
        })
    }
}

/// The windows on screen, front to back, without hidden (minimized) ones,
/// docks and the desktop.
pub fn windows() -> Result<Vec<Window>, String> {
    let display = display()?;
    let atoms = &display.atoms;
    let mut ids = display.longs(
        display.root,
        atoms._NET_CLIENT_LIST_STACKING,
        AtomEnum::WINDOW,
    );
    if ids.is_empty() {
        ids = display.longs(display.root, atoms._NET_CLIENT_LIST, AtomEnum::WINDOW);
    }
    if ids.is_empty() && super::agent::private() {
        ids = display
            .conn
            .query_tree(display.root)
            .map_err(x_error)?
            .reply()
            .map_err(x_error)?
            .children;
    } else if ids.is_empty() {
        return Err(
            "The window manager lists no windows (EWMH _NET_CLIENT_LIST); desktop control needs one that does"
                .into(),
        );
    }
    ids.reverse();
    Ok(ids
        .into_iter()
        .filter_map(|id| display.window(id))
        .collect())
}

/// The executable's file name, what grants and the always-ask list match.
pub fn executable(pid: i32) -> Option<String> {
    let path = std::fs::read_link(format!("/proc/{pid}/exe")).ok();
    path.as_deref()
        .and_then(Path::file_name)
        .map(|name| name.to_string_lossy().into_owned())
        .or_else(|| command_name(pid))
}

fn command_name(pid: i32) -> Option<String> {
    let name = std::fs::read_to_string(format!("/proc/{pid}/comm")).ok()?;
    let name = name.trim();
    (!name.is_empty()).then(|| name.to_owned())
}

pub fn display_name(pid: i32) -> String {
    command_name(pid)
        .or_else(|| executable(pid))
        .unwrap_or_else(|| format!("pid {pid}"))
}

pub struct Shot {
    pub width: u32,
    pub height: u32,
    pub bounds: Rect,
    pub png: Vec<u8>,
}

impl Shot {
    pub fn json(&self, pid: i32, window_id: u32) -> Value {
        use base64::Engine as _;
        json!({
            "pid": pid,
            "window_id": window_id,
            "width": self.width,
            "height": self.height,
            "bounds": self.bounds.json(),
            "data": base64::engine::general_purpose::STANDARD.encode(&self.png),
        })
    }
}

/// Capture the part of one window that is on screen, scaled to fit
/// `max_side`. Covered parts show the window's own pixels only under a
/// compositing window manager; without one they show what covers it.
pub fn screenshot(window: XWindow, max_side: u32) -> Result<Shot, String> {
    let display = display()?;
    let outer = display
        .bounds(window)
        .ok_or("That window is gone; list windows again")?;
    let bounds = display
        .screen()
        .and_then(|screen| outer.intersect(screen))
        .ok_or("That window is off screen")?;
    let reply = display
        .conn
        .get_image(
            ImageFormat::Z_PIXMAP,
            window,
            (bounds.x - outer.x) as i16,
            (bounds.y - outer.y) as i16,
            bounds.width as u16,
            bounds.height as u16,
            !0,
        )
        .map_err(x_error)?
        .reply()
        .map_err(|e| format!("Could not capture that window: {e}"))?;
    let setup = display.conn.setup();
    let bits = setup
        .pixmap_formats
        .iter()
        .find(|format| format.depth == reply.depth)
        .map_or(0, |format| format.bits_per_pixel);
    if bits != 32 {
        return Err(format!(
            "Screenshots need a 24- or 32-bit display; this window is {}-bit",
            reply.depth
        ));
    }
    let red_low = setup
        .roots
        .iter()
        .flat_map(|screen| &screen.allowed_depths)
        .flat_map(|depth| &depth.visuals)
        .find(|visual| visual.visual_id == reply.visual)
        .is_some_and(|visual| visual.red_mask == 0xff);
    let msb = setup.image_byte_order == ImageOrder::MSB_FIRST;
    let (width, height) = (bounds.width as u32, bounds.height as u32);
    if reply.data.len() < (width * height * 4) as usize {
        return Err("The X server sent a short screenshot".into());
    }
    let data = &reply.data;
    let image = image::RgbaImage::from_fn(width, height, |x, y| {
        let at = ((y * width + x) * 4) as usize;
        let pixel = if msb {
            u32::from_be_bytes([data[at], data[at + 1], data[at + 2], data[at + 3]])
        } else {
            u32::from_le_bytes([data[at], data[at + 1], data[at + 2], data[at + 3]])
        };
        let (high, mid, low) = ((pixel >> 16) as u8, (pixel >> 8) as u8, pixel as u8);
        if red_low {
            image::Rgba([low, mid, high, 255])
        } else {
            image::Rgba([high, mid, low, 255])
        }
    });
    let mut image = image;
    if super::agent::private()
        && let Some((x, y)) = super::input::pointer(display)
        && super::holds(bounds, (i32::from(x), i32::from(y)))
    {
        static ARROW: OnceLock<(image::RgbaImage, i64, i64)> = OnceLock::new();
        let (arrow, tip_x, tip_y) = ARROW.get_or_init(|| {
            let bitmap = crate::cursor_image::draw_bitmap(21., 1.);
            (
                image::RgbaImage::from_raw(bitmap.width, bitmap.height, bitmap.rgba).unwrap(),
                bitmap.tip.0.round() as i64,
                bitmap.tip.1.round() as i64,
            )
        });
        image::imageops::overlay(
            &mut image,
            arrow,
            i64::from(x) - i64::from(bounds.x) - tip_x,
            i64::from(y) - i64::from(bounds.y) - tip_y,
        );
    }
    finish_shot(image, bounds, max_side)
}

/// Scale a captured window to fit `max_side` and encode it as PNG; `bounds`
/// is where the window sits on screen, what screenshot pixels map back to.
pub fn finish_shot(
    mut image: image::RgbaImage,
    bounds: Rect,
    max_side: u32,
) -> Result<Shot, String> {
    let (width, height) = image.dimensions();
    let longest = width.max(height);
    if longest > max_side {
        let scale = f64::from(max_side) / f64::from(longest);
        image = image::imageops::resize(
            &image,
            ((f64::from(width) * scale).round() as u32).max(1),
            ((f64::from(height) * scale).round() as u32).max(1),
            image::imageops::FilterType::Triangle,
        );
    }
    let mut png = Vec::new();
    image
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .map_err(|e| format!("Could not encode the screenshot: {e}"))?;
    Ok(Shot {
        width: image.width(),
        height: image.height(),
        bounds,
        png,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_partly_off_screen_is_cut_to_the_screen() {
        let screen = Rect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let window = Rect {
            x: -100,
            y: 1000,
            width: 400,
            height: 300,
        };
        assert_eq!(
            window.intersect(screen),
            Some(Rect {
                x: 0,
                y: 1000,
                width: 300,
                height: 80
            })
        );
        let gone = Rect {
            x: 2000,
            y: 0,
            width: 10,
            height: 10,
        };
        assert_eq!(gone.intersect(screen), None);
        assert_eq!(
            Rect {
                x: 10,
                y: 20,
                width: 100,
                height: 50
            }
            .center(),
            (60, 45)
        );
    }
}
