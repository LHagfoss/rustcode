//! How the agent's cursor moves, clicks, and floats while idle: a gentle arc
//! eased with C2-continuous quintic curves, taking longer for longer moves
//! (Fitts' law), an eased click press, and a slow subpixel-smooth idle drift.
//! Platform-free; the macOS overlay renders it into a padded layer-backed
//! window so idle motion never snaps to integer window coordinates.

/// A point or 2D vector in screen points.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

/// The frames per second active cursor animations (glide, fade-in, press) run at.
pub const FRAMES_PER_SECOND: f64 = 120.0;
/// The frames per second the idle float runs at.
pub const IDLE_FRAMES_PER_SECOND: f64 = 60.0;
/// Transparent margin around the cursor image inside its overlay window, in
/// points, so idle motion and subpixel glide steps happen inside a stationary
/// window without integer origin snapping.
pub const FLOAT_PADDING: f64 = 12.0;

pub const FLOAT_HOLD_SECS: f64 = 0.35;
pub const FLOAT_EASE_IN_SECS: f64 = 1.0;
pub const FLOAT_FOR_SECS: f64 = 12.0;
pub const FLOAT_EASE_OUT_SECS: f64 = 1.8;
pub const FLOAT_TOTAL_SECS: f64 = FLOAT_FOR_SECS + FLOAT_EASE_OUT_SECS;

pub const PRESS_DOWN_MS: f64 = 55.0;
pub const PRESS_UP_MS: f64 = 95.0;
pub const PRESS_TOTAL_MS: f64 = PRESS_DOWN_MS + PRESS_UP_MS;
pub const PRESSED_SCALE: f64 = 0.84;

const SHORTEST_MS: f64 = 140.0;
const LONGEST_MS: f64 = 420.0;
const BASE_MS: f64 = 100.0;
const MS_PER_BIT: f64 = 80.0;
const TARGET_WIDTH: f64 = 24.0;
const BEND: f64 = 0.16;
const MAX_BEND: f64 = 110.0;
const STILL: f64 = 1.0;

const FLOAT_X_PERIOD_SECS: f64 = 5.4;
const FLOAT_Y_PERIOD_SECS: f64 = 3.6;
const FLOAT_SWAY: f64 = 2.8;
const FLOAT_BOB: f64 = 2.6;
const FLOAT_LIFT: f64 = 2.0;

/// One planned move from `from` to `to`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Glide {
    from: Point,
    control: Point,
    to: Point,
    /// How long the move plays, in milliseconds; zero when there is nothing to move.
    pub millis: f64,
}

impl Glide {
    /// Plan a move. `bend_left` picks which side of the straight line the arc
    /// bows to, so consecutive moves do not all curve the same way.
    pub fn plan(from: Point, to: Point, bend_left: bool) -> Glide {
        let (dx, dy) = (to.x - from.x, to.y - from.y);
        let distance = dx.hypot(dy);
        if distance < STILL {
            return Glide {
                from,
                control: to,
                to,
                millis: 0.0,
            };
        }
        let bits = (1.0 + distance / TARGET_WIDTH).log2();
        let millis = (BASE_MS + MS_PER_BIT * bits).clamp(SHORTEST_MS, LONGEST_MS);
        let bow = (distance * BEND).min(MAX_BEND) * if bend_left { 1.0 } else { -1.0 };
        let (nx, ny) = (-dy / distance, dx / distance);
        let control = Point {
            x: (from.x + to.x) / 2.0 + nx * bow,
            y: (from.y + to.y) / 2.0 + ny * bow,
        };
        Glide {
            from,
            control,
            to,
            millis,
        }
    }

    /// Where the cursor is `elapsed_ms` into the move.
    pub fn at(&self, elapsed_ms: f64) -> Point {
        if self.millis <= 0.0 {
            return self.to;
        }
        let t = ease_in_out(elapsed_ms / self.millis);
        let u = 1.0 - t;
        Point {
            x: u * u * self.from.x + 2.0 * u * t * self.control.x + t * t * self.to.x,
            y: u * u * self.from.y + 2.0 * u * t * self.control.y + t * t * self.to.y,
        }
    }

