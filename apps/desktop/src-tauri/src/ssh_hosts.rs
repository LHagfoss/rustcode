//! Expose local `~/.ssh/config` host aliases to the desktop UI so adding a
//! machine over SSH offers one-click suggestions.

/// Concrete `Host` aliases discovered from `~/.ssh/config` and its includes.
#[tauri::command]
pub fn machines_ssh_hosts() -> Vec<rustcode_client::SshConfigHost> {
    rustcode_client::discover_ssh_hosts()
}
