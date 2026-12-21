/// sRGB triple in `0.0..=1.0`.
pub type Rgb = [f64; 3];

fn srgb_to_linear(channel: f64) -> f64 {
    if channel <= 0.04045 {
        channel / 12.92
    } else {
        ((channel + 0.055) / 1.055).powf(2.4)
    }
}

fn linear_to_srgb(channel: f64) -> f64 {
    if channel <= 0.0031308 {
        12.92 * channel
    } else {
        1.055 * channel.powf(1.0 / 2.4) - 0.055
    }
}

pub fn relative_luminance(rgb: Rgb) -> f64 {
    0.2126 * srgb_to_linear(rgb[0])
        + 0.7152 * srgb_to_linear(rgb[1])
        + 0.0722 * srgb_to_linear(rgb[2])
}

pub fn from_oklch(lightness: f64, chroma: f64, hue: f64) -> [f64; 3] {
    gamut_map([lightness, chroma * hue.cos(), chroma * hue.sin()])
}

pub fn to_oklab(rgb: Rgb) -> [f64; 3] {
    const LMS_FROM_LINEAR: [[f64; 3]; 3] = [
        [0.412_221_470_8, 0.536_332_536_3, 0.051_445_992_9],
        [0.211_903_498_2, 0.680_699_545_1, 0.107_396_956_6],
        [0.088_302_461_9, 0.281_718_837_6, 0.629_978_700_5],
    ];
    const LAB_FROM_LMS: [[f64; 3]; 3] = [
        [0.210_454_255_3, 0.793_617_785, -0.004_072_046_8],
        [1.977_998_495_1, -2.428_592_205, 0.450_593_709_9],
        [0.025_904_037_1, 0.782_771_766_2, -0.808_675_766],
    ];
    let linear = [
        srgb_to_linear(rgb[0]),
        srgb_to_linear(rgb[1]),
        srgb_to_linear(rgb[2]),
    ];
    let mut lms = [0.0; 3];
    for (row, out) in LMS_FROM_LINEAR.iter().zip(lms.iter_mut()) {
        *out = (0..3).map(|c| row[c] * linear[c]).sum::<f64>().cbrt();
    }
    let mut lab = [0.0; 3];
    for (row, out) in LAB_FROM_LMS.iter().zip(lab.iter_mut()) {
        *out = (0..3).map(|c| row[c] * lms[c]).sum::<f64>();
    }
    lab
}

/// Pull an Oklab colour back into sRGB by scaling chroma down uniformly, which
/// preserves hue and lightness.
pub fn gamut_map(lab: [f64; 3]) -> [f64; 3] {
    if oklab_to_rgb(lab)
        .iter()
        .all(|c| (-1e-4..=1.0001).contains(c))
    {
        return lab;
    }
    let mut low = 0.0;
    let mut high = 1.0;
    for _ in 0..20 {
        let mid = (low + high) / 2.0;
        let scaled = [lab[0], lab[1] * mid, lab[2] * mid];
        if oklab_to_rgb(scaled)
            .iter()
            .all(|c| (-1e-4..=1.0001).contains(c))
        {
            low = mid;
        } else {
            high = mid;
        }
    }
    [lab[0], lab[1] * low, lab[2] * low]
}

pub fn oklab_to_rgb(lab: [f64; 3]) -> Rgb {
    const LMS_FROM_LAB: [[f64; 3]; 3] = [
        [1.0, 0.396_337_777_4, 0.215_803_757_3],
        [1.0, -0.105_561_345_8, -0.063_854_172_8],
        [1.0, -0.089_484_177_5, -1.291_485_548],
    ];
    const LINEAR_FROM_LMS: [[f64; 3]; 3] = [
        [4.076_741_662_1, -3.307_711_591_3, 0.230_969_929_2],
        [-1.268_438_004_6, 2.609_757_401_1, -0.341_319_396_5],
        [-0.004_196_086_3, -0.703_418_614_7, 1.707_614_700_9],
    ];
    let mut lms = [0.0; 3];
    for (row, out) in LMS_FROM_LAB.iter().zip(lms.iter_mut()) {
        *out = ((0..3).map(|c| row[c] * lab[c]).sum::<f64>()).powi(3);
    }
    let mut linear = [0.0; 3];
    for (row, out) in LINEAR_FROM_LMS.iter().zip(linear.iter_mut()) {
        *out = (0..3).map(|c| row[c] * lms[c]).sum::<f64>();
    }
    [
        linear_to_srgb(linear[0]),
        linear_to_srgb(linear[1]),
        linear_to_srgb(linear[2]),
    ]
}
