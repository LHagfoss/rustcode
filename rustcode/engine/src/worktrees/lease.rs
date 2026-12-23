use super::WorktreeError;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::path::Path;

fn acquire(path: &Path, exclusive: bool) -> Result<File, WorktreeError> {
    let dir = super::root()
        .ok_or_else(|| WorktreeError::failed("no config directory"))?
        .join(".leases");
    let failed = |e: std::io::Error| {
        WorktreeError::failed(format!("cannot protect {}: {e}", path.display()))
    };
    std::fs::create_dir_all(&dir).map_err(failed)?;
    let key = Sha256::digest(path.as_os_str().as_encoded_bytes());
    let file = File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join(format!("{key:x}")))
        .map_err(failed)?;
    let lock = if exclusive {
        fs2::FileExt::try_lock_exclusive(&file)
    } else {
        fs2::FileExt::try_lock_shared(&file)
    };
    lock.map_err(|e| WorktreeError {
        reason: "active",
        message: format!(
            "{} is in use. Retry after the other operation finishes ({e}).",
            path.display()
        ),
    })?;
    Ok(file)
}

pub(crate) fn editing(cwd: &Path) -> Result<Option<File>, String> {
    let Ok(path) = cwd.canonicalize() else {
        if super::root().is_some_and(|root| cwd.starts_with(root)) {
            return Err("Worktree unavailable. Reopen this thread.".into());
        }
        return Ok(None);
    };
    let Some(top) = path.ancestors().find(|dir| dir.join(".git").exists()) else {
        return Ok(None);
    };
    let lease = acquire(top, false).map_err(|e| e.message)?;
    if !top.join(".git").exists() {
        return Err("The checkout changed. Reopen this thread.".into());
    }
    Ok(Some(lease))
}

pub(crate) fn exclusive(path: &Path) -> Result<File, WorktreeError> {
    let canonical = path
        .canonicalize()
        .map_err(|e| WorktreeError::failed(e.to_string()))?;
    acquire(&canonical, true)
}

#[test]
fn turns_share_a_checkout_but_removal_and_restore_need_it_idle() {
    let (_dir, repo) = super::tests::repo();
    let nested = repo.join("nested");
    std::fs::create_dir(&nested).unwrap();
    let a = editing(&nested).unwrap().unwrap();
    let b = editing(&repo).unwrap().unwrap();
    assert_eq!(exclusive(&repo).unwrap_err().reason, "active");
    drop(a);
    assert!(exclusive(&repo).is_err());
    drop(b);
    let change = exclusive(&repo).unwrap();
    assert!(editing(&nested).is_err());
    drop(change);
    assert!(editing(&repo).unwrap().is_some());
}
