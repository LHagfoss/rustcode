//! A drag with a process-local or real pointer: press, move in
//! steps so the app sees a drag rather than a jump, hover, and let go. A drag
//! can be left hovering, so an agent can look at a drop target while it is
//! lit; it is then dropped or cancelled by a second request, or cancelled by
//! itself after [`HELD_LIMIT`].

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

/// How long a drag may hover before it is cancelled, so a button is never
/// left pressed. Shorter than the engine's idle limit for this worker.
pub const HELD_LIMIT: Duration = Duration::from_secs(60);
const PRESS_GAP: Duration = Duration::from_millis(120);
const SETTLE: Duration = Duration::from_millis(80);
const DEFAULT_STEPS: u32 = 24;
const DEFAULT_MS: u64 = 400;
const MAX_MS: u64 = 5_000;
const MAX_HOLD_MS: u64 = 10_000;
pub const BUSY: &str = "A drag is still held. Finish it with computer_drag_end first.";

pub type Point = (f64, f64);

/// One end of a drag: an element's ref, or pixels of a window's screenshot.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Place {
    #[serde(default, rename = "ref")]
    pub element: Option<String>,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub window_id: Option<u32>,
    #[serde(default)]
    pub pid: Option<i32>,
    #[serde(default)]
    pub value: Option<f64>,
}

/// What the engine asks for.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DragRequest {
    pub pid: i32,
    #[serde(default)]
    pub window_id: Option<u32>,
    pub from: Place,
    pub to: Place,
    #[serde(default)]
    pub steps: Option<u32>,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub hold_ms: Option<u64>,
    #[serde(default = "released")]
    pub release: bool,
    #[serde(default)]
    pub modifiers: Vec<String>,
}

fn released() -> bool {
    true
}

/// Platform capabilities for background drag delivery.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BackgroundPlatform {
    MacOs,
    Windows,
    Other,
}

impl BackgroundPlatform {
    pub fn current() -> Self {
        if cfg!(target_os = "macos") {
            Self::MacOs
        } else if cfg!(windows) {
            Self::Windows
        } else {
            Self::Other
        }
    }

    pub fn supports_background_drag(self) -> bool {
        matches!(self, Self::MacOs | Self::Windows)
    }

    pub fn supports_slider_value(self) -> bool {
        matches!(self, Self::MacOs)
    }
}

impl DragRequest {
    /// The app the drag ends in.
    pub fn target_pid(&self) -> i32 {
        self.to.pid.unwrap_or(self.pid)
    }

    pub fn from_window(&self) -> Option<u32> {
        self.from.window_id.or(self.window_id)
    }

    pub fn to_window(&self) -> Option<u32> {
        self.to
            .window_id
            .or(self.window_id.filter(|_| self.target_pid() == self.pid))
    }

    pub fn background(
        &self,
        platform: BackgroundPlatform,
        foreground: Option<bool>,
    ) -> Result<bool, String> {
        let same_window = self.pid == self.target_pid()
            && self.release
            && self.modifiers.is_empty()
            && !matches!((self.from_window(), self.to_window()), (Some(a), Some(b)) if a != b);
        let eligible = platform.supports_background_drag() && same_window;
        if self.from.value.is_some() || self.from.pid.is_some_and(|pid| pid != self.pid) {
            return Err("Use pid and from.ref or from.x and from.y for the source".into());
        }
        if self.to.value.is_some()
            && (!platform.supports_slider_value()
                || !same_window
                || foreground == Some(true)
                || self.from.element.is_none()
                || self.to.element.is_some()
                || self.to.x.is_some()
                || self.to.y.is_some()
                || self.hold_ms.unwrap_or(0) != 0)
        {
            return Err("A slider value needs a Mac slider ref in from and only value in to, without foreground, hold or modifiers".into());
        }
        if foreground == Some(false) && !eligible {
            return Err(
                "Background dragging needs one macOS or Windows window, release: true and no modifiers"
                    .into(),
            );
        }
        Ok(eligible && foreground != Some(true))
    }

