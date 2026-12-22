//! What the user sees while an agent drives this Mac: the agent's own cursor,
//! which glides to each element before it acts, floats smoothly while idle,
//! and then rests where it last acted. Moving your own pointer or typing does
//! not dismiss it; pressing it pops it away (it swells, blurs and fades) until
//! the agent acts again, and after resting untouched for
//! `cursor_dismiss::AUTO_HIDE_SECS` it fades away on its own. After a restart
//! of the app it stays hidden until the agent acts again, and its next glide
//! starts from where it last rested. Desktop control stops from Settings, or
//! when the app quits.

use super::ffi::{self, CGPoint, CGRect, CGSize};
use crate::cursor_dismiss::{self, Exit};
use crate::cursor_image;
use crate::cursor_motion::{
    CursorMetrics, FLOAT_HOLD_SECS, FLOAT_PADDING, FLOAT_TOTAL_SECS, FRAMES_PER_SECOND, Glide,
    IDLE_FRAMES_PER_SECOND, PRESS_TOTAL_MS, Point, WindowPlacement, ease_in_out, float_offset,
    place_cursor, press_scale,
};
use block2::RcBlock;
use dispatch2::DispatchQueue;
use objc2::msg_send;
use objc2::rc::{Allocated, Retained, autoreleasepool};
use objc2::runtime::{AnyClass, AnyObject};
use std::cell::RefCell;
use std::ffi::{CString, c_void};
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

const CURSOR_POINTS: f64 = 24.0;
const FADE_IN_MS: f64 = 140.0;
const SETTLE: Duration = Duration::from_millis(30);
const RESTING_POLL: Duration = Duration::from_millis(250);
const HOVER_POLL: Duration = Duration::from_millis(33);
const ACCESSORY_POLICY: isize = 1;
const BORDERLESS: usize = 0;
const NONACTIVATING_PANEL: usize = 1 << 7;
const LEFT_MOUSE_DOWN_MASK: u64 = 1 << 1;
const BUFFERED: usize = 2;
const SCREEN_SAVER_LEVEL: isize = 1000;
const ALL_SPACES_STATIONARY_IGNORES_CYCLE: usize = 1 | 16 | 64 | 256;
const SHARING_NONE: usize = 0;
const SCALE_PROPORTIONALLY_UP_OR_DOWN: usize = 3;

struct Ui {
    window: Retained<AnyObject>,
    image: Retained<AnyObject>,
    /// A blurred copy of the cursor, seen only while it leaves.
    blur: Retained<AnyObject>,
    _click_monitor: Option<Retained<AnyObject>>,
    metrics: CursorMetrics,
    window_size: Point,
    window_origin: Option<Point>,
    placement: Option<WindowPlacement>,
    shown: bool,
    /// Whether the window takes clicks: only while the user's pointer is
    /// over it and the agent is not acting, so the agent's clicks pass through.
    interactive: bool,
}

thread_local! {
    static UI: RefCell<Option<Ui>> = const { RefCell::new(None) };
}

/// Where the cursor rests: the last point it acted on.
static POSITION: Mutex<Option<CGPoint>> = Mutex::new(None);
/// Where its tip is drawn now, float included.
static DRAWN: Mutex<Option<CGPoint>> = Mutex::new(None);
/// When it last came to rest, which starts its idle float.
static RESTED: Mutex<Option<Instant>> = Mutex::new(None);
static MOVING: AtomicBool = AtomicBool::new(false);
static SHOWN: AtomicBool = AtomicBool::new(false);
static BEND_LEFT: AtomicBool = AtomicBool::new(true);
/// Bumped when the cursor starts to leave or comes back, so a stale exit
/// animation stops drawing.
static EXIT_GENERATION: AtomicU64 = AtomicU64::new(0);

