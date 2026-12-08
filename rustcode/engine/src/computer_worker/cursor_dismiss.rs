//! How the agent's cursor goes away. Pressing it pops it: it swells, blurs
//! and fades in about a quarter of a second. Left resting for
//! `AUTO_HIDE_SECS` it fades away on its own, more gently. Either way it comes
//! back when the agent acts again. Platform-free: the timing, the look of each
//! frame and the blurred copy of the cursor image.

use crate::computer_worker::cursor_motion::{Point, ease_in_out};

/// How long the cursor may rest untouched before it hides itself.
pub const AUTO_HIDE_SECS: f64 = 30.0;
/// How far the blurred copy is softened, in image pixels.
pub const BLUR_SIGMA: f32 = 4.0;

/// Why the cursor is going away, which sets how it leaves.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Exit {
    /// The user pressed it: a quick pop.
    Pop,
    /// It rested past `AUTO_HIDE_SECS`: a slow, quiet fade.
    Idle,
}

impl Exit {
    pub fn millis(self) -> f64 {
        match self {
            Exit::Pop => 240.0,
            Exit::Idle => 700.0,
        }
    }

    fn grow(self) -> f64 {
        match self {
            Exit::Pop => 0.55,
            Exit::Idle => 0.12,
        }
    }
}

/// One frame of an exit: the sharp image's and the blurred copy's opacity,
/// and how much both are scaled about the image's centre.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ExitLook {
    pub sharp_alpha: f64,
    pub blur_alpha: f64,
    pub scale: f64,
}

/// The look `elapsed_ms` into `exit`: the sharp image hands over to the
/// blurred copy in the first half while both grow, then the copy fades out.
pub fn exit_look(exit: Exit, elapsed_ms: f64) -> ExitLook {
    let t = (elapsed_ms / exit.millis()).clamp(0.0, 1.0);
    let out = 1.0 - (1.0 - t).powi(3);
    let handover = ease_in_out(t * 2.0);
    let fade = ease_in_out((t - 0.35) / 0.65);
    ExitLook {
        sharp_alpha: 1.0 - handover,
        blur_alpha: (handover * (1.0 - fade)).clamp(0.0, 1.0),
        scale: 1.0 + exit.grow() * out,
    }
}

/// Whether a cursor that came to rest `rested_secs` ago should hide itself.
pub fn idle_expired(rested_secs: f64) -> bool {
    rested_secs >= AUTO_HIDE_SECS
}

/// `size` scaled by `scale` about the centre of the rect at `origin`.
pub fn scaled_about_centre(origin: Point, size: Point, scale: f64) -> (Point, Point) {
    let scaled = Point {
        x: size.x * scale,
        y: size.y * scale,
    };
    (
        Point {
            x: origin.x + (size.x - scaled.x) / 2.0,
            y: origin.y + (size.y - scaled.y) / 2.0,
        },
        scaled,
    )
}

/// A blurred copy of the cursor PNG, the same size, blurred with premultiplied
/// alpha so its edges do not darken.
pub fn blurred(png: &[u8], sigma: f32) -> Option<Vec<u8>> {
    let mut image = image::load_from_memory(png).ok()?.to_rgba8();
    for pixel in image.pixels_mut() {
        let alpha = f32::from(pixel[3]) / 255.0;
        for channel in 0..3 {
            pixel[channel] = (f32::from(pixel[channel]) * alpha).round() as u8;
        }
    }
    let mut soft = image::imageops::blur(&image, sigma);
    for pixel in soft.pixels_mut() {
        let alpha = f32::from(pixel[3]) / 255.0;
        if alpha > 0.0 {
            for channel in 0..3 {
                pixel[channel] = (f32::from(pixel[channel]) / alpha).round().min(255.0) as u8;
            }
        }
    }
    let mut out = Vec::new();
    soft.write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
        .ok()?;
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pop_hands_the_sharp_cursor_to_a_growing_blur_that_fades_out() {
        let start = exit_look(Exit::Pop, 0.0);
        assert_eq!(
            (start.sharp_alpha, start.blur_alpha, start.scale),
            (1.0, 0.0, 1.0)
        );
        let middle = exit_look(Exit::Pop, Exit::Pop.millis() / 2.0);
        assert_eq!(middle.sharp_alpha, 0.0);
        assert!(middle.blur_alpha > 0.4 && middle.scale > 1.3);
        let end = exit_look(Exit::Pop, Exit::Pop.millis());
        assert_eq!((end.sharp_alpha, end.blur_alpha), (0.0, 0.0));
        assert!((end.scale - 1.55).abs() < 1e-9);
        assert_eq!(exit_look(Exit::Pop, 10_000.0), end);
    }

    #[test]
    fn an_idle_exit_is_slower_and_barely_grows() {
        assert!(Exit::Idle.millis() > Exit::Pop.millis());
        let end = exit_look(Exit::Idle, Exit::Idle.millis());
        assert!(end.scale < 1.2);
        assert_eq!((end.sharp_alpha, end.blur_alpha), (0.0, 0.0));
    }

    #[test]
    fn every_frame_stays_in_range() {
        for exit in [Exit::Pop, Exit::Idle] {
            let mut previous_scale = 1.0;
            for step in 0..=100 {
                let look = exit_look(exit, exit.millis() * f64::from(step) / 100.0);
                assert!((0.0..=1.0).contains(&look.sharp_alpha));
                assert!((0.0..=1.0).contains(&look.blur_alpha));
                assert!(look.scale >= previous_scale);
                previous_scale = look.scale;
            }
        }
    }

    #[test]
    fn hides_only_after_resting_long_enough() {
        assert!(!idle_expired(0.0));
        assert!(!idle_expired(AUTO_HIDE_SECS - 0.1));
        assert!(idle_expired(AUTO_HIDE_SECS));
    }

    #[test]
    fn scaling_keeps_the_centre() {
        let origin = Point { x: 10.0, y: 20.0 };
        let size = Point { x: 20.0, y: 30.0 };
        let (scaled_origin, scaled) = scaled_about_centre(origin, size, 1.5);
        assert_eq!((scaled.x, scaled.y), (30.0, 45.0));
        assert_eq!(scaled_origin.x + scaled.x / 2.0, origin.x + size.x / 2.0);
        assert_eq!(scaled_origin.y + scaled.y / 2.0, origin.y + size.y / 2.0);
    }

    #[test]
    fn the_blurred_copy_keeps_its_size_and_spreads_into_clear_pixels() {
        let mut sharp = image::RgbaImage::new(16, 16);
        for y in 6..10 {
            for x in 6..10 {
                sharp.put_pixel(x, y, image::Rgba([255, 255, 255, 255]));
            }
        }
        let mut png = Vec::new();
        sharp
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let soft = image::load_from_memory(&blurred(&png, 2.0).unwrap())
            .unwrap()
            .to_rgba8();
        assert_eq!(soft.dimensions(), (16, 16));
        let spread = soft.get_pixel(4, 8);
        assert!(spread[3] > 0);
        assert!(
            spread[0] > 240,
            "edges stay white, not darkened: {spread:?}"
        );
    }
}