    /// The modifiers as a key combo ending in escape, the key that cancels a
    /// drag, for the platform's own combo parser.
    pub fn cancel_combo(&self) -> String {
        let mut keys = self.modifiers.clone();
        keys.push("escape".into());
        keys.join("+")
    }

    pub fn plan(&self, from: Point, to: Point, window_id: Option<u32>) -> Plan {
        self.plan_for(from, to, window_id, false)
    }

    pub fn plan_for(
        &self,
        from: Point,
        to: Point,
        window_id: Option<u32>,
        background: bool,
    ) -> Plan {
        let (millis, steps) = if background {
            (160, 12)
        } else {
            (DEFAULT_MS, DEFAULT_STEPS)
        };
        Plan {
            from,
            to,
            steps: self.steps.unwrap_or(steps).clamp(2, 200),
            duration: Duration::from_millis(self.duration_ms.unwrap_or(millis).clamp(50, MAX_MS)),
            background,
            hold: Duration::from_millis(self.hold_ms.unwrap_or(0).min(MAX_HOLD_MS)),
            release: self.release,
            pid: self.target_pid(),
            window_id: window_id.or_else(|| self.to_window()),
        }
    }
}

/// A drag in screen coordinates.
pub struct Plan {
    from: Point,
    to: Point,
    steps: u32,
    duration: Duration,
    background: bool,
    hold: Duration,
    release: bool,
    pid: i32,
    window_id: Option<u32>,
}

impl Plan {
    fn press_gap(&self) -> Duration {
        if self.background {
            Duration::from_millis(10)
        } else {
            PRESS_GAP
        }
    }

    fn settle(&self) -> Duration {
        if self.background {
            Duration::from_millis(8)
        } else {
            SETTLE
        }
    }

    fn points(&self) -> Vec<Point> {
        (1..=self.steps)
            .map(|step| {
                let t = f64::from(step) / f64::from(self.steps);
                (
                    self.from.0 + (self.to.0 - self.from.0) * t,
                    self.from.1 + (self.to.1 - self.from.1) * t,
                )
            })
            .collect()
    }

    fn answer(&self, state: &str) -> Value {
        let mut answer = json!({
            "drag": state,
            "how": if self.background { "event" } else { "foreground" },
            "pid": self.pid,
            "window_id": self.window_id,
        });
        if state == "held" {
            answer["note"] = json!(format!(
                "Hovering over the target. Call computer_drag_end to drop or cancel; after {} s it is cancelled.",
                HELD_LIMIT.as_secs()
            ));
        }
        answer
    }
}

/// Tracks whether a pointer button is currently held so `Drop` only skips
/// cleanup after an explicit release actually succeeded.
#[derive(Debug, Default)]
pub struct HeldButton {
    down: bool,
}

impl HeldButton {
    pub fn is_down(&self) -> bool {
        self.down
    }

    pub fn set<E>(&mut self, down: bool, act: impl FnOnce() -> Result<(), E>) -> Result<(), E> {
        act()?;
        self.down = down;
        Ok(())
    }

    pub fn release_on_drop(&mut self, act: impl FnOnce()) {
        if self.down {
            act();
            self.down = false;
        }
    }
}

/// The pointer and the keys held with it. A real pointer is restored on drop.
pub trait Mouse: Send {
    fn move_to(&mut self, at: Point, pressed: bool) -> Result<(), String>;
    fn button(&mut self, at: Point, down: bool) -> Result<(), String>;
    fn modifiers(&mut self, down: bool) -> Result<(), String>;
    fn escape(&mut self) -> Result<(), String>;
}

struct Held {
    id: u64,
    mouse: Box<dyn Mouse>,
    plan: Plan,
}

static HELD: Mutex<Option<Held>> = Mutex::new(None);
static NEXT: AtomicU64 = AtomicU64::new(1);

fn held() -> MutexGuard<'static, Option<Held>> {
    HELD.lock().unwrap_or_else(|e| e.into_inner())
}

/// Whether a drag hovers now, so no other input may be sent.
pub fn is_held() -> bool {
    held().is_some()
}

