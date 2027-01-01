#[derive(Debug, PartialEq)]
pub(crate) enum Direct {
    Unavailable,
    Inserted,
    StillEmpty,
}

impl Direct {
    pub(crate) fn can_send_keys(&self, current: Option<&str>) -> bool {
        match self {
            Self::Unavailable => true,
            Self::Inserted => false,
            Self::StillEmpty => current == Some(""),
        }
    }
}

#[derive(Debug, PartialEq)]
pub(crate) enum Effect {
    Inserted,
    Empty,
    Uncertain,
}

pub(crate) fn effect(before: &str, after: Option<&str>, text: &str) -> Effect {
    let Some(after) = after else {
        return Effect::Uncertain;
    };
    if after.is_empty() && before.is_empty() && !text.is_empty() {
        return Effect::Empty;
    }
    if before == after || text.is_empty() || after.len() > before.len().saturating_add(text.len()) {
        return Effect::Uncertain;
    }
    let prefix = before
        .bytes()
        .zip(after.bytes())
        .take_while(|(a, b)| a == b)
        .count();
    let suffix = before
        .bytes()
        .rev()
        .zip(after.bytes().rev())
        .take_while(|(a, b)| a == b)
        .count();
    if after
        .match_indices(text)
        .any(|(start, _)| start <= prefix && after.len() - start - text.len() <= suffix)
    {
        Effect::Inserted
    } else {
        Effect::Uncertain
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_confirmed_empty_field_allows_keyboard_recovery() {
        assert_eq!(effect("", Some(""), "RustCode Connect"), Effect::Empty);
        assert!(Direct::StillEmpty.can_send_keys(Some("")));
        assert!(!Direct::StillEmpty.can_send_keys(Some("late update")));
        assert!(!Direct::StillEmpty.can_send_keys(None));
        assert!(!Direct::Inserted.can_send_keys(Some("")));
        assert!(Direct::Unavailable.can_send_keys(None));
        assert_eq!(
            effect("", Some("RustCode Connect"), "RustCode Connect"),
            Effect::Inserted
        );
        assert_eq!(effect("one two", Some("one blå"), "blå"), Effect::Inserted);
        assert_eq!(effect("abc", Some("aXbc"), "X"), Effect::Inserted);
        for (before, after) in [
            ("", None),
            ("", Some("part")),
            ("old", Some("old")),
            ("old", Some("")),
            ("", Some("texttext")),
            ("old", Some("other text")),
        ] {
            assert_eq!(effect(before, after, "text"), Effect::Uncertain);
        }
    }
}