    /// The points to show, one per frame, ending exactly on the target.
    pub fn frames(&self) -> Vec<Point> {
        let count = (self.millis / 1000.0 * FRAMES_PER_SECOND).ceil() as usize;
        let step = 1000.0 / FRAMES_PER_SECOND;
        let mut frames: Vec<Point> = (1..count).map(|i| self.at(i as f64 * step)).collect();
        frames.push(self.to);
        frames
    }
}

/// Quintic smootherstep of `t` in 0..=1: zero velocity and zero acceleration
/// at both endpoints so starts and landings feel weightless.
pub fn ease_in_out(t: f64) -> f64 {
    let t = t.clamp(0.0, 1.0);
    (t * t * t * (t * (6.0 * t - 15.0) + 10.0)).clamp(0.0, 1.0)
}

/// How strongly the cursor floats `rested` seconds after it came to rest:
/// still for a moment, easing in smoothly, then easing back to exact rest.
pub fn float_amplitude(rested: f64) -> f64 {
    if rested <= FLOAT_HOLD_SECS || rested >= FLOAT_TOTAL_SECS {
        return 0.0;
    }
    let rise = ease_in_out((rested - FLOAT_HOLD_SECS) / FLOAT_EASE_IN_SECS);
    let fall = ease_in_out((rested - FLOAT_FOR_SECS) / FLOAT_EASE_OUT_SECS);
    (rise * (1.0 - fall)).clamp(0.0, 1.0)
}

/// Where the idle float offsets the cursor tip, in screen points (top-left
/// origin), `rested` seconds after it came to rest. Uses two slow harmonic
/// periods so the drift feels organic instead of tracing a rigid circle.
pub fn float_offset(rested: f64) -> Point {
    let since = rested.max(0.0);
    let amplitude = float_amplitude(since);
    if amplitude <= 0.0 {
        return Point { x: 0.0, y: 0.0 };
    }
    let phase = (since - FLOAT_HOLD_SECS).max(0.0);
    let ax = phase / FLOAT_X_PERIOD_SECS * std::f64::consts::TAU;
    let ay = phase / FLOAT_Y_PERIOD_SECS * std::f64::consts::TAU;
    Point {
        x: FLOAT_SWAY * ax.sin() * amplitude,
        y: (-FLOAT_BOB * ay.sin() - FLOAT_LIFT) * amplitude,
    }
}

/// The cursor's scale `elapsed_ms` into a click press: eases smoothly down to
/// [`PRESSED_SCALE`] and back to 1.0.
pub fn press_scale(elapsed_ms: f64) -> f64 {
    if elapsed_ms <= 0.0 || elapsed_ms >= PRESS_TOTAL_MS {
        return 1.0;
    }
    if elapsed_ms < PRESS_DOWN_MS {
        1.0 - (1.0 - PRESSED_SCALE) * ease_in_out(elapsed_ms / PRESS_DOWN_MS)
    } else {
        PRESSED_SCALE
            + (1.0 - PRESSED_SCALE) * ease_in_out((elapsed_ms - PRESS_DOWN_MS) / PRESS_UP_MS)
    }
}

/// The fixed geometry of the drawn cursor sprite and its window padding.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CursorMetrics {
    pub size: Point,
    pub tip: Point,
    pub padding: f64,
}

/// Where to place the padded overlay window (AppKit bottom-left screen points,
/// integer-aligned) and its layer-backed cursor subview (window-local points,
/// subpixel-exact) so the cursor tip lands on `tip_screen`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WindowPlacement {
    pub window_origin: Point,
    pub image_origin: Point,
    pub image_size: Point,
}

