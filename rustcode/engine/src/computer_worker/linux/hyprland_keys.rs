//! The keyboard RustCode types with on Hyprland: a US keymap, whose key
//! codes apps expect for shortcuts, with the characters it lacks (`æ`, an
//! emoji) put on spare keys for the text being typed.

use x11rb::protocol::xproto::Keysym;

pub const SHIFT: u32 = 42;

/// Keys a character missing from the US layout can take: evdev code and XKB
/// key name. The printable positions come first.
const SPARE: [(u32, &str); 15] = [
    (86, "LSGT"),
    (89, "AB11"),
    (124, "AE13"),
    (183, "FK13"),
    (184, "FK14"),
    (185, "FK15"),
    (186, "FK16"),
    (187, "FK17"),
    (188, "FK18"),
    (189, "FK19"),
    (190, "FK20"),
    (191, "FK21"),
    (192, "FK22"),
    (193, "FK23"),
    (194, "FK24"),
];

/// Rows of the US layout: the first key's evdev code, what the keys type,
/// and what they type with Shift.
const ROWS: [(u32, &str, &str); 7] = [
    (2, "1234567890-=", "!@#$%^&*()_+"),
    (16, "qwertyuiop[]", "QWERTYUIOP{}"),
    (30, "asdfghjkl;'", "ASDFGHJKL:\""),
    (41, "`", "~"),
    (43, "\\", "|"),
    (44, "zxcvbnm,./", "ZXCVBNM<>?"),
    (57, " ", " "),
];

/// One key press, by evdev code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stroke {
    pub code: u32,
    pub shift: bool,
}

/// Presses that one keymap can type, with the keysyms on its spare keys.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Batch {
    pub extras: Vec<Keysym>,
    pub strokes: Vec<Stroke>,
}

/// The evdev code and XKB mask of a modifier `input::parse` gives.
pub fn modifier(sym: Keysym) -> Option<(u32, u32)> {
    Some(match sym {
        0xffe1 => (SHIFT, 1),
        0xffe3 => (29, 4),
        0xffe9 => (56, 8),
        0xffeb => (125, 64),
        _ => return None,
    })
}

fn named(sym: Keysym) -> Option<u32> {
    Some(match sym {
        0xff0d => 28,
        0xff09 => 15,
        0xff08 => 14,
        0xff1b => 1,
        0xffff => 111,
        0xff50 => 102,
        0xff57 => 107,
        0xff55 => 104,
        0xff56 => 109,
        0xff51 => 105,
        0xff52 => 103,
        0xff53 => 106,
        0xff54 => 108,
        0xffbe..=0xffc7 => 59 + (sym - 0xffbe),
        0xffc8 => 87,
        0xffc9 => 88,
        _ => return None,
    })
}

fn standard(sym: Keysym) -> Option<Stroke> {
    if let Some(code) = named(sym) {
        return Some(Stroke { code, shift: false });
    }
    let wanted = char::from_u32(sym).filter(char::is_ascii)?;
    ROWS.iter().find_map(|(first, plain, shifted)| {
        let at = |keys: &str| keys.chars().position(|key| key == wanted);
        let (column, shift) = at(plain)
            .map(|column| (column, false))
            .or_else(|| at(shifted).map(|column| (column, true)))?;
        Some(Stroke {
            code: first + column as u32,
            shift,
        })
    })
}

fn code_point(sym: Keysym) -> u32 {
    if sym > 0x0100_0000 {
        sym - 0x0100_0000
    } else {
        sym
    }
}

/// Split `syms` into runs one keymap each can type.
pub fn batches(syms: &[Keysym]) -> Result<Vec<Batch>, String> {
    let mut done = Vec::new();
    let mut batch = Batch::default();
    for &sym in syms {
        if let Some(stroke) = standard(sym) {
            batch.strokes.push(stroke);
            continue;
        }
        let typed = char::from_u32(code_point(sym)).is_some_and(|c| !c.is_control());
        if !typed {
            return Err(format!("U+{:04X} cannot be typed", code_point(sym)));
        }
        let slot = match batch.extras.iter().position(|&extra| extra == sym) {
            Some(slot) => slot,
            None => {
                if batch.extras.len() == SPARE.len() {
                    done.push(std::mem::take(&mut batch));
                }
                batch.extras.push(sym);
                batch.extras.len() - 1
            }
        };
        batch.strokes.push(Stroke {
            code: SPARE[slot].0,
            shift: false,
        });
    }
    if !batch.strokes.is_empty() {
        done.push(batch);
    }
    Ok(done)
}

/// The XKB keymap for a batch: US, with `extras` on the spare keys.
pub fn keymap(extras: &[Keysym]) -> String {
    let keys: String = SPARE
        .iter()
        .zip(extras)
        .map(|((_, name), &sym)| {
            format!(
                "    replace key <{name}> {{ [ U{:04X} ] }};\n",
                code_point(sym)
            )
        })
        .collect();
    format!(
        "xkb_keymap {{\n  xkb_keycodes {{ include \"evdev+aliases(qwerty)\" }};\n  xkb_types {{ include \"complete\" }};\n  xkb_compatibility {{ include \"complete\" }};\n  xkb_symbols {{\n    include \"pc+us+inet(evdev)\"\n{keys}  }};\n}};\n"
    )
}

#[cfg(test)]
mod tests {
    use super::super::input::{keysym, parse};
    use super::*;

    fn typed(text: &str) -> Vec<Batch> {
        let syms: Vec<Keysym> = text.chars().map(keysym).collect();
        batches(&syms).unwrap()
    }

    #[test]
    fn us_characters_take_their_own_keys() {
        let batch = &typed("aA1!~\n")[0];
        let strokes: Vec<(u32, bool)> = batch
            .strokes
            .iter()
            .map(|stroke| (stroke.code, stroke.shift))
            .collect();
        assert_eq!(
            strokes,
            [
                (30, false),
                (30, true),
                (2, false),
                (2, true),
                (41, true),
                (28, false)
            ]
        );
        assert!(batch.extras.is_empty());
        for c in ' '..='~' {
            assert!(standard(keysym(c)).is_some(), "{c}");
        }
    }

    #[test]
    fn other_characters_share_spare_keys() {
        let batches = typed("æøæ😀");
        assert_eq!(batches.len(), 1);
        let codes: Vec<u32> = batches[0].strokes.iter().map(|s| s.code).collect();
        assert_eq!(codes, [86, 89, 86, 124]);
        let keymap = keymap(&batches[0].extras);
        assert!(keymap.contains("replace key <LSGT> { [ U00E6 ] };"));
        assert!(keymap.contains("replace key <AE13> { [ U1F600 ] };"));
    }

    #[test]
    fn more_characters_than_spare_keys_take_another_keymap() {
        let batches = typed("абвгдежзийклмнопр");
        assert_eq!(batches.len(), 2);
        assert_eq!(batches[0].extras.len(), SPARE.len());
        assert_eq!(batches[1].strokes.len(), 2);
    }

    #[test]
    fn control_characters_are_refused() {
        assert!(batches(&[keysym('\u{7}')]).is_err());
    }

    #[test]
    fn combos_have_codes_and_masks() {
        let combo = parse("ctrl+shift+f12").unwrap();
        let held: Vec<_> = combo.modifiers.iter().map(|&sym| modifier(sym)).collect();
        assert_eq!(held, [Some((29, 4)), Some((42, 1))]);
        assert_eq!(standard(combo.key).unwrap().code, 88);
    }
}
