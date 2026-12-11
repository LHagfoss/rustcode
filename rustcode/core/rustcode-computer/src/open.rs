//! Open a web page in the user's default browser, or an installed app, the
//! way the system's own launcher does. Never a file, a command or any other
//! kind of link: those could run code the approval card does not show.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const MAX_URL: usize = 2_048;
const MAX_APP: usize = 100;

/// What to open: exactly one of a page and an app.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct OpenRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Target {
    Url(String),
    App(String),
}

impl Target {
    pub fn text(&self) -> &str {
        match self {
            Target::Url(text) | Target::App(text) => text,
        }
    }
}

impl OpenRequest {
    pub fn target(&self) -> Result<Target, String> {
        match (self.url.as_deref(), self.app.as_deref()) {
            (Some(address), None) => page(address).map(Target::Url),
            (None, Some(app)) => app_name(app).map(Target::App),
            _ => Err("Pass either url or app".into()),
        }
    }
}

/// The address as the browser will read it, so the card shows what opens.
fn page(address: &str) -> Result<String, String> {
    let url = url::Url::parse(address.trim()).map_err(|e| format!("Not a URL: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("Only http and https links can be opened".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("A link with a user name or password in it cannot be opened".into());
    }
    let text = String::from(url);
    if text.len() > MAX_URL {
        return Err(format!("The link is longer than {MAX_URL} characters"));
    }
    Ok(text)
}

fn app_name(app: &str) -> Result<String, String> {
    let app = app.trim();
    let plain = |c: char| c.is_alphanumeric() || " .-_+&()'".contains(c);
    if app.is_empty()
        || app.chars().count() > MAX_APP
        || app.starts_with(['-', '.'])
        || !app.chars().all(plain)
    {
        return Err("app must be an installed app's name or id, not a path or a command".into());
    }
    Ok(app.to_owned())
}

/// Open it, and answer once the system has taken the request.
#[cfg_attr(
    not(any(target_os = "macos", windows, target_os = "linux")),
    allow(dead_code)
)]
pub fn run(request: &OpenRequest) -> Result<Value, String> {
    let target = request.target()?;
    system::open(&target).map_err(|e| format!("Could not open {}: {e}", target.text()))?;
    Ok(json!({"opened": target.text()}))
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn start(mut command: std::process::Command) -> Result<(), String> {
    use std::process::Stdio;
    use std::time::Duration;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    rustcode_command::detach_command(&mut command);
    let mut child = command.spawn().map_err(|e| e.to_string())?;
    let mut status = None;
    super::wait_until(Duration::from_secs(3), Duration::from_millis(50), || {
        status = child.try_wait().ok().flatten();
        status.is_some()
    });
    match status {
        Some(status) if !status.success() => Err(format!("it is not installed, or {status}")),
        Some(_) => Ok(()),
        None => {
            std::thread::spawn(move || child.wait());
            Ok(())
        }
    }
}

#[cfg(target_os = "macos")]
mod system {
    use super::{Target, start};

    /// `-g` leaves the user's own app in front.
    fn launch(flag: Option<&str>, target: &str) -> Result<(), String> {
        let mut command = rustcode_command::hidden_command("/usr/bin/open");
        command.arg("-g").args(flag).arg(target);
        start(command)
    }

    pub fn open(target: &Target) -> Result<(), String> {
        match target {
            Target::Url(url) => launch(None, url),
            Target::App(app) if app.contains('.') && !app.contains(' ') => {
                launch(Some("-b"), app).or_else(|_| launch(Some("-a"), app))
            }
            Target::App(app) => launch(Some("-a"), app),
        }
    }
}

#[cfg(target_os = "linux")]
mod system {
    use super::{Target, start};
    use std::path::{Path, PathBuf};

    pub fn open(target: &Target) -> Result<(), String> {
        match target {
            Target::Url(url) => {
                let mut command = rustcode_command::hidden_command("xdg-open");
                command.arg(url);
                start(command)
            }
            Target::App(app) => {
                let entry = find(&folders(), app).ok_or("no installed app has that name")?;
                let mut gio = rustcode_command::hidden_command("gio");
                gio.arg("launch").arg(&entry);
                start(gio).or_else(|_| {
                    let mut gtk = rustcode_command::hidden_command("gtk-launch");
                    gtk.arg(entry.file_stem().unwrap_or_default());
                    start(gtk)
                })
            }
        }
    }

    fn folders() -> Vec<PathBuf> {
        let set = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty());
        let home = set("XDG_DATA_HOME")
            .map(PathBuf::from)
            .or_else(|| set("HOME").map(|home| PathBuf::from(home).join(".local/share")));
        let shared = set("XDG_DATA_DIRS").unwrap_or_else(|| "/usr/local/share:/usr/share".into());
        home.into_iter()
            .chain(std::env::split_paths(&shared))
            .map(|folder| folder.join("applications"))
            .collect()
    }

    /// The desktop entry of the app: by its id first, then by its name or
    /// executable.
    pub(super) fn find(folders: &[PathBuf], app: &str) -> Option<PathBuf> {
        let mut named = None;
        for folder in folders {
            let Ok(entries) = std::fs::read_dir(folder) else {
                continue;
            };
            for path in entries.flatten().map(|entry| entry.path()) {
                if path.extension().is_none_or(|kind| kind != "desktop") {
                    continue;
                }
                let Some(names) = std::fs::read_to_string(&path)
                    .ok()
                    .and_then(|text| names(&text))
                else {
                    continue;
                };
                if stem(&path).eq_ignore_ascii_case(app) {
                    return Some(path);
                }
                if named.is_none() && names.iter().any(|name| name.eq_ignore_ascii_case(app)) {
                    named = Some(path);
                }
            }
        }
        named
    }

    fn stem(path: &Path) -> String {
        path.file_stem()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned()
    }

    /// The name and executable of a desktop entry the user's launcher shows;
    /// `None` for one it hides or runs in a terminal.
    fn names(text: &str) -> Option<Vec<String>> {
        let fields: Vec<(&str, &str)> = text
            .lines()
            .skip_while(|line| line.trim() != "[Desktop Entry]")
            .skip(1)
            .take_while(|line| !line.starts_with('['))
            .filter_map(|line| line.split_once('='))
            .map(|(key, value)| (key.trim(), value.trim()))
            .collect();
        let field = |name: &str| {
            fields
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| *value)
        };
        let on = |name: &str| field(name) == Some("true");
        if field("Type") != Some("Application") || on("NoDisplay") || on("Hidden") || on("Terminal")
        {
            return None;
        }
        let executable = field("Exec")
            .and_then(|line| line.split_whitespace().next())
            .map(|program| stem(Path::new(program.trim_matches('"'))));
        Some(
            field("Name")
                .map(str::to_owned)
                .into_iter()
                .chain(executable)
                .collect(),
        )
    }
}