/// Compute the integer window origin and subpixel image frame for `tip_screen`
/// (CoreGraphics top-left screen points). Keeps `current_window_origin` fixed
/// whenever the cursor stays within the window's padding margin.
pub fn place_cursor(
    tip_screen: Point,
    display_height: f64,
    metrics: CursorMetrics,
    scale: f64,
    current_window_origin: Option<Point>,
) -> WindowPlacement {
    let view_screen_x = tip_screen.x - metrics.tip.x;
    let view_screen_y = display_height - tip_screen.y - metrics.size.y + metrics.tip.y;
    let max_local = (2.0 * metrics.padding - 1.0).max(1.0);
    let window_origin = current_window_origin
        .filter(|win| {
            let lx = view_screen_x - win.x;
            let ly = view_screen_y - win.y;
            (1.0..=max_local).contains(&lx) && (1.0..=max_local).contains(&ly)
        })
        .unwrap_or(Point {
            x: (view_screen_x - metrics.padding).floor(),
            y: (view_screen_y - metrics.padding).floor(),
        });
    let local_x = view_screen_x - window_origin.x;
    let local_y = view_screen_y - window_origin.y;
    let scale = scale.clamp(0.1, 1.0);
    let tip_from_bottom = metrics.size.y - metrics.tip.y;
    WindowPlacement {
        window_origin,
        image_origin: Point {
            x: local_x + metrics.tip.x * (1.0 - scale),
            y: local_y + tip_from_bottom * (1.0 - scale),
        },
        image_size: Point {
            x: metrics.size.x * scale,
            y: metrics.size.y * scale,
        },
    }
}

