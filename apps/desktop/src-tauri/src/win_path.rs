//! Windows keeps `PATH` in the registry (the machine's and the user's), and a
//! process only reads it through the environment it inherited. An app that the
//! updater relaunched, or one started before a PATH change, keeps the old one,
//! and so does the engine it spawns and every thread's shell: `rc` was on the
//! user's PATH, but not on the PATH of the threads the app ran.
//!
//! [`refresh_process_path`] appends the registry's entries the inherited PATH
//! lacks, at start, before the engine is spawned. [`announce_environment_change`]
//! tells Explorer the user's environment changed after a setup step writes it,
//! as `setx` and System Properties do, so terminals opened from it see the change
//! without signing out.

/// `current` with every entry of `registry` (each a `;`-separated PATH) that it
/// does not already name appended, in order; `None` when nothing is missing.
/// Entries compare without case and trailing separators, as Windows does, and
/// the inherited entries keep their place and precedence.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn merged_path(current: &str, registry: &[&str]) -> Option<String> {
    let norm = |entry: &str| {
        entry
            .trim()
            .trim_end_matches(['\\', '/'])
            .to_ascii_lowercase()
    };
    let mut seen: Vec<String> = current
        .split(';')
        .map(norm)
        .filter(|entry| !entry.is_empty())
        .collect();
    let mut added: Vec<&str> = Vec::new();
    for entry in registry.iter().flat_map(|path| path.split(';')) {
        let key = norm(entry);
        if key.is_empty() || seen.contains(&key) {
            continue;
        }
        seen.push(key);
        added.push(entry.trim());
    }
    if added.is_empty() {
        return None;
    }
    let base = current.trim_end_matches(';');
    let tail = added.join(";");
    Some(if base.is_empty() {
        tail
    } else {
        format!("{base};{tail}")
    })
}

#[cfg(windows)]
mod sys {
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, WM_SETTINGCHANGE,
    };

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// A string value, with a `REG_EXPAND_SZ` one's `%VARIABLES%` expanded.
    fn read_string(root: HKEY, key: &str, name: &str) -> Option<String> {
        let key = wide(key);
        let name = wide(name);
        let mut bytes: u32 = 0;
        // SAFETY: the key and value names are NUL-terminated UTF-16 that outlive the call, and a
        // null data pointer asks only for the size, written to `bytes`.
        let status = unsafe {
            RegGetValueW(
                root,
                key.as_ptr(),
                name.as_ptr(),
                RRF_RT_REG_SZ,
                null_mut(),
                null_mut(),
                &mut bytes,
            )
        };
        if status != ERROR_SUCCESS || bytes == 0 {
            return None;
        }
        let mut buffer = vec![0u16; (bytes as usize).div_ceil(2)];
        let mut size = (buffer.len() * 2) as u32;
        // SAFETY: `buffer` holds `size` bytes, and the call writes at most that many.
        let status = unsafe {
            RegGetValueW(
                root,
                key.as_ptr(),
                name.as_ptr(),
                RRF_RT_REG_SZ,
                null_mut(),
                buffer.as_mut_ptr().cast(),
                &mut size,
            )
        };
        if status != ERROR_SUCCESS {
            return None;
        }
        let end = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
        Some(String::from_utf16_lossy(&buffer[..end]))
    }

    pub fn registry_paths() -> Vec<String> {
        [
            (
                HKEY_LOCAL_MACHINE,
                r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
            ),
            (HKEY_CURRENT_USER, "Environment"),
        ]
        .into_iter()
        .filter_map(|(root, key)| read_string(root, key, "Path"))
        .collect()
    }

    pub fn announce() {
        let area = wide("Environment");
        let mut result: usize = 0;
        // SAFETY: `area` is a NUL-terminated UTF-16 string that outlives the call, which waits at
        // most five seconds and skips a window that does not answer.
        unsafe {
            SendMessageTimeoutW(
                HWND_BROADCAST,
                WM_SETTINGCHANGE,
                0,
                area.as_ptr() as isize,
                SMTO_ABORTIFHUNG,
                5_000,
                &mut result,
            );
        }
    }
}

/// Appends the registry's PATH entries this process lacks to its own PATH, so
/// what it spawns finds what the user installed since the app was launched.
/// Nothing on macOS and Linux.
pub fn refresh_process_path() {
    #[cfg(windows)]
    {
        let registry = sys::registry_paths();
        let registry: Vec<&str> = registry.iter().map(String::as_str).collect();
        let current = std::env::var("PATH").unwrap_or_default();
        if let Some(next) = merged_path(&current, &registry) {
            std::env::set_var("PATH", next);
        }
    }
}

/// Tells Explorer and the other top-level windows that the user's environment
/// changed. Nothing on macOS and Linux.
pub fn announce_environment_change() {
    #[cfg(windows)]
    sys::announce();
}

#[cfg(test)]
mod tests {
    use super::merged_path;

    #[test]
    fn appends_only_the_entries_the_inherited_path_lacks() {
        assert_eq!(
            merged_path(
                r"C:\Windows;C:\Tools",
                &[
                    r"C:\Windows;C:\Git\cmd",
                    r"C:\Users\u\AppData\Local\RustCode"
                ],
            )
            .as_deref(),
            Some(r"C:\Windows;C:\Tools;C:\Git\cmd;C:\Users\u\AppData\Local\RustCode"),
        );
    }

    #[test]
    fn compares_entries_without_case_or_trailing_separators() {
        assert_eq!(
            merged_path(r"C:\Windows\;c:\tools", &[r"c:\windows;C:\Tools\"]),
            None
        );
    }

    #[test]
    fn skips_empty_entries_and_repeats_within_the_registry() {
        assert_eq!(
            merged_path(r"C:\A;", &[r";C:\B;;", r"C:\b"]).as_deref(),
            Some(r"C:\A;C:\B"),
        );
    }

    #[test]
    fn an_empty_inherited_path_takes_the_registry_as_it_is() {
        assert_eq!(
            merged_path("", &[r"C:\A", r"C:\B"]).as_deref(),
            Some(r"C:\A;C:\B")
        );
    }

    #[test]
    fn nothing_to_add_answers_none() {
        assert_eq!(merged_path(r"C:\A", &[]), None);
        assert_eq!(merged_path(r"C:\A", &[r"c:\a\"]), None);
    }
}
