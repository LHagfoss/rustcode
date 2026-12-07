//! The close button on the agent's cursor: a filled dark circle with a white
//! rim and a white X. It grows and fades in while the user's own pointer is
//! over the cursor, and pressing it hides the cursor until the agent acts
//! again. Platform-free: the drawing, the reveal easing and where the button
//! sits next to the cursor.

use crate::computer_worker::cursor_motion::{Point, WindowPlacement, ease_in_out};

/// The button's diameter, in points.
pub const BUTTON_POINTS: f64 = 16.0;
/// How long the button takes to fully appear or disappear.
pub const REVEAL_MS: f64 = 160.0;
/// How far the button sits inside the cursor image's top-right corner.
const CORNER_INSET: f64 = 5.0;
const SMALLEST_SCALE: f64 = 0.55;

const FILL: [f64; 3] = [38.0, 38.0, 40.0];
const MARK: [f64; 3] = [255.0, 255.0, 255.0];
const FILL_ALPHA: f64 = 0.94;
const RIM_POINTS: f64 = 1.0;
const MARK_HALF_LENGTH: f64 = 0.28;
const MARK_HALF_WIDTH_POINTS: f64 = 0.8;
const SAMPLES: usize = 4;

/// The drawn button: PNG bytes and its square size in pixels.
pub struct DismissImage {
    pub png: Vec<u8>,
    pub pixels: u32,
}

/// Draw the button `BUTTON_POINTS` across at `scale` pixels per point.
pub fn draw(scale: f64) -> DismissImage {
    let pixels = (BUTTON_POINTS * scale).ceil() as u32;
    let size = f64::from(pixels);
    let radius = size / 2.0;
    let rim = RIM_POINTS * scale;
    let arm = size * MARK_HALF_LENGTH;
    let stroke = MARK_HALF_WIDTH_POINTS * scale;
    let mut buffer = vec![0u8; (pixels * pixels * 4) as usize];
    for py in 0..pixels {
        for px in 0..pixels {
            let mut color = [0.0f64; 3];
            let mut alpha = 0.0;
            for sy in 0..SAMPLES {
                for sx in 0..SAMPLES {
                    let x = f64::from(px) + (sx as f64 + 0.5) / SAMPLES as f64 - radius;
                    let y = f64::from(py) + (sy as f64 + 0.5) / SAMPLES as f64 - radius;
                    let Some((paint, coverage)) = paint_at(x, y, radius, rim, arm, stroke) else {
                        continue;
                    };
                    for (channel, value) in color.iter_mut().zip(paint) {
                        *channel += value * coverage;
                    }
                    alpha += coverage;
                }
            }
            let index = ((py * pixels + px) * 4) as usize;
            if alpha > 0.0 {
                for channel in 0..3 {
                    buffer[index + channel] = (color[channel] / alpha).round() as u8;
                }
                buffer[index + 3] = (alpha / (SAMPLES * SAMPLES) as f64 * 255.0).round() as u8;
            }
        }
    }
    let mut png = Vec::new();
    if let Some(image) = image::RgbaImage::from_raw(pixels, pixels, buffer) {
        let _ = image.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png);
    }
    DismissImage { png, pixels }
}

fn paint_at(
    x: f64,
    y: f64,
    radius: f64,
    rim: f64,
    arm: f64,
    stroke: f64,
) -> Option<([f64; 3], f64)> {
    let from_centre = x.hypot(y);
    if from_centre > radius {
        return None;
    }
    let along = (x.abs() + y.abs()) / std::f64::consts::SQRT_2;
    let across = (x.abs() - y.abs()).abs() / std::f64::consts::SQRT_2;
    if along <= arm && across <= stroke {
        return Some((MARK, 1.0));
    }
    if from_centre > radius - rim {
        return Some((MARK, 0.55));
    }
    Some((FILL, FILL_ALPHA))
}

/// Move `reveal` (0 hidden, 1 shown) toward `shown` over `elapsed_ms`.
pub fn step_reveal(reveal: f64, shown: bool, elapsed_ms: f64) -> f64 {
    let delta = (elapsed_ms / REVEAL_MS).max(0.0);
    if shown {
        (reveal + delta).min(1.0)
    } else {
        (reveal - delta).max(0.0)
    }
}

/// The button's opacity and scale for a `reveal` progress.
pub fn reveal_look(reveal: f64) -> (f64, f64) {
    let eased = ease_in_out(reveal.clamp(0.0, 1.0));
    (eased, SMALLEST_SCALE + (1.0 - SMALLEST_SCALE) * eased)
}

/// The button's frame (window-local AppKit points, bottom-left origin) at
/// `scale`: centred near the top-right corner of the cursor image, kept
/// inside a window `window_size` points across.
pub fn button_frame(placement: &WindowPlacement, window_size: Point, scale: f64) -> (Point, f64) {
    let radius = BUTTON_POINTS / 2.0;
    let centre = Point {
        x: (placement.image_origin.x + placement.image_size.x - CORNER_INSET)
            .clamp(radius, (window_size.x - radius).max(radius)),
        y: (placement.image_origin.y + placement.image_size.y - CORNER_INSET)
            .clamp(radius, (window_size.y - radius).max(radius)),
    };
    let side = BUTTON_POINTS * scale.clamp(0.0, 1.0);
    (
        Point {
            x: centre.x - side / 2.0,
            y: centre.y - side / 2.0,
        },
        side,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn draws_a_round_dark_button_with_a_white_cross_and_clear_corners() {
        let button = draw(2.0);
        let image = image::load_from_memory(&button.png).unwrap().to_rgba8();
        assert_eq!((image.width(), image.height()), (32, 32));
        assert_eq!(image.get_pixel(0, 0)[3], 0);
        let centre = image.get_pixel(16, 16);
        assert!(centre[0] > 240 && centre[3] > 240);
        let between_arms = image.get_pixel(16, 9);
        assert!(between_arms[0] < 60 && between_arms[3] > 200);
    }

    #[test]
    fn reveal_eases_in_and_out_and_stays_in_range() {
        assert_eq!(step_reveal(0.0, true, REVEAL_MS / 2.0), 0.5);
        assert_eq!(step_reveal(0.9, true, REVEAL_MS), 1.0);
        assert_eq!(step_reveal(0.1, false, REVEAL_MS), 0.0);
        assert_eq!(reveal_look(0.0), (0.0, SMALLEST_SCALE));
        assert_eq!(reveal_look(1.0), (1.0, 1.0));
    }

    #[test]
    fn the_button_sits_by_the_cursor_corner_and_inside_the_window() {
        let placement = WindowPlacement {
            window_origin: Point { x: 0.0, y: 0.0 },
            image_origin: Point { x: 23.0, y: 23.0 },
            image_size: Point { x: 20.0, y: 25.0 },
        };
        let window = Point { x: 44.0, y: 49.0 };
        let (origin, side) = button_frame(&placement, window, 1.0);
        assert_eq!(side, BUTTON_POINTS);
        assert!(origin.x + side <= window.x && origin.y + side <= window.y);
        let (small, small_side) = button_frame(&placement, window, 0.5);
        assert_eq!(small_side, BUTTON_POINTS / 2.0);
        assert_eq!(small.x + small_side / 2.0, origin.x + side / 2.0);
    }
}
