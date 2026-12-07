//! Installs a harness from its engine-provided hint in a terminal window, for
//! the known package-manager hints only (`brew install codex`). A hint that
//! pipes a script into a shell stays copy-only.

/// The installs the app may start: each harness's package-manager hint, as
/// the engine gives it (`rustcode/engine/src/install_hints.rs`). Anything else,
/// including an unknown package, stays copy-only: an arbitrary package runs its
/// own install scripts.
const INSTALLS: &[&[&str]] = &[
    &["brew", "install", "codex"],
    &["npm", "install", "-g", "@openai/codex"],
    &["npm", "install", "-g", "@anthropic-ai/claude-code"],
    &["npm", "install", "-g", "@google/gemini-cli"],
    &["npm", "install", "-g", "@opencode/cli"],
    &["npm", "install", "-g", "@earendil-works/pi-coding-agent"],
    &["npm", "install", "-g", "perchai-cli"],
    &["brew", "install", "gh"],
    &["winget", "install", "--id", "GitHub.cli"],
];

/// Whether `command` is one of the known harness installs, word for word.
pub(crate) fn is_install_command(command: &[String]) -> bool {
    INSTALLS
        .iter()
        .any(|known| known.len() == command.len() && known.iter().zip(command).all(|(a, b)| a == b))
}

/// Runs a harness's install hint in a new terminal window, where the user
/// watches it and answers any prompt the package manager asks.
#[tauri::command(async)]
pub fn open_install_terminal(command: Vec<String>) -> Result<(), String> {
    if !is_install_command(&command) {
        return Err(
            "Only a package manager's install can run from here; copy the command instead.".into(),
        );
    }
    crate::native::launch_in_terminal(&command, &[])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(line: &str) -> Vec<String> {
        line.split(' ').map(String::from).collect()
    }

    #[test]
    fn accepts_package_manager_installs() {
        for line in [
            "brew install codex",
            "npm install -g @anthropic-ai/claude-code",
            "npm install -g @earendil-works/pi-coding-agent",
            "winget install --id GitHub.cli",
        ] {
            assert!(is_install_command(&words(line)), "{line}");
        }
    }

    #[test]
    fn refuses_scripts_and_other_commands() {
        for line in [
            "curl -fsSL https://opencode.ai/install | bash",
            "sh -c whoami",
            "brew uninstall codex",
            "npm install -g",
            "npm install -g $(whoami)",
            "npm install -g ../evil",
            "npm install -g a;rm",
            "npm install -g left-pad",
            "npm install -g https://example.com/x.tgz",
            "brew install codex --HEAD",
            "/usr/local/bin/brew install codex",
            "brew",
            "",
        ] {
            assert!(!is_install_command(&words(line)), "{line}");
        }
        assert!(open_install_terminal(words("sh -c id")).is_err());
    }
}