/// Run a drag, leaving it hovering when the plan does not release it.
pub fn run(mut mouse: Box<dyn Mouse>, plan: Plan) -> Result<Value, String> {
    let mut slot = held();
    if slot.is_some() {
        return Err(BUSY.into());
    }
    if let Err(error) = carry(mouse.as_mut(), &plan) {
        let _ = let_go(mouse.as_mut(), &plan, false);
        return Err(error);
    }
    if plan.release {
        let_go(mouse.as_mut(), &plan, true)?;
        return Ok(plan.answer("dropped"));
    }
    let answer = plan.answer("held");
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    *slot = Some(Held { id, mouse, plan });
    drop(slot);
    std::thread::spawn(move || {
        std::thread::sleep(HELD_LIMIT);
        let mut slot = held();
        if slot.as_ref().is_some_and(|held| held.id == id)
            && let Some(mut held) = slot.take()
        {
            let _ = let_go(held.mouse.as_mut(), &held.plan, false);
        }
    });
    Ok(answer)
}

/// Drop or cancel the drag that hovers.
pub fn end(drop_it: bool) -> Result<Value, String> {
    let mut slot = held();
    let mut held = slot.take().ok_or_else(|| {
        format!(
            "No drag is held; one left hovering is cancelled after {} s",
            HELD_LIMIT.as_secs()
        )
    })?;
    let_go(held.mouse.as_mut(), &held.plan, drop_it)?;
    Ok(held
        .plan
        .answer(if drop_it { "dropped" } else { "cancelled" }))
}

/// Why a drag does not start: another app's window is over one of its ends,
/// and would get the press or the drop instead of the app the user allowed.
pub fn covered(end: &str, app: &str) -> String {
    format!(
        "A window of {app} covers the `{end}` point, so nothing was dragged. Both ends must be visible at once: move the windows side by side, take fresh screenshots and retry."
    )
}

fn carry(mouse: &mut dyn Mouse, plan: &Plan) -> Result<(), String> {
    mouse.move_to(plan.from, false)?;
    std::thread::sleep(plan.press_gap());
    mouse.button(plan.from, true)?;
    std::thread::sleep(plan.press_gap());
    let points = plan.points();
    let gap = plan.duration / plan.steps;
    for (index, point) in points.into_iter().enumerate() {
        mouse.move_to(point, true)?;
        if index == 0 {
            mouse.modifiers(true)?;
        }
        std::thread::sleep(gap);
    }
    std::thread::sleep(plan.settle());
    mouse.move_to(plan.to, true)?;
    std::thread::sleep(plan.settle() + plan.hold);
    Ok(())
}

