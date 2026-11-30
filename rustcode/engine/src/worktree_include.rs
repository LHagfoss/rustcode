//! Copy gitignored files listed in `.worktreeinclude` from a repository checkout
//! into a newly created worktree.
//!
//! `.worktreeinclude` uses standard gitignore syntax. Only files that both match
//! `.worktreeinclude` and are ignored by Git are copied, so tracked files and
//! non-ignored working files are never touched and large ignored trees such as
//! `node_modules/` or `target/` are skipped unless a pattern targets them.

use std::collections::BTreeSet;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

/// Relative filename at the source checkout root controlling copied ignored files.
pub(crate) const INCLUDE_FILE: &str = ".worktreeinclude";

const GIT_TIMEOUT: Duration = Duration::from_secs(30);
const COMMAND_LINE_BATCH_CHARS: usize = 16_000;
const GIT_SAFE_CONFIG_ARGS: &[&str] = &[
    "-c",
    "core.fsmonitor=false",
    "-c",
    "safe.bareRepository=explicit",
];

/// Files handled during a `.worktreeinclude` copy pass.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct CopySummary {
    pub copied: Vec<String>,
    pub skipped: Vec<String>,
}

/// Copy gitignored files matching `<source>/.worktreeinclude` into `worktree`.
pub(crate) fn copy_included_files(source: &Path, worktree: &Path) -> Result<CopySummary, String> {
    let include_path = source.join(INCLUDE_FILE);
    if !include_path.is_file() {
        return Ok(CopySummary::default());
    }

    let candidates = find_included_files(source, &include_path)?;
    if candidates.is_empty() {
        return Ok(CopySummary::default());
    }

    let ignored = check_ignore(source, &[], &candidates)?;
    if ignored.is_empty() {
        return Ok(CopySummary::default());
    }

    let canonical_source = std::fs::canonicalize(source)
        .map_err(|error| format!("canonicalize source checkout failed: {error}"))?;

    let mut summary = CopySummary::default();
    for rel in ignored {
        let Some(rel_path) = safe_relative_path(&rel) else {
            summary.skipped.push(rel);
            continue;
        };

        let src_path = source.join(&rel_path);
        let dest_path = worktree.join(&rel_path);
        if dest_path.symlink_metadata().is_ok() {
            summary.skipped.push(rel);
            continue;
        }

        let Ok(meta) = std::fs::symlink_metadata(&src_path) else {
            summary.skipped.push(rel);
            continue;
        };
        if meta.file_type().is_dir() {
            summary.skipped.push(rel);
            continue;
        }
        if meta.file_type().is_symlink() {
            let Ok(resolved) = std::fs::canonicalize(&src_path) else {
                summary.skipped.push(rel);
                continue;
            };
            if !resolved.starts_with(&canonical_source) || !resolved.is_file() {
                summary.skipped.push(rel);
                continue;
            }
        }

        if let Some(parent) = dest_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| format!("create parent directory for '{rel}' failed: {error}"))?;
        }
        std::fs::copy(&src_path, &dest_path)
            .map_err(|error| format!("copy '{rel}' into worktree failed: {error}"))?;
        summary.copied.push(rel);
    }

    summary.copied.sort();
    summary.skipped.sort();
    Ok(summary)
}

fn safe_relative_path(raw: &str) -> Option<PathBuf> {
    let path = Path::new(raw);
    if path.is_absolute() {
        return None;
    }
    let mut clean = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Normal(part) => clean.push(part),
            _ => return None,
        }
    }
    if clean.as_os_str().is_empty() {
        return None;
    }
    Some(clean)
}

