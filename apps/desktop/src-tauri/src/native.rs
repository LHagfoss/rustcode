//! Native helpers behind narrow, validated commands.

use serde::Serialize;
use std::path::{Path, PathBuf};

/// Harness tools whose own login may be started in Terminal. Anything else is
/// refused, so a compromised page cannot run arbitrary commands.
const LOGIN_TOOLS: &[&str] = &[
    "codex",
    "claude",
    "gemini",
    "opencode",
    "claude-agent-acp",
    "codex-acp",
    "gh",
    "rc",
    "rustcode",
    "agent",
    "pi",
    "perch",
];

fn is_known_login_tool(tool: &str) -> bool {
    LOGIN_TOOLS.contains(&tool)
}

pub(crate) const MAX_DIFF_BYTES: usize = 2 * 1024 * 1024;
/// An untracked file's lines are counted up to this size; a larger one counts as binary, so a
/// stray log or build output is not read whole for a number.
const MAX_COUNTED_BYTES: u64 = 1024 * 1024;

pub(crate) fn absolute_dir(path: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(path);
    if !path.is_absolute() || !path.is_dir() {
        return Err(format!("Not a folder: {}", path.display()));
    }
    Ok(path)
}

#[tauri::command(async)]
pub fn open_url(url: String) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("https://")
        || lower.starts_with("http://")
        || lower.starts_with("mailto:"))
    {
        return Err("Only web and mail links open.".into());
    }
    open_with_system(&url)
}

/// Path a file manager should open or select for a reveal action.
///
/// macOS and Windows can select the requested item. On other systems, open a
/// directory itself, or the containing directory for a file.
fn reveal_target(path: &Path, can_select: bool) -> &Path {
    if can_select || path.is_dir() {
        path
    } else {
        path.parent().unwrap_or(path)
    }
}

#[cfg(target_os = "macos")]
fn open_with_system(target: &str) -> Result<(), String> {
    crate::process::command("open")
        .arg(target)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "windows")]
