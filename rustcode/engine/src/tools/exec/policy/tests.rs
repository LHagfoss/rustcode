mod command_prefix_tests {
    use super::super::allow::{
        approved_command_prefix_covers_call, command_prefix_rule_matches,
        rememberable_command_prefix, rememberable_command_prefix_for_call,
    };
    use super::super::deny::{
        denied_command_prefix_covers_call, rememberable_command_forbid_prefix,
        rememberable_command_forbid_prefix_for_call,
    };

    #[test]
    fn saved_allow_rules_match_safe_normalized_argv_prefixes() {
        assert!(command_prefix_rule_matches(
            "cargo test --lib",
            "cargo   test --lib"
        ));
        assert!(command_prefix_rule_matches(
            "cargo test",
            "cargo test --lib"
        ));
        assert!(!command_prefix_rule_matches("cargo test", "cargo testing"));
        assert!(!command_prefix_rule_matches("cargo test", "cargo check"));
        assert!(command_prefix_rule_matches(
            "git add src/main.rs",
            "git add src/main.rs ."
        ));
        assert!(command_prefix_rule_matches(
            "make test",
            "make test --jobs=2"
        ));
        assert!(!command_prefix_rule_matches(
            "cargo test",
            "cargo test publish"
        ));
        assert!(command_prefix_rule_matches(
            "cargo test",
            "cargo test --all-features"
        ));
    }

    #[test]
    fn saved_prefix_never_matches_shell_composition_or_privileged_commands() {
        assert!(!command_prefix_rule_matches(
            "cargo test",
            "cargo test; rm -rf /"
        ));
        assert!(!command_prefix_rule_matches(
            "cargo test",
            "cargo test | sh"
        ));
        assert!(!command_prefix_rule_matches(
            "cargo test",
            "cargo test clean"
        ));
        assert!(!command_prefix_rule_matches(
            "cargo test",
            "sudo cargo test"
        ));
        assert!(rememberable_command_prefix("cargo test").is_some());
        assert!(
            rememberable_command_prefix_for_call(
                &serde_json::json!({"command":"cargo test", "background":true})
            )
            .is_none()
        );
        assert!(rememberable_command_prefix("rm file").is_none());
        assert!(rememberable_command_prefix("curl https://example.com").is_none());
        assert!(rememberable_command_prefix("git diff --output=report.txt").is_none());
        for command in [
            "cargo test $FLAGS",
            "cargo test ${FLAGS}",
            "cargo test $(echo --all-features)",
            "cargo test `echo --all-features`",
            "cargo test *.rs",
            "cargo test ~/workspace",
        ] {
            assert!(rememberable_command_prefix(command).is_none(), "{command}");
        }
        assert!(rememberable_command_prefix("make clean").is_none());
        assert!(rememberable_command_prefix("npm run clean").is_none());
        assert!(!command_prefix_rule_matches(
            "git diff",
            "git diff --output=report.txt"
        ));
    }

    #[test]
    fn reusable_prefixes_bind_to_vetted_command_actions() {
        assert_eq!(
            rememberable_command_prefix("cargo +stable test"),
            Some("cargo +stable test".to_owned())
        );
        assert!(!command_prefix_rule_matches(
            "cargo +stable test",
            "cargo +stable publish"
        ));

        assert_eq!(
            rememberable_command_prefix("python -m pytest"),
            Some("python -m pytest".to_owned())
        );
        assert!(!command_prefix_rule_matches(
            "python -m pytest",
            "python -m http.server"
        ));
        assert!(!command_prefix_rule_matches(
            "python -m pytest",
            "pip install package"
        ));
        assert!(!command_prefix_rule_matches(
            "python -m pytest",
            "python -m pip install package"
        ));
        assert!(rememberable_command_prefix("python -m").is_none());

        for command in ["pip install package", "pip3 install package"] {
            assert!(rememberable_command_prefix(command).is_none(), "{command}");
        }
        for command in [
            "npm install -g package",
            "npm publish",
            "npm install package --global",
            "pnpm add -g package",
            "yarn global add package",
            "yarn publish",
        ] {
            assert!(rememberable_command_prefix(command).is_none(), "{command}");
        }
        for command in [
            "make test",
            "git add src/main.rs",
            "npm test",
            "go test ./...",
        ] {
            assert_eq!(
                rememberable_command_prefix(command).as_deref(),
                Some(command)
            );
        }
    }

    #[test]
    fn windows_executable_shims_do_not_bypass_risky_command_filters() {
        for command in [
            "pip.exe install package",
            "pip3.EXE install package",
            "pip3.11.exe install package",
            "C:\\Python\\Scripts\\pip.exe install package",
            "npm.cmd install package",
            "NPM.CMD install package",
            "npm.BAT install package",
            "npm.com install package",
            "C:\\Progra~1\\nodejs\\npm.cmd install package",
            "cargo.exe install package",
            "C:\\Rust\\cargo.EXE install package",
        ] {
            assert!(
                rememberable_command_prefix(command).is_none(),
                "Windows risky command should not be reusable: {command}"
            );
        }
    }

    #[test]
    fn approved_rules_cover_safe_plain_calls_with_the_saved_token_prefix() {
        let prefixes = vec!["prefix-v1:cargo test".to_owned()];
        let args = |command: &str, extra: serde_json::Value| {
            let mut args = serde_json::json!({"command": command});
            args.as_object_mut().unwrap().extend(
                extra
                    .as_object()
                    .unwrap()
                    .iter()
                    .map(|(key, value)| (key.clone(), value.clone())),
            );
            args
        };
        assert!(approved_command_prefix_covers_call(
            "run_command",
            &args("cargo test --lib", serde_json::json!({})),
            &prefixes,
        ));
        assert!(approved_command_prefix_covers_call(
            "run_command",
            &args("cargo test", serde_json::json!({})),
            &prefixes,
        ));
        assert!(!approved_command_prefix_covers_call(
            "run_command",
            &args(
                "cargo test",
                serde_json::json!({"env":{"RUSTFLAGS":"-Dwarnings"}})
            ),
            &prefixes,
        ));
        assert!(!approved_command_prefix_covers_call(
            "run_command",
            &args("cargo +stable test", serde_json::json!({})),
            &prefixes,
        ));
        assert!(!approved_command_prefix_covers_call(
            "write_to_file",
            &args("cargo test", serde_json::json!({})),
            &prefixes,
        ));
    }

    #[test]
    fn legacy_saved_allow_entries_remain_exact_while_new_rules_are_prefixes() {
        let args = |command: &str| serde_json::json!({"command":command});
        assert!(!approved_command_prefix_covers_call(
            "run_command",
            &args("cargo test --lib"),
            &["cargo test".to_owned()]
        ));
        assert!(approved_command_prefix_covers_call(
            "run_command",
            &args("cargo test --lib"),
            &["prefix-v1:cargo test".to_owned()]
        ));
    }

    #[test]
    fn saved_forbid_cannot_be_bypassed_by_modifiers_wrappers_or_composition() {
        let forbidden = vec!["cargo test".to_owned()];
        assert_eq!(
            rememberable_command_forbid_prefix("cargo test"),
            Some("cargo test".to_owned())
        );
        for (command, expected) in [
            ("git -C . push", "git push"),
            ("cargo --color=always test", "cargo test"),
            ("cargo +stable test", "cargo test"),
            ("/usr/bin/cargo test", "cargo test"),
            ("C:\\Rust\\cargo.exe test", "cargo test"),
            ("\"C:\\Program Files\\Rust\\cargo.exe\" test", "cargo test"),
            ("C:\\Tools\\NPM.CMD install", "npm install"),
            ("C:\\Tools\\npm.BAT install", "npm install"),
            ("C:\\Tools\\npm.Com install", "npm install"),
            ("C:\\Rust\\CARGO.ExE test", "cargo test"),
        ] {
            assert_eq!(
                rememberable_command_forbid_prefix(command).as_deref(),
                Some(expected),
                "deny rule normalization for {command:?}"
            );
        }
        assert!(denied_command_prefix_covers_call(
            "run_command",
            &serde_json::json!({"command":"cargo test --lib"}),
            &forbidden,
        ));
        assert!(denied_command_prefix_covers_call(
            "run_command",
            &serde_json::json!({"command":"cargo test; echo unexpected"}),
            &forbidden,
        ));
        for args in [
            serde_json::json!({"command":"cargo   test"}),
            serde_json::json!({"command":"cargo 'test'"}),
            serde_json::json!({"command":"env FOO=1 cargo test"}),
            serde_json::json!({"command":"sudo cargo test"}),
            serde_json::json!({"command":"sh -c 'cargo test'"}),
            serde_json::json!({"command":"echo okay; cargo test"}),
            serde_json::json!({"command":"ca^rgo test"}),
            serde_json::json!({"command":"cargo %FLAGS% test"}),
            serde_json::json!({"command":"cargo !FLAGS! test"}),
            serde_json::json!({"command":"cargo test", "env":{"RUSTFLAGS":"-Dwarnings"}}),
            serde_json::json!({"command":"cargo test", "background":true}),
            serde_json::json!({"command":"cargo test", "detached":true}),
        ] {
            assert!(
                denied_command_prefix_covers_call("run_command", &args, &forbidden),
                "deny rule should cover {args}"
            );
        }
        for (rule, command) in [
            ("git push", "git -C . push"),
            ("git push", "git -c color.ui=always push"),
            ("git push", "git submodule foreach 'git push'"),
            ("git push", "git submodule foreach --recursive 'git push'"),
            ("git push", "git -c alias.ship=!git push ship"),
            ("git push", "git -c alias.ship=push ship"),
            ("cargo test", "cargo --color=always test"),
            ("cargo test", "cargo --color always test"),
            ("cargo test", "cargo +stable test"),
            ("cargo test", "cargo --config config.toml test"),
            ("cargo test", "/usr/bin/cargo test"),
            ("cargo test", "C:\\Rust\\cargo.exe test"),
            ("cargo test", "cmd.exe /C \"cargo test\""),
            ("cargo test", "CMD /c \"cargo test\""),
            ("cargo test", "powershell -Command \"cargo test\""),
            ("cargo test", "pwsh -Command \"cargo test\""),
            ("git push", "sh -c 'git push' marker"),
            ("git push", "bash --norc -c 'git push' marker"),
            ("git push", "env sh -c 'git push' marker"),
            ("git push", "printf push | xargs git"),
            ("git push", "printf push | xargs -I_ git _ --force"),
            ("git push", "printf push | xargs -J_ git _ --force"),
            ("git push", "printf push | xargs -J _ git _ --force"),
            ("git push", "printf origin | xargs -L 1 git push"),
            ("git push", "printf origin | xargs -L1 git push"),
            ("git push", "FOO=bar git push"),
            ("git push", "FOO='static value' git push"),
            ("git push", "FOO=1 BAR=\"$VALUE\" git push"),
            ("git push", "git push 2>/dev/null"),
            ("git push", "FOO=$(git push) echo harmless"),
            ("git push", "FOO=\"$(git push)\" echo harmless"),
            ("git push", "FOO=`git push` echo harmless"),
            ("git push", "$CMD push"),
            ("git push", "\"$CMD\" push"),
            ("git push", "env \"$CMD\" push"),
            ("git push", "sh -c '$CMD push'"),
            ("git push", "sh -c \"$CMD push\""),
            ("git push", "git \"$SUBCOMMAND\""),
            ("git push", "if git push; then echo ok; fi"),
            ("git push", "for x in a b; do git push; done"),
            ("git push", "! git push"),
            ("git push", "builtin eval 'git push'"),
            ("git push", "builtin exec git push"),
            ("git push", "source ./push.sh"),
            ("git push", ". ./push.sh"),
            ("git push", "trap 'git push' EXIT"),
            ("git push", "case x in a) git push;; esac"),
            ("git push", r"case x in a\)b) echo ok; git push;; esac"),
            ("git push", r"case x in a) echo ok\; true; git push;; esac"),
            ("git push", "eval git push"),
            ("git push", "eval 'git push'"),
            ("git push", "sudo --user root git push"),
            ("git push", "sudo --user=root git push"),
            ("git push", "sudo --group wheel git push"),
            ("git push", "env -S 'sh -c \"git push\"'"),
            ("make test", "make -C . test"),
            ("make test", "make -f Makefile test"),
            ("npm install", "npm.cmd install"),
            ("npm install", "NPM.CMD install"),
            ("npm install", "npm.BAT install"),
            ("npm install", "npm.com install"),
        ] {
            assert!(
                denied_command_prefix_covers_call(
                    "run_command",
                    &serde_json::json!({"command":command}),
                    &[rule.to_owned()],
                ),
                "deny rule {rule:?} should cover {command:?}"
            );
        }
        for (rule, command) in [
            ("git push", "git log --oneline push"),
            ("cargo test", "rg cargo unrelated test"),
            ("cargo test", "rg 'foo[0-9]'"),
            ("cargo test", "echo 'hello!'"),
            ("cargo test", "printf 'a;b'"),
            ("git push", "printf push | xargs echo"),
            ("git push", "printf log | xargs -J_ git _ -1"),
            ("git push", "rg \"foo\\sbar\""),
            ("git push", "git status 2>/dev/null"),
            ("git push", "if echo ok; then rg foo; fi"),
            ("git push", "for x in a b; do echo \"$x\"; done"),
            ("git push", "! echo ok"),
            ("git push", "trap 'echo ok' EXIT"),
            ("git push", "trap -- 'echo ok' EXIT"),
            ("git push", "case \"$mode\" in debug) echo ok;; esac"),
            ("git push", "wc -l < README.md"),
            ("git push", "echo ok > /tmp/file"),
            ("git push", "echo \"$HOME\""),
            ("git push", "rg \"$pattern\" README.md"),
            ("git push", "FOO=bar git log"),
            ("git push", "FOO='static value' git log"),
            ("git push", "FOO=\"$VALUE\" echo harmless"),
            ("git push", "FOO=1 BAR=\"$VALUE\" git log"),
            ("git push", "sudo --user root git log"),
            ("git push", "sudo --group wheel git log"),
            ("git push", "git submodule foreach 'echo push'"),
            ("git push", "git ship"),
        ] {
            assert!(
                !denied_command_prefix_covers_call(
                    "run_command",
                    &serde_json::json!({"command":command}),
                    &[rule.to_owned()],
                ),
                "deny rule {rule:?} should not match unrelated invocation {command:?}"
            );
        }
        assert!(!denied_command_prefix_covers_call(
            "run_command",
            &serde_json::json!({"command":"cargo testing"}),
            &forbidden,
        ));
        assert_eq!(
            rememberable_command_forbid_prefix("cargo 'test'"),
            Some("cargo test".to_owned())
        );
        for command in ["ca^rgo test", "cargo %FLAGS% test", "cargo !FLAGS! test"] {
            assert_eq!(rememberable_command_forbid_prefix(command), None);
        }
        for args in [
            serde_json::json!({"command":"cargo test", "env":{"RUSTFLAGS":"-Dwarnings"}}),
            serde_json::json!({"command":"cargo test", "background":true}),
            serde_json::json!({"command":"cargo test", "detached":true}),
        ] {
            assert_eq!(
                rememberable_command_forbid_prefix_for_call(&args),
                Some("cargo test".to_owned()),
                "deny option should remain available for {args}"
            );
        }
    }
}

