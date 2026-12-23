//! A private X server, session bus and application profile for one thread.
//! This separates desktop input and user preferences. It is not a filesystem sandbox.

use std::io::Read;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

const FLAG: &str = "--agent-display";

pub(crate) fn private() -> bool {
    std::env::args_os().nth(2).is_some_and(|arg| arg == FLAG)
}

pub(crate) fn supervise() -> ! {
    let run = || -> std::io::Result<()> {
        if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        let desktop = AgentDisplay::launch()?;
        let executable = format!("/proc/{}/exe", std::process::id());
        let mut worker = desktop.worker(Path::new(&executable)).spawn()?;
        let status = worker.wait();
        drop(desktop);
        std::process::exit(if status.is_ok_and(|s| s.success()) {
            0
        } else {
            1
        })
    };
    if let Err(error) = run() {
        let mut line = String::new();
        if std::io::stdin().read_line(&mut line).is_ok()
            && let Ok(request) = serde_json::from_str::<crate::Request>(&line)
        {
            let message = format!(
                "Could not start the private desktop ({error}). It requires Xvfb and dbus-run-session. No input was sent to Hyprland."
            );
            let reply = crate::Reply::from(request.id, Err(message));
            if let Ok(json) = serde_json::to_string(&reply) {
                println!("{json}");
            }
        }
        std::process::exit(1)
    }
    std::process::exit(0)
}

struct AgentDisplay {
    server: Child,
    home: tempfile::TempDir,
    number: u16,
}

impl Drop for AgentDisplay {
    fn drop(&mut self) {
        if let Ok(None) = self.server.try_wait() {
            unsafe { libc::kill(self.server.id() as libc::pid_t, libc::SIGTERM) };
            if !crate::wait_until(Duration::from_secs(1), Duration::from_millis(10), || {
                self.server.try_wait().ok().flatten().is_some()
            }) {
                let _ = self.server.kill();
                let _ = self.server.wait();
            }
        }
        crate::wait_until(Duration::from_secs(2), Duration::from_millis(20), || {
            loop {
                let pid = unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) };
                if pid <= 0 {
                    return pid < 0
                        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ECHILD);
                }
            }
        });
    }
}

fn authority(number: &str, cookie: &[u8; 16]) -> Vec<u8> {
    let mut bytes = u16::MAX.to_be_bytes().to_vec();
    for field in [&[][..], number.as_bytes(), b"MIT-MAGIC-COOKIE-1", cookie] {
        bytes.extend_from_slice(&(field.len() as u16).to_be_bytes());
        bytes.extend_from_slice(field);
    }
    bytes
}

fn clean(command: &mut Command, home: &Path) {
    command
        .env_clear()
        .current_dir(home)
        .env("HOME", home)
        .env("XDG_RUNTIME_DIR", home.join("run"))
        .env("PATH", "/usr/local/bin:/usr/bin:/bin")
        .env("LANG", "C.UTF-8");
}

fn unused_number(root: &Path, pid: u32) -> std::io::Result<u16> {
    let start = 1000 + (pid % 20000) as u16;
    for number in start..start + 128 {
        if !root.join(format!(".X{number}-lock")).try_exists()?
            && !root.join(format!(".X11-unix/X{number}")).try_exists()?
            && !root.join(format!(".X11-unix/X{number}_")).try_exists()?
        {
            return Ok(number);
        }
    }
    Err(std::io::Error::other("no unused private X display"))
}

impl AgentDisplay {
    fn launch() -> std::io::Result<Self> {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        let home = tempfile::Builder::new()
            .prefix("rustcode-display-")
            .permissions(std::fs::Permissions::from_mode(0o700))
            .tempdir()?;
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(home.path().join("run"))?;
        let mut cookie = [0; 16];
        std::fs::File::open("/dev/urandom")?.read_exact(&mut cookie)?;
        let number = unused_number(Path::new("/tmp"), std::process::id())?;
        let auth = home.path().join("client.auth");
        std::fs::write(&auth, authority(&number.to_string(), &cookie))?;
        let mut command = Command::new("Xvfb");
        clean(&mut command, home.path());
        let server = command
            .arg(format!(":{number}"))
            .args([
                "-nolisten",
                "tcp",
                "-screen",
                "0",
                "1440x900x24",
                "-noreset",
                "-auth",
            ])
            .arg(auth)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        let mut desktop = Self {
            server,
            home,
            number,
        };
        let lock = format!("/tmp/.X{number}-lock");
        let socket = format!("/tmp/.X11-unix/X{number}");
        let pid = desktop.server.id().to_string();
        let ready = crate::wait_until(Duration::from_secs(5), Duration::from_millis(15), || {
            desktop.server.try_wait().ok().flatten().is_some()
                || (std::fs::read_to_string(&lock).is_ok_and(|owner| owner.trim() == pid)
                    && UnixStream::connect(&socket).is_ok())
        });
        if !ready || desktop.server.try_wait()?.is_some() {
            return Err(std::io::Error::other(
                "Xvfb failed to acquire its own display",
            ));
        }
        Ok(desktop)
    }

    fn worker(&self, executable: &Path) -> Command {
        let mut command = Command::new("dbus-run-session");
        clean(&mut command, self.home.path());
        command
            .env("XAUTHORITY", self.home.path().join("client.auth"))
            .env("DISPLAY", format!(":{}", self.number))
            .env("XDG_SESSION_TYPE", "x11")
            .env("ATSPI_DBUS_IMPLEMENTATION", "dbus-daemon")
            .env("GDK_BACKEND", "x11")
            .env("QT_QPA_PLATFORM", "xcb")
            .env("QT_LINUX_ACCESSIBILITY_ALWAYS_ON", "1")
            .env("ELECTRON_OZONE_PLATFORM_HINT", "x11")
            .env("MOZ_ENABLE_WAYLAND", "0")
            .arg("--")
            .arg(executable)
            .args([crate::WORKER_ARG, FLAG]);
        command
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_selection_skips_host_locks_sockets_and_companion_sockets() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path();
        std::fs::create_dir(path.join(".X11-unix")).unwrap();
        for file in [".X1001-lock", ".X11-unix/X1002", ".X11-unix/X1003_"] {
            std::fs::write(path.join(file), "reserved").unwrap();
        }
        assert_eq!(unused_number(path, 1).unwrap(), 1004);
    }

    #[test]
    fn worker_gets_no_session_or_profile_from_the_host() {
        let mut command = Command::new("example");
        command
            .env("WAYLAND_DISPLAY", "wayland-1")
            .env("DBUS_SESSION_BUS_ADDRESS", "host");
        clean(&mut command, Path::new("/private"));
        let env = command
            .get_envs()
            .collect::<std::collections::BTreeMap<_, _>>();
        assert_eq!(env.len(), 4);
        assert_eq!(env[std::ffi::OsStr::new("HOME")].unwrap(), "/private");
    }
}