fn open_with_system(target: &str) -> Result<(), String> {
    crate::process::command("explorer")
        .arg(target)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn open_with_system(target: &str) -> Result<(), String> {
    crate::process::command("xdg-open")
        .arg(target)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn reveal_path(path: String) -> Result<(), String> {
    let requested = expand_home(&path);
    if !requested.is_absolute() {
        return Err("Not an absolute path.".into());
    }
    // A vanished screenshot still has a folder the user can inspect.
    let path = requested
        .ancestors()
        .find(|p| p.exists())
        .ok_or("No such folder.")?
        .to_path_buf();
    #[cfg(target_os = "macos")]
    {
        crate::process::command("open")
            .arg("-R")
            .arg(reveal_target(&path, true))
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(target_os = "windows")]
    {
        crate::process::command("explorer")
            .arg(format!("/select,{}", reveal_target(&path, true).display()))
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Could not open Explorer: {e}"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        open_with_system(&reveal_target(&path, false).display().to_string())
    }
}

#[cfg(target_os = "windows")]
fn interactive_command(program: &str) -> std::process::Command {
    use std::os::windows::process::CommandExt;
    let mut command = std::process::Command::new(program);
    command.creation_flags(0x0000_0010); // CREATE_NEW_CONSOLE
    command
}

/// POSIX single-quote a word for a shell command line.
fn shell_quote(word: &str) -> String {
    if !word.is_empty()
        && word
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "@%+=:,./-_".contains(c))
    {
        word.to_string()
    } else {
        format!("'{}'", word.replace('\'', r"'\''"))
    }
}

/// The environment a harness login may run with: only the variable naming the
/// login's own directory (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`).
const LOGIN_ENV: &[&str] = &["CLAUDE_CONFIG_DIR", "CODEX_HOME"];

/// Runs a harness's own login command in a new Terminal window, where the
/// user signs in directly with the harness. `env` is the login's directory,
/// for an account added in RustCode: it is validated here and prefixed to the
/// command, never run through a shell of its own. RustCode never sees the
/// result.
#[tauri::command(async)]
pub fn open_login_terminal(
    command: Vec<String>,
    env: Option<Vec<(String, String)>>,
) -> Result<(), String> {
    let tool = command.first().ok_or("No command.")?;
    if !is_known_login_tool(tool) {
        return Err(format!("{tool} is not a known harness login."));
    }
    if command.iter().any(|w| w.contains('\n') || w.contains('\r')) {
        return Err("Invalid command.".into());
    }
    let env = env.unwrap_or_default();
    for (key, value) in &env {
        if !LOGIN_ENV.contains(&key.as_str()) {
            return Err(format!("{key} is not a harness login directory."));
        }
        if value.contains('\n') || value.contains('\r') {
            return Err("Invalid environment.".into());
        }
    }
    launch_in_terminal(&command, &env)
}

/// Opens a new terminal window running `command` with `env` prefixed. Callers
/// validate both first: this runs exactly what it is given.
pub(crate) fn launch_in_terminal(
    command: &[String],
    env: &[(String, String)],
) -> Result<(), String> {
    let line = login_line(command, env);
    #[cfg(target_os = "macos")]
    {
        // AppleScript string: escape backslashes and quotes.
        let script = format!(
            "tell application \"Terminal\"\nactivate\ndo script \"{}\"\nend tell",
            line.replace('\\', "\\\\").replace('"', "\\\"")
        );
        crate::process::command("osascript")
            .arg("-e")
            .arg(script)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(target_os = "windows")]
    {
        let quote = |word: &str| format!("'{}'", word.replace('\'', "''"));
        let mut script = String::new();
        for (key, value) in env {
            script.push_str(&format!("$env:{key} = {}; ", quote(value)));
        }
        script.push_str("& ");
        script.push_str(
            &command
                .iter()
                .map(|word| quote(word))
                .collect::<Vec<_>>()
                .join(" "),
        );
        let _ = line;
        interactive_command("powershell.exe")
            .args(["-NoExit", "-Command", &script])
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Could not open PowerShell: {e}"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = line;
        let mut args: Vec<String> = env
            .iter()
            .map(|(key, value)| format!("{key}={value}"))
            .collect();
        args.extend(command.iter().cloned());
        for terminal in ["x-terminal-emulator", "gnome-terminal", "konsole"] {
            let separator = if terminal == "gnome-terminal" {
                "--"
            } else {
                "-e"
            };
            if crate::process::command(terminal)
                .arg(separator)
                .arg("env")
                .args(&args)
                .spawn()
                .is_ok()
            {
                return Ok(());
            }
        }
        Err(
            "Could not open a terminal; install a supported terminal or copy the command instead."
                .into(),
        )
    }
}

/// The shell line a login runs: quoted environment assignments, then the
/// quoted command.
fn login_line(command: &[String], env: &[(String, String)]) -> String {
    let mut words: Vec<String> = env
        .iter()
        .map(|(key, value)| format!("{key}={}", shell_quote(value)))
        .collect();
    words.extend(command.iter().map(|word| shell_quote(word)));
    words.join(" ")
}

#[derive(Serialize)]
#[cfg_attr(test, derive(Debug, PartialEq))]
pub struct FileChange {
    path: String,
    status: String,
    #[serde(rename = "oldPath", skip_serializing_if = "Option::is_none")]
    old_path: Option<String>,
    added: u64,
    removed: u64,
    binary: bool,
}

#[derive(Serialize)]
pub struct GitChanges {
    pub(crate) branch: Option<String>,
    pub(crate) files: Vec<FileChange>,
    pub(crate) diff: String,
}

pub(crate) fn git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let out = crate::process::command("git")
        .arg("-C")
        .arg(cwd)
        .args(["-c", "core.quotepath=off"])
        .args(args)
        .output()
        .map_err(|e| format!("Could not run git: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// A ref or commit the webview names as the base of a branch diff: no
/// option-like or odd characters, and it must resolve to a commit.
pub(crate) fn valid_base(base: &str) -> bool {
    !base.is_empty()
        && base.len() <= 200
        && !base.starts_with('-')
        && !base.contains("..")
        && base
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._/@~^-".contains(c))
}

/// How many files `@` references choose from.
const MAX_PROJECT_FILES: usize = 20_000;

/// The project's files for `@` references, as git sees them: tracked and
/// untracked, without what it ignores. Paths are relative to `cwd`.
#[tauri::command(async)]
pub fn project_files(cwd: String) -> Result<Vec<String>, String> {
    let cwd = absolute_dir(&cwd)?;
    let listed = git(&cwd, &["ls-files", "-co", "--exclude-standard"])?;
    Ok(listed
        .lines()
        .take(MAX_PROJECT_FILES)
        .map(str::to_owned)
        .collect())
}

/// An untracked file's text, or None for a binary file, one over
/// [`MAX_COUNTED_BYTES`] (checked before reading) or one that cannot be read.
fn untracked_text(path: &Path) -> Option<String> {
    if std::fs::metadata(path).ok()?.len() > MAX_COUNTED_BYTES {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    (!bytes.contains(&0)).then(|| String::from_utf8_lossy(&bytes).into_owned())
}

/// A new file as the unified diff that adds each of its lines, which `git diff`
/// leaves out for a file git does not track yet.
fn added_file_patch(path: &str, text: &str) -> String {
    let mut out = format!(
        "diff --git a/{path} b/{path}\nnew file mode 100644\n--- /dev/null\n+++ b/{path}\n"
    );
    let lines: Vec<&str> = text.lines().collect();
    if lines.is_empty() {
        return out;
    }
    out.push_str(&format!("@@ -0,0 +1,{} @@\n", lines.len()));
    for line in lines {
        out.push('+');
        out.push_str(line);
        out.push('\n');
    }
    if !text.ends_with('\n') {
        out.push_str("\\ No newline at end of file\n");
    }
    out
}

/// The files `git diff -M <range>` changes, with their status, old path and
/// line counts (none for a binary file).
pub(crate) fn diff_files(cwd: &Path, range: &[&str]) -> Result<Vec<FileChange>, String> {
    let status = git(cwd, &[&["diff", "--name-status", "-M"], range].concat())?;
    let numstat = git(cwd, &[&["diff", "--numstat", "-M"], range].concat())?;
    let counts: Vec<(Option<u64>, Option<u64>)> = numstat
        .lines()
        .map(|l| {
            let mut parts = l.split('\t');
            (
                parts.next().and_then(|a| a.parse().ok()),
                parts.next().and_then(|r| r.parse().ok()),
            )
        })
        .collect();
    let mut files = Vec::new();
    for (i, line) in status.lines().enumerate() {
        let parts: Vec<&str> = line.split('\t').collect();
        let code = parts
            .first()
            .map(|c| c.chars().next().unwrap_or('M'))
            .unwrap_or('M');
        let (path, old_path) = match parts.as_slice() {
            [_, old, new] => (new.to_string(), Some(old.to_string())),
            [_, path] => (path.to_string(), None),
            _ => continue,
        };
        let (added, removed) = counts.get(i).copied().unwrap_or((None, None));
        files.push(FileChange {
            path,
            status: code.to_string(),
            old_path,
            added: added.unwrap_or(0),
            removed: removed.unwrap_or(0),
            binary: added.is_none(),
        });
    }
    Ok(files)
}

/// `git diff -M <range>`, cut to [`MAX_DIFF_BYTES`] on a character boundary.
pub(crate) fn capped_diff(cwd: &Path, range: &[&str]) -> Result<String, String> {
    let mut diff = git(cwd, &[&["diff", "--no-color", "-M"], range].concat())?;
    if diff.len() > MAX_DIFF_BYTES {
        let mut cut = MAX_DIFF_BYTES;
        while !diff.is_char_boundary(cut) {
            cut -= 1;
        }
        diff.truncate(cut);
    }
    Ok(diff)
}

/// Uncommitted changes against HEAD, plus untracked files. With `base`
/// (a worktree's base commit or branch), everything since the branch left
/// it: its commits and the working tree, against their merge base. With
/// `summary`, only the branch and the per-file counts: the diff body (up to
/// 2 MB over IPC) is left out for a caller that shows counts alone.
#[tauri::command(async)]
pub fn git_changes(
    cwd: String,
    base: Option<String>,
    summary: Option<bool>,
) -> Result<GitChanges, String> {
    let cwd = absolute_dir(&cwd)?;
    git(&cwd, &["rev-parse", "--is-inside-work-tree"])
        .map_err(|_| "This folder is not a git repository.".to_string())?;
    let branch = git(&cwd, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .map(|b| b.trim().to_string());
    let has_head = git(&cwd, &["rev-parse", "--verify", "HEAD"]).is_ok();
    let since = match base.as_deref() {
        Some(base) => {
            if !valid_base(base) {
                return Err("Not a valid base revision.".into());
            }
            let commit = format!("{base}^{{commit}}");
            git(&cwd, &["rev-parse", "--verify", "--quiet", &commit])
                .map_err(|_| format!("{base} is not a commit here."))?;
            Some(git(&cwd, &["merge-base", base, "HEAD"])?.trim().to_string())
        }
        None => None,
    };
    let base: Vec<&str> = match &since {
        Some(sha) => vec![sha.as_str()],
        None if has_head => vec!["HEAD"],
        None => vec![],
    };
    let base = base.as_slice();

    let mut files = diff_files(&cwd, base)?;
    let mut added_patches = Vec::new();
    for path in git(&cwd, &["ls-files", "--others", "--exclude-standard"])?.lines() {
        let text = untracked_text(&cwd.join(path));
        let lines = text
            .as_deref()
            .map(|t| t.bytes().filter(|b| *b == b'\n').count() as u64);
        if let (Some(text), false) = (&text, summary == Some(true)) {
            added_patches.push(added_file_patch(path, text));
        }
        files.push(FileChange {
            path: path.to_string(),
            status: "U".into(),
            old_path: None,
            added: lines.unwrap_or(0),
            removed: 0,
            binary: lines.is_none(),
        });
    }
    if summary == Some(true) {
        return Ok(GitChanges {
            branch,
            files,
            diff: String::new(),
        });
    }
    let mut diff = capped_diff(&cwd, base)?;
    for patch in added_patches {
        if diff.len() + patch.len() + 1 > MAX_DIFF_BYTES {
            break;
        }
        if !diff.is_empty() && !diff.ends_with('\n') {
            diff.push('\n');
        }
        diff.push_str(&patch);
    }
    Ok(GitChanges {
        branch,
        files,
        diff,
    })
}

/// Opens a Terminal window in an existing folder (a worktree's, from its
/// thread menu).
#[tauri::command(async)]
pub fn open_terminal_at(path: String) -> Result<(), String> {
    let path = absolute_dir(&path)?;
    #[cfg(target_os = "macos")]
    {
        crate::process::command("open")
            .args(["-a", "Terminal"])
            .arg(&path)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(target_os = "windows")]
    {
        for terminal in ["wt.exe", "cmd.exe"] {
            if interactive_command(terminal)
                .current_dir(&path)
                .spawn()
                .is_ok()
            {
                return Ok(());
            }
        }
        Err("Could not open Windows Terminal or Command Prompt.".into())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        for terminal in ["x-terminal-emulator", "gnome-terminal", "konsole"] {
            if crate::process::command(terminal)
                .current_dir(&path)
                .spawn()
                .is_ok()
            {
                return Ok(());
            }
        }
        Err("Could not open a supported terminal.".into())
    }
}

/// Whether the system's Reduce transparency setting is on, which the web
/// view does not report through `prefers-reduced-transparency`.
#[tauri::command(async)]
pub fn reduce_transparency() -> bool {
    #[cfg(target_os = "macos")]
    {
        crate::process::command("defaults")
            .args(["read", "com.apple.universalaccess", "reduceTransparency"])
            .output()
            .map(|out| String::from_utf8_lossy(&out.stdout).trim() == "1")
            .unwrap_or(false)
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

/// The engine refuses larger images (`MAX_ENCODED_IMAGE_LEN`).
const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;

/// An image file the composer attaches, as an ACP image block takes it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageFile {
    pub name: String,
    pub mime_type: String,
    pub data: String,
}

/// The MIME type the engine accepts for an image path, if any.
pub fn image_mime(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => return None,
    })
}

/// Read a dropped or picked image for the composer: an absolute path to a
/// PNG, JPEG, GIF or WebP file of at most 20 MB, nothing else.
#[tauri::command(async)]
pub fn read_image(path: String) -> Result<ImageFile, String> {
    use base64::Engine as _;
    let path = PathBuf::from(path);
    if !path.is_absolute() {
        return Err("Not an absolute path.".into());
    }
    let mime = image_mime(&path).ok_or("Only PNG, JPEG, GIF and WebP images attach as images.")?;
    let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("Not a file.".into());
    }
    if meta.len() > MAX_IMAGE_BYTES {
        return Err("Images must be 20 MB or smaller.".into());
    }
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    Ok(ImageFile {
        name: path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        mime_type: mime.into(),
        data: base64::engine::general_purpose::STANDARD.encode(bytes),
    })
}

fn downloads(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager as _;
    let dir = app.path().download_dir().map_err(|e| e.to_string())?;
    if !dir.is_absolute()
        || dir.parent().is_none()
        || app.path().home_dir().ok().as_ref() == Some(&dir)
    {
        return Err("No separate Downloads folder configured.".into());
    }
    Ok(dir)
}

fn download_time(path: &Path) -> Option<std::time::SystemTime> {
    image_mime(path)?;
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_IMAGE_BYTES {
        return None;
    }
    meta.modified().ok()
}

fn recent_images(dir: &Path) -> Result<Vec<String>, String> {
    let mut images: Vec<_> = std::fs::read_dir(dir)
        .map_err(|e| e.to_string())?
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            if name.starts_with('.') {
                return None;
            }
            Some((std::cmp::Reverse(download_time(&entry.path())?), name))
        })
        .collect();
    images.sort_unstable();
    Ok(images.into_iter().take(36).map(|(_, name)| name).collect())
}

#[tauri::command(async)]
pub fn recent_downloads(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    recent_images(&downloads(&app)?)
}

fn downloaded_image(dir: &Path, name: &str) -> Result<ImageFile, String> {
    if name.starts_with('.') || Path::new(name).file_name() != Some(std::ffi::OsStr::new(name)) {
        return Err("Expected a file name in Downloads.".into());
    }
    let path = dir.join(name);
    download_time(&path).ok_or("Image no longer available.")?;
    checked_picture(&path)
}

#[tauri::command(async)]
pub fn download_image(app: tauri::AppHandle, name: String) -> Result<ImageFile, String> {
    downloaded_image(&downloads(&app)?, &name)
}

/// The picture on the system clipboard, as a PNG the composer attaches.
///
/// A web view usually hands a paste event the picture it pasted, but WebKitGTK
/// on Linux can leave `clipboardData` empty and keep a copied screenshot only on
/// the native clipboard. Null when the clipboard holds no picture, so an
/// ordinary Ctrl+V stays an ordinary Ctrl+V.
#[tauri::command(async)]
pub fn clipboard_image() -> Result<Option<ImageFile>, String> {
    use arboard::Error;
    use base64::Engine as _;

    let mut clipboard = match arboard::Clipboard::new() {
        Ok(clipboard) => clipboard,
        // No clipboard to read here at all (a Wayland session without its data
        // control protocol, a headless one): there is nothing to paste.
        Err(Error::ClipboardNotSupported) => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    let image = match clipboard.get_image() {
        Ok(image) => image,
        Err(Error::ContentNotAvailable | Error::ClipboardNotSupported) => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    let png = rgba_as_png(image.width, image.height, &image.bytes)?;
    if png.len() as u64 > MAX_IMAGE_BYTES {
        return Err("Images must be 20 MB or smaller.".into());
    }
    Ok(Some(ImageFile {
        name: "Pasted image".into(),
        mime_type: "image/png".into(),
        data: base64::engine::general_purpose::STANDARD.encode(png),
    }))
}

/// Raw RGBA pixels (what a clipboard hands over) as a PNG, which is what an
/// attachment carries.
fn rgba_as_png(width: usize, height: usize, rgba: &[u8]) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 || rgba.is_empty() {
        return Err("The clipboard's image is empty.".into());
    }
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width as u32, height as u32);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
        writer.write_image_data(rgba).map_err(|e| e.to_string())?;
    }
    Ok(out)
}