mod disk_scan_tests {
    use super::super::guards::command_confirmation_scope;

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
}

mod shell_dialect_tests {
    use super::super::guards::{command_confirmation_scope_in, posix_command_confirmation_scope};
    use rustcode_command::ShellKind::{Cmd, Posix, Pwsh, WindowsPowerShell};

    #[test]
    fn git_read_only_requires_known_safe_global_options() {
        for shell in [Posix, Pwsh, WindowsPowerShell] {
            for command in [
                "git -c color.ui=always status",
                "git -ccolor.ui=always diff",
                "git --config-env=color.ui=COLOR status",
                "git --no-pager -c color.ui=always log",
                "git -C . status",
                "git --unknown status",
            ] {
                assert!(
                    command_confirmation_scope_in(shell, command).is_some(),
                    "{command}"
                );
            }
            for command in ["git -P diff", "git --no-pager --no-optional-locks status"] {
                assert_eq!(
                    command_confirmation_scope_in(shell, command),
                    None,
                    "{command}"
                );
            }
        }
    }

    #[test]
    fn posix_classification_is_unchanged() {
        for command in [
            "git status --short",
            "cat 'my file.txt' | head -n 3",
            "rg \"fn main\" src 2>/dev/null",
            "rm -rf build",
            "echo hi > out.txt",
        ] {
            assert_eq!(
                command_confirmation_scope_in(Posix, command),
                posix_command_confirmation_scope(command),
                "{command}"
            );
        }
    }

