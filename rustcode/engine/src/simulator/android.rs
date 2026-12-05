//! Android emulators (and devices plugged in over adb) through the Android
//! SDK's `emulator` and `adb`.

use super::{BOOT, Device, Input, Platform, QUICK, run, scaled};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const AVD_PREFIX: &str = "avd:";
const BOOT_POLL: Duration = Duration::from_secs(2);

fn exe(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_owned()
    }
}

/// The Android SDK folders to look in: the SDK's own variables, then where
/// Android Studio puts it on each platform.
fn sdk_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = ["ANDROID_HOME", "ANDROID_SDK_ROOT"]
        .iter()
        .filter_map(std::env::var_os)
        .map(PathBuf::from)
        .collect();
    if let Some(home) = crate::home::home_dir() {
        dirs.push(home.join("Library/Android/sdk"));
        dirs.push(home.join("Android/Sdk"));
        dirs.push(home.join("AppData/Local/Android/Sdk"));
    }
    dirs
}

fn sdk_tool(folder: &str, name: &str) -> Option<PathBuf> {
    let file = exe(name);
    sdk_dirs()
        .into_iter()
        .map(|dir| dir.join(folder).join(&file))
        .find(|path| path.is_file())
        .or_else(|| {
            let found = crate::platform::resolve_bin(&file);
            found.is_absolute().then_some(found)
        })
}

fn adb_path() -> Option<PathBuf> {
    sdk_tool("platform-tools", "adb")
}

pub(super) fn adb_present() -> bool {
    adb_path().is_some()
}

fn emulator_path() -> Option<PathBuf> {
    sdk_tool("emulator", "emulator")
}

pub(super) fn available() -> Result<(), String> {
    if adb_path().is_none() {
        return Err("Android emulators need the Android SDK (Android Studio, or its platform-tools and emulator)".into());
    }
    Ok(())
}

async fn adb(args: &[&str], limit: Duration) -> Result<Vec<u8>, String> {
    let path = adb_path().ok_or("adb was not found; install the Android SDK's platform-tools")?;
    run(&path, args, limit).await
}

async fn adb_text(args: &[&str]) -> Result<String, String> {
    adb(args, QUICK)
        .await
        .map(|out| String::from_utf8_lossy(&out).trim().to_owned())
}

/// The serials `adb devices` lists as ready.
pub(super) fn parse_adb_devices(output: &str) -> Vec<String> {
    output
        .lines()
        .skip_while(|line| !line.starts_with("List of devices"))
        .skip(1)
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let serial = fields.next()?;
            (fields.next() == Some("device")).then(|| serial.to_owned())
        })
        .collect()
}

/// The AVD names `emulator -list-avds` prints, without its log lines.
pub(super) fn parse_avds(output: &str) -> Vec<String> {
    output
        .lines()
        .map(str::trim)
        .filter(|line| {
            !line.is_empty()
                && !line.contains(' ')
                && !line.starts_with("INFO")
                && !line.starts_with("WARNING")
        })
        .map(str::to_owned)
        .collect()
}

/// The first line of `adb emu avd name`, which ends with `OK`.
fn first_line(text: &str) -> String {
    text.lines().next().unwrap_or_default().trim().to_owned()
}

async fn running_avd(serial: &str) -> Option<String> {
    if !serial.starts_with("emulator-") {
        return None;
    }
    let name = first_line(&adb_text(&["-s", serial, "emu", "avd", "name"]).await.ok()?);
    (!name.is_empty() && name != "OK").then_some(name)
}

/// The devices adb reaches, each with its AVD name when it is an emulator.
async fn running() -> Result<Vec<(Option<String>, Device)>, String> {
    let listed = adb_text(&["devices"]).await?;
    let mut found = Vec::new();
    for serial in parse_adb_devices(&listed) {
        let avd = running_avd(&serial).await;
        let physical = !serial.starts_with("emulator-");
        let name = match &avd {
            Some(name) => name.replace('_', " "),
            None => adb_text(&["-s", &serial, "shell", "getprop", "ro.product.model"])
                .await
                .unwrap_or_else(|_| serial.clone()),
        };
        let release = adb_text(&[
            "-s",
            &serial,
            "shell",
            "getprop",
            "ro.build.version.release",
        ])
        .await
        .unwrap_or_default();
        found.push((
            avd,
            Device {
                id: serial,
                name,
                platform: Platform::Android,
                runtime: if release.is_empty() {
                    String::new()
                } else {
                    format!("Android {release}")
                },
                booted: true,
                physical,
            },
        ));
    }
    Ok(found)
}

