//! Window screenshots with `PrintWindow`, which draws a window even when
//! other windows cover it.

use super::listing::{self, rect_json};
use base64::Engine;
use serde_json::{Value, json};
use std::ffi::c_void;
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleBitmap, CreateCompatibleDC,
    DIB_RGB_COLORS, DeleteDC, DeleteObject, GetDIBits, GetWindowDC, HGDIOBJ, ReleaseDC,
    SelectObject,
};
use windows::Win32::Storage::Xps::{PRINT_WINDOW_FLAGS, PrintWindow};

/// The longest side of a screenshot, in pixels, so it fits a model's image input.
const MAX_SIDE: u32 = 1600;
/// `PW_RENDERFULLCONTENT`: draw DirectComposition and GPU content too.
const RENDER_FULL_CONTENT: u32 = 2;

pub struct Shot {
    pub width: u32,
    pub height: u32,
    pub bounds: RECT,
    pub png: Vec<u8>,
}

impl Shot {
    pub fn json(&self, pid: i32, window_id: u32) -> Value {
        json!({
            "pid": pid,
            "window_id": window_id,
            "width": self.width,
            "height": self.height,
            "bounds": rect_json(self.bounds),
            "data": base64::engine::general_purpose::STANDARD.encode(&self.png),
        })
    }
}

/// Capture one window's visible frame, scaled to fit `MAX_SIDE`.
pub fn screenshot(hwnd: HWND) -> Result<Shot, String> {
    let outer = listing::outer(hwnd).ok_or("That window is gone; list windows again")?;
    let bounds = listing::frame(hwnd).unwrap_or(outer);
    let width = outer.right - outer.left;
    let height = outer.bottom - outer.top;
    if width <= 0 || height <= 0 {
        return Err("That window has no size on screen".into());
    }
    let bgra = print(hwnd, width, height)?;
    let mut image = image::RgbaImage::from_fn(width as u32, height as u32, |x, y| {
        let at = ((y * width as u32 + x) * 4) as usize;
        image::Rgba([bgra[at + 2], bgra[at + 1], bgra[at], 255])
    });
    let left = (bounds.left - outer.left).clamp(0, width - 1) as u32;
    let top = (bounds.top - outer.top).clamp(0, height - 1) as u32;
    let crop_width = ((bounds.right - bounds.left).max(1) as u32).min(width as u32 - left);
    let crop_height = ((bounds.bottom - bounds.top).max(1) as u32).min(height as u32 - top);
    let mut image =
        image::imageops::crop(&mut image, left, top, crop_width, crop_height).to_image();
    let longest = crop_width.max(crop_height);
    if longest > MAX_SIDE {
        let scale = f64::from(MAX_SIDE) / f64::from(longest);
        let scaled_width = ((f64::from(crop_width) * scale).round() as u32).max(1);
        let scaled_height = ((f64::from(crop_height) * scale).round() as u32).max(1);
        image = image::imageops::resize(
            &image,
            scaled_width,
            scaled_height,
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

fn print(hwnd: HWND, width: i32, height: i32) -> Result<Vec<u8>, String> {
    // SAFETY: every GDI object made here is released before returning, the
    // bitmap is deselected before GetDIBits reads it, and the buffer holds
    // exactly `width * height` 32-bit pixels.
    unsafe {
        let window_dc = GetWindowDC(Some(hwnd));
        if window_dc.is_invalid() {
            return Err("Could not read that window".into());
        }
        let memory_dc = CreateCompatibleDC(Some(window_dc));
        let bitmap = CreateCompatibleBitmap(window_dc, width, height);
        let previous = SelectObject(memory_dc, HGDIOBJ(bitmap.0));
        let printed =
            PrintWindow(hwnd, memory_dc, PRINT_WINDOW_FLAGS(RENDER_FULL_CONTENT)).as_bool();
        SelectObject(memory_dc, previous);
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut pixels = vec![0u8; width as usize * height as usize * 4];
        let rows = if printed {
            GetDIBits(
                memory_dc,
                bitmap,
                0,
                height as u32,
                Some(pixels.as_mut_ptr() as *mut c_void),
                &mut info,
                DIB_RGB_COLORS,
            )
        } else {
            0
        };
        let _ = DeleteObject(HGDIOBJ(bitmap.0));
        let _ = DeleteDC(memory_dc);
        ReleaseDC(Some(hwnd), window_dc);
        if !printed {
            return Err("Windows could not draw that window".into());
        }
        if rows != height {
            return Err("Could not read that window's pixels".into());
        }
        Ok(pixels)
    }
}