/// Compute the top-left physical pixel origin of an overlay window whose cursor
/// tip sits at `tip_offset` inside the rendered sprite, pinning the tip to
/// `tip_screen` on both primary and negative-origin secondary monitors.
pub fn place_top_left(tip_screen: Point, tip_offset: (f64, f64)) -> (i32, i32) {
    (
        (tip_screen.x - tip_offset.0).round() as i32,
        (tip_screen.y - tip_offset.1).round() as i32,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORIGIN: Point = Point { x: 0.0, y: 0.0 };

    #[test]
    fn longer_moves_take_longer_within_bounds() {
        let near = Glide::plan(ORIGIN, Point { x: 40.0, y: 0.0 }, true);
        let far = Glide::plan(
            ORIGIN,
            Point {
                x: 1200.0,
                y: 600.0,
            },
            true,
        );
        assert!(near.millis >= SHORTEST_MS);
        assert!(far.millis > near.millis);
        assert!(far.millis <= LONGEST_MS);
    }

    #[test]
    fn a_glide_starts_on_its_origin_and_ends_on_its_target() {
        let to = Point { x: 500.0, y: 300.0 };
        let glide = Glide::plan(ORIGIN, to, false);
        assert_eq!(glide.at(0.0), ORIGIN);
        assert_eq!(glide.at(glide.millis), to);
        assert_eq!(*glide.frames().last().unwrap(), to);
    }

    #[test]
    fn the_path_bows_to_the_chosen_side() {
        let to = Point { x: 400.0, y: 0.0 };
        let middle =
            |left| Glide::plan(ORIGIN, to, left).at(Glide::plan(ORIGIN, to, left).millis / 2.0);
        assert!(middle(true).y > 1.0);
        assert!(middle(false).y < -1.0);
    }

    #[test]
    fn staying_put_is_instant() {
        let glide = Glide::plan(ORIGIN, Point { x: 0.4, y: 0.0 }, true);
        assert_eq!(glide.millis, 0.0);
        assert_eq!(glide.frames().len(), 1);
    }

    #[test]
    fn easing_is_symmetric_and_bounded() {
        assert_eq!(ease_in_out(0.0), 0.0);
        assert_eq!(ease_in_out(1.0), 1.0);
        assert!((ease_in_out(0.5) - 0.5).abs() < 1e-9);
        assert!((ease_in_out(0.25) + ease_in_out(0.75) - 1.0).abs() < 1e-9);
    }

    #[test]
    fn idle_float_eases_smoothly_and_stays_within_padding() {
        assert_eq!(float_amplitude(0.0), 0.0);
        assert_eq!(float_amplitude(FLOAT_HOLD_SECS), 0.0);
        assert_eq!(float_amplitude(FLOAT_HOLD_SECS + FLOAT_EASE_IN_SECS), 1.0);
        assert_eq!(float_amplitude(FLOAT_TOTAL_SECS), 0.0);
        assert_eq!(float_offset(0.0), ORIGIN);
        assert_eq!(float_offset(FLOAT_TOTAL_SECS), ORIGIN);
        let dt = 1.0 / IDLE_FRAMES_PER_SECOND;
        let mut previous = ORIGIN;
        let steps = (FLOAT_TOTAL_SECS * IDLE_FRAMES_PER_SECOND).ceil() as usize;
        for step in 1..=steps {
            let next = float_offset(step as f64 * dt);
            assert!(next.x.abs() < FLOAT_PADDING - 1.0);
            assert!(next.y.abs() < FLOAT_PADDING - 1.0);
            let jump = (next.x - previous.x).hypot(next.y - previous.y);
            assert!(jump < 0.25, "frame {step} jumped {jump} pt");
            previous = next;
        }
    }

    #[test]
    fn press_scale_dips_and_returns_smoothly() {
        assert_eq!(press_scale(0.0), 1.0);
        assert!((press_scale(PRESS_DOWN_MS) - PRESSED_SCALE).abs() < 1e-9);
        assert_eq!(press_scale(PRESS_TOTAL_MS), 1.0);
        assert!(press_scale(PRESS_DOWN_MS / 2.0) < 1.0);
        assert!(press_scale(PRESS_DOWN_MS / 2.0) > PRESSED_SCALE);
    }

    #[test]
    fn subpixel_placement_keeps_window_fixed_during_float_and_pins_tip_when_scaled() {
        let size = Point { x: 26.0, y: 34.0 };
        let tip = Point { x: 6.5, y: 5.25 };
        let metrics = CursorMetrics {
            size,
            tip,
            padding: FLOAT_PADDING,
        };
        let display_height = 1080.0;
        let base = Point {
            x: 412.35,
            y: 289.7,
        };
        let initial = place_cursor(base, display_height, metrics, 1.0, None);
        assert_eq!(initial.window_origin.x.fract(), 0.0);
        assert_eq!(initial.window_origin.y.fract(), 0.0);

        for secs in [0.6, 2.0, 5.0, 12.0] {
            let offset = float_offset(secs);
            let target = Point {
                x: base.x + offset.x,
                y: base.y + offset.y,
            };
            let placed = place_cursor(
                target,
                display_height,
                metrics,
                1.0,
                Some(initial.window_origin),
            );
            assert_eq!(placed.window_origin, initial.window_origin);
            let screen_tip_x = placed.window_origin.x + placed.image_origin.x + tip.x;
            let screen_tip_y = placed.window_origin.y + placed.image_origin.y + (size.y - tip.y);
            assert!((screen_tip_x - target.x).abs() < 1e-9);
            assert!((screen_tip_y - (display_height - target.y)).abs() < 1e-9);
        }

        let pressed = place_cursor(
            base,
            display_height,
            metrics,
            PRESSED_SCALE,
            Some(initial.window_origin),
        );
        assert_eq!(pressed.window_origin, initial.window_origin);
        let tip_from_bottom = size.y - tip.y;
        let pressed_tip_x =
            pressed.window_origin.x + pressed.image_origin.x + tip.x * PRESSED_SCALE;
        let pressed_tip_y =
            pressed.window_origin.y + pressed.image_origin.y + tip_from_bottom * PRESSED_SCALE;
        assert!((pressed_tip_x - base.x).abs() < 1e-9);
        assert!((pressed_tip_y - (display_height - base.y)).abs() < 1e-9);
    }

    #[test]
    fn top_left_placement_pins_tip_on_scaled_and_secondary_monitors() {
        assert_eq!(
            place_top_left(Point { x: 100.0, y: 200.0 }, (12.5, 8.2)),
            (88, 192)
        );
        assert_eq!(
            place_top_left(
                Point {
                    x: -1280.0,
                    y: -40.0
                },
                (18.0, 14.0)
            ),
            (-1298, -54)
        );
    }
}