fn find_included_files(source: &Path, include_path: &Path) -> Result<Vec<String>, String> {
    let listed = git_bytes(
        source,
        &[
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "-z",
        ],
        None,
    )?;
    let ignored = split_nul(&listed);
    if ignored.is_empty() {
        return Ok(Vec::new());
    }

    let ignore_case = source_ignores_case(source);
    let include_text = std::fs::read_to_string(include_path)
        .map_err(|error| format!("read {INCLUDE_FILE} failed: {error}"))?;
    let patterns = parse_patterns(&include_text);

    let matched: BTreeSet<String> = match_include_patterns(include_path, &ignored, ignore_case)?
        .into_iter()
        .collect();

    let mut result: BTreeSet<String> = ignored
        .iter()
        .filter(|entry| !entry.ends_with('/') && matched.contains(entry.as_str()))
        .cloned()
        .collect();

    let ignored_dirs: Vec<String> = ignored
        .into_iter()
        .filter(|entry| entry.ends_with('/'))
        .collect();
    if ignored_dirs.is_empty() {
        return Ok(result.into_iter().collect());
    }

    let whole_ignored_dirs = check_ignore(source, &[], &ignored_dirs)?;
    let mut searched = BTreeSet::new();
    for directory in whole_ignored_dirs {
        if matched.contains(&directory) {
            searched.insert(directory);
            continue;
        }
        for pattern in &patterns {
            if let Some(inside) = searched_path_inside(pattern, &directory, ignore_case) {
                searched.insert(inside);
            }
        }
    }

    if searched.is_empty() {
        return Ok(result.into_iter().collect());
    }

    let pathspec_prefix = if ignore_case {
        ":(literal,icase)"
    } else {
        ":(literal)"
    };
    let pathspecs: Vec<String> = searched
        .into_iter()
        .map(|path| format!("{pathspec_prefix}{path}"))
        .collect();

    let exclude_arg = format!("--exclude-from={INCLUDE_FILE}");
    for batch in command_line_batches(&pathspecs) {
        let mut args: Vec<&str> = vec![
            "ls-files",
            "--others",
            "--ignored",
            exclude_arg.as_str(),
            "-z",
            "--",
        ];
        for spec in &batch {
            args.push(spec.as_str());
        }
        let nested = git_bytes(source, &args, None)?;
        for entry in split_nul(&nested) {
            if !entry.ends_with('/') {
                result.insert(entry);
            }
        }
    }

    Ok(result.into_iter().collect())
}

fn match_include_patterns(
    include_path: &Path,
    entries: &[String],
    ignore_case: bool,
) -> Result<Vec<String>, String> {
    let scratch = tempfile::Builder::new()
        .prefix("rustcode-worktree-include-")
        .tempdir()
        .map_err(|error| format!("create scratch dir failed: {error}"))?;
    let _ = git_bytes(scratch.path(), &["init", "-q", "--template="], None)?;

    let absolute_include = if include_path.is_absolute() {
        include_path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(include_path))
            .unwrap_or_else(|_| include_path.to_path_buf())
    };
    let excludes_arg = format!("core.excludesFile={}", absolute_include.display());
    let ignore_case_arg = format!("core.ignoreCase={ignore_case}");
    check_ignore(
        scratch.path(),
        &["-c", &excludes_arg, "-c", &ignore_case_arg],
        entries,
    )
}

fn source_ignores_case(source: &Path) -> bool {
    match git_run(source, &["config", "--type=bool", "core.ignoreCase"], None) {
        Ok((0, stdout, _)) => String::from_utf8_lossy(&stdout).trim() == "true",
        _ => false,
    }
}

fn check_ignore(dir: &Path, prefix_args: &[&str], paths: &[String]) -> Result<Vec<String>, String> {
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let mut input = Vec::new();
    for path in paths {
        input.extend_from_slice(b"./");
        input.extend_from_slice(path.as_bytes());
        input.push(0);
    }

    let mut args = Vec::with_capacity(prefix_args.len() + 3);
    args.extend_from_slice(prefix_args);
    args.extend_from_slice(&["check-ignore", "--stdin", "-z"]);

    let (code, stdout, stderr) = git_run(dir, &args, Some(&input))?;
    match code {
        0 => Ok(split_nul(&stdout)
            .into_iter()
            .map(|entry| entry.strip_prefix("./").unwrap_or(&entry).to_owned())
            .collect()),
        1 => Ok(Vec::new()),
        _ => Err(String::from_utf8_lossy(&stderr).trim().to_owned()),
    }
}

