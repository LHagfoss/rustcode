//! Making room for a Windows update's `rc.exe`.
//!
//! Windows locks a running program's file, and the background server
//! (`rc server run`) and remote gateway (`rc remote serve`) keep running the
//! bundled `rc.exe` after the app quits. The silent NSIS setup then cannot
//! write the new one and keeps the old engine without a word: the app updated
//! while every engine method added since stayed missing. Renaming a running
//! program is allowed, so the updater moves `rc.exe` aside first, the setup
//! writes the new one, and the next start restarts the server onto it once it
//! is idle (`service::catch_up_after_update`). That start also deletes the
//! copies moved aside, or puts one back when the setup never wrote a new
//! `rc.exe`.

use std::path::{Path, PathBuf};

const SIDECAR: &str = "rc.exe";
const ASIDE_PREFIX: &str = "rc.updating-";
const ASIDE_SUFFIX: &str = ".exe";
const ASIDE_SLOTS: u32 = 16;

/// The folder the app and its bundled `rc.exe` are installed in.
fn install_dir() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()?
        .parent()
        .map(Path::to_path_buf)
}

fn is_aside(name: &str) -> bool {
    name.starts_with(ASIDE_PREFIX) && name.ends_with(ASIDE_SUFFIX)
}

/// Renames `dir`'s `rc.exe` to a free `rc.updating-<n>.exe`, deleting an
/// older one in that slot when nothing runs it any more. `None` when there is
/// no `rc.exe` to move.
fn move_aside(dir: &Path) -> std::io::Result<Option<PathBuf>> {
    let sidecar = dir.join(SIDECAR);
    if !sidecar.is_file() {
        return Ok(None);
    }
    for slot in 0..ASIDE_SLOTS {
        let aside = dir.join(format!("{ASIDE_PREFIX}{slot}{ASIDE_SUFFIX}"));
        if aside.exists() && std::fs::remove_file(&aside).is_err() {
            continue;
        }
        std::fs::rename(&sidecar, &aside)?;
        return Ok(Some(aside));
    }
    Err(std::io::Error::other(
        "every slot for the old rc.exe is still in use",
    ))
}

/// After an update: puts the newest copy moved aside back when there is no
/// `rc.exe` (the setup failed), then deletes the rest. A copy a running
/// server still holds stays until a later start.
fn settle(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut aside: Vec<(std::time::SystemTime, PathBuf)> = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.file_name().to_str().is_some_and(is_aside))
        .map(|entry| {
            let modified = entry
                .metadata()
                .and_then(|meta| meta.modified())
                .unwrap_or(std::time::UNIX_EPOCH);
            (modified, entry.path())
        })
        .collect();
    aside.sort();
    let sidecar = dir.join(SIDECAR);
    if !sidecar.exists() {
        if let Some((_, newest)) = aside.pop() {
            if let Err(error) = std::fs::rename(&newest, &sidecar) {
                eprintln!("[update] could not put {} back: {error}", newest.display());
            }
        }
    }
    for (_, path) in aside {
        let _ = std::fs::remove_file(path);
    }
}

/// Runs the Windows setup with the bundled `rc.exe` moved aside, and moves it
/// back when the setup did not start.
pub fn install_with_sidecar_aside(run: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    let Some(dir) = install_dir() else {
        return run();
    };
    let aside = move_aside(&dir).unwrap_or_else(|error| {
        eprintln!("[update] could not move rc.exe aside: {error}");
        None
    });
    let result = run();
    if let (Err(_), Some(aside)) = (&result, aside) {
        let _ = std::fs::rename(aside, dir.join(SIDECAR));
    }
    result
}

/// At start, before the engine is resolved: tidies what an update left in the
/// install folder.
pub fn settle_after_update() {
    if !cfg!(windows) {
        return;
    }
    if let Some(dir) = install_dir() {
        settle(&dir);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("rc-sidecar-swap-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn the_sidecar_is_moved_aside_so_the_setup_can_write_a_new_one() {
        let dir = Scratch::new("moved");
        std::fs::write(dir.path().join(SIDECAR), "old").unwrap();
        let aside = move_aside(dir.path()).unwrap().unwrap();
        assert_eq!(std::fs::read_to_string(&aside).unwrap(), "old");
        assert!(!dir.path().join(SIDECAR).exists());

        std::fs::write(dir.path().join(SIDECAR), "new").unwrap();
        settle(dir.path());
        assert_eq!(names(dir.path()), [SIDECAR]);
        assert_eq!(
            std::fs::read_to_string(dir.path().join(SIDECAR)).unwrap(),
            "new"
        );
    }

    #[test]
    fn a_setup_that_wrote_nothing_gets_the_old_sidecar_back() {
        let dir = Scratch::new("failed");
        std::fs::write(dir.path().join(SIDECAR), "old").unwrap();
        move_aside(dir.path()).unwrap();
        settle(dir.path());
        assert_eq!(names(dir.path()), [SIDECAR]);
        assert_eq!(
            std::fs::read_to_string(dir.path().join(SIDECAR)).unwrap(),
            "old"
        );
    }

    #[test]
    fn no_sidecar_moves_nothing_and_other_files_stay() {
        let dir = Scratch::new("none");
        std::fs::write(dir.path().join("rustcode-desktop.exe"), "app").unwrap();
        assert!(move_aside(dir.path()).unwrap().is_none());
        settle(dir.path());
        assert_eq!(names(dir.path()), ["rustcode-desktop.exe"]);
    }

    #[test]
    fn only_copies_moved_aside_are_tidied() {
        assert!(is_aside("rc.updating-3.exe"));
        assert!(!is_aside("rc.exe"));
        assert!(!is_aside("rustcode.exe"));
    }
}