    #[test]
    fn powershell_auto_approves_only_plain_read_only_commands() {
        for shell in [Pwsh, WindowsPowerShell] {
            for command in [
                "git status --short",
                "git log --oneline -n 5 | sort",
                "git status && git diff --stat",
                "ls src/ui; cat Cargo.toml",
                "rg -n TODO src",
            ] {
                assert_eq!(
                    command_confirmation_scope_in(shell, command),
                    None,
                    "{command}"
                );
            }
        }
    }

    #[test]
    fn powershell_text_that_sh_would_read_differently_needs_confirmation() {
        // Each of these is read-only to the POSIX parser, which sees one
        // quoted argument where PowerShell sees a second, mutating statement
        // (typographic quotes delimit strings; a backtick escapes a quote).
        for command in [
            "echo \u{201c}'\u{201d} ; Remove-Item -Recurse src ; echo \u{201c}'\u{201d}",
            "echo \u{2018}\"\u{2019} ; Remove-Item -Recurse src ; echo \u{2018}\"\u{2019}",
            "cat 'notes.txt'",
            "ls \"C:/Program Files\"",
        ] {
            assert_eq!(posix_command_confirmation_scope(command), None, "{command}");
            for shell in [Pwsh, WindowsPowerShell] {
                assert!(
                    command_confirmation_scope_in(shell, command).is_some(),
                    "{command}"
                );
            }
        }
    }