fn git_bytes(dir: &Path, args: &[&str], stdin_bytes: Option<&[u8]>) -> Result<Vec<u8>, String> {
    let (code, stdout, stderr) = git_run(dir, args, stdin_bytes)?;
    if code == 0 {
        Ok(stdout)
    } else {
        Err(String::from_utf8_lossy(&stderr).trim().to_owned())
    }
}

fn git_run(
    dir: &Path,
    args: &[&str],
    stdin_bytes: Option<&[u8]>,
) -> Result<(i32, Vec<u8>, Vec<u8>), String> {
    let mut command = crate::platform::command("git");
    command
        .arg("-C")
        .arg(dir)
        .args(GIT_SAFE_CONFIG_ARGS)
        .args(args)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(if stdin_bytes.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = command
        .spawn()
        .map_err(|error| format!("git did not start: {error}"))?;

    let writer = match (stdin_bytes, child.stdin.take()) {
        (Some(bytes), Some(mut pipe)) => {
            let owned = bytes.to_vec();
            Some(std::thread::spawn(move || {
                let _ = pipe.write_all(&owned);
            }))
        }
        _ => None,
    };

    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    let out = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(pipe) = stdout.as_mut() {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });
    let err = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(pipe) = stderr.as_mut() {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + GIT_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("git {} timed out", args.first().unwrap_or(&"")));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(3)),
            Err(error) => return Err(error.to_string()),
        }
    };

    if let Some(handle) = writer {
        let _ = handle.join();
    }
    let stdout = out.join().unwrap_or_default();
    let stderr = err.join().unwrap_or_default();
    Ok((status.code().unwrap_or(-1), stdout, stderr))
}

fn split_nul(bytes: &[u8]) -> Vec<String> {
    bytes
        .split(|&b| b == 0)
        .filter(|slice| !slice.is_empty())
        .map(|slice| String::from_utf8_lossy(slice).into_owned())
        .collect()
}

fn parse_patterns(contents: &str) -> Vec<String> {
    let trimmed = contents.strip_prefix('\u{FEFF}').unwrap_or(contents);
    trimmed
        .lines()
        .map(|line| line.trim_end_matches([' ', '\t', '\r']))
        .filter(|line| !line.is_empty() && !line.starts_with('#') && !line.starts_with('!'))
        .map(ToOwned::to_owned)
        .collect()
}

fn command_line_batches(args: &[String]) -> Vec<Vec<String>> {
    let mut batches = Vec::new();
    let mut current = Vec::new();
    let mut length = 0usize;
    for arg in args {
        if !current.is_empty() && length + arg.len() + 1 > COMMAND_LINE_BATCH_CHARS {
            batches.push(current);
            current = Vec::new();
            length = 0;
        }
        length += arg.len() + 1;
        current.push(arg.clone());
    }
    if !current.is_empty() {
        batches.push(current);
    }
    batches
}

fn path_depth(text: &str) -> usize {
    text.trim_end_matches('/').split('/').count()
}

fn fold_ascii_case(text: &str, ignore_case: bool) -> String {
    if ignore_case {
        text.to_ascii_lowercase()
    } else {
        text.to_owned()
    }
}