fn class(name: &str) -> &'static AnyClass {
    let name = CString::new(name).expect("class names have no NUL");
    AnyClass::get(&name).unwrap_or_else(|| panic!("AppKit class {name:?} is missing"))
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// Run AppKit on the main thread until the user stops the worker. Never
/// returns. `restore` starts the next glide where the cursor last rested, for
/// the worker the app keeps running.
pub fn run_main_thread(restore: bool) -> ! {
    autoreleasepool(|_| {
        // SAFETY: called once, on the main thread, before the run loop starts.
        unsafe {
            let app: Retained<AnyObject> = msg_send![class("NSApplication"), sharedApplication];
            let _: bool = msg_send![&app, setActivationPolicy: ACCESSORY_POLICY];
            let ui = build();
            UI.with(|slot| *slot.borrow_mut() = Some(ui));
            if let Some(point) = restore.then(saved_position).flatten() {
                *lock(&POSITION) = Some(point);
                *lock(&DRAWN) = Some(point);
            }
            std::thread::spawn(float);
            std::thread::spawn(hover);
            let _: () = msg_send![&app, run];
        }
    });
    std::process::exit(0)
}

unsafe fn build() -> Ui {
    let scale = 2.0;
    let cursor = cursor_image::draw(CURSOR_POINTS, scale);
    let cursor_size = CGSize {
        width: f64::from(cursor.width) / scale,
        height: f64::from(cursor.height) / scale,
    };
    let cursor_tip = Point {
        x: cursor.tip.0 / scale,
        y: cursor.tip.1 / scale,
    };
    let window_size = CGSize {
        width: cursor_size.width + 2.0 * FLOAT_PADDING,
        height: cursor_size.height + 2.0 * FLOAT_PADDING,
    };
    // SAFETY: the caller is on the main thread; every selector is AppKit's.
    unsafe {
        let allocated: Allocated<AnyObject> = msg_send![class("NSPanel"), alloc];
        let window: Retained<AnyObject> = msg_send![
            allocated,
            initWithContentRect: CGRect { origin: CGPoint::default(), size: window_size },
            styleMask: BORDERLESS | NONACTIVATING_PANEL,
            backing: BUFFERED,
            defer: false
        ];
        let _: () = msg_send![&window, setHidesOnDeactivate: false];
        let clear: Retained<AnyObject> = msg_send![class("NSColor"), clearColor];
        let _: () = msg_send![&window, setOpaque: false];
        let _: () = msg_send![&window, setBackgroundColor: &*clear];
        let _: () = msg_send![&window, setIgnoresMouseEvents: true];
        let _: () = msg_send![&window, setHasShadow: false];
        let _: () = msg_send![&window, setLevel: SCREEN_SAVER_LEVEL];
        let _: () = msg_send![&window, setCollectionBehavior: ALL_SPACES_STATIONARY_IGNORES_CYCLE];
        let _: () = msg_send![&window, setSharingType: SHARING_NONE];
        let _: () = msg_send![&window, setReleasedWhenClosed: false];
        let content: Retained<AnyObject> = msg_send![&window, contentView];
        let _: () = msg_send![&content, setWantsLayer: true];

        let view = image_view(&cursor.png, cursor_size);
        let soft = cursor_dismiss::blurred(&cursor.png, cursor_dismiss::BLUR_SIGMA)
            .unwrap_or_else(|| cursor.png.clone());
        let blur = image_view(&soft, cursor_size);
        let _: () = msg_send![&blur, setAlphaValue: 0.0f64];
        let image_frame = CGRect {
            origin: CGPoint {
                x: FLOAT_PADDING,
                y: FLOAT_PADDING,
            },
            size: cursor_size,
        };
        let _: () = msg_send![&view, setFrame: image_frame];
        let _: () = msg_send![&blur, setFrame: image_frame];
        let _: () = msg_send![&content, addSubview: &*view];
        let _: () = msg_send![&content, addSubview: &*blur];

        Ui {
            window,
            image: view,
            blur,
            _click_monitor: watch_clicks(),
            metrics: CursorMetrics {
                size: Point {
                    x: cursor_size.width,
                    y: cursor_size.height,
                },
                tip: cursor_tip,
                padding: FLOAT_PADDING,
            },
            window_size: Point {
                x: window_size.width,
                y: window_size.height,
            },
            window_origin: None,
            placement: None,
            shown: false,
            interactive: false,
        }
    }
}

