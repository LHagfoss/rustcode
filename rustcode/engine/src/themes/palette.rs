use super::{BLACK, ColorSpec, MIN_TEXT_CONTRAST, Rgb, ThemeFile, WHITE, color, contrast, hex};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Palette {
    bg: ColorSpec,
    accent: ColorSpec,
    contrast: Option<f64>,
}

fn lab(rgb: Rgb) -> [f64; 3] {
    color::to_oklab(rgb.map(|c| f64::from(c) / 255.0))
}

fn tone(seed: Rgb, lightness: f64, chroma_limit: f64) -> Rgb {
    let [_, a, b] = lab(seed);
    let lch = color::from_oklch(
        lightness.clamp(0.0, 1.0),
        a.hypot(b).min(chroma_limit),
        b.atan2(a),
    );
    color::oklab_to_rgb(lch).map(|c| (c * 255.0).round() as u8)
}

fn ink(bg: Rgb) -> Rgb {
    if contrast(WHITE, bg) > contrast(BLACK, bg) {
        WHITE
    } else {
        BLACK
    }
}

fn readable(seed: Rgb, backgrounds: &[Rgb], target: f64) -> Rgb {
    let passes = |rgb| backgrounds.iter().all(|bg| contrast(rgb, *bg) >= target);
    if passes(seed) {
        return seed;
    }
    let mut best = ink(backgrounds[0]);
    let mut pass = if best == WHITE { 1.0 } else { 0.0 };
    let mut fail = lab(seed)[0];
    for _ in 0..12 {
        let mid = (pass + fail) / 2.0;
        let candidate = tone(seed, mid, 0.4);
        if passes(candidate) {
            best = candidate;
            pass = mid;
        } else {
            fail = mid;
        }
    }
    best
}

fn insert(table: &mut toml::Table, colors: &[(&str, Rgb)]) {
    for &(key, rgb) in colors {
        table
            .entry(key)
            .or_insert_with(|| toml::Value::String(hex(rgb)));
    }
}

fn expand(table: &mut toml::Table, palette: Palette) -> Result<(), String> {
    let bg = palette
        .bg
        .rgb()
        .ok_or("palette.bg needs a concrete RGB colour")?;
    let accent = palette
        .accent
        .rgb()
        .ok_or("palette.accent needs a concrete RGB colour")?;
    let target = palette.contrast.unwrap_or(MIN_TEXT_CONTRAST);
    if !(MIN_TEXT_CONTRAST..=7.0).contains(&target) {
        return Err("palette.contrast must be between 4.5 and 7".into());
    }
    let foreground = ink(bg);
    let dark = foreground == WHITE;
    let direction = if dark { 1.0 } else { -1.0 };
    let lightness = lab(bg)[0];
    let scale = 1.0 + (0.18 - lightness).max(0.0) * 10.0;
    let step = |amount: f64| tone(bg, lightness + direction * amount * scale, 0.4);
    let floor = target.min(contrast(foreground, bg));
    let sign = if contrast(foreground, step(0.12)) >= floor {
        1.0
    } else {
        -1.0
    };
    let surface = |amount: f64| {
        let candidate = step(sign * amount);
        if contrast(foreground, candidate) >= floor {
            candidate
        } else {
            bg
        }
    };
    let panel = surface(0.045);
    let hover = surface(0.08);
    let selected = surface(0.12);
    let backgrounds = [bg, panel, hover, selected];
    let on_surface = |seed| readable(seed, &backgrounds, target);
    let neutral = |light, dark_tone| tone(bg, if dark { light } else { dark_tone }, 0.025);
    let text = readable(neutral(0.96, 0.22), &backgrounds, 7.0);
    let muted = on_surface(neutral(0.76, 0.45));
    let faint = on_surface(neutral(0.58, 0.55));
    let primary = on_surface(accent);
    let danger = on_surface([225, 64, 77]);
    let success = on_surface([24, 166, 115]);
    let warning = on_surface([232, 153, 28]);
    let border = step(0.10);
    let strong = step(0.19);
    insert(
        table,
        &[
            ("bg", bg),
            ("panel", panel),
            ("element", selected),
            ("text", text),
            ("muted", muted),
            ("primary", primary),
            ("secondary", muted),
            ("green", success),
            ("selection", text),
            ("tip", warning),
            ("status_border", strong),
            ("turn_separator", border),
            ("notice_bg", panel),
            ("hover_bg", hover),
        ],
    );
    let desktop = table
        .entry("desktop")
        .or_insert_with(|| toml::Value::Table(toml::Table::new()))
        .as_table_mut()
        .ok_or("desktop must be a table")?;
    let fill = desktop
        .get("accent")
        .and_then(|v| v.clone().try_into::<ColorSpec>().ok())
        .and_then(|spec| spec.rgb())
        .unwrap_or(primary);
    desktop
        .entry("mode")
        .or_insert_with(|| toml::Value::String(if dark { "dark" } else { "light" }.into()));
    insert(
        desktop,
        &[
            ("bg", bg),
            ("sidebar", bg),
            ("surface", panel),
            ("surface_2", hover),
            ("surface_3", selected),
            ("border", border),
            ("border_strong", strong),
            ("text", text),
            ("text_muted", muted),
            ("text_faint", faint),
            ("accent", fill),
            ("accent_text", ink(fill)),
            ("focus", fill),
            ("danger", danger),
            ("success", success),
            ("warning", warning),
            ("selection", selected),
            ("code_bg", panel),
            ("scrollbar", step(0.25)),
        ],
    );
    Ok(())
}

pub(super) fn parse(mut table: toml::Table) -> Result<ThemeFile, String> {
    if let Some(value) = table.remove("palette") {
        let palette = value
            .try_into::<Palette>()
            .map_err(|e| format!("palette: {e}"))?;
        expand(&mut table, palette)?;
    }
    table
        .try_into::<ThemeFile>()
        .map_err(|e| e.message().to_owned())
}
