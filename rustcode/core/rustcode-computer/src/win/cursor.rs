//! The agent's own cursor on Windows: a distinct, click-through, non-activating
//! layered overlay excluded from screen captures (`WDA_EXCLUDEFROMCAPTURE`).
//! It renders RustCode's rounded rust arrow at the target monitor's DPI and
//! never moves the user's physical pointer or steals keyboard focus.

use crate::cursor_dismiss;
use crate::cursor_image;
use crate::cursor_motion::{
    FRAMES_PER_SECOND, Glide, PRESS_TOTAL_MS, Point, ease_in_out, place_top_left, press_scale,
};
use std::cell::RefCell;
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, SIZE, WPARAM};
use windows::Win32::Graphics::Gdi::{
    AC_SRC_ALPHA, AC_SRC_OVER, BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BLENDFUNCTION,
    CreateCompatibleDC, CreateDIBSection, DIB_RGB_COLORS, DeleteDC, DeleteObject, GetDC, HBITMAP,
    HGDIOBJ, MONITOR_DEFAULTTONEAREST, MonitorFromPoint, ReleaseDC, SelectObject,
};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetCursorPos, GetMessageW,
    HTTRANSPARENT, HWND_TOPMOST, KillTimer, MA_NOACTIVATE, MSG, PostMessageW, RegisterClassExW,
    SW_HIDE, SW_SHOWNOACTIVATE, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE,
    SetTimer, SetWindowDisplayAffinity, SetWindowPos, ShowWindow, TranslateMessage, ULW_ALPHA,
    UpdateLayeredWindow, WDA_EXCLUDEFROMCAPTURE, WM_APP, WM_ERASEBKGND, WM_MOUSEACTIVATE,
    WM_NCHITTEST, WM_TIMER, WNDCLASSEXW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
};
use windows::core::{HSTRING, PCWSTR};

const CURSOR_POINTS: f64 = 24.0;
const FADE_IN_MS: f64 = 120.0;
const SETTLE: Duration = Duration::from_millis(30);
const IDLE_TIMER_ID: usize = 1;
const IDLE_POLL_MS: u32 = 250;
const WM_CURSOR_CMD: u32 = WM_APP + 1;

enum Command {
    Place {
        x: f64,
        y: f64,
        scale: f64,
        alpha: u8,
    },
    Hide,
}

struct CursorHandle {
    sender: Mutex<Sender<Command>>,
    hwnd_raw: isize,
}

impl CursorHandle {
    fn send(&self, command: Command) {
        if lock(&self.sender).send(command).is_ok() {
            let hwnd = HWND(self.hwnd_raw as *mut c_void);
            // SAFETY: posting a private WM_APP notification to our own cursor window.
            unsafe {
                let _ = PostMessageW(Some(hwnd), WM_CURSOR_CMD, WPARAM(0), LPARAM(0));
            }
        }
    }
}

struct CachedSprite {
    key: u32,
    width: u32,
    height: u32,
    tip: (f64, f64),
    bitmap: HBITMAP,
}

impl Drop for CachedSprite {
    fn drop(&mut self) {
        if !self.bitmap.is_invalid() {
            // SAFETY: `self.bitmap` is an owned GDI HBITMAP created by `CreateDIBSection`.
            unsafe {
                let _ = DeleteObject(HGDIOBJ(self.bitmap.0));
            }
        }
    }
}

struct WindowState {
    receiver: Receiver<Command>,
    sprite: Option<CachedSprite>,
    shown: bool,
    timer_active: bool,
}

thread_local! {
    static WINDOW_STATE: RefCell<Option<WindowState>> = const { RefCell::new(None) };
}

static HANDLE: OnceLock<Option<CursorHandle>> = OnceLock::new();
static POSITION: Mutex<Option<POINT>> = Mutex::new(None);
static DRAWN: Mutex<Option<Point>> = Mutex::new(None);
static RESTED: Mutex<Option<Instant>> = Mutex::new(None);
static MOVING: AtomicBool = AtomicBool::new(false);
static SHOWN: AtomicBool = AtomicBool::new(false);
static BEND_LEFT: AtomicBool = AtomicBool::new(true);

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn handle() -> Option<&'static CursorHandle> {
    HANDLE.get_or_init(spawn_window_thread).as_ref()
}