/// The MIME type of a picture a reply may show (an attachable image, or SVG).
fn display_mime(path: &Path) -> Option<&'static str> {
    image_mime(path).or_else(|| {
        let ext = path.extension()?.to_str()?.to_ascii_lowercase();
        (ext == "svg").then_some("image/svg+xml")
    })
}

/// Extra screenshot roots shared by every thread. The engine inherits the shell's
/// environment, including TMPDIR (TEMP on Windows).
fn image_temp_roots() -> Vec<PathBuf> {
    let mut roots = vec![std::env::temp_dir()];
    if cfg!(unix) {
        roots.extend([PathBuf::from("/tmp"), PathBuf::from("/private/tmp")]);
    }
    if cfg!(target_os = "macos") {
        roots.extend([
            PathBuf::from("/var/folders"),
            PathBuf::from("/private/var/folders"),
        ]);
    }
    roots
}

fn image_signature(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/x-icon" => {
            bytes.starts_with(&[0, 0, 1, 0]) && bytes.get(4..6).is_some_and(|count| count != [0, 0])
        }
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        // SVG was already supported. It is displayed only as an img data URL.
        "image/svg+xml" => std::str::from_utf8(bytes).is_ok_and(|text| {
            let text = text.trim_start_matches('\u{feff}').trim_start();
            let text = if text.starts_with("<?xml") {
                text.split_once("?>")
                    .map(|(_, rest)| rest.trim_start())
                    .unwrap_or("")
            } else {
                text
            };
            text.starts_with("<svg")
                && text
                    .as_bytes()
                    .get(4)
                    .is_some_and(|c| c.is_ascii_whitespace() || *c == b'>')
        }),
        _ => false,
    }
}