async fn avds() -> Vec<String> {
    let Some(emulator) = emulator_path() else {
        return Vec::new();
    };
    run(&emulator, &["-list-avds"], QUICK)
        .await
        .map(|out| parse_avds(&String::from_utf8_lossy(&out)))
        .unwrap_or_default()
}

pub(super) async fn devices() -> Result<Vec<Device>, String> {
    let running = running().await?;
    let running_names: Vec<String> = running.iter().filter_map(|(avd, _)| avd.clone()).collect();
    let mut listed: Vec<Device> = running.into_iter().map(|(_, device)| device).collect();
    for avd in avds().await {
        if running_names.contains(&avd) {
            continue;
        }
        listed.push(Device {
            id: format!("{AVD_PREFIX}{avd}"),
            name: avd.replace('_', " "),
            platform: Platform::Android,
            runtime: String::new(),
            booted: false,
            physical: false,
        });
    }
    Ok(listed)
}

/// The running emulator serial for `avd`, once it has finished booting.
async fn booted_serial(avd: &str) -> Option<String> {
    let listed = adb_text(&["devices"]).await.ok()?;
    for serial in parse_adb_devices(&listed) {
        if running_avd(&serial).await.as_deref() == Some(avd) {
            let done = adb_text(&["-s", &serial, "shell", "getprop", "sys.boot_completed"])
                .await
                .unwrap_or_default();
            return (done == "1").then_some(serial);
        }
    }
    None
}

/// Start the emulator for an `avd:` id without a window of its own (the
/// panel shows its screen) and wait until it has booted.
pub(super) async fn boot(id: &str) -> Result<Device, String> {
    let Some(avd) = id.strip_prefix(AVD_PREFIX) else {
        return super::find(id).await;
    };
    let emulator = emulator_path().ok_or(
        "The Android emulator was not found; install it with Android Studio's SDK Manager",
    )?;
    if booted_serial(avd).await.is_none() {
        spawn_emulator(&emulator, avd)?;
    }
    let started = Instant::now();
    while started.elapsed() < BOOT {
        if let Some(serial) = booted_serial(avd).await {
            return super::find(&serial).await;
        }
        tokio::time::sleep(BOOT_POLL).await;
    }
    Err(format!(
        "{avd} did not finish booting within {} s",
        BOOT.as_secs()
    ))
}

fn spawn_emulator(emulator: &Path, avd: &str) -> Result<(), String> {
    let mut command = std::process::Command::new(emulator);
    command
        .args(["-avd", avd, "-no-window", "-no-boot-anim", "-no-audio"])
        .env("PATH", crate::platform::augmented_path())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("Could not start the Android emulator: {error}"))?;
    std::thread::spawn(move || child.wait());
    Ok(())
}

pub(super) async fn shutdown(id: &str) -> Result<(), String> {
    if id.starts_with(AVD_PREFIX) {
        return Ok(());
    }
    if !id.starts_with("emulator-") {
        return Err("A phone plugged in over adb cannot be shut down from RustCode".into());
    }
    adb(&["-s", id, "emu", "kill"], QUICK).await.map(|_| ())
}

fn running_serial(id: &str) -> Result<&str, String> {
    if id.starts_with(AVD_PREFIX) {
        Err("Boot this emulator first".into())
    } else {
        Ok(id)
    }
}

pub(super) async fn screenshot(id: &str) -> Result<Vec<u8>, String> {
    let serial = running_serial(id)?;
    let png = adb(&["-s", serial, "exec-out", "screencap", "-p"], QUICK).await?;
    if png.is_empty() {
        return Err("The emulator returned no screenshot".into());
    }
    Ok(png)
}

/// Quote `text` for the device's shell and for `input text`, which reads
/// `%s` as a space. Only printable ASCII reaches the device's keyboard.
pub(super) fn input_text(text: &str) -> Result<String, String> {
    if let Some(bad) = text.chars().find(|c| !(c.is_ascii_graphic() || *c == ' ')) {
        return Err(format!(
            "Android's input can only type printable ASCII; {bad:?} is not"
        ));
    }
    let spaced = text.replace(' ', "%s");
    Ok(format!("'{}'", spaced.replace('\'', "'\\''")))
}

