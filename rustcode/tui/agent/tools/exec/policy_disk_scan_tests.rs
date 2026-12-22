use super::command_confirmation_scope;

#[test]
fn escaped_spaces_and_find_exec_of_an_inspection_command_stay_read_only() {
    for command in [
        "du -sh ~/Library/Application\\ Support/* 2>/dev/null | sort -rh | head -15",
        "find /Users/me/code -maxdepth 4 -type d -name target -prune -exec du -sh {} + 2>/dev/null | sort -rh | head -25",
        "find . -name '*.log' -exec ls -l {} \\;",
        "find . -type f -execdir wc -l {} ';'",
    ] {
        assert_eq!(command_confirmation_scope(command), None, "{command}");
    }
}

#[test]
fn find_exec_of_anything_else_and_other_escapes_still_need_confirmation() {
    for command in [
        "find . -name '*.log' -exec rm {} +",
        "find . -exec sh -c 'rm -rf x' \\;",
        "find . -exec du -sh {}",
        "find . -exec du -sh {} + -delete",
        "find . -fprint0 out.txt",
        "du -sh \\$HOME",
        "ls \\`id\\`",
        "echo hi; { rm -rf x; }",
    ] {
        assert!(command_confirmation_scope(command).is_some(), "{command}");
    }
}