/// Canonicalize before checking containment, including symlinks in every root.
fn image_path(
    path: &str,
    roots: &[PathBuf],
    temp_roots: &[PathBuf],
    outside: bool,
) -> Result<PathBuf, String> {
    let raw = expand_home(path);
    let joined = if raw.is_absolute() {
        raw
    } else {
        roots.first().ok_or("This thread has no folder.")?.join(raw)
    };
    let real = joined
        .canonicalize()
        .map_err(|_| "No such picture.".to_string())?;
    if !outside
        && !roots
            .iter()
            .chain(temp_roots)
            .filter(|r| r.is_absolute())
            .filter_map(|r| r.canonicalize().ok())
            .any(|root| real.starts_with(root))
    {
        return Err("Outside the thread, project, worktree and temporary folders.".into());
    }
    Ok(real)
}

/// A reply picture, inside the thread, project, worktree or OS scratch folders.
#[tauri::command(async)]
pub fn thread_image(
    path: String,
    roots: Vec<String>,
    outside: Option<bool>,
) -> Result<ImageFile, String> {
    let roots: Vec<PathBuf> = roots
        .into_iter()
        .map(PathBuf::from)
        .filter(|r| r.is_absolute())
        .collect();
    let real = image_path(&path, &roots, &image_temp_roots(), outside.unwrap_or(false))?;
    checked_picture(&real)
}

fn checked_picture(real: &Path) -> Result<ImageFile, String> {
    use base64::Engine as _;
    use std::io::Read as _;
    let mime = display_mime(real)
        .or_else(|| {
            real.extension()?
                .eq_ignore_ascii_case("ico")
                .then_some("image/x-icon")
        })
        .ok_or("Not a picture.")?;
    if !std::fs::metadata(real)
        .map_err(|e| e.to_string())?
        .is_file()
    {
        return Err("Not a file.".into());
    }
    let file = std::fs::File::open(real).map_err(|e| e.to_string())?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("Not a file.".into());
    }
    if meta.len() > MAX_IMAGE_BYTES {
        return Err("Pictures must be 20 MB or smaller.".into());
    }
    // Bound the read too, in case the file grows after metadata was read.
    let mut bytes = Vec::new();
    file.take(MAX_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err("Pictures must be 20 MB or smaller.".into());
    }
    if !image_signature(mime, &bytes) {
        return Err("Image contents do not match its extension.".into());
    }
    Ok(ImageFile {
        name: real
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        mime_type: mime.into(),
        data: base64::engine::general_purpose::STANDARD.encode(bytes),
    })
}

/// The most one attached file may be, and how many a message may carry
/// (`message_session`'s `attachments`, docs/orchestrator.md).
const MAX_ATTACHMENT_BYTES: u64 = 5 * 1024 * 1024;
pub const MAX_ATTACHMENTS: usize = 10;

/// A file a thread's agent attaches to a message it sends another thread.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachedFile {
    pub path: String,
    pub name: String,
    pub bytes: u64,
}

/// The files one message attaches, measured here: each absolute, inside the
/// caller's project or worktree (symlinks followed), a file of at most 5 MB.
/// A web view cannot stat a file, and a delegate must not hand a sibling a
/// path from elsewhere on the disk.
#[tauri::command(async)]
pub fn attached_files(paths: Vec<String>, roots: Vec<String>) -> Result<Vec<AttachedFile>, String> {
    if paths.len() > MAX_ATTACHMENTS {
        return Err(format!(
            "A message attaches at most {MAX_ATTACHMENTS} files."
        ));
    }
    let roots: Vec<PathBuf> = roots
        .iter()
        .map(PathBuf::from)
        .filter(|root| root.is_absolute())
        .filter_map(|root| root.canonicalize().ok())
        .collect();
    if roots.is_empty() {
        return Err("This thread has no folder to attach a file from.".into());
    }
    let mut out = Vec::with_capacity(paths.len());
    for path in paths {
        let raw = expand_home(&path);
        if !raw.is_absolute() {
            return Err(format!("{path} is not an absolute path."));
        }
        let real = raw
            .canonicalize()
            .map_err(|_| format!("No such file: {path}."))?;
        if !roots.iter().any(|root| real.starts_with(root)) {
            return Err(format!("{path} is outside this thread's project."));
        }
        let meta = std::fs::metadata(&real).map_err(|e| e.to_string())?;
        if !meta.is_file() {
            return Err(format!("{path} is not a file."));
        }
        if meta.len() > MAX_ATTACHMENT_BYTES {
            return Err(format!("{path} is over 5 MB."));
        }
        out.push(AttachedFile {
            path: real.to_string_lossy().into_owned(),
            name: real
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default(),
            bytes: meta.len(),
        });
    }
    Ok(out)
}

/// What each dropped path is, in order: `folder`, `file`, `missing` (gone or
/// not absolute) or `denied` (it exists but cannot be read). The sidebar adds
/// only folders as projects, and a web view cannot stat a path itself.
#[tauri::command(async)]
pub fn path_kinds(paths: Vec<String>) -> Vec<&'static str> {
    paths
        .iter()
        .map(|path| path_kind(Path::new(path)))
        .collect()
}

