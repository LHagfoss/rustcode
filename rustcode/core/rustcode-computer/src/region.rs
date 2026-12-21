use image::{ImageFormat, imageops::FilterType};
use std::io::Cursor;

pub(crate) const CAPTURE_SIDE: u32 = 4096;

#[derive(Clone, Copy)]
pub(crate) struct View {
    left: f64,
    top: f64,
    width: f64,
    height: f64,
}

impl View {
    pub(crate) const FULL: Self = Self {
        left: 0.,
        top: 0.,
        width: 1.,
        height: 1.,
    };

    pub(crate) fn point(self, x: f64, y: f64) -> (f64, f64) {
        (self.left + x * self.width, self.top + y * self.height)
    }
}

pub(crate) fn crop(
    png: &mut Vec<u8>,
    width: &mut u32,
    height: &mut u32,
    region: Option<[u32; 4]>,
) -> Result<View, String> {
    let Some(rect) = region else {
        return Ok(View::FULL);
    };
    crate::validate_region(rect)?;
    let [x, y, w, h] = rect;
    let image =
        image::load_from_memory_with_format(png, ImageFormat::Png).map_err(|e| e.to_string())?;
    let (fw, fh) = (image.width(), image.height());
    let left = fw * x / 100;
    let top = fh * y / 100;
    let cw = (fw * (x + w)).div_ceil(100) - left;
    let ch = (fh * (y + h)).div_ceil(100) - top;
    let mut tile = image.crop_imm(left, top, cw, ch);
    if cw.max(ch) > crate::MAX_SIDE {
        tile = tile.resize(crate::MAX_SIDE, crate::MAX_SIDE, FilterType::Triangle);
    }
    png.clear();
    tile.write_to(&mut Cursor::new(png), ImageFormat::Png)
        .map_err(|e| e.to_string())?;
    *width = tile.width();
    *height = tile.height();
    Ok(View {
        left: f64::from(left) / f64::from(fw),
        top: f64::from(top) / f64::from(fh),
        width: f64::from(cw) / f64::from(fw),
        height: f64::from(ch) / f64::from(fh),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crop_keeps_native_detail_and_maps_back_to_the_original_window() {
        let mut png = Vec::new();
        let mut image = image::RgbImage::new(3200, 100);
        image.put_pixel(2400, 25, image::Rgb([255, 0, 0]));
        image
            .write_to(&mut Cursor::new(&mut png), ImageFormat::Png)
            .unwrap();
        let (mut width, mut height) = image.dimensions();
        let view = crop(&mut png, &mut width, &mut height, Some([50, 0, 50, 50])).unwrap();
        assert_eq!((width, height), (1600, 50));
        assert_eq!(
            image::load_from_memory(&png)
                .unwrap()
                .to_rgb8()
                .get_pixel(800, 25)
                .0,
            [255, 0, 0]
        );
        assert_eq!(view.point(0.5, 0.5), (0.75, 0.25));
        assert_eq!(View::FULL.point(0.5, 0.5), (0.5, 0.5));
    }
}