    #[test]
    fn mutating_powershell_commands_need_confirmation() {
        for shell in [Pwsh, WindowsPowerShell, Cmd] {
            for command in [
                "Remove-Item -Recurse -Force src",
                "Set-Content -Path a.txt -Value x",
                "git status; Remove-Item a.txt",
                "ls | Out-File listing.txt",
                "del /s /q src",
                "git push",
            ] {
                assert!(
                    command_confirmation_scope_in(shell, command).is_some(),
                    "{command}"
                );
            }
        }
    }

    #[test]
    fn cmd_never_auto_approves() {
        for command in ["git status", "echo 'a & del /q src'", "date 01-01-2020"] {
            assert!(
                command_confirmation_scope_in(Cmd, command).is_some(),
                "{command}"
            );
        }
    }
}

mod home_traversal_tests {
    use super::super::guards::is_home_wide_traversal;

    #[test]
    fn the_stalled_commands_from_issue_2022_are_home_wide() {
        for command in [
            r#"ls -la ~ | head -50; echo "---"; find ~ -maxdepth 3 -type d -name "*jev*" 2>/dev/null | head -20"#,
            "ls -d ~/jev_trading ~/jev* ~/*/jev* ~/projects/* ~/dev/* ~/code/* 2>/dev/null | head -30",
            r#"find "$HOME" -name '*.log'"#,
            "du -sh /Users/lagos/",
            "rg -l needle ~",
            "grep -rn needle $HOME",
            "ls -R ~",
            "find / -name foo",
            "cat /home/dev/*/config",
        ] {
            assert!(is_home_wide_traversal(command), "{command:?}");
        }
    }

    #[test]
    fn scoped_or_shallow_commands_are_not_home_wide() {
        for command in [
            "ls -la ~",
            "ls ~/code | grep -i jev",
            "ls -d ~/jev*",
            "find ~/code -maxdepth 2 -name Cargo.toml",
            "rg needle src",
            "grep -n needle ~/notes.txt",
            "du -sh ~/code/rustcode",
            "ls ~/code/*/Cargo.toml",
            "cargo test --workspace",
        ] {
            assert!(!is_home_wide_traversal(command), "{command:?}");
        }
    }
}

mod comment_tests {
    use super::super::guards::command_confirmation_scope;
    use super::super::shell::{split_command_segments, split_deny_command_segments};

    #[test]
    fn a_quote_inside_a_comment_does_not_hide_the_next_line() {
        // sh drops `#'` to the end of the line and runs `touch x`. Read as one
        // quoted argument to `echo`, the whole command was auto-approved.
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
}
