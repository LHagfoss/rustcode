//! Desktop control on a Hyprland (Wayland) session: windows and
//! focus through Hyprland's IPC socket, and per-window capture through the
//! `ext-image-copy-capture-v1` protocol, which captures a window even when
//! it is covered or on another workspace and needs no portal dialog. The
//! accessibility tree is AT-SPI2, the same as on X11, and pointer and
//! keyboard input are in `hyprland_input.rs`.

use super::x11::{Rect, Shot, Window, display_name, finish_shot};
use serde::Deserialize;
use std::io::{Read, Write};
use std::os::fd::AsFd;
use std::os::unix::fs::FileExt;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::time::{Duration, Instant};
use wayland_client::globals::{GlobalListContents, registry_queue_init};
use wayland_client::protocol::{wl_buffer, wl_registry, wl_shm, wl_shm_pool};
use wayland_client::{
    Connection, Dispatch, EventQueue, Proxy, QueueHandle, WEnum, delegate_noop, event_created_child,
};
use wayland_protocols::ext::foreign_toplevel_list::v1::client::{
    ext_foreign_toplevel_handle_v1::{self, ExtForeignToplevelHandleV1},
    ext_foreign_toplevel_list_v1::{self, ExtForeignToplevelListV1},
};
use wayland_protocols::ext::image_capture_source::v1::client::{
    ext_foreign_toplevel_image_capture_source_manager_v1::ExtForeignToplevelImageCaptureSourceManagerV1,
    ext_image_capture_source_v1::ExtImageCaptureSourceV1,
};
use wayland_protocols::ext::image_copy_capture::v1::client::{
    ext_image_copy_capture_frame_v1::{self, ExtImageCopyCaptureFrameV1},
    ext_image_copy_capture_manager_v1::{self, ExtImageCopyCaptureManagerV1},
    ext_image_copy_capture_session_v1::{self, ExtImageCopyCaptureSessionV1},
};

const IPC_TIMEOUT: Duration = Duration::from_secs(3);
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(3);

/// Whether this process runs inside a Hyprland session.
pub fn detected(signature: Option<&str>) -> bool {
    signature.is_some_and(|value| !value.trim().is_empty())
}

fn socket_path() -> Result<PathBuf, String> {
    let signature = std::env::var("HYPRLAND_INSTANCE_SIGNATURE")
        .map_err(|_| "HYPRLAND_INSTANCE_SIGNATURE is not set".to_owned())?;
    let runtime = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from);
    let candidates = runtime
        .map(|dir| dir.join("hypr"))
        .into_iter()
        .chain([PathBuf::from("/tmp/hypr")]);
    for dir in candidates {
        let path = dir.join(&signature).join(".socket.sock");
        if path.exists() {
            return Ok(path);
        }
    }
    Err("Hyprland's IPC socket (.socket.sock) was not found".into())
}

/// Send Hyprland's IPC socket one request and read its answer.
fn ask(request: &str) -> Result<Vec<u8>, String> {
    let failed = |e: std::io::Error| format!("Hyprland IPC: {e}");
    let mut stream = UnixStream::connect(socket_path()?).map_err(failed)?;
    stream.set_read_timeout(Some(IPC_TIMEOUT)).map_err(failed)?;
    stream
        .set_write_timeout(Some(IPC_TIMEOUT))
        .map_err(failed)?;
    stream.write_all(request.as_bytes()).map_err(failed)?;
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).map_err(failed)?;
    Ok(answer)
}

