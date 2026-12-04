//! Starting the Windows (NSIS) update once the app has quit.
//!
//! Tauri's NSIS template kills a running RustCode when it starts silently, so
//! a setup started while the app is still shutting down (stopping the engine
//! can take seconds) used to kill it mid-exit: the window froze ("Not
//! Responding") and then vanished as if it had crashed. A hidden PowerShell
//! instead waits for this process to exit, then starts the setup, which
//! finds nothing left to kill and reopens the app when it is done.

use std::path::{Path, PathBuf};

/// How long the waiter gives the app to quit before it starts the setup
/// anyway (which then closes whatever is left).
const EXIT_WAIT_SECS: u32 = 60;

const PID_ENV: &str = "RUSTCODE_UPDATE_PID";
const SETUP_ENV: &str = "RUSTCODE_UPDATE_SETUP";

/// The PowerShell the waiter runs. The process id and the setup path arrive
/// as environment variables, never spliced into the script, so no path can
/// change what it runs.
fn waiter_script(setup_args: &[&str]) -> String {
    let args = setup_args
        .iter()
        .map(|arg| format!("'{}'", arg.replace('\'', "''")))
        .collect::<Vec<_>>()
        .join(",");
    format!(
        "Wait-Process -Id $env:{PID_ENV} -Timeout {EXIT_WAIT_SECS} -ErrorAction SilentlyContinue; \
         Start-Process -FilePath $env:{SETUP_ENV} -ArgumentList {args}"
    )
}

/// Windows PowerShell from the system folder, not whatever `PATH` finds first.
fn powershell() -> PathBuf {
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    Path::new(&root).join("System32\\WindowsPowerShell\\v1.0\\powershell.exe")
}

/// Leaves a hidden waiter that starts `setup` with `setup_args` once this
/// process has exited. The caller quits right after.
pub(crate) fn start_setup_after_exit(setup: &Path, setup_args: &[&str]) -> Result<(), String> {
    crate::process::command(powershell())
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-WindowStyle",
            "Hidden",
            "-Command",
        ])
        .arg(waiter_script(setup_args))
        .env(PID_ENV, std::process::id().to_string())
        .env(SETUP_ENV, setup)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(drop)
        .map_err(|e| format!("Could not start the installer: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_setup_starts_only_after_the_app_has_exited() {
        let script = waiter_script(&["/S", "/UPDATE", "/R"]);
        let wait = script
            .find("Wait-Process -Id $env:RUSTCODE_UPDATE_PID")
            .unwrap();
        let start = script
            .find("Start-Process -FilePath $env:RUSTCODE_UPDATE_SETUP")
            .unwrap();
        assert!(wait < start);
        assert!(script.ends_with("-ArgumentList '/S','/UPDATE','/R'"));
    }

    #[test]
    fn a_quote_in_an_argument_cannot_end_the_string() {
        assert!(waiter_script(&["it's"]).ends_with("-ArgumentList 'it''s'"));
    }
}