fn keycode(key: &str) -> Result<&'static str, String> {
    Ok(match key {
        "return" => "KEYCODE_ENTER",
        "delete" => "KEYCODE_DEL",
        "escape" => "KEYCODE_ESCAPE",
        "tab" => "KEYCODE_TAB",
        "space" => "KEYCODE_SPACE",
        "up" => "KEYCODE_DPAD_UP",
        "down" => "KEYCODE_DPAD_DOWN",
        "left" => "KEYCODE_DPAD_LEFT",
        "right" => "KEYCODE_DPAD_RIGHT",
        "home" => "KEYCODE_HOME",
        "lock" => "KEYCODE_POWER",
        "back" => "KEYCODE_BACK",
        "recents" => "KEYCODE_APP_SWITCH",
        "volume_up" => "KEYCODE_VOLUME_UP",
        "volume_down" => "KEYCODE_VOLUME_DOWN",
        other => return Err(format!("unknown key {other:?}")),
    })
}

/// The `adb shell input` arguments for one input on a screen `size` pixels big.
pub(super) fn input_args(size: (u32, u32), input: &Input) -> Result<Vec<String>, String> {
    let (width, height) = (size.0 as f64, size.1 as f64);
    let x = |fraction: f64| scaled(fraction, width);
    let y = |fraction: f64| scaled(fraction, height);
    Ok(match input {
        Input::Tap { x: px, y: py } => vec!["tap".into(), x(*px), y(*py)],
        Input::LongPress {
            x: px,
            y: py,
            duration_ms,
        } => vec![
            "swipe".into(),
            x(*px),
            y(*py),
            x(*px),
            y(*py),
            duration_ms.unwrap_or(800).to_string(),
        ],
        Input::Swipe {
            x: sx,
            y: sy,
            end_x,
            end_y,
            duration_ms,
        } => vec![
            "swipe".into(),
            x(*sx),
            y(*sy),
            x(*end_x),
            y(*end_y),
            duration_ms.unwrap_or(300).to_string(),
        ],
        Input::Type { text } => vec!["text".into(), input_text(text)?],
        Input::Key { key } => vec!["keyevent".into(), keycode(key)?.into()],
        Input::Button { button } => vec!["keyevent".into(), keycode(button)?.into()],
    })
}

pub(super) async fn input(id: &str, size: (u32, u32), input: &Input) -> Result<(), String> {
    let serial = running_serial(id)?;
    let mut args: Vec<String> = vec!["-s".into(), serial.into(), "shell".into(), "input".into()];
    args.extend(input_args(size, input)?);
    let borrowed: Vec<&str> = args.iter().map(String::as_str).collect();
    adb(&borrowed, QUICK).await.map(|_| ())
}

const UI_DUMP: &str = "/sdcard/rustcode-ui.xml";

/// The device's view hierarchy as `uiautomator dump` XML, bounds in pixels.
pub(super) async fn describe(id: &str) -> Result<String, String> {
    let serial = running_serial(id)?;
    adb(
        &["-s", serial, "shell", "uiautomator", "dump", UI_DUMP],
        QUICK,
    )
    .await?;
    let xml = adb(&["-s", serial, "exec-out", "cat", UI_DUMP], QUICK).await?;
    Ok(String::from_utf8_lossy(&xml).into_owned())
}

/// `text` single-quoted for the device's shell.
pub(super) fn shell_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

/// Open `url` in the app that claims it.
pub(super) async fn open_url(id: &str, url: &str) -> Result<(), String> {
    let serial = running_serial(id)?;
    let quoted = shell_quote(url);
    let args = [
        "-s",
        serial,
        "shell",
        "am",
        "start",
        "-a",
        "android.intent.action.VIEW",
        "-d",
        quoted.as_str(),
    ];
    adb(&args, QUICK).await.map(|_| ())
}

/// Launch the installed app with package name `app`.
pub(super) async fn launch(id: &str, app: &str) -> Result<(), String> {
    let serial = running_serial(id)?;
    let args = [
        "-s",
        serial,
        "shell",
        "monkey",
        "-p",
        app,
        "-c",
        "android.intent.category.LAUNCHER",
        "1",
    ];
    adb(&args, QUICK).await.map(|_| ())
}
