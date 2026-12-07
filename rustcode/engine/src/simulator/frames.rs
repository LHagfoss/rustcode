//! Screens as small JPEG frames: what the panel streams and an agent sees.

use base64::Engine as _;
use image::imageops::FilterType;
use serde::Serialize;

/// A frame's shorter side is at most this many pixels, and its longer side at
/// most [`MAX_LONG_SIDE`]: sharp in the panel and a few dozen KB on the wire.
const MAX_SHORT_SIDE: u32 = 540;
const MAX_LONG_SIDE: u32 = 1200;
const JPEG_QUALITY: u8 = 75;

/// One captured screen.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Frame {
    /// Base64 JPEG.
    pub data: String,
    pub mime_type: &'static str,
    /// The frame's size.
    pub width: u32,
    pub height: u32,
    /// The device screen's size in its own pixels.
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub timestamp_ms: u64,
}

/// The size a `width` by `height` screen is sent at.
pub(super) fn fitted(width: u32, height: u32) -> (u32, u32) {
    let (short, long) = (width.min(height).max(1), width.max(height).max(1));
    let scale = (MAX_SHORT_SIDE as f64 / short as f64)
        .min(MAX_LONG_SIDE as f64 / long as f64)
        .min(1.0);
    let fit = |side: u32| ((side as f64 * scale).round() as u32).max(1);
    (fit(width), fit(height))
}

/// Encode a device's PNG screenshot as a frame.
pub(super) fn encode(png: &[u8]) -> Result<Frame, String> {
    let decoded = image::load_from_memory_with_format(png, image::ImageFormat::Png)
        .map_err(|error| format!("The device sent an unreadable screenshot: {error}"))?;
    let (pixel_width, pixel_height) = (decoded.width(), decoded.height());
    let (width, height) = fitted(pixel_width, pixel_height);
    let rgb = if (width, height) == (pixel_width, pixel_height) {
        decoded.to_rgb8()
    } else {
        image::imageops::resize(&decoded.to_rgb8(), width, height, FilterType::Triangle)
    };
    let mut jpeg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, JPEG_QUALITY)
        .encode_image(&rgb)
        .map_err(|error| format!("Could not encode the screen: {error}"))?;
    let timestamp_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or_default();
    Ok(Frame {
        data: base64::engine::general_purpose::STANDARD.encode(&jpeg),
        mime_type: "image/jpeg",
        width,
        height,
        pixel_width,
        pixel_height,
        timestamp_ms,
    })
}
