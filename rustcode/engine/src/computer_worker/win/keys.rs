//! Key combos for `computer_key` on Windows: "return", "ctrl+t",
//! "ctrl+shift+tab". `cmd` means Ctrl here, so a combo written for macOS
//! does the same thing; `win` (or `super`, `meta`) is the Windows key.

pub const VK_SHIFT: u16 = 0x10;
pub const VK_CONTROL: u16 = 0x11;
pub const VK_MENU: u16 = 0x12;
pub const VK_LWIN: u16 = 0x5B;

/// One parsed combo: the virtual key and the modifier keys held with it, in
/// the order they go down.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Combo {
    pub key: u16,
    pub modifiers: Vec<u16>,
}

/// Parse "ctrl+shift+t"; `layout` maps any other single character to its
/// virtual key and whether Shift types it, as `VkKeyScanW` does.
pub fn parse(combo: &str, layout: impl Fn(char) -> Option<(u16, bool)>) -> Result<Combo, String> {
    let parts: Vec<String> = combo
        .split('+')
        .map(|part| part.trim().to_ascii_lowercase())
        .collect();
    let Some((key, names)) = parts.split_last() else {
        return Err("key is empty".into());
    };
    let mut modifiers = Vec::new();
    for name in names {
        let modifier = match name.as_str() {
            "cmd" | "command" | "ctrl" | "control" => VK_CONTROL,
            "shift" => VK_SHIFT,
            "alt" | "option" | "opt" => VK_MENU,
            "win" | "windows" | "super" | "meta" => VK_LWIN,
            other => return Err(format!("unknown modifier '{other}'")),
        };
        if !modifiers.contains(&modifier) {
            modifiers.push(modifier);
        }
    }
    let key = match named(key) {
        Some(code) => code,
        None => {
            let mut chars = key.chars();
            let (Some(single), None) = (chars.next(), chars.next()) else {
                return Err(format!("unknown key '{key}'"));
            };
            let (code, shifted) = plain(single)
                .or_else(|| layout(single))
                .ok_or_else(|| format!("unknown key '{key}'"))?;
            if shifted && !modifiers.contains(&VK_SHIFT) {
                modifiers.push(VK_SHIFT);
            }
            code
        }
    };
    Ok(Combo { key, modifiers })
}

fn named(key: &str) -> Option<u16> {
    Some(match key {
        "return" | "enter" => 0x0D,
        "tab" => 0x09,
        "space" => 0x20,
        "delete" | "backspace" => 0x08,
        "escape" | "esc" => 0x1B,
        "forwarddelete" => 0x2E,
        "insert" => 0x2D,
        "home" => 0x24,
        "end" => 0x23,
        "pageup" => 0x21,
        "pagedown" => 0x22,
        "left" => 0x25,
        "up" => 0x26,
        "right" => 0x27,
        "down" => 0x28,
        _ => {
            let number = key.strip_prefix('f')?.parse::<u16>().ok()?;
            return (1..=24).contains(&number).then(|| 0x6F + number);
        }
    })
}

fn plain(single: char) -> Option<(u16, bool)> {
    match single {
        'a'..='z' => Some((single.to_ascii_uppercase() as u16, false)),
        '0'..='9' => Some((single as u16, false)),
        _ => None,
    }
}

/// Keys whose scan code needs the extended flag, so the arrows and the
/// editing block are not read as the numeric keypad.
pub fn extended(key: u16) -> bool {
    matches!(key, 0x21..=0x28 | 0x2D | 0x2E | VK_LWIN)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn no_layout(_: char) -> Option<(u16, bool)> {
        None
    }

    #[test]
    fn names_letters_and_modifiers_parse() {
        assert_eq!(
            parse("ctrl+shift+tab", no_layout).unwrap(),
            Combo {
                key: 0x09,
                modifiers: vec![VK_CONTROL, VK_SHIFT]
            }
        );
        assert_eq!(
            parse("cmd+t", no_layout).unwrap().modifiers,
            vec![VK_CONTROL]
        );
        assert_eq!(parse("T", no_layout).unwrap().key, 0x54);
        assert_eq!(parse("f12", no_layout).unwrap().key, 0x7B);
        assert_eq!(parse("win+d", no_layout).unwrap().modifiers, vec![VK_LWIN]);
    }

    #[test]
    fn other_characters_come_from_the_layout() {
        let combo = parse("ctrl+?", |c| (c == '?').then_some((0xBF, true))).unwrap();
        assert_eq!(combo.key, 0xBF);
        assert_eq!(combo.modifiers, vec![VK_CONTROL, VK_SHIFT]);
        assert!(parse("hyper+a", no_layout).is_err());
        assert!(parse("ctrl+§", no_layout).is_err());
    }

    #[test]
    fn arrows_and_the_editing_block_are_extended() {
        assert!(extended(0x25));
        assert!(extended(0x2E));
        assert!(!extended(0x0D));
    }
}