/// Release the button: at the target to drop, or back at the start after
/// Escape to cancel, for the drags that do not listen to Escape. Modifiers
/// outlast a drop, which reads them, but never join the Escape.
fn let_go(mouse: &mut dyn Mouse, plan: &Plan, drop_it: bool) -> Result<(), String> {
    if drop_it {
        let released = mouse.button(plan.to, false);
        std::thread::sleep(plan.settle());
        return released.and(mouse.modifiers(false));
    }
    let lifted = mouse.modifiers(false);
    let escaped = mouse.escape();
    std::thread::sleep(plan.settle());
    let moved = mouse.move_to(plan.from, true);
    let released = mouse.button(plan.from, false);
    lifted.and(escaped).and(moved).and(released)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[derive(Clone, Default)]
    struct Log(Arc<Mutex<Vec<String>>>);

    impl Log {
        fn add(&self, entry: String) -> Result<(), String> {
            self.0.lock().unwrap().push(entry);
            Ok(())
        }

        fn entries(&self) -> Vec<String> {
            self.0.lock().unwrap().clone()
        }
    }

    impl Mouse for Log {
        fn move_to(&mut self, at: Point, pressed: bool) -> Result<(), String> {
            self.add(format!(
                "{} {},{}",
                if pressed { "drag" } else { "move" },
                at.0,
                at.1
            ))
        }
        fn button(&mut self, at: Point, down: bool) -> Result<(), String> {
            self.add(format!(
                "{} {},{}",
                if down { "down" } else { "up" },
                at.0,
                at.1
            ))
        }
        fn modifiers(&mut self, down: bool) -> Result<(), String> {
            self.add(format!("modifiers {down}"))
        }
        fn escape(&mut self) -> Result<(), String> {
            self.add("escape".into())
        }
    }

    fn request(fields: Value) -> DragRequest {
        let mut body = json!({
            "pid": 1, "window_id": 10, "from": {"x": 0, "y": 0}, "to": {"x": 10, "y": 20},
            "steps": 2, "duration_ms": 50,
        });
        for (key, value) in fields.as_object().unwrap() {
            body[key] = value.clone();
        }
        serde_json::from_value(body).unwrap()
    }

    fn start(log: &Log, request: &DragRequest) -> Result<Value, String> {
        run(
            Box::new(log.clone()),
            request.plan((0.0, 0.0), (10.0, 20.0), None),
        )
    }

    #[test]
    fn a_drag_moves_in_steps_then_drops_or_hovers_until_ended() {
        let log = Log::default();
        let dropped = start(&log, &request(json!({}))).unwrap();
        assert_eq!(dropped["drag"], "dropped");
        assert_eq!(dropped["window_id"], 10);
        assert_eq!(
            log.entries(),
            [
                "move 0,0",
                "down 0,0",
                "drag 5,10",
                "modifiers true",
                "drag 10,20",
                "drag 10,20",
                "up 10,20",
                "modifiers false"
            ]
        );

        let log = Log::default();
        let held = start(&log, &request(json!({"release": false}))).unwrap();
        assert_eq!(held["drag"], "held");
        assert!(is_held());
        assert!(!log.entries().iter().any(|entry| entry.starts_with("up")));
        let second = Log::default();
        assert_eq!(start(&second, &request(json!({}))).unwrap_err(), BUSY);
        assert!(second.entries().is_empty());
        assert_eq!(end(false).unwrap()["drag"], "cancelled");
        assert_eq!(
            log.entries()[6..],
            ["modifiers false", "escape", "drag 0,0", "up 0,0"]
        );
        assert!(end(true).unwrap_err().contains("No drag is held"));
    }

    #[test]
    fn background_gestures_are_short_and_honor_explicit_timing() {
        let plan = |fields| request(fields).plan_for((0., 0.), (120., 0.), Some(10), true);
        let fast = plan(json!({"duration_ms":null, "steps":null}));
        assert_eq!(fast.answer("dropped")["how"], "event");
        assert_eq!(fast.points().len(), 12);
        assert_eq!(fast.points().last(), Some(&(120., 0.)));
        assert_eq!(
            fast.duration + fast.press_gap() * 2 + fast.settle() * 3,
            Duration::from_millis(204)
        );
        let slow = plan(json!({"duration_ms":700, "steps":48, "hold_ms":100}));
        assert_eq!(slow.duration, Duration::from_millis(700));
        assert_eq!(slow.hold, Duration::from_millis(100));
        assert_eq!(slow.points().len(), 48);
    }

    #[test]
    fn a_cross_app_drag_does_not_borrow_the_source_window() {
        let across = request(json!({"to": {"pid": 2, "x": 1, "y": 1}}));
        assert_eq!(across.target_pid(), 2);
        assert_eq!(across.from_window(), Some(10));
        assert_eq!(across.to_window(), None);
        assert_eq!(request(json!({})).to_window(), Some(10));
        assert_eq!(
            request(json!({"modifiers": ["option"]})).cancel_combo(),
            "option+escape"
        );
    }

    #[test]
    fn windows_supports_same_window_background_drags_and_honors_foreground_policy() {
        let same = request(json!({}));
        assert_eq!(same.background(BackgroundPlatform::Windows, None), Ok(true));
        assert_eq!(
            same.background(BackgroundPlatform::Windows, Some(false)),
            Ok(true)
        );
        assert_eq!(
            same.background(BackgroundPlatform::Windows, Some(true)),
            Ok(false)
        );
        assert_eq!(same.background(BackgroundPlatform::Other, None), Ok(false));
        assert!(
            same.background(BackgroundPlatform::Other, Some(false))
                .is_err()
        );
        for fields in [
            json!({"release": false}),
            json!({"modifiers": ["shift"]}),
            json!({"to": {"pid": 2, "x": 10, "y": 20}}),
            json!({"to": {"window_id": 11, "x": 10, "y": 20}}),
        ] {
            let ineligible = request(fields);
            assert_eq!(
                ineligible.background(BackgroundPlatform::Windows, None),
                Ok(false)
            );
            assert!(
                ineligible
                    .background(BackgroundPlatform::Windows, Some(false))
                    .is_err()
            );
        }
        let slider = request(json!({"from": {"ref": "e1"}, "to": {"value": 50.0}}));
        assert_eq!(slider.background(BackgroundPlatform::MacOs, None), Ok(true));
        assert!(
            slider
                .background(BackgroundPlatform::Windows, None)
                .is_err()
        );
    }

    #[test]
    fn a_failed_drag_releases_its_held_button_on_cancel() {
        struct FailMidDrag {
            log: Log,
            moves: usize,
        }

        impl Mouse for FailMidDrag {
            fn move_to(&mut self, at: Point, pressed: bool) -> Result<(), String> {
                self.log.move_to(at, pressed)?;
                if pressed {
                    self.moves += 1;
                    if self.moves == 1 {
                        return Err("window closed".into());
                    }
                }
                Ok(())
            }
            fn button(&mut self, at: Point, down: bool) -> Result<(), String> {
                self.log.button(at, down)
            }
            fn modifiers(&mut self, down: bool) -> Result<(), String> {
                self.log.modifiers(down)
            }
            fn escape(&mut self) -> Result<(), String> {
                self.log.escape()
            }
        }

        let log = Log::default();
        let err = run(
            Box::new(FailMidDrag {
                log: log.clone(),
                moves: 0,
            }),
            request(json!({})).plan_for((0.0, 0.0), (10.0, 20.0), Some(10), true),
        )
        .unwrap_err();
        assert_eq!(err, "window closed");
        assert_eq!(log.entries().last().map(String::as_str), Some("up 0,0"));
    }

    #[test]
    fn failed_button_release_keeps_button_held_so_drop_retries_cleanup() {
        let mut button = HeldButton::default();
        assert!(!button.is_down());
        button.set(true, || Ok::<(), &str>(())).unwrap();
        assert!(button.is_down());
        assert_eq!(
            button.set(false, || Err("release failed")),
            Err("release failed")
        );
        assert!(button.is_down());

        let mut drop_released = 0;
        button.release_on_drop(|| drop_released += 1);
        assert_eq!(drop_released, 1);
        assert!(!button.is_down());
        button.release_on_drop(|| drop_released += 1);
        assert_eq!(drop_released, 1);

        struct FailFirstRelease {
            log: Log,
            button: HeldButton,
            failed_once: bool,
        }

        impl Drop for FailFirstRelease {
            fn drop(&mut self) {
                self.button.release_on_drop(|| {
                    let _ = self.log.add("drop-up".into());
                });
            }
        }

        impl Mouse for FailFirstRelease {
            fn move_to(&mut self, at: Point, pressed: bool) -> Result<(), String> {
                self.log.move_to(at, pressed)
            }
            fn button(&mut self, at: Point, down: bool) -> Result<(), String> {
                self.button.set(down, || {
                    if !down && !self.failed_once {
                        self.failed_once = true;
                        return Err("transient release failure".into());
                    }
                    self.log.button(at, down)
                })
            }
            fn modifiers(&mut self, down: bool) -> Result<(), String> {
                self.log.modifiers(down)
            }
            fn escape(&mut self) -> Result<(), String> {
                self.log.escape()
            }
        }

        let log = Log::default();
        let err = run(
            Box::new(FailFirstRelease {
                log: log.clone(),
                button: HeldButton::default(),
                failed_once: false,
            }),
            request(json!({})).plan_for((0.0, 0.0), (10.0, 20.0), Some(10), true),
        )
        .unwrap_err();
        assert_eq!(err, "transient release failure");
        assert_eq!(log.entries().last().map(String::as_str), Some("drop-up"));
    }
}