fn path_kind(path: &Path) -> &'static str {
    if !path.is_absolute() {
        return "missing";
    }
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_dir() => match std::fs::read_dir(path) {
            Ok(_) => "folder",
            Err(_) => "denied",
        },
        Ok(_) => "file",
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => "denied",
        Err(_) => "missing",
    }
}

/// `~`, `~/…` and, on Windows, `~\…` from the engine or the mock, against the
/// user's home folder (`USERPROFILE` on Windows, where `HOME` is normally
/// unset).
fn expand_home(path: &str) -> PathBuf {
    expand_home_in(path, crate::diagnostics::home_dir().as_deref())
}

fn expand_home_in(path: &str, home: Option<&Path>) -> PathBuf {
    let Some(home) = home else {
        return PathBuf::from(path);
    };
    let Some(rest) = path.strip_prefix('~') else {
        return PathBuf::from(path);
    };
    if rest.is_empty() {
        return home.to_path_buf();
    }
    let tail = rest.strip_prefix('/').or_else(|| {
        if cfg!(windows) {
            rest.strip_prefix('\\')
        } else {
            None
        }
    });
    match tail {
        Some("") => home.to_path_buf(),
        Some(tail) => home.join(tail),
        // `~someone` is another user's folder.
        None => PathBuf::from(path),
    }
}

/// Text files the app may open for editing: nothing that could run.
const EDITABLE: &[&str] = &["md", "markdown", "toml", "json", "txt", "yaml", "yml"];

/// What `open_path` would open: a folder, text file or signature-checked image.
fn open_target(path: &str) -> Result<(PathBuf, bool), String> {
    let path = expand_home(path);
    if !path.is_absolute() || !path.exists() {
        return Err(format!("No such file: {}", path.display()));
    }
    if path.is_dir() {
        return Ok((path, true));
    }
    if !path.is_file() {
        return Err("Not a file.".into());
    }
    let editable = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| EDITABLE.contains(&e.to_ascii_lowercase().as_str()));
    if !editable && display_mime(&path).is_some() {
        use std::io::Read as _;
        let mut header = vec![0; 512];
        let len = std::fs::File::open(&path)
            .and_then(|mut f| f.read(&mut header))
            .map_err(|e| e.to_string())?;
        if image_signature(display_mime(&path).unwrap(), &header[..len]) {
            return Ok((path, false));
        }
    }
    if !editable {
        return Err("Only text files (Markdown, TOML, JSON, YAML) open from here.".into());
    }
    Ok((path, false))
}

/// Opens a skill's SKILL.md, a config or theme file in its editor, or a folder
/// in the file manager, or a recognized image in its viewer.
#[tauri::command(async)]
pub fn open_path(path: String) -> Result<(), String> {
    let (path, dir) = open_target(&path)?;
    open_checked(&path, dir)
}

/// Opens a path the caller already checked: a folder in the file manager, a
/// text file in its editor (Markdown in its own app on macOS).
pub(crate) fn open_checked(path: &Path, dir: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let markdown = path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("md") || e.eq_ignore_ascii_case("markdown"));
        let mut command = crate::process::command("open");
        // Markdown and images open in their own apps; other text in the editor.
        if !dir && !markdown && display_mime(path).is_none() {
            command.arg("-t");
        }
        command
            .arg(path)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = dir;
        open_with_system(&path.display().to_string())
    }
}

const SKILL_TEMPLATE: &str = "---\nname: {name}\ndescription: What this skill does and when the agent should use it, in one sentence.\n---\n\n# {name}\n\nWhat the agent should know or do, step by step.\n\n## When to use\n\n- …\n\n## Steps\n\n1. …\n";

fn valid_skill_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// Where a new skill goes: the user's `<config>/skills`, or the project's `.rustcode/skills`.
fn skill_root(scope: &str, cwd: &str, config: &Path) -> Result<PathBuf, String> {
    match scope {
        "user" => Ok(config.join("skills")),
        "project" => Ok(absolute_dir(cwd)?.join(".rustcode/skills")),
        _ => Err("scope must be user or project".into()),
    }
}

fn config_dir() -> Result<PathBuf, String> {
    crate::diagnostics::config_dir().ok_or_else(|| "No home folder.".into())
}

fn write_skill(root: &Path, name: &str) -> Result<PathBuf, String> {
    if !valid_skill_name(name) {
        return Err("Use lowercase letters, digits and dashes (at most 64).".into());
    }
    let dir = root.join(name);
    if dir.exists() {
        return Err(format!("A skill named {name} already exists there."));
    }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let file = dir.join("SKILL.md");
    std::fs::write(&file, SKILL_TEMPLATE.replace("{name}", name)).map_err(|e| e.to_string())?;
    Ok(file)
}

/// Creates `<root>/<name>/SKILL.md` from the template and answers its path.
#[tauri::command(async)]
pub fn skill_create(name: String, scope: String, cwd: String) -> Result<String, String> {
    let root = skill_root(&scope, &cwd, &config_dir()?)?;
    write_skill(&root, &name).map(|file| file.display().to_string())
}

/// Editors that take `path:line:col`, by their command-line tool, where a
/// GUI app finds them (its PATH is minimal).
const EDITOR_TOOLS: &[(&str, &[&str])] = &[
    (
        "code",
        &[
            "/opt/homebrew/bin/code",
            "/usr/local/bin/code",
            "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
        ],
    ),
    (
        "cursor",
        &[
            "/opt/homebrew/bin/cursor",
            "/usr/local/bin/cursor",
            "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
        ],
    ),
    ("zed", &["/opt/homebrew/bin/zed", "/usr/local/bin/zed"]),
];

/// The file a reference in a reply names: an existing regular file, by absolute path.
fn editor_target(path: &str) -> Result<PathBuf, String> {
    let path = expand_home(path);
    if !path.is_absolute() || !path.is_file() {
        return Err(format!("No such file: {}", path.display()));
    }
    Ok(path)
}

/// Opens a file a reply names, at its line when an editor that takes one is
/// installed (VS Code, Cursor, Zed), else in the default text editor. It
/// only ever opens the file for editing; nothing runs it.
#[tauri::command(async)]
pub fn open_in_editor(path: String, line: Option<u32>, column: Option<u32>) -> Result<(), String> {
    let path = editor_target(&path)?;
    let at = match (line, column) {
        (Some(l), Some(c)) => format!("{}:{l}:{c}", path.display()),
        (Some(l), None) => format!("{}:{l}", path.display()),
        _ => path.display().to_string(),
    };
    for (tool, places) in EDITOR_TOOLS {
        if let Some(bin) = places.iter().map(Path::new).find(|p| p.is_file()) {
            let mut command = crate::process::command(bin);
            if *tool != "zed" {
                command.arg("-g");
            }
            return command
                .arg(&at)
                .spawn()
                .map(|_| ())
                .map_err(|e| e.to_string());
        }
    }
    #[cfg(target_os = "macos")]
    {
        crate::process::command("open")
            .arg("-t")
            .arg(&path)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        open_with_system(&path.display().to_string())
    }
}

