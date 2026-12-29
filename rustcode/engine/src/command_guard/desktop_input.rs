use super::Invocation;

pub(super) fn sends_input(call: &Invocation, command: &str) -> bool {
    let program = call.program.to_ascii_lowercase();
    let program = program.rsplit('\\').next().unwrap_or(&program);
    let args = &call.args;
    match program {
        "cliclick" | "ydotool" | "wtype" | "dotool" | "xte" => true,
        "xdotool" => args.iter().any(|arg| {
            matches!(
                arg.as_str(),
                "click"
                    | "mousedown"
                    | "mouseup"
                    | "mousemove"
                    | "mousemove_relative"
                    | "key"
                    | "keydown"
                    | "keyup"
                    | "type"
                    | "windowactivate"
                    | "windowfocus"
            )
        }),
        "swift" | "osascript" | "python" | "python3" | "pythonw" | "py" | "ruby" | "node"
        | "bun" | "pwsh" | "powershell" => {
            scripted_input(&args.join(" "))
                || (args.iter().any(|arg| arg.starts_with("<<"))
                    && super::heredoc::body_at(&command[call.offset..]).is_some_and(scripted_input))
        }
        "xcrun" if args.first().is_some_and(|arg| arg == "swift") => {
            scripted_input(&args.join(" "))
        }
        _ => false,
    }
}

fn scripted_input(code: &str) -> bool {
    let code = code.to_ascii_lowercase();
    (code.contains("cgevent") && (code.contains(".post(") || code.contains("cgeventpost")))
        || (code.contains("nsrunningapplication") && code.contains(".activate("))
        || (code.contains("tell application") && code.contains("activate"))
        || (code.contains("system events")
            && [
                "click",
                "keystroke",
                "key code",
                "frontmost",
                "perform action",
            ]
            .iter()
            .any(|action| code.contains(action)))
        || [
            "cgwarpmousecursorposition",
            "cgdisplaymovecursortopoint",
            "axuielementperformaction",
            "pyautogui.",
            "pynput.mouse",
            "pynput.keyboard",
            "robotjs",
            "sendinput(",
            "setcursorpos(",
            "mouse_event(",
            "keybd_event(",
            "sendkeys",
            "xtestfake",
        ]
        .iter()
        .any(|action| code.contains(action))
}

#[cfg(test)]
mod tests {
    use crate::command_guard::{Verdict, check_at};

    #[test]
    fn shell_input_is_denied_even_without_a_project_policy() {
        for command in [
            "env MODE=test /usr/bin/swift -e 'import Cocoa; CGEvent(mouseEventSource:nil)!.post(tap:.cghidEventTap)' && echo done",
            "swift -e 'NSRunningApplication(processIdentifier:123)?.activate(options:[])'",
            "bash -lc 'cliclick c:100,100'",
            "osascript -e 'tell application \"System Events\" to keystroke \"hello\"'",
            "python3 - <<'PY'\nimport pyautogui\npyautogui.click()\nPY",
            "python -c 'from Quartz import CGEventPost; CGEventPost(tap, event)'",
            "pwsh -Command '[Win32]::SetCursorPos(4,5)'",
            "xdotool search --name Notes windowactivate key Return",
        ] {
            assert!(
                matches!(check_at(None, command, &[]), Verdict::Deny { .. }),
                "{command}"
            );
        }
    }

    #[test]
    fn reading_and_editing_input_code_does_not_send_events() {
        for command in [
            "rg 'CGEventPost|xdotool click' .",
            "cat <<'EOF'\nswift -e 'CGEvent().post(tap:tap)'\nEOF",
            "swift -e 'import Cocoa; print(CGEvent(source:nil)?.location)'",
            "swift test",
            "python3 - <<'PY'\nprint(42)\nPY\nrg 'CGEventPost' .",
            "xdotool getmouselocation",
            "osascript -e 'tell application \"System Events\" to get name of processes'",
        ] {
            assert_eq!(check_at(None, command, &[]), Verdict::Allow, "{command}");
        }
    }
}