#[cfg(windows)]
mod system {
    use super::{Target, shortcut};
    use std::path::PathBuf;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    use windows::core::{HSTRING, PCWSTR, w};

    pub fn open(target: &Target) -> Result<(), String> {
        let file = match target {
            Target::Url(url) => HSTRING::from(url.as_str()),
            Target::App(app) => {
                let path = ["APPDATA", "ProgramData"]
                    .iter()
                    .filter_map(std::env::var_os)
                    .map(|root| PathBuf::from(root).join(r"Microsoft\Windows\Start Menu\Programs"))
                    .find_map(|folder| shortcut(&folder, app))
                    .ok_or("the Start menu has no app with that name")?;
                HSTRING::from(path.as_os_str())
            }
        };
        // SAFETY: the strings outlive the call, and the null ones are optional.
        let opened = unsafe {
            ShellExecuteW(
                None,
                w!("open"),
                &file,
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        let code = opened.0 as isize;
        if code > 32 {
            Ok(())
        } else {
            Err(format!("Windows refused it (code {code})"))
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
mod system {
    pub fn open(_: &super::Target) -> Result<(), String> {
        Err("not supported on this system".into())
    }
}

/// The Start menu shortcut called `app`, in `folder` or the ones inside it.
#[cfg(any(windows, test))]
fn shortcut(folder: &std::path::Path, app: &str) -> Option<std::path::PathBuf> {
    let mut folders = vec![folder.to_owned()];
    while let Some(folder) = folders.pop() {
        let Ok(entries) = std::fs::read_dir(folder) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                folders.push(path);
            } else if path
                .extension()
                .is_some_and(|kind| kind.eq_ignore_ascii_case("lnk"))
                && path
                    .file_stem()
                    .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case(app))
            {
                return Some(path);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(value: Value) -> Result<Target, String> {
        serde_json::from_value::<OpenRequest>(value)
            .unwrap()
            .target()
    }

    #[test]
    fn a_page_is_shown_as_the_browser_will_read_it() {
        for (address, opens) in [
            ("HTTPS://Example.com/a b", "https://example.com/a%20b"),
            ("http://localhost:5173", "http://localhost:5173/"),
            ("https://bücher.example", "https://xn--bcher-kva.example/"),
        ] {
            assert_eq!(
                target(json!({"url": address})),
                Ok(Target::Url(opens.into()))
            );
        }
    }

    #[test]
    fn only_web_links_and_installed_apps_open() {
        for refused in [
            json!({}),
            json!({"url": "https://example.com", "app": "Notes"}),
            json!({"url": "file:///etc/passwd"}),
            json!({"url": "javascript:alert(1)"}),
            json!({"url": "ssh://example.com"}),
            json!({"url": "https://bank.example@evil.example"}),
            json!({"url": format!("https://example.com/{}", "a".repeat(MAX_URL))}),
            json!({"url": "notes"}),
            json!({"app": ""}),
            json!({"app": "/bin/sh"}),
            json!({"app": "..\\cmd.exe"}),
            json!({"app": "-n"}),
            json!({"app": "Notes\nand more"}),
        ] {
            assert!(target(refused.clone()).is_err(), "{refused}");
        }
        for app in [
            "Notes",
            "com.apple.Notes",
            "Visual Studio Code",
            "Notepad++",
        ] {
            assert_eq!(target(json!({"app": app})), Ok(Target::App(app.into())));
        }
    }

    #[test]
    fn a_start_menu_shortcut_is_found_by_name_in_any_folder() {
        let menu = tempfile::tempdir().unwrap();
        let office = menu.path().join("Office");
        std::fs::create_dir(&office).unwrap();
        let word = office.join("Word.lnk");
        std::fs::write(&word, "").unwrap();
        std::fs::write(menu.path().join("Excel.txt"), "").unwrap();
        assert_eq!(shortcut(menu.path(), "word"), Some(word));
        assert_eq!(shortcut(menu.path(), "Excel"), None);
        assert_eq!(shortcut(menu.path(), "cmd"), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_linux_app_is_found_by_id_name_or_executable_unless_hidden() {
        let folder = tempfile::tempdir().unwrap();
        let write = |id: &str, name: &str, exec: &str, extra: &str| {
            let path = folder.path().join(format!("{id}.desktop"));
            std::fs::write(
                &path,
                format!("[Desktop Entry]\nType=Application\nName={name}\nExec={exec}\n{extra}\n[Desktop Action new]\nName=Other\n"),
            )
            .unwrap();
            path
        };
        let notes = write(
            "org.example.Notes",
            "Notes",
            "/usr/bin/example-notes %U",
            "",
        );
        write("shell", "Shell", "bash", "Terminal=true");
        write("helper", "Helper", "helper", "NoDisplay=true");
        let find = |app: &str| super::system::find(&[folder.path().to_owned()], app);
        for app in ["org.example.notes", "notes", "example-notes"] {
            assert_eq!(find(app), Some(notes.clone()), "{app}");
        }
        for app in ["shell", "bash", "helper", "Other", "reboot"] {
            assert_eq!(find(app), None, "{app}");
        }
    }
}