/// The first code editor with a command line tool installed (VS Code, Cursor, Zed), by the
/// places `EDITOR_TOOLS` lists.
fn installed_editor() -> Option<&'static Path> {
    EDITOR_TOOLS
        .iter()
        .find_map(|(_, places)| places.iter().map(Path::new).find(|p| p.is_file()))
}

/// Opens a project folder in the user's code editor, as T3 Code's "Open in" does. Only a folder
/// that exists, and only in one of the editors `EDITOR_TOOLS` knows: a folder has no default
/// text editor to fall back on, so with none installed it says so.
#[tauri::command(async)]
pub fn open_folder_in_editor(path: String) -> Result<(), String> {
    let path = expand_home(&path);
    if !path.is_absolute() || !path.is_dir() {
        return Err(format!("No such folder: {}", path.display()));
    }
    let Some(bin) = installed_editor() else {
        return Err(
            "No code editor found: install the command line tool of VS Code, Cursor or Zed".into(),
        );
    };
    crate::process::command(bin)
        .arg(&path)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    #[test]
    fn open_folder_in_editor_refuses_what_is_not_a_folder() {
        assert!(super::open_folder_in_editor("relative/path".into())
            .unwrap_err()
            .starts_with("No such folder"));
        let file = std::env::temp_dir().join(format!("rc-editor-file-{}", std::process::id()));
        std::fs::write(&file, "x").unwrap();
        let refused = super::open_folder_in_editor(file.display().to_string());
        std::fs::remove_file(&file).unwrap();
        assert!(refused.unwrap_err().starts_with("No such folder"));
    }

    #[test]
    fn project_files_lists_what_git_sees() {
        let dir = std::env::temp_dir().join(format!("rc-project-files-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let run = |args: &[&str]| {
            assert!(crate::process::command("git")
                .arg("-C")
                .arg(&dir)
                .args(args)
                .status()
                .unwrap()
                .success());
        };
        run(&["init", "-q"]);
        std::fs::write(dir.join(".gitignore"), "ignored.txt\n").unwrap();
        std::fs::write(dir.join("ignored.txt"), "").unwrap();
        std::fs::write(dir.join("kept.txt"), "").unwrap();
        let files = super::project_files(dir.to_string_lossy().into_owned()).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(files.contains(&"kept.txt".to_owned()));
        assert!(!files.contains(&"ignored.txt".to_owned()));
    }

    use super::*;

    #[test]
    fn a_summary_counts_changes_without_the_diff_body() {
        let dir = std::env::temp_dir().join(format!("rc-git-summary-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let run = |args: &[&str]| {
            assert!(crate::process::command("git")
                .arg("-C")
                .arg(&dir)
                .args(["-c", "user.name=t", "-c", "user.email=t@t"])
                .args(args)
                .status()
                .unwrap()
                .success());
        };
        run(&["init", "-q"]);
        std::fs::write(dir.join("a.txt"), "one\n").unwrap();
        run(&["add", "a.txt"]);
        run(&["commit", "-q", "-m", "a"]);
        std::fs::write(dir.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        std::fs::write(dir.join("new.txt"), "x\ny\n").unwrap();
        // Over the cap: not read, counted as binary.
        let big = vec![b'\n'; (MAX_COUNTED_BYTES + 1) as usize];
        std::fs::write(dir.join("big.log"), big).unwrap();
        let cwd = dir.to_string_lossy().into_owned();
        let full = git_changes(cwd.clone(), None, None).unwrap();
        let summary = git_changes(cwd, None, Some(true)).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(full.diff.contains("+three"));
        assert!(full
            .diff
            .contains("diff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+x\n+y\n"));
        assert!(!full.diff.contains("b/big.log"));
        assert!(summary.diff.is_empty());
        assert_eq!(summary.branch, full.branch);
        assert_eq!(summary.files, full.files);
        let file = |name: &str| summary.files.iter().find(|f| f.path == name).unwrap();
        assert_eq!((file("a.txt").added, file("a.txt").removed), (2, 0));
        assert_eq!(file("new.txt").added, 2);
        assert!(file("big.log").binary);
        assert_eq!(file("big.log").added, 0);
    }

    #[test]
    fn a_new_file_patch_adds_every_line() {
        assert_eq!(
            added_file_patch("a/b.txt", "one\ntwo"),
            "diff --git a/a/b.txt b/a/b.txt\nnew file mode 100644\n--- /dev/null\n+++ b/a/b.txt\n@@ -0,0 +1,2 @@\n+one\n+two\n\\ No newline at end of file\n"
        );
        assert!(!added_file_patch("empty", "").contains("@@"));
    }

    #[test]
    fn path_kinds_tells_folders_from_files_and_missing_paths() {
        let dir = std::env::temp_dir().join(format!("rc-path-kinds-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("notes.txt");
        std::fs::write(&file, "").unwrap();
        let kinds = path_kinds(vec![
            dir.to_string_lossy().into_owned(),
            file.to_string_lossy().into_owned(),
            dir.join("gone").to_string_lossy().into_owned(),
            "relative/folder".into(),
        ]);
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(kinds, vec!["folder", "file", "missing", "missing"]);
    }

    #[test]
    fn a_tilde_path_expands_against_the_home_folder() {
        let home = Path::new("/home/me");
        assert_eq!(expand_home_in("~", Some(home)), PathBuf::from("/home/me"));
        assert_eq!(expand_home_in("~/", Some(home)), PathBuf::from("/home/me"));
        assert_eq!(
            expand_home_in("~/code/app", Some(home)),
            home.join("code/app")
        );
        // Another user's folder, and a path with no tilde, stay as written.
        assert_eq!(
            expand_home_in("~someone/x", Some(home)),
            PathBuf::from("~someone/x")
        );
        assert_eq!(
            expand_home_in("/etc/hosts", Some(home)),
            PathBuf::from("/etc/hosts")
        );
        // With no known home folder the path is left as written, not truncated.
        assert_eq!(expand_home_in("~/code", None), PathBuf::from("~/code"));
        // A backslash names a file on Unix and a folder separator on Windows.
        if cfg!(windows) {
            assert_eq!(expand_home_in("~\\code", Some(home)), home.join("code"));
        } else {
            assert_eq!(
                expand_home_in("~\\code", Some(home)),
                PathBuf::from("~\\code")
            );
        }
    }

    #[test]
    fn opens_only_existing_files_in_the_editor() {
        assert!(editor_target("relative.rs").is_err());
        assert!(editor_target("/no/such/file.rs").is_err());
        assert!(editor_target("/tmp").is_err(), "a folder is not a file");
        let file = std::env::temp_dir().join(format!("rc-editor-{}.rs", std::process::id()));
        std::fs::write(&file, "x").unwrap();
        assert_eq!(editor_target(file.to_str().unwrap()).unwrap(), file);
        std::fs::remove_file(&file).unwrap();
    }

    #[test]
    fn opens_only_folders_and_text_files() {
        let dir = std::env::temp_dir().join(format!("rc-open-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let md = dir.join("SKILL.md");
        let script = dir.join("run.sh");
        std::fs::write(&md, "x").unwrap();
        std::fs::write(&script, "x").unwrap();
        assert!(open_target(dir.to_str().unwrap()).unwrap().1);
        assert!(!open_target(md.to_str().unwrap()).unwrap().1);
        assert!(open_target(script.to_str().unwrap()).is_err());
        assert!(open_target("relative/SKILL.md").is_err());
        assert!(open_target("/no/such/file.md").is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn creates_skills_from_the_template() {
        let root = std::env::temp_dir().join(format!("rc-skill-{}", std::process::id()));
        let file = write_skill(&root, "deploy-app").unwrap();
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.starts_with("---\nname: deploy-app\n"));
        assert!(
            write_skill(&root, "deploy-app").is_err(),
            "never overwrites"
        );
        for bad in ["", "Deploy", "../x", "a/b", "-x", &"a".repeat(65)] {
            assert!(write_skill(&root, bad).is_err(), "{bad}");
        }
        assert!(skill_root("elsewhere", "/", &root).is_err());
        assert!(skill_root("project", "relative", &root).is_err());
        assert_eq!(skill_root("user", "", &root).unwrap(), root.join("skills"));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn attaches_only_files_inside_the_thread_folder() {
        let root = std::env::temp_dir().join(format!("rc-attach-{}", std::process::id()));
        let inside = root.join("repo");
        std::fs::create_dir_all(inside.join("docs")).unwrap();
        std::fs::write(inside.join("docs/notes.md"), b"# notes").unwrap();
        std::fs::write(root.join("secret.txt"), b"secret").unwrap();
        let roots = vec![inside.to_string_lossy().into_owned()];
        let file = inside.join("docs/notes.md").to_string_lossy().into_owned();
        let attached = attached_files(vec![file.clone()], roots.clone()).unwrap();
        assert_eq!(attached.len(), 1);
        assert_eq!(attached[0].name, "notes.md");
        assert_eq!(attached[0].bytes, 7);
        assert_eq!(
            attached[0].path,
            inside
                .canonicalize()
                .unwrap()
                .join("docs/notes.md")
                .to_string_lossy()
        );
        assert!(attached_files(vec!["docs/notes.md".into()], roots.clone()).is_err());
        let outside = root.join("secret.txt").to_string_lossy().into_owned();
        assert!(attached_files(vec![outside], roots.clone()).is_err());
        assert!(attached_files(
            vec![inside.join("docs").to_string_lossy().into_owned()],
            roots.clone()
        )
        .is_err());
        assert!(attached_files(vec![file], vec!["relative".into()]).is_err());
        // The reason the path is resolved before it is compared: a link inside the
        // folder that points out of it would otherwise pass a prefix check.
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("secret.txt"), inside.join("link.txt")).unwrap();
            let link = inside.join("link.txt").to_string_lossy().into_owned();
            let refused = attached_files(vec![link], roots.clone())
                .err()
                .unwrap_or_default();
            assert!(
                refused.contains("outside this thread's project"),
                "{refused}"
            );
        }
        // And the size the web view cannot measure.
        let big = inside.join("big.bin");
        std::fs::write(&big, vec![0u8; MAX_ATTACHMENT_BYTES as usize + 1]).unwrap();
        let refused = attached_files(vec![big.to_string_lossy().into_owned()], roots.clone())
            .err()
            .unwrap_or_default();
        assert!(refused.contains("over 5 MB"), "{refused}");
        let many: Vec<String> = (0..=MAX_ATTACHMENTS).map(|_| "x".to_owned()).collect();
        assert!(attached_files(many, roots).is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn download_gallery_is_bounded_and_stays_in_downloads() {
        let dir = std::env::temp_dir().join(format!("rc-gallery-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("nested.png")).unwrap();
        for name in ["notes.txt", ".hidden.png", "new.JPG", "old.png"] {
            std::fs::write(dir.join(name), b"\x89PNG\r\n\x1a\n").unwrap();
        }
        let old = std::fs::File::options()
            .write(true)
            .open(dir.join("old.png"))
            .unwrap();
        old.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(86400))
            .unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(dir.join("old.png"), dir.join("link.png")).unwrap();
        assert_eq!(recent_images(&dir).unwrap(), ["new.JPG", "old.png"]);
        assert!(downloaded_image(&dir, "old.png").is_ok());
        assert!(downloaded_image(&dir, "new.JPG").is_err());
        assert!(downloaded_image(&dir, "../old.png").is_err());
        assert!(downloaded_image(&dir, ".hidden.png").is_err());
        for i in 0..40 {
            std::fs::write(dir.join(format!("{i}.png")), b"x").unwrap();
        }
        assert_eq!(recent_images(&dir).unwrap().len(), 36);
        drop(old);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn reads_only_images() {
        assert!(read_image("relative.png".into()).is_err());
        assert!(read_image("/etc/passwd".into()).is_err());
        assert_eq!(image_mime(Path::new("/a/b.JPG")), Some("image/jpeg"));
        assert_eq!(image_mime(Path::new("/a/b.txt")), None);
    }

    #[test]
    fn thread_images_roots_and_safety() {
        let root = std::env::temp_dir().join(format!("rc-thread-image-{}", std::process::id()));
        let roots: Vec<PathBuf> = ["thread", "project", "worktree", "temp", "outside"]
            .iter()
            .map(|n| root.join(n))
            .collect();
        for dir in &roots {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join("shot.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        }
        let allowed = &roots[..3];
        let temp = &roots[3..4];
        for dir in &roots[..4] {
            let real =
                image_path(dir.join("shot.png").to_str().unwrap(), allowed, temp, false).unwrap();
            assert!(checked_picture(&real).is_ok());
        }
        assert!(image_path("../outside/shot.png", allowed, temp, false).is_err());
        let approved = image_path("../outside/shot.png", allowed, temp, true).unwrap();
        assert_eq!(approved, roots[4].join("shot.png").canonicalize().unwrap());
        assert!(checked_picture(&approved).is_ok());
        assert!(image_path("shot.png", &[], &[], false).is_err());
        assert!(image_path("missing.png", allowed, temp, false).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(roots[4].join("shot.png"), roots[3].join("link.png"))
                .unwrap();
            assert!(image_path(
                roots[3].join("link.png").to_str().unwrap(),
                allowed,
                temp,
                false
            )
            .is_err());
        }
        let fake = roots[0].join("fake.png");
        std::fs::write(&fake, b"not an image").unwrap();
        assert!(checked_picture(&fake).is_err());
        assert!(open_target(fake.to_str().unwrap()).is_err());
        assert!(open_target(roots[0].join("shot.png").to_str().unwrap()).is_ok());
        let wrong_ext = roots[0].join("shot.txt");
        std::fs::write(&wrong_ext, b"\x89PNG\r\n\x1a\n").unwrap();
        assert!(checked_picture(&wrong_ext).is_err());
        let wrong_format = roots[0].join("shot.jpg");
        std::fs::write(&wrong_format, b"\x89PNG\r\n\x1a\n").unwrap();
        assert!(checked_picture(&wrong_format).is_err());
        let big = roots[0].join("big.png");
        std::fs::File::create(&big)
            .unwrap()
            .set_len(MAX_IMAGE_BYTES + 1)
            .unwrap();
        assert!(checked_picture(&big).err().unwrap().contains("20 MB"));
        assert!(thread_image(
            roots[3].join("shot.png").to_string_lossy().into_owned(),
            vec![],
            None
        )
        .is_ok());
        for temp_root in image_temp_roots() {
            if let Ok(real) = temp_root.canonicalize() {
                assert!(image_path(real.to_str().unwrap(), &[], &[temp_root], false).is_ok());
                assert!(checked_picture(&real).is_err());
            }
        }
        assert!(image_signature("image/x-icon", &[0, 0, 1, 0, 1, 0]));
        assert!(!image_signature("image/x-icon", &[0, 0, 1, 0, 0, 0]));
        assert!(image_signature("image/jpeg", &[0xff, 0xd8, 0xff]));
        assert!(image_signature("image/gif", b"GIF89a"));
        assert!(image_signature("image/webp", b"RIFFxxxxWEBP"));
        assert!(image_signature(
            "image/svg+xml",
            b"<?xml version=\"1.0\"?><svg xmlns=\"x\"></svg>"
        ));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn quotes_shell_words() {
        assert_eq!(shell_quote("codex"), "codex");
        assert_eq!(shell_quote("/login"), "/login");
        assert_eq!(shell_quote("a b"), "'a b'");
        assert_eq!(shell_quote("it's"), r"'it'\''s'");
    }

    #[test]
    fn refuses_unknown_login_tools() {
        assert!(open_login_terminal(vec!["rm".into(), "-rf".into()], None).is_err());
        assert!(open_login_terminal(vec!["/tmp/codex".into()], None).is_err());
        assert!(open_login_terminal(vec![], None).is_err());
    }

    #[test]
    fn login_tool_allowlist_rejects_paths() {
        for tool in LOGIN_TOOLS {
            assert!(is_known_login_tool(tool));
        }
        assert!(!is_known_login_tool("C:\\tools\\codex"));
        assert!(!is_known_login_tool("/tmp/codex"));
        assert!(!is_known_login_tool("codex.exe"));
    }

    #[test]
    fn reveal_uses_the_requested_directory_and_file_parent() {
        let directory = std::env::current_dir().unwrap();
        let file = std::env::current_exe().unwrap();
        assert_eq!(reveal_target(&directory, false), directory.as_path());
        assert_eq!(reveal_target(&file, false), file.parent().unwrap());
        assert_eq!(reveal_target(&file, true), file.as_path());
    }

    #[test]
    fn only_a_login_directory_reaches_the_command_line() {
        // The account's directory is validated and quoted, never spliced in raw.
        assert_eq!(
            login_line(
                &["claude".into(), "auth".into(), "login".into()],
                &[("CLAUDE_CONFIG_DIR".into(), "/Users/me/.claude-work".into())],
            ),
            "CLAUDE_CONFIG_DIR=/Users/me/.claude-work claude auth login"
        );
        assert_eq!(
            login_line(
                &["claude".into(), "auth".into(), "login".into()],
                &[("CLAUDE_CONFIG_DIR".into(), "/Users/me/my login".into())],
            ),
            "CLAUDE_CONFIG_DIR='/Users/me/my login' claude auth login"
        );
        assert!(open_login_terminal(
            vec!["claude".into()],
            Some(vec![("PATH".into(), "/tmp".into())])
        )
        .is_err());
    }

    #[test]
    fn a_codex_account_signs_in_with_its_own_home() {
        // `codex login` is a known login tool, and CODEX_HOME its directory.
        assert_eq!(
            login_line(
                &["codex".into(), "login".into()],
                &[("CODEX_HOME".into(), "/Users/me/.codex-paral".into())],
            ),
            "CODEX_HOME=/Users/me/.codex-paral codex login"
        );
        assert_eq!(
            login_line(
                &["codex".into(), "login".into()],
                &[("CODEX_HOME".into(), "/Users/me/my codex".into())],
            ),
            "CODEX_HOME='/Users/me/my codex' codex login"
        );
        assert!(LOGIN_TOOLS.contains(&"codex"));
        assert!(LOGIN_ENV.contains(&"CODEX_HOME"));
        // Another variable, or a tool that is not a harness, is still refused.
        assert!(open_login_terminal(
            vec!["codex".into(), "login".into()],
            Some(vec![("OPENAI_API_KEY".into(), "sk-test".into())])
        )
        .is_err());
        assert!(open_login_terminal(vec!["sh".into()], None).is_err());
    }

    #[test]
    fn checks_branch_bases() {
        assert!(valid_base("main"));
        assert!(valid_base("origin/main"));
        assert!(valid_base("abc123"));
        assert!(valid_base("HEAD~2"));
        assert!(!valid_base("--output=/tmp/x"));
        assert!(!valid_base("a..b"));
        assert!(!valid_base("main; rm"));
        assert!(!valid_base(""));
    }

    #[test]
    fn refuses_terminal_outside_folders() {
        assert!(open_terminal_at("relative".into()).is_err());
        assert!(open_terminal_at("/no/such/folder/here".into()).is_err());
    }

    #[test]
    fn refuses_non_web_links() {
        assert!(open_url("file:///etc/passwd".into()).is_err());
        assert!(open_url("javascript:alert(1)".into()).is_err());
    }

    #[test]
    fn clipboard_pixels_become_a_png() {
        // Two pixels: opaque red and transparent blue, straight through the encoder.
        let rgba = [255, 0, 0, 255, 0, 0, 255, 0];
        let png = rgba_as_png(2, 1, &rgba).expect("a PNG");
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");

        let mut reader = png::Decoder::new(std::io::Cursor::new(&png[..]))
            .read_info()
            .expect("a readable PNG");
        assert_eq!(reader.info().width, 2);
        assert_eq!(reader.info().height, 1);
        let mut out = vec![0; reader.output_buffer_size().expect("a buffer")];
        let frame = reader.next_frame(&mut out).expect("one frame");
        assert_eq!(&out[..frame.buffer_size()], &rgba);
    }

    #[test]
    fn refuses_an_empty_clipboard_image() {
        assert!(rgba_as_png(0, 0, &[]).is_err());
        assert!(rgba_as_png(4, 4, &[]).is_err());
    }
}