fn spawn_window_thread() -> Option<CursorHandle> {
    let (cmd_tx, cmd_rx) = mpsc::channel();
    let (ready_tx, ready_rx) = mpsc::channel();
    let spawned = std::thread::Builder::new()
        .name("rustcode-win-cursor".into())
        .spawn(move || run_window_loop(cmd_rx, ready_tx));
    if spawned.is_err() {
        return None;
    }
    let hwnd_raw = ready_rx.recv().ok()??;
    Some(CursorHandle {
        sender: Mutex::new(cmd_tx),
        hwnd_raw,
    })
}

fn run_window_loop(receiver: Receiver<Command>, ready: Sender<Option<isize>>) {
    let class_name = HSTRING::from("RustCodeAgentCursor");
    // SAFETY: registers a private window class and creates a non-activating,
    // click-through layered overlay window owned by this thread.
    let hwnd = unsafe {
        let wc = WNDCLASSEXW {
            cbSize: size_of::<WNDCLASSEXW>() as u32,
            lpfnWndProc: Some(wnd_proc),
            lpszClassName: PCWSTR(class_name.as_ptr()),
            ..Default::default()
        };
        let _ = RegisterClassExW(&wc);
        let ex_style =
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST;
        match CreateWindowExW(
            ex_style,
            PCWSTR(class_name.as_ptr()),
            PCWSTR::null(),
            WS_POPUP,
            0,
            0,
            1,
            1,
            None,
            None,
            None,
            None,
        ) {
            Ok(hwnd) => {
                if SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE).is_err() {
                    let _ = DestroyWindow(hwnd);
                    let _ = ready.send(None);
                    return;
                }
                hwnd
            }
            Err(_) => {
                let _ = ready.send(None);
                return;
            }
        }
    };
    WINDOW_STATE.with(|slot| {
        *slot.borrow_mut() = Some(WindowState {
            receiver,
            sprite: None,
            shown: false,
            timer_active: false,
        });
    });
    let _ = ready.send(Some(hwnd.0 as isize));
    let mut msg = MSG::default();
    // SAFETY: standard Win32 message loop for the thread that created `hwnd`.
    unsafe {
        while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}

unsafe extern "system" fn wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_NCHITTEST => LRESULT(HTTRANSPARENT as isize),
        WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
        WM_ERASEBKGND => LRESULT(1),
        WM_CURSOR_CMD => {
            drain_commands(hwnd);
            LRESULT(0)
        }
        WM_TIMER if wparam.0 == IDLE_TIMER_ID => {
            check_idle_hide(hwnd);
            LRESULT(0)
        }
        // SAFETY: forwards unhandled messages to Windows' default window procedure.
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

fn drain_commands(hwnd: HWND) {
    WINDOW_STATE.with(|slot| {
        let mut slot = slot.borrow_mut();
        let Some(state) = slot.as_mut() else { return };
        let mut latest = None;
        while let Ok(command) = state.receiver.try_recv() {
            latest = Some(command);
        }
        match latest {
            Some(Command::Place { x, y, scale, alpha }) => {
                apply_place(hwnd, state, x, y, scale, alpha);
            }
            Some(Command::Hide) => hide_window(hwnd, state),
            None => {}
        }
    });
}

fn check_idle_hide(hwnd: HWND) {
    if MOVING.load(Ordering::SeqCst) {
        return;
    }
    let expired = lock(&RESTED)
        .is_some_and(|rested| cursor_dismiss::idle_expired(rested.elapsed().as_secs_f64()));
    if !expired {
        return;
    }
    WINDOW_STATE.with(|slot| {
        let mut slot = slot.borrow_mut();
        if let Some(state) = slot.as_mut() {
            hide_window(hwnd, state);
        }
    });
}

fn hide_window(hwnd: HWND, state: &mut WindowState) {
    if state.shown {
        // SAFETY: hides our own overlay window without changing focus.
        unsafe {
            let _ = ShowWindow(hwnd, SW_HIDE);
        }
        state.shown = false;
        SHOWN.store(false, Ordering::SeqCst);
    }
    if state.timer_active {
        // SAFETY: stops the idle timer on our own overlay window.
        unsafe {
            let _ = KillTimer(Some(hwnd), IDLE_TIMER_ID);
        }
        state.timer_active = false;
    }
}

fn dpi_scale_at(point: POINT) -> f64 {
    // SAFETY: pure monitor DPI query; falls back to 96 DPI on failure.
    unsafe {
        let monitor = MonitorFromPoint(point, MONITOR_DEFAULTTONEAREST);
        let mut dpi_x = 96u32;
        let mut dpi_y = 96u32;
        if GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y).is_ok() && dpi_x > 0
        {
            return (f64::from(dpi_x) / 96.0).clamp(1.0, 4.0);
        }
    }
    1.0
}