/// Ask Hyprland's IPC socket one JSON request, such as `clients`.
fn ipc<T: serde::de::DeserializeOwned>(request: &str) -> Result<T, String> {
    let answer = ask(&format!("j/{request}"))?;
    serde_json::from_slice(&answer).map_err(|e| format!("Hyprland IPC answered {request}: {e}"))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Client {
    #[serde(default)]
    stable_id: Option<String>,
    #[serde(default)]
    mapped: bool,
    #[serde(default)]
    hidden: bool,
    at: [i32; 2],
    size: [i32; 2],
    workspace: Workspace,
    #[serde(default, rename = "class")]
    class: String,
    #[serde(default)]
    title: String,
    pid: i32,
    #[serde(default, rename = "focusHistoryID")]
    focus_history_id: i64,
    #[serde(default)]
    address: String,
    #[serde(default)]
    floating: bool,
    #[serde(default)]
    pinned: bool,
    #[serde(default)]
    fullscreen: u8,
    #[serde(default)]
    allowed_over_fullscreen: bool,
}

impl Client {
    fn window_id(&self) -> Option<u32> {
        self.stable_id.as_deref().and_then(window_id)
    }

    fn bounds(&self) -> Rect {
        Rect {
            x: self.at[0],
            y: self.at[1],
            width: self.size[0],
            height: self.size[1],
        }
    }
}

/// A workspace; an empty `specialWorkspace` (none shown) has no id, read as 0.
#[derive(Debug, Clone, Deserialize)]
struct Workspace {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    name: String,
}

impl Workspace {
    fn is(&self, other: &Workspace) -> bool {
        if self.id != 0 && other.id != 0 {
            return self.id == other.id;
        }
        !self.name.is_empty() && self.name == other.name
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Monitor {
    active_workspace: Workspace,
    #[serde(default)]
    special_workspace: Option<Workspace>,
    #[serde(default)]
    x: i32,
    #[serde(default)]
    y: i32,
    #[serde(default)]
    width: i32,
    #[serde(default)]
    height: i32,
    #[serde(default)]
    scale: f64,
    #[serde(default)]
    transform: i32,
}

impl Monitor {
    /// Where it sits in Hyprland's layout, in scaled pixels.
    fn area(&self) -> Rect {
        let scale = if self.scale > 0.0 { self.scale } else { 1.0 };
        let scaled = |pixels: i32| (f64::from(pixels) / scale).round() as i32;
        let (width, height) = if self.transform % 2 == 1 {
            (self.height, self.width)
        } else {
            (self.width, self.height)
        };
        Rect {
            x: self.x,
            y: self.y,
            width: scaled(width),
            height: scaled(height),
        }
    }

    fn shows_special(&self, workspace: &Workspace) -> bool {
        self.special_workspace
            .as_ref()
            .is_some_and(|special| special.is(workspace))
    }

    fn shows(&self, workspace: &Workspace) -> bool {
        self.active_workspace.is(workspace) || self.shows_special(workspace)
    }
}

/// The box around every monitor, what a virtual pointer's range covers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Layout(Rect);

impl Layout {
    fn around(monitors: &[Monitor]) -> Option<Self> {
        let around = monitors.iter().map(Monitor::area).reduce(|a, b| {
            let (x, y) = (a.x.min(b.x), a.y.min(b.y));
            Rect {
                x,
                y,
                width: (a.x + a.width).max(b.x + b.width) - x,
                height: (a.y + a.height).max(b.y + b.height) - y,
            }
        })?;
        (around.width > 0 && around.height > 0).then_some(Self(around))
    }

    pub fn extent(self) -> (u32, u32) {
        (self.0.width as u32, self.0.height as u32)
    }

    /// A screen point measured from the layout's corner, kept inside it.
    pub fn offset(self, (x, y): (i32, i32)) -> (u32, u32) {
        (
            (x - self.0.x).clamp(0, self.0.width) as u32,
            (y - self.0.y).clamp(0, self.0.height) as u32,
        )
    }
}

pub const MOVED: &str = "That window moved or changed size. Take a fresh computer_screenshot or computer_snapshot and retry.";

pub fn layout() -> Result<Layout, String> {
    let monitors: Vec<Monitor> = ipc("monitors")?;
    Layout::around(&monitors).ok_or_else(|| "Hyprland lists no monitor".into())
}

/// Where the pointer is, in the layout.
pub fn cursor() -> Result<(i32, i32), String> {
    #[derive(Deserialize)]
    struct Cursor {
        x: i32,
        y: i32,
    }
    ipc("cursorpos").map(|Cursor { x, y }| (x, y))
}

/// Whether the lock screen is up, which would get any input.
pub fn locked() -> Result<bool, String> {
    #[derive(Deserialize)]
    struct Lock {
        locked: bool,
    }
    ipc("locked").map(|lock: Lock| lock.locked)
}

#[derive(Deserialize)]
struct Active {
    #[serde(default)]
    pid: Option<i32>,
    #[serde(default)]
    address: Option<String>,
}

/// The app whose window has the focus.
pub fn focused_pid() -> Result<Option<i32>, String> {
    ipc("activewindow").map(|active: Active| active.pid)
}

fn client(id: u32) -> Result<Client, String> {
    let clients: Vec<Client> = ipc("clients")?;
    clients
        .into_iter()
        .find(|client| client.window_id() == Some(id))
        .ok_or_else(|| "That window is gone; list windows again".into())
}

pub fn bounds(id: u32) -> Result<Rect, String> {
    client(id).map(|client| client.bounds())
}

/// Run a dispatcher: Lua since Hyprland 0.55's new configuration, or the
/// older syntax where the session still has a hyprlang one.
fn dispatch(lua: &str, legacy: &str) -> Result<bool, String> {
    for command in [lua, legacy] {
        let answer = ask(&format!("dispatch {command}"))?;
        if answer.trim_ascii_start().starts_with(b"ok") {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Focus a window and, when it floats, raise it; answers whether it was
/// raised above the other floating windows.
pub fn focus(id: u32) -> Result<bool, String> {
    let target = client(id)?;
    let address = &target.address;
    let hex = address
        .strip_prefix("0x")
        .filter(|hex| !hex.is_empty() && hex.chars().all(|c| c.is_ascii_hexdigit()));
    if hex.is_none() {
        return Err("Hyprland gave that window no address to focus".into());
    }
    let active = || {
        ipc::<Active>("activewindow")
            .is_ok_and(|active| active.address.as_deref() == Some(address.as_str()))
    };
    if !active() {
        dispatch(
            &format!("hl.dsp.focus({{ window = \"address:{address}\" }})"),
            &format!("focuswindow address:{address}"),
        )?;
        let in_front = crate::computer_worker::wait_until(
            Duration::from_millis(600),
            Duration::from_millis(20),
            active,
        );
        if !in_front {
            return Err("Hyprland did not bring that window to the front".into());
        }
    }
    if !target.floating {
        return Ok(false);
    }
    dispatch(
        &format!(
            "hl.dsp.window.alter_zorder({{ mode = \"top\", window = \"address:{address}\" }})"
        ),
        &format!("alterzorder top,address:{address}"),
    )
}

/// The app whose window is over `point` of window `id`, or an error when the
/// window is on no workspace on screen. `raised` is whether the window was
/// just put above the other floating ones.
pub fn covering(id: u32, point: (i32, i32), raised: bool) -> Result<Option<String>, String> {
    let clients: Vec<Client> = ipc("clients")?;
    let monitors: Vec<Monitor> = ipc("monitors")?;
    let over = covers(&clients, &monitors, id, point, raised)?;
    Ok(over.map(|client| match display_name(client.pid) {
        name if name.starts_with("pid ") && !client.class.is_empty() => client.class.clone(),
        name => name,
    }))
}

fn covers<'a>(
    clients: &'a [Client],
    monitors: &[Monitor],
    id: u32,
    point: (i32, i32),
    raised: bool,
) -> Result<Option<&'a Client>, String> {
    let shown = |client: &Client| {
        client.mapped
            && !client.hidden
            && (client.pinned
                || monitors
                    .iter()
                    .any(|monitor| monitor.shows(&client.workspace)))
    };
    let special = |client: &Client| {
        monitors
            .iter()
            .any(|monitor| monitor.shows_special(&client.workspace))
    };
    let target = clients
        .iter()
        .find(|client| client.window_id() == Some(id))
        .ok_or("That window is gone; list windows again")?;
    if !shown(target) {
        return Err("That window is not on a workspace on screen".into());
    }
    let above = |other: &Client| {
        if other.pinned {
            return true;
        }
        if special(other) != special(target) {
            return special(other);
        }
        if target.fullscreen >= 2 && !other.allowed_over_fullscreen {
            return false;
        }
        !raised && (other.floating || other.fullscreen >= 1)
    };
    Ok(clients.iter().find(|other| {
        other.pid != target.pid
            && shown(other)
            && super::holds(other.bounds(), point)
            && above(other)
    }))
}

/// A Hyprland window's id: its `stableId`, the hex identifier
/// `ext-foreign-toplevel-list` gives the same window.
fn window_id(stable_id: &str) -> Option<u32> {
    u32::from_str_radix(stable_id.trim(), 16).ok()
}

/// The windows to list, front to back: those on a workspace a monitor shows
/// first, each group most recently focused first. Unmapped and hidden
/// windows (a group's background tabs) and helper processes are left out.
fn ordered(mut clients: Vec<Client>, visible: &[i64]) -> Vec<Window> {
    clients.retain(|client| {
        client.mapped
            && !client.hidden
            && client.pid > 0
            && client.size[0] > 1
            && client.size[1] > 1
            && client.stable_id.as_deref().and_then(window_id).is_some()
    });
    clients.sort_by_key(|client| {
        (
            !visible.contains(&client.workspace.id),
            client.focus_history_id,
        )
    });
    clients
        .into_iter()
        .filter_map(|client| {
            Some(Window {
                window_id: window_id(client.stable_id.as_deref()?)?,
                pid: client.pid,
                app: {
                    let name = display_name(client.pid);
                    if name.starts_with("pid ") && !client.class.is_empty() {
                        client.class.clone()
                    } else {
                        name
                    }
                },
                title: client.title,
                bounds: Rect {
                    x: client.at[0],
                    y: client.at[1],
                    width: client.size[0],
                    height: client.size[1],
                },
            })
        })
        .collect()
}

/// The windows Hyprland manages, front to back.
pub fn windows() -> Result<Vec<Window>, String> {
    let clients: Vec<Client> = ipc("clients")?;
    if clients.iter().any(|client| client.stable_id.is_none()) {
        return Err(
            "This Hyprland names no stable window ids (stableId); desktop control needs a newer Hyprland".into(),
        );
    }
    let monitors: Vec<Monitor> = ipc("monitors")?;
    let visible: Vec<i64> = monitors
        .iter()
        .flat_map(|monitor| {
            [
                Some(monitor.active_workspace.id),
                monitor
                    .special_workspace
                    .as_ref()
                    .map(|workspace| workspace.id)
                    .filter(|id| *id != 0),
            ]
        })
        .flatten()
        .collect();
    Ok(ordered(clients, &visible))
}

/// Everything the capture's protocol objects report, in one place.
#[derive(Default)]
struct Capture {
    toplevels: Vec<(ExtForeignToplevelHandleV1, Option<String>)>,
    size: Option<(u32, u32)>,
    formats: Vec<wl_shm::Format>,
    constraints_done: bool,
    stopped: bool,
    result: Option<Result<(), String>>,
}

pub fn wl_error(error: impl std::fmt::Display) -> String {
    format!("Wayland: {error}")
}

/// Dispatch events until `done` holds or `timeout` passes. The read is
/// non-blocking, so a compositor that never answers cannot hang the worker.
fn dispatch_until(
    queue: &mut EventQueue<Capture>,
    state: &mut Capture,
    timeout: Duration,
    done: impl Fn(&Capture) -> bool,
) -> Result<bool, String> {
    let deadline = Instant::now() + timeout;
    loop {
        queue.dispatch_pending(state).map_err(wl_error)?;
        if done(state) {
            return Ok(true);
        }
        if Instant::now() >= deadline {
            return Ok(false);
        }
        queue.flush().map_err(wl_error)?;
        if let Some(guard) = queue.prepare_read() {
            match guard.read() {
                Ok(_) => continue,
                Err(wayland_client::backend::WaylandError::Io(e))
                    if e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(e) => return Err(wl_error(e)),
            }
        }
        std::thread::sleep(Duration::from_millis(4));
    }
}

/// The byte order of one 32-bit shm format: whether red comes first in
/// memory. `None` for formats the worker does not read.
fn red_first(format: wl_shm::Format) -> Option<bool> {
    match format {
        wl_shm::Format::Xrgb8888 | wl_shm::Format::Argb8888 => Some(false),
        wl_shm::Format::Xbgr8888 | wl_shm::Format::Abgr8888 => Some(true),
        _ => None,
    }
}

fn pick_format(formats: &[wl_shm::Format]) -> Option<wl_shm::Format> {
    [
        wl_shm::Format::Xrgb8888,
        wl_shm::Format::Argb8888,
        wl_shm::Format::Xbgr8888,
        wl_shm::Format::Abgr8888,
    ]
    .into_iter()
    .find(|format| formats.contains(format))
}

/// Turn a captured 32-bit buffer into RGBA, opaque: a window's alpha is
/// what the compositor blends with, not part of what it shows.
fn to_rgba(data: &[u8], width: u32, height: u32, stride: u32, red_first: bool) -> image::RgbaImage {
    image::RgbaImage::from_fn(width, height, |x, y| {
        let at = (y * stride + x * 4) as usize;
        let (a, b, c) = (data[at], data[at + 1], data[at + 2]);
        if red_first {
            image::Rgba([a, b, c, 255])
        } else {
            image::Rgba([c, b, a, 255])
        }
    })
}

/// Capture one window by its id, scaled to fit `max_side`. `bounds` is where
/// Hyprland places it, what screenshot pixels map back to.
pub fn screenshot(id: u32, bounds: Rect, max_side: u32) -> Result<Shot, String> {
    let unsupported = |what: &str| {
        format!("This compositor does not offer {what}, which window screenshots on Wayland need")
    };
    let connection = Connection::connect_to_env().map_err(wl_error)?;
    let (globals, mut queue) = registry_queue_init::<Capture>(&connection).map_err(wl_error)?;
    let qh = queue.handle();
    let shm: wl_shm::WlShm = globals.bind(&qh, 1..=1, ()).map_err(wl_error)?;
    let list: ExtForeignToplevelListV1 = globals
        .bind(&qh, 1..=1, ())
        .map_err(|_| unsupported("ext-foreign-toplevel-list-v1"))?;
    let sources: ExtForeignToplevelImageCaptureSourceManagerV1 = globals
        .bind(&qh, 1..=1, ())
        .map_err(|_| unsupported("ext-foreign-toplevel-image-capture-source-manager-v1"))?;
    let copier: ExtImageCopyCaptureManagerV1 = globals
        .bind(&qh, 1..=1, ())
        .map_err(|_| unsupported("ext-image-copy-capture-v1"))?;

    let mut state = Capture::default();
    queue.roundtrip(&mut state).map_err(wl_error)?;
    queue.roundtrip(&mut state).map_err(wl_error)?;
    let handle = state
        .toplevels
        .iter()
        .find(|(_, identifier)| identifier.as_deref().and_then(window_id) == Some(id))
        .map(|(handle, _)| handle.clone())
        .ok_or("That window is gone; list windows again")?;

    let source = sources.create_source(&handle, &qh, ());
    let session = copier.create_session(
        &source,
        ext_image_copy_capture_manager_v1::Options::empty(),
        &qh,
        (),
    );
    if !dispatch_until(&mut queue, &mut state, CAPTURE_TIMEOUT, |state| {
        state.constraints_done || state.stopped
    })? || state.stopped
    {
        return Err("The compositor would not capture that window".into());
    }
    let (width, height) = state
        .size
        .filter(|(width, height)| *width > 0 && *height > 0)
        .ok_or("The compositor gave that window no size to capture")?;
    let format = pick_format(&state.formats)
        .ok_or("The compositor offers no 32-bit RGB buffer format for that window")?;
    let red_first = red_first(format).unwrap_or(false);
    let stride = width * 4;
    let length = u64::from(stride) * u64::from(height);

    let dir = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from);
    let file = match dir {
        Some(dir) => tempfile::tempfile_in(dir),
        None => tempfile::tempfile(),
    }
    .map_err(|e| format!("Could not make the capture buffer: {e}"))?;
    file.set_len(length)
        .map_err(|e| format!("Could not size the capture buffer: {e}"))?;
    let pool = shm.create_pool(file.as_fd(), length as i32, &qh, ());
    let buffer = pool.create_buffer(
        0,
        width as i32,
        height as i32,
        stride as i32,
        format,
        &qh,
        (),
    );
    let frame = session.create_frame(&qh, ());
    frame.attach_buffer(&buffer);
    frame.damage_buffer(0, 0, width as i32, height as i32);
    frame.capture();
    if !dispatch_until(&mut queue, &mut state, CAPTURE_TIMEOUT, |state| {
        state.result.is_some()
    })? {
        return Err("The compositor sent no frame of that window in time".into());
    }
    state.result.take().unwrap_or(Ok(()))?;

    let mut data = vec![0u8; length as usize];
    file.read_exact_at(&mut data, 0)
        .map_err(|e| format!("Could not read the capture: {e}"))?;
    frame.destroy();
    session.destroy();
    source.destroy();
    buffer.destroy();
    pool.destroy();
    for (handle, _) in &state.toplevels {
        handle.destroy();
    }
    list.stop();
    let _ = connection.flush();

    let image = to_rgba(&data, width, height, stride, red_first);
    finish_shot(image, bounds, max_side)
}

impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for Capture {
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

impl Dispatch<ExtForeignToplevelListV1, ()> for Capture {
    fn event(
        state: &mut Self,
        _: &ExtForeignToplevelListV1,
        event: ext_foreign_toplevel_list_v1::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let ext_foreign_toplevel_list_v1::Event::Toplevel { toplevel } = event {
            state.toplevels.push((toplevel, None));
        }
    }

    event_created_child!(Capture, ExtForeignToplevelListV1, [
        ext_foreign_toplevel_list_v1::EVT_TOPLEVEL_OPCODE => (ExtForeignToplevelHandleV1, ()),
    ]);
}

impl Dispatch<ExtForeignToplevelHandleV1, ()> for Capture {
    fn event(
        state: &mut Self,
        handle: &ExtForeignToplevelHandleV1,
        event: ext_foreign_toplevel_handle_v1::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let ext_foreign_toplevel_handle_v1::Event::Identifier { identifier } = event
            && let Some(entry) = state
                .toplevels
                .iter_mut()
                .find(|(known, _)| known.id() == handle.id())
        {
            entry.1 = Some(identifier);
        }
    }
}

impl Dispatch<ExtImageCopyCaptureSessionV1, ()> for Capture {
    fn event(
        state: &mut Self,
        _: &ExtImageCopyCaptureSessionV1,
        event: ext_image_copy_capture_session_v1::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            ext_image_copy_capture_session_v1::Event::BufferSize { width, height } => {
                state.size = Some((width, height));
            }
            ext_image_copy_capture_session_v1::Event::ShmFormat {
                format: WEnum::Value(format),
            } => state.formats.push(format),
            ext_image_copy_capture_session_v1::Event::Done => state.constraints_done = true,
            ext_image_copy_capture_session_v1::Event::Stopped => state.stopped = true,
            _ => {}
        }
    }
}

impl Dispatch<ExtImageCopyCaptureFrameV1, ()> for Capture {
    fn event(
        state: &mut Self,
        _: &ExtImageCopyCaptureFrameV1,
        event: ext_image_copy_capture_frame_v1::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            ext_image_copy_capture_frame_v1::Event::Ready => state.result = Some(Ok(())),
            ext_image_copy_capture_frame_v1::Event::Failed { reason } => {
                let why = match reason {
                    WEnum::Value(ext_image_copy_capture_frame_v1::FailureReason::Stopped) => {
                        "the window closed"
                    }
                    WEnum::Value(
                        ext_image_copy_capture_frame_v1::FailureReason::BufferConstraints,
                    ) => "the buffer did not fit what the compositor asked for",
                    _ => "the compositor gave no reason",
                };
                state.result = Some(Err(format!("Could not capture that window: {why}")));
            }
            _ => {}
        }
    }
}

delegate_noop!(Capture: ignore wl_shm::WlShm);
delegate_noop!(Capture: wl_shm_pool::WlShmPool);
delegate_noop!(Capture: ignore wl_buffer::WlBuffer);
delegate_noop!(Capture: ExtForeignToplevelImageCaptureSourceManagerV1);
delegate_noop!(Capture: ExtImageCaptureSourceV1);
delegate_noop!(Capture: ExtImageCopyCaptureManagerV1);

#[cfg(test)]
mod tests {
    use super::*;

    fn client(stable_id: &str, workspace: i64, focus: i64) -> Client {
        Client {
            stable_id: Some(stable_id.into()),
            mapped: true,
            hidden: false,
            at: [10, 20],
            size: [800, 600],
            workspace: Workspace {
                id: workspace,
                name: workspace.to_string(),
            },
            class: "app".into(),
            title: stable_id.into(),
            pid: 1,
            focus_history_id: focus,
            address: String::new(),
            floating: false,
            pinned: false,
            fullscreen: 0,
            allowed_over_fullscreen: false,
        }
    }

    #[test]
    fn a_session_is_hyprland_when_it_has_a_signature() {
        assert!(detected(Some("abc_123")));
        assert!(!detected(Some(" ")));
        assert!(!detected(None));
    }

    #[test]
    fn a_monitor_without_a_special_workspace_parses() {
        let monitor: Monitor = serde_json::from_str(
            r#"{"activeWorkspace":{"id":3,"name":"3"},"specialWorkspace":{"address":"","name":""}}"#,
        )
        .unwrap();
        assert_eq!(monitor.active_workspace.id, 3);
        assert_eq!(monitor.special_workspace.unwrap().id, 0);
    }

    fn monitor(json: &str) -> Monitor {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn the_layout_goes_around_scaled_and_turned_monitors() {
        let layout = Layout::around(&[
            monitor(
                r#"{"activeWorkspace":{"id":1},"x":0,"y":0,"width":3840,"height":2160,"scale":1.5,"transform":0}"#,
            ),
            monitor(
                r#"{"activeWorkspace":{"id":2},"x":-1080,"y":-200,"width":1920,"height":1080,"scale":1.0,"transform":1}"#,
            ),
        ])
        .unwrap();
        assert_eq!(layout.extent(), (3640, 1920));
        assert_eq!(layout.offset((-1080, -200)), (0, 0));
        assert_eq!(layout.offset((100, 50)), (1180, 250));
        assert_eq!(layout.offset((9000, 9000)), (3640, 1920));
        assert_eq!(Layout::around(&[]), None);
    }

    #[test]
    fn a_point_another_app_covers_is_found() {
        let screens = [monitor(
            r#"{"activeWorkspace":{"id":3,"name":"3"},"specialWorkspace":{"id":-99,"name":"special"}}"#,
        )];
        let target = client("1", 3, 0);
        let other = |change: fn(&mut Client)| {
            let mut other = client("2", 3, 1);
            other.pid = 2;
            change(&mut other);
            other
        };
        let covered = |target: &Client, other: Client, raised| {
            covers(&[target.clone(), other], &screens, 1, (50, 50), raised)
                .unwrap()
                .is_some()
        };
        assert!(!covered(&target, other(|_| {}), false));
        assert!(covered(&target, other(|o| o.floating = true), false));
        assert!(!covered(&target, other(|o| o.floating = true), true));
        assert!(covered(&target, other(|o| o.pinned = true), true));
        assert!(covered(&target, other(|o| o.workspace.id = -99), true));
        assert!(!covered(
            &target,
            other(|o| {
                o.floating = true;
                o.workspace.id = 4;
            }),
            false
        ));
        assert!(!covered(
            &target,
            other(|o| {
                o.floating = true;
                o.pid = 1;
            }),
            false
        ));
        let mut full = target.clone();
        full.fullscreen = 2;
        assert!(!covered(&full, other(|o| o.floating = true), false));
        let away = client("1", 4, 0);
        assert!(covers(&[away], &screens, 1, (50, 50), false).is_err());
    }

    #[test]
    fn stable_ids_are_hex_window_ids() {
        assert_eq!(window_id("1800000b"), Some(0x1800_000b));
        assert_eq!(window_id("zz"), None);
    }

    #[test]
    fn shown_windows_come_first_most_recent_first() {
        let mut hidden = client("4", 3, 0);
        hidden.hidden = true;
        let mut unmapped = client("5", 3, 0);
        unmapped.mapped = false;
        let listed = ordered(
            vec![
                client("1", 1, 0),
                client("2", 3, 2),
                client("3", 3, 1),
                hidden,
                unmapped,
            ],
            &[3],
        );
        let ids: Vec<u32> = listed.iter().map(|window| window.window_id).collect();
        assert_eq!(ids, vec![3, 2, 1]);
        assert_eq!(
            listed[0].bounds,
            Rect {
                x: 10,
                y: 20,
                width: 800,
                height: 600
            }
        );
    }

    #[test]
    fn captured_pixels_come_out_in_rgb_order() {
        let bgrx = [1u8, 2, 3, 0, 4, 5, 6, 0];
        let image = to_rgba(&bgrx, 2, 1, 8, false);
        assert_eq!(image.get_pixel(0, 0).0, [3, 2, 1, 255]);
        assert_eq!(image.get_pixel(1, 0).0, [6, 5, 4, 255]);
        let rgbx = [1u8, 2, 3, 0];
        assert_eq!(
            to_rgba(&rgbx, 1, 1, 4, true).get_pixel(0, 0).0,
            [1, 2, 3, 255]
        );
    }

    #[test]
    fn the_capture_prefers_an_opaque_little_endian_format() {
        assert_eq!(
            pick_format(&[wl_shm::Format::Abgr8888, wl_shm::Format::Xrgb8888]),
            Some(wl_shm::Format::Xrgb8888)
        );
        assert_eq!(pick_format(&[wl_shm::Format::Rgb565]), None);
    }
}