/// An image view showing `png` at `size` points.
unsafe fn image_view(png: &[u8], size: CGSize) -> Retained<AnyObject> {
    // SAFETY: the caller is on the main thread; every selector is AppKit's.
    unsafe {
        let data: Retained<AnyObject> = msg_send![
            class("NSData"),
            dataWithBytes: png.as_ptr().cast::<c_void>(),
            length: png.len()
        ];
        let allocated: Allocated<AnyObject> = msg_send![class("NSImage"), alloc];
        let image: Retained<AnyObject> = msg_send![allocated, initWithData: &*data];
        let _: () = msg_send![&image, setSize: size];
        let view: Retained<AnyObject> =
            msg_send![class("NSImageView"), imageViewWithImage: &*image];
        let _: () = msg_send![&view, setWantsLayer: true];
        let _: () = msg_send![&view, setImageScaling: SCALE_PROPORTIONALLY_UP_OR_DOWN];
        view
    }
}

fn primary_height() -> f64 {
    // SAFETY: no preconditions.
    unsafe { ffi::CGDisplayBounds(ffi::CGMainDisplayID()).size.height }
}

/// Glide the agent's cursor to a global point (top-left origin, points)
/// along an eased arc, from where it is drawn (or from the user's pointer
/// the first time), and give the user a moment to see where the agent is
/// about to act. It floats gently and rests there afterwards.
pub fn glide(point: CGPoint) {
    MOVING.store(true, Ordering::SeqCst);
    let from = lock(&DRAWN).or_else(pointer_location).unwrap_or(point);
    let bend_left = BEND_LEFT.fetch_xor(true, Ordering::Relaxed);
    let plan = Glide::plan(motion_point(from), motion_point(point), bend_left);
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
            let step = plan.at(elapsed_ms);
            place(CGPoint {
                x: step.x,
                y: step.y,
            });
            let now = Instant::now();
            if let Some(wait) = next.checked_duration_since(now) {
                std::thread::sleep(wait);
                next += frame;
            } else {
                next = now + frame;
            }
        }
    }
    place(point);
    *lock(&POSITION) = Some(point);
    save_position(point);
    std::thread::sleep(SETTLE);
    *lock(&RESTED) = Some(Instant::now());
    MOVING.store(false, Ordering::SeqCst);
}

/// Show a smooth eased press at the cursor's tip just before a click lands.
pub fn press() {
    let Some(at) = *lock(&POSITION) else { return };
    MOVING.store(true, Ordering::SeqCst);
    let started = Instant::now();
    let frame = Duration::from_secs_f64(1.0 / FRAMES_PER_SECOND);
    let mut next = started + frame;
    loop {
        let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
        if elapsed_ms >= PRESS_TOTAL_MS {
            break;
        }
        place_with_scale(at, press_scale(elapsed_ms));
        let now = Instant::now();
        if let Some(wait) = next.checked_duration_since(now) {
            std::thread::sleep(wait);
            next += frame;
        } else {
            next = now + frame;
        }
    }
    place_with_scale(at, 1.0);
    *lock(&RESTED) = Some(Instant::now());
    MOVING.store(false, Ordering::SeqCst);
}

pub fn start_drag(point: CGPoint) {
    MOVING.store(true, Ordering::SeqCst);
    appear(point);
}

pub fn track_drag(point: CGPoint) {
    place(point);
    *lock(&POSITION) = Some(point);
}

/// Keep the cursor's window from taking clicks and drags during input.
pub fn set_acting(acting: bool) {
    if !acting {
        *lock(&RESTED) = Some(Instant::now());
        if let Some(point) = *lock(&POSITION) {
            save_position(point);
        }
    }
    MOVING.store(acting, Ordering::SeqCst);
}

fn motion_point(point: CGPoint) -> Point {
    Point {
        x: point.x,
        y: point.y,
    }
}

pub(super) fn pointer_location() -> Option<CGPoint> {
    // SAFETY: a null source is allowed; the event is released by `Cf`.
    let event = unsafe { ffi::CGEventCreate(std::ptr::null()) };
    let owned = ffi::Cf::created(event.cast_const())?;
    // SAFETY: `owned` is a live CGEvent.
    Some(unsafe { ffi::CGEventGetLocation(owned.get().cast_mut()) })
}

fn place(point: CGPoint) {
    place_with_scale(point, 1.0);
}