fn ensure_sprite<'a>(state: &'a mut WindowState, effective_scale: f64) -> Option<&'a CachedSprite> {
    let key = (effective_scale * 100.0).round().clamp(50.0, 600.0) as u32;
    if state.sprite.as_ref().is_none_or(|sprite| sprite.key != key) {
        let bitmap = cursor_image::draw_bitmap(CURSOR_POINTS, f64::from(key) / 100.0);
        let bgra = cursor_image::premultiplied_bgra(&bitmap.rgba);
        let hbitmap = create_dib(bitmap.width, bitmap.height, &bgra)?;
        state.sprite = Some(CachedSprite {
            key,
            width: bitmap.width,
            height: bitmap.height,
            tip: bitmap.tip,
            bitmap: hbitmap,
        });
    }
    state.sprite.as_ref()
}

fn create_dib(width: u32, height: u32, bgra: &[u8]) -> Option<HBITMAP> {
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            biHeight: -(height as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    // SAFETY: allocates a top-down 32-bit DIB and copies `bgra` into its exact buffer.
    unsafe {
        let screen_dc = GetDC(None);
        let mut bits: *mut c_void = std::ptr::null_mut();
        let bitmap = CreateDIBSection(Some(screen_dc), &info, DIB_RGB_COLORS, &mut bits, None, 0);
        ReleaseDC(None, screen_dc);
        let bitmap = bitmap.ok()?;
        if bits.is_null() {
            let _ = DeleteObject(HGDIOBJ(bitmap.0));
            return None;
        }
        std::ptr::copy_nonoverlapping(bgra.as_ptr(), bits.cast::<u8>(), bgra.len());
        Some(bitmap)
    }
}

fn apply_place(hwnd: HWND, state: &mut WindowState, x: f64, y: f64, scale: f64, alpha: u8) {
    let screen_pt = POINT {
        x: x.round() as i32,
        y: y.round() as i32,
    };
    let dpi_scale = dpi_scale_at(screen_pt);
    let effective_scale = (dpi_scale * scale.clamp(0.5, 1.0)).clamp(0.5, 4.0);
    let Some(sprite) = ensure_sprite(state, effective_scale) else {
        return;
    };
    let (origin_x, origin_y) = place_top_left(Point { x, y }, sprite.tip);
    let dst_origin = POINT {
        x: origin_x,
        y: origin_y,
    };
    let src_origin = POINT { x: 0, y: 0 };
    let size = SIZE {
        cx: sprite.width as i32,
        cy: sprite.height as i32,
    };
    let blend = BLENDFUNCTION {
        BlendOp: AC_SRC_OVER as u8,
        BlendFlags: 0,
        SourceConstantAlpha: alpha,
        AlphaFormat: AC_SRC_ALPHA as u8,
    };
    // SAFETY: updates the layered overlay window with our owned DIB and releases temporary DCs.
    unsafe {
        let screen_dc = GetDC(None);
        let mem_dc = CreateCompatibleDC(Some(screen_dc));
        let previous = SelectObject(mem_dc, HGDIOBJ(sprite.bitmap.0));
        let _ = UpdateLayeredWindow(
            hwnd,
            Some(screen_dc),
            Some(&dst_origin),
            Some(&size),
            Some(mem_dc),
            Some(&src_origin),
            COLORREF(0),
            Some(&blend),
            ULW_ALPHA,
        );
        SelectObject(mem_dc, previous);
        let _ = DeleteDC(mem_dc);
        ReleaseDC(None, screen_dc);
        if !state.shown {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            let _ = SetWindowPos(
                hwnd,
                Some(HWND_TOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOOWNERZORDER,
            );
            state.shown = true;
            SHOWN.store(true, Ordering::SeqCst);
        }
        if !state.timer_active {
            let _ = SetTimer(Some(hwnd), IDLE_TIMER_ID, IDLE_POLL_MS, None);
            state.timer_active = true;
        }
    }
}

fn pointer_location() -> Option<Point> {
    let mut point = POINT::default();
    // SAFETY: read-only query of the current physical pointer location.
    unsafe { GetCursorPos(&mut point) }.ok()?;
    Some(Point {
        x: f64::from(point.x),
        y: f64::from(point.y),
    })
}

fn place(point: Point, scale: f64, alpha: u8) {
    *lock(&DRAWN) = Some(point);
    if let Some(handle) = handle() {
        handle.send(Command::Place {
            x: point.x,
            y: point.y,
            scale,
            alpha,
        });
    }
}

fn appear(point: Point) {
    if SHOWN.load(Ordering::SeqCst) {
        place(point, 1.0, 255);
        return;
    }
    let started = Instant::now();
    let frame = Duration::from_secs_f64(1.0 / FRAMES_PER_SECOND);
    let mut next = started + frame;
    loop {
        let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
        if elapsed_ms >= FADE_IN_MS {
            break;
        }
        let alpha = (ease_in_out(elapsed_ms / FADE_IN_MS) * 255.0).round() as u8;
        place(point, 1.0, alpha);
        let now = Instant::now();
        if let Some(wait) = next.checked_duration_since(now) {
            std::thread::sleep(wait);
            next += frame;
        } else {
            next = now + frame;
        }
    }
    place(point, 1.0, 255);
}

/// Glide RustCode's cursor to `point` (physical screen pixels) along an eased
/// arc without moving the user's physical pointer or taking focus.
pub fn glide(point: POINT) {
    if handle().is_none() {
        return;
    }
    MOVING.store(true, Ordering::SeqCst);
    let target = Point {
        x: f64::from(point.x),
        y: f64::from(point.y),
    };
    let from = lock(&DRAWN).or_else(pointer_location).unwrap_or(target);
    let bend_left = BEND_LEFT.fetch_xor(true, Ordering::Relaxed);
    let plan = Glide::plan(from, target, bend_left);
    appear(from);
    if plan.millis > 0.0 {
        let started = Instant::now();
        let frame = Duration::from_secs_f64(1.0 / FRAMES_PER_SECOND);
        let mut next = started + frame;
        loop {
            let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
            if elapsed_ms >= plan.millis {
                break;
            }
            place(plan.at(elapsed_ms), 1.0, 255);
            let now = Instant::now();
            if let Some(wait) = next.checked_duration_since(now) {
                std::thread::sleep(wait);
                next += frame;
            } else {
                next = now + frame;
            }
        }
    }
    place(target, 1.0, 255);
    *lock(&POSITION) = Some(point);
    std::thread::sleep(SETTLE);
    *lock(&RESTED) = Some(Instant::now());
    MOVING.store(false, Ordering::SeqCst);
}

/// Show a brief eased press animation at the cursor's tip before a click.
pub fn press() {
    if handle().is_none() {
        return;
    }
    let Some(at) = *lock(&POSITION) else { return };
    let target = Point {
        x: f64::from(at.x),
        y: f64::from(at.y),
    };
    MOVING.store(true, Ordering::SeqCst);
    let started = Instant::now();
    let frame = Duration::from_secs_f64(1.0 / FRAMES_PER_SECOND);
    let mut next = started + frame;
    loop {
        let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
        if elapsed_ms >= PRESS_TOTAL_MS {
            break;
        }
        place(target, press_scale(elapsed_ms), 255);
        let now = Instant::now();
        if let Some(wait) = next.checked_duration_since(now) {
            std::thread::sleep(wait);
            next += frame;
        } else {
            next = now + frame;
        }
    }
    place(target, 1.0, 255);
    *lock(&RESTED) = Some(Instant::now());
    MOVING.store(false, Ordering::SeqCst);
}

/// Show RustCode's cursor at the start of a drag gesture.
pub fn start_drag(point: POINT) {
    if handle().is_none() {
        return;
    }
    MOVING.store(true, Ordering::SeqCst);
    let target = Point {
        x: f64::from(point.x),
        y: f64::from(point.y),
    };
    appear(target);
    *lock(&POSITION) = Some(point);
}

/// Move RustCode's cursor to follow one step of a drag gesture.
pub fn track_drag(point: POINT) {
    if handle().is_none() {
        return;
    }
    place(
        Point {
            x: f64::from(point.x),
            y: f64::from(point.y),
        },
        1.0,
        255,
    );
    *lock(&POSITION) = Some(point);
}

/// Mark whether an input gesture is actively running so idle auto-hide pauses.
pub fn set_acting(acting: bool) {
    if !acting {
        *lock(&RESTED) = Some(Instant::now());
    }
    MOVING.store(acting, Ordering::SeqCst);
}

/// Hide RustCode's cursor immediately.
#[allow(dead_code)]
pub fn hide() {
    if let Some(handle) = handle() {
        handle.send(Command::Hide);
    }
}
