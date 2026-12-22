use super::{command_confirmation_scope, split_command_segments, split_deny_command_segments};

#[test]
fn a_quote_inside_a_comment_does_not_hide_the_next_line() {
    for command in [
        "echo a #'\ntouch x #'",
        "echo a #\"\nrm -rf build #\"",
        "#'\ntouch x #'",
        "ls;#'\ntouch x #'",
    ] {
        assert!(command_confirmation_scope(command).is_some(), "{command:?}");
        assert!(
            split_deny_command_segments(command)
                .iter()
                .any(|(segment, _)| segment.trim_start().starts_with("touch")
                    || segment.trim_start().starts_with("rm")),
            "deny rules must see the hidden command in {command:?}"
        );
    }
}

#[test]
fn a_comment_is_dropped_and_a_hash_inside_a_word_is_kept() {
    assert_eq!(command_confirmation_scope("git status # ; touch x"), None);
    assert_eq!(command_confirmation_scope("git status # 'unbalanced"), None);
    assert_eq!(
        split_command_segments("echo a#b 'c #d' e\\#f # tail"),
        ["echo a#b 'c #d' e\\#f "]
    );
    assert_eq!(command_confirmation_scope("rg 'TODO #1' src"), None);
    assert_eq!(command_confirmation_scope("rg -n '#include' src"), None);
}