fn place_with_scale(point: CGPoint, scale: f64) {
    *lock(&DRAWN) = Some(point);
    let height = primary_height();
    DispatchQueue::main().exec_async(move || {
        UI.with(|slot| {
            let mut slot = slot.borrow_mut();
            let Some(ui) = slot.as_mut() else { return };
            let placement = place_cursor(
                motion_point(point),
                height,
                ui.metrics,
                scale,
                ui.window_origin,
            );
            if ui.window_origin != Some(placement.window_origin) {
                let origin = CGPoint {
                    x: placement.window_origin.x,
                    y: placement.window_origin.y,
                };
                // SAFETY: this runs on the main thread, which owns the window.
                unsafe {
                    let _: () = msg_send![&ui.window, setFrameOrigin: origin];
                }
                ui.window_origin = Some(placement.window_origin);
            }
            let frame = CGRect {
                origin: CGPoint {
                    x: placement.image_origin.x,
                    y: placement.image_origin.y,
                },
                size: CGSize {
                    width: placement.image_size.x,
                    height: placement.image_size.y,
                },
            };
            // SAFETY: this runs on the main thread, which owns the view.
            unsafe {
                let _: () = msg_send![&ui.image, setFrame: frame];
            }
            ui.placement = Some(placement);
        });
    });
}

fn set_alpha(alpha: f64) {
    DispatchQueue::main().exec_async(move || {
        UI.with(|slot| {
            let slot = slot.borrow();
            let Some(ui) = slot.as_ref() else { return };
            // SAFETY: this runs on the main thread, which owns the window.
            unsafe {
                let _: () = msg_send![&ui.window, setAlphaValue: alpha];
            }
        });
    });
}

/// Bring the cursor on screen at `point`, fading in smoothly, unless it is
/// already up.
fn appear(point: CGPoint) {
    let (sender, receiver) = std::sync::mpsc::channel();
    DispatchQueue::main().exec_async(move || {
        let fresh = UI.with(|slot| {
            let mut slot = slot.borrow_mut();
            let Some(ui) = slot.as_mut() else {
                return false;
            };
            set_interactive(ui, false);
            EXIT_GENERATION.fetch_add(1, Ordering::SeqCst);
            reset_exit_look(ui);
            if ui.shown {
                // SAFETY: this runs on the main thread, which owns the window.
                unsafe {
                    let _: () = msg_send![&ui.window, setAlphaValue: 1.0f64];
                }
                return false;
            }
            // SAFETY: as above.
            unsafe {
                let _: () = msg_send![&ui.window, setAlphaValue: 0.0f64];
                let _: () = msg_send![&ui.window, orderFrontRegardless];
            }
            ui.shown = true;
            SHOWN.store(true, Ordering::SeqCst);
            true
        });
        let _ = sender.send(fresh);
    });
    place(point);
    if receiver.recv().unwrap_or(false) {
        let started = Instant::now();
        let frame = Duration::from_secs_f64(1.0 / FRAMES_PER_SECOND);
        let mut next = started + frame;
        loop {
            let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
            if elapsed_ms >= FADE_IN_MS {
                break;
            }
            set_alpha(ease_in_out(elapsed_ms / FADE_IN_MS));
            let now = Instant::now();
            if let Some(wait) = next.checked_duration_since(now) {
                std::thread::sleep(wait);
                next += frame;
            } else {
                next = now + frame;
            }
        }
        set_alpha(1.0);
    }
}