/// Narrowest path inside `raw_directory` that could hold matches for `pattern`.
fn searched_path_inside(pattern: &str, raw_directory: &str, ignore_case: bool) -> Option<String> {
    let path = fold_ascii_case(pattern.strip_prefix('/').unwrap_or(pattern), ignore_case);
    let directory = fold_ascii_case(raw_directory, ignore_case);
    if path_depth(&path) < 2 {
        return None;
    }
    if !path.contains("**") && path_depth(&directory) >= path_depth(&path) {
        return None;
    }
    let glob_at = path.find(['*', '?', '[', '\\']);
    let literal = match glob_at {
        Some(index) => &path[..index],
        None => path.as_str(),
    };
    if !literal.starts_with(&directory) && !directory.starts_with(literal) {
        return None;
    }
    let searched = match glob_at {
        None => literal,
        Some(_) => match literal.rfind('/') {
            Some(slash) => &literal[..=slash],
            None => "",
        },
    };
    if searched.len() > directory.len() {
        Some(searched.to_owned())
    } else {
        Some(directory)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn init_repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let _ = git_bytes(dir.path(), &["init", "-q"], None).unwrap();
        let _ = git_bytes(
            dir.path(),
            &["config", "user.email", "test@example.com"],
            None,
        )
        .unwrap();
        let _ = git_bytes(dir.path(), &["config", "user.name", "Test User"], None).unwrap();
        std::fs::write(dir.path().join("README.md"), "hello\n").unwrap();
        let _ = git_bytes(dir.path(), &["add", "README.md"], None).unwrap();
        let _ = git_bytes(dir.path(), &["commit", "-q", "-m", "initial"], None).unwrap();
        dir
    }

    #[test]
    fn returns_empty_without_include_file() {
        let repo = init_repo();
        let worktree = tempfile::tempdir().unwrap();
        std::fs::write(repo.path().join(".gitignore"), ".env\n").unwrap();
        std::fs::write(repo.path().join(".env"), "SECRET=1\n").unwrap();

        let summary = copy_included_files(repo.path(), worktree.path()).unwrap();
        assert!(summary.copied.is_empty());
        assert!(summary.skipped.is_empty());
        assert!(!worktree.path().join(".env").exists());
    }

    #[test]
    fn copies_only_gitignored_files_matching_include_file() {
        let repo = init_repo();
        let worktree = tempfile::tempdir().unwrap();
        std::fs::write(
            repo.path().join(".gitignore"),
            ".env\n.env.local\nconfig/local.json\nignored-other.txt\n",
        )
        .unwrap();
        std::fs::write(
            repo.path().join(".worktreeinclude"),
            "# local secrets\n.env\n.env.local\nconfig/*.json\nREADME.md\nuntracked.txt\n",
        )
        .unwrap();

        std::fs::write(repo.path().join(".env"), "API=123\n").unwrap();
        std::fs::write(repo.path().join(".env.local"), "LOCAL=1\n").unwrap();
        std::fs::create_dir_all(repo.path().join("config")).unwrap();
        std::fs::write(repo.path().join("config/local.json"), "{\"ok\":true}\n").unwrap();
        std::fs::write(repo.path().join("ignored-other.txt"), "skip me\n").unwrap();
        std::fs::write(repo.path().join("untracked.txt"), "not ignored\n").unwrap();

        let summary = copy_included_files(repo.path(), worktree.path()).unwrap();
        assert_eq!(
            summary.copied,
            vec![".env", ".env.local", "config/local.json"]
        );
        assert!(summary.skipped.is_empty());
        assert_eq!(
            std::fs::read_to_string(worktree.path().join(".env")).unwrap(),
            "API=123\n"
        );
        assert_eq!(
            std::fs::read_to_string(worktree.path().join("config/local.json")).unwrap(),
            "{\"ok\":true}\n"
        );
        assert!(!worktree.path().join("ignored-other.txt").exists());
        assert!(!worktree.path().join("untracked.txt").exists());
        assert!(!worktree.path().join("README.md").exists());
    }

    #[test]
    fn skips_files_already_existing_in_worktree() {
        let repo = init_repo();
        let worktree = tempfile::tempdir().unwrap();
        std::fs::write(repo.path().join(".gitignore"), ".env\n").unwrap();
        std::fs::write(repo.path().join(".worktreeinclude"), ".env\n").unwrap();
        std::fs::write(repo.path().join(".env"), "FROM_SOURCE\n").unwrap();
        std::fs::write(worktree.path().join(".env"), "KEEP_EXISTING\n").unwrap();

        let summary = copy_included_files(repo.path(), worktree.path()).unwrap();
        assert!(summary.copied.is_empty());
        assert_eq!(summary.skipped, vec![".env"]);
        assert_eq!(
            std::fs::read_to_string(worktree.path().join(".env")).unwrap(),
            "KEEP_EXISTING\n"
        );
    }

    #[test]
    fn searches_targeted_ignored_directories_and_respects_negation() {
        let repo = init_repo();
        let worktree = tempfile::tempdir().unwrap();
        std::fs::write(repo.path().join(".gitignore"), "secrets/\nnode_modules/\n").unwrap();
        std::fs::write(
            repo.path().join(".worktreeinclude"),
            "secrets/**\n!secrets/skip.key\n",
        )
        .unwrap();

        std::fs::create_dir_all(repo.path().join("secrets/nested")).unwrap();
        std::fs::write(repo.path().join("secrets/dev.key"), "DEV\n").unwrap();
        std::fs::write(repo.path().join("secrets/nested/api.key"), "NESTED\n").unwrap();
        std::fs::write(repo.path().join("secrets/skip.key"), "NOPE\n").unwrap();

        std::fs::create_dir_all(repo.path().join("node_modules/pkg")).unwrap();
        std::fs::write(repo.path().join("node_modules/pkg/index.js"), "ignored\n").unwrap();

        let summary = copy_included_files(repo.path(), worktree.path()).unwrap();
        assert_eq!(
            summary.copied,
            vec!["secrets/dev.key", "secrets/nested/api.key"]
        );
        assert!(!worktree.path().join("secrets/skip.key").exists());
        assert!(!worktree.path().join("node_modules").exists());
    }

    #[test]
    fn searched_path_inside_narrows_directory_traversal() {
        assert_eq!(
            searched_path_inside("apps/web/.env*", "apps/", false),
            Some("apps/web/".to_owned())
        );
        assert_eq!(searched_path_inside(".env", "node_modules/", false), None);
        assert_eq!(
            searched_path_inside("apps/web/.env", "apps/web/deep/", false),
            None
        );
        assert_eq!(
            searched_path_inside("apps/**/.env", "apps/web/", false),
            Some("apps/web/".to_owned())
        );
    }

    #[cfg(unix)]
    #[test]
    fn handles_literal_paths_with_pathspec_like_names() {
        let repo = init_repo();
        let worktree = tempfile::tempdir().unwrap();
        std::fs::write(repo.path().join(".gitignore"), ":(literal).env\n").unwrap();
        std::fs::write(repo.path().join(".worktreeinclude"), ":(literal).env\n").unwrap();
        std::fs::write(repo.path().join(":(literal).env"), "OK\n").unwrap();

        let summary = copy_included_files(repo.path(), worktree.path()).unwrap();
        assert_eq!(summary.copied, vec![":(literal).env"]);
        assert_eq!(
            std::fs::read_to_string(worktree.path().join(":(literal).env")).unwrap(),
            "OK\n"
        );
    }

    #[cfg(unix)]
    #[test]
    fn skips_symlinks_escaping_source_checkout() {
        let repo = init_repo();
        let worktree = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let secret = outside.path().join("outside.txt");
        std::fs::write(&secret, "OUTSIDE\n").unwrap();

        std::fs::write(repo.path().join(".gitignore"), ".env\n").unwrap();
        std::fs::write(repo.path().join(".worktreeinclude"), ".env\n").unwrap();
        std::os::unix::fs::symlink(&secret, repo.path().join(".env")).unwrap();

        let summary = copy_included_files(repo.path(), worktree.path()).unwrap();
        assert!(summary.copied.is_empty());
        assert_eq!(summary.skipped, vec![".env"]);
        assert!(!worktree.path().join(".env").exists());
    }
}