fn float() {
    let frame = Duration::from_secs_f64(1.0 / IDLE_FRAMES_PER_SECOND);
    let mut still_since: Option<Instant> = None;
    let mut next = Instant::now() + frame;
    loop {
        let rested = *lock(&RESTED);
        let base = *lock(&POSITION);
        let (Some(rested), Some(base)) = (rested, base) else {
            std::thread::sleep(RESTING_POLL);
            next = Instant::now() + frame;
            continue;
        };
        if MOVING.load(Ordering::SeqCst) {
            std::thread::sleep(frame);
            next = Instant::now() + frame;
            continue;
        }
        let since = rested.elapsed().as_secs_f64();
        if cursor_dismiss::idle_expired(since) {
            DispatchQueue::main().exec_async(move || {
                UI.with(|slot| {
                    let mut slot = slot.borrow_mut();
                    let Some(ui) = slot.as_mut() else { return };
                    if ui.shown && *lock(&RESTED) == Some(rested) {
                        leave(ui, Exit::Idle);
                    }
                });
            });
            std::thread::sleep(RESTING_POLL);
            next = Instant::now() + frame;
            continue;
        }
        if since > FLOAT_TOTAL_SECS {
            if still_since != Some(rested) {
                place(base);
                still_since = Some(rested);
            }
            std::thread::sleep(RESTING_POLL);
            next = Instant::now() + frame;
            continue;
        }
        if since > FLOAT_HOLD_SECS {
            let offset = float_offset(since);
            place(CGPoint {
                x: base.x + offset.x,
                y: base.y + offset.y,
            });
        }
        let now = Instant::now();
        if let Some(wait) = next.checked_duration_since(now) {
            std::thread::sleep(wait);
            next += frame;
        } else {
            next = now + frame;
        }
    }
}

/// Pop the cursor away when a left press lands on it, and keep that press
/// from reaching anything else.
unsafe fn watch_clicks() -> Option<Retained<AnyObject>> {
    let handler = RcBlock::new(|event: *mut AnyObject| -> *mut AnyObject {
        let pressed = UI.with(|slot| {
            let mut slot = slot.borrow_mut();
            let Some(ui) = slot.as_mut() else {
                return false;
            };
            if !ui.interactive || !ui.shown {
                return false;
            }
            // SAFETY: AppKit hands the monitor a live NSEvent on the main thread.
            let on_cursor = unsafe {
                let window: *mut AnyObject = msg_send![event, window];
                let at: CGPoint = msg_send![event, locationInWindow];
                let frame: CGRect = msg_send![&ui.image, frame];
                std::ptr::eq(window, Retained::as_ptr(&ui.window)) && contains(frame, at)
            };
            if on_cursor {
                leave(ui, Exit::Pop);
            }
            on_cursor
        });
        if pressed { std::ptr::null_mut() } else { event }
    });
    // SAFETY: the selector and block signature match NSEvent's declaration.
    unsafe {
        msg_send![
            class("NSEvent"),
            addLocalMonitorForEventsMatchingMask: LEFT_MOUSE_DOWN_MASK,
            handler: &*handler
        ]
    }
}

fn contains(rect: CGRect, point: CGPoint) -> bool {
    point.x >= rect.origin.x
        && point.x <= rect.origin.x + rect.size.width
        && point.y >= rect.origin.y
        && point.y <= rect.origin.y + rect.size.height
}

fn set_interactive(ui: &mut Ui, interactive: bool) {
    if ui.interactive == interactive {
        return;
    }
    // SAFETY: this runs on the main thread, which owns the window.
    unsafe {
        let _: () = msg_send![&ui.window, setIgnoresMouseEvents: !interactive];
    }
    ui.interactive = interactive;
}

/// Put the sharp cursor back and hide its blurred copy.
fn reset_exit_look(ui: &Ui) {
    // SAFETY: this runs on the main thread, which owns the views.
    unsafe {
        let _: () = msg_send![&ui.image, setAlphaValue: 1.0f64];
        let _: () = msg_send![&ui.blur, setAlphaValue: 0.0f64];
    }
}

/// Draw one frame of the cursor leaving, scaled about its centre.
fn show_exit_look(ui: &Ui, look: cursor_dismiss::ExitLook) {
    let Some(placement) = ui.placement else {
        return;
    };
    let (origin, size) = cursor_dismiss::scaled_about_centre(
        placement.image_origin,
        placement.image_size,
        look.scale,
    );
    let frame = CGRect {
        origin: CGPoint {
            x: origin.x,
            y: origin.y,
        },
        size: CGSize {
            width: size.x,
            height: size.y,
        },
    };
    // SAFETY: this runs on the main thread, which owns the views.
    unsafe {
        let _: () = msg_send![&ui.image, setFrame: frame];
        let _: () = msg_send![&ui.blur, setFrame: frame];
        let _: () = msg_send![&ui.image, setAlphaValue: look.sharp_alpha];
        let _: () = msg_send![&ui.blur, setAlphaValue: look.blur_alpha];
    }
}

/// Send the cursor away until the agent acts again. A press also forgets
/// where it rested, so a restart does not bring it back; an idle exit keeps
/// it, so the next glide starts where the cursor was.
fn leave(ui: &mut Ui, exit: Exit) {
    set_interactive(ui, false);
    ui.shown = false;
    SHOWN.store(false, Ordering::SeqCst);
    *lock(&RESTED) = None;
    if exit == Exit::Pop {
        *lock(&POSITION) = None;
        *lock(&DRAWN) = None;
        if let Some(path) = position_file() {
            let _ = std::fs::remove_file(path);
        }
    }
    let generation = EXIT_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    std::thread::spawn(move || animate_exit(exit, generation));
}

fn animate_exit(exit: Exit, generation: u64) {
    let current = move || EXIT_GENERATION.load(Ordering::SeqCst) == generation;
    let started = Instant::now();
    let frame = Duration::from_secs_f64(1.0 / FRAMES_PER_SECOND);
    let mut next = started + frame;
    loop {
        if !current() {
            return;
        }
        let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
        if elapsed_ms >= exit.millis() {
            break;
        }
        let look = cursor_dismiss::exit_look(exit, elapsed_ms);
        DispatchQueue::main().exec_async(move || {
            UI.with(|slot| {
                let slot = slot.borrow();
                if let Some(ui) = slot.as_ref().filter(|_| current()) {
                    show_exit_look(ui, look);
                }
            });
        });
        let now = Instant::now();
        if let Some(wait) = next.checked_duration_since(now) {
            std::thread::sleep(wait);
            next += frame;
        } else {
            next = now + frame;
        }
    }
    DispatchQueue::main().exec_async(move || {
        UI.with(|slot| {
            let slot = slot.borrow();
            let Some(ui) = slot.as_ref().filter(|_| current()) else {
                return;
            };
            // SAFETY: this runs on the main thread, which owns the window.
            unsafe {
                let _: () = msg_send![&ui.window, orderOut: std::ptr::null::<AnyObject>()];
            }
            reset_exit_look(ui);
        });
    });
}

/// Let the window take clicks while the user's pointer is over the resting
/// cursor, so a press can pop it.
fn hover_tick() {
    UI.with(|slot| {
        let mut slot = slot.borrow_mut();
        let Some(ui) = slot.as_mut() else {
            return;
        };
        let hovered = ui.shown && !MOVING.load(Ordering::SeqCst) && {
            // SAFETY: this runs on the main thread; both are plain getters.
            let (pointer, frame): (CGPoint, CGRect) = unsafe {
                (
                    msg_send![class("NSEvent"), mouseLocation],
                    msg_send![&ui.window, frame],
                )
            };
            contains(frame, pointer)
        };
        set_interactive(ui, hovered);
    })
}

fn hover() {
    loop {
        if !SHOWN.load(Ordering::SeqCst) {
            std::thread::sleep(RESTING_POLL);
            continue;
        }
        DispatchQueue::main().exec_async(hover_tick);
        std::thread::sleep(HOVER_POLL);
    }
}

fn position_file() -> Option<PathBuf> {
    crate::config_dir().map(|dir| dir.join("run").join("cursor-position"))
}

fn save_position(point: CGPoint) {
    if let Some(path) = position_file() {
        let _ = std::fs::write(path, format!("{} {}", point.x, point.y));
    }
}

/// Where the cursor last rested, if that point is still on a display.
fn saved_position() -> Option<CGPoint> {
    let text = std::fs::read_to_string(position_file()?).ok()?;
    let (x, y) = text.trim().split_once(' ')?;
    let point = CGPoint {
        x: x.parse().ok()?,
        y: y.parse().ok()?,
    };
    let mut display = 0u32;
    let mut count = 0u32;
    // SAFETY: both outputs outlive the call, which writes at most one display.
    let found = unsafe { ffi::CGGetDisplaysWithPoint(point, 1, &raw mut display, &raw mut count) };
    (found == 0 && count > 0).then_some(point)
}
