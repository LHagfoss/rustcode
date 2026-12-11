# Installing and updating

The one-line installers and Homebrew are covered in the [README](../README.md#install).
This page covers supported platforms, building from source, the desktop app and
updating.

With a terminal attached, the installers show the versions and paths already
on this machine, then ask what to do: **Install** a missing product,
**Upgrade** an older installation, or **Migrate** the app CLI and background
service from the pre-1.45.0 `rustcode` name to `rc`. Only applicable actions
appear; migration takes priority, then upgrade. Unknown versions are shown
without guessing whether they are older.

The second prompt selects one of two separate products, or both:

- **RustCode app (desktop app + rc, its CLI)**, the default. `rc` manages
  RustCode's threads, projects and background service.
- **RustCode harness (rustcode, the standalone terminal agent)**, also called
  rustcode-cli. Harness-only installs neither `rc` nor the desktop app.
- **Both**, the app, `rc` and the standalone harness.

Use arrow keys or **j/k**, then **Enter**, or press an option's number to
select it immediately. **q** or **Ctrl-C** cancels before installation.
Upgrade defaults to components already installed, including CLI-only or
harness-only installations. Accept the product default with Enter to keep
that set; explicitly selecting a product with its number installs all of its
components. Migration defaults to installing `rc` and repairing the service,
without adding a missing desktop app. Homebrew-managed binaries are left to
`brew upgrade lhagfoss/tap/rustcode` (app CLI) or
`brew upgrade lhagfoss/tap/rustcode-cli` (harness).

Prompts read from `/dev/tty` on macOS/Linux, so `curl … | bash` works.
Without a usable terminal, with `CI` set (even empty), or with `TERM=dumb`,
the installers use the existing unattended defaults: app + `rc`, with the
harness only when requested. `--yes` (`-Yes` on Windows) also skips prompts.
Product flags answer the product prompt; a supplied version answers the
action prompt. Other flags, such as `--bin-dir`, still allow prompts.
Set `NO_COLOR` to disable color. Nonterminal output uses plain lines;
terminal progress stays compact and ends with installed paths and commands.

Pass `--no-app` (`-NoApp` on Windows) to install only the app's CLI,
`--no-cli` (`-NoCli`) for only the desktop app, or `--with-harness`
(`-WithHarness`) to also install the standalone harness. These flags keep
their existing meanings. To install only the harness unattended:

```bash
curl -fsSL https://rustcode.lhagfoss.com/install.sh | bash -s -- --yes --no-app --no-cli --with-harness
```

The website redirects both installer URLs to this repository's
`scripts/install.sh` and `scripts/install.ps1` on `main`; no separate copy
needs updating. The `rc-*` archive is always required for the app CLI from
1.45.0 onward. Only an explicitly requested older release can use the legacy
`rustcode-*` app CLI archive; those releases have no standalone harness.

## Supported platforms

Official release binaries are published for Linux x86_64, Linux ARM64
(aarch64, from v0.79.0), macOS Apple Silicon (ARM64), and Windows x86_64.
Linux binaries need glibc (Arch, Arch Linux ARM, Debian, Ubuntu, Fedora);
musl distributions such as Alpine build from source. Intel macOS is not supported by the prebuilt
installer or Homebrew formula. Building from source may support additional
targets, but those targets are not covered by release CI.

## From Source (Rust / Cargo)

The `rc` CLI lives in `rustcode/cli` and the
standalone `rustcode` TUI/harness lives in `rustcode/tui`; the
repository root is the engine library and has no binary target.

```bash
# Clone and build
git clone https://github.com/lhagfoss/rustcode.git
cd rustcode
cargo install --path rustcode/cli
# Optional standalone TUI/harness:
cargo install --path rustcode/tui
```

`cargo install` writes to `~/.cargo/bin`. If a prebuilt `rc` from
`install.sh` is already on your `PATH` (it installs to `~/.local/bin`, or
`/usr/local/bin` when writable), remove it or ensure `~/.cargo/bin` comes
first — otherwise the older binary keeps winning:

```bash
rc --version   # check this resolves to the build you just made
```

## Native desktop app

The one-line installers install the RustCode desktop app (`apps/desktop`,
Tauri) next to the CLI, natively per platform, and check every download
against the release's `SHA256SUMS`:

| Platform | Release asset | Installed as |
| --- | --- | --- |
| macOS (Apple Silicon) | `RustCode-<ver>-macos-aarch64.app.zip` | `/Applications/RustCode.app` (`~/Applications` when `/Applications` is not writable) |
| Windows x64 | `RustCode-<ver>-windows-x64-setup.exe` | per-user install in `%LOCALAPPDATA%\RustCode`, Start menu entry |
| Linux x86_64 (system WebKitGTK 4.1 available) | `RustCode-<ver>-linux-x86_64.tar.gz` | `~/.local/share/rustcode/desktop`, menu entry and shared CLI engine |
| Linux x86_64 (`--appimage`, or no system WebKitGTK) | `RustCode-<ver>-linux-x86_64.AppImage` | `~/Applications/RustCode.AppImage`, menu entry and icon in `~/.local/share` |
| Linux x86_64 (`--deb`) | `RustCode-<ver>-linux-x86_64.deb` | system package via `apt-get`/`dpkg` (asks for sudo) |

The app carries its own engine (`rc --acp`) inside the bundle, so it
works without the CLI on `PATH`. Linux ARM64 and Intel macOS get the CLI
only.

On macOS the installer quits a running RustCode, moves an existing
`/Applications/RustCode.app` (including the SwiftUI app it replaces) to the
Trash rather than deleting it, unpacks the new one, checks its code signature
and bundle id, clears the quarantine flag on that verified app only and
registers it with Launch Services. The AppImage needs FUSE (`libfuse2`) to
run; the `.deb` does not, and also installs the engine as `/usr/bin/rc`.

Options (`curl … | bash -s -- <options>` on macOS and Linux):

| `install.sh` | `install.ps1` | Effect |
| --- | --- | --- |
| `--yes` | `-Yes` | skip prompts and preserve unattended defaults |
| `--no-app` | `-NoApp` or `$env:RUSTCODE_NO_APP = "1"` | CLI only, as before |
| `--no-cli` | `-NoCli` or `$env:RUSTCODE_NO_CLI = "1"` | app only |
| `--with-harness` | `-WithHarness` or `$env:RUSTCODE_WITH_HARNESS = "1"` | also install the standalone `rustcode` TUI/harness binary |
| `--deb` | | Linux: the `.deb` instead of the AppImage |
| `--system-webkit` | | Linux: require system WebKitGTK 4.1 and install the smaller archive |
| `--appimage` | | Linux: use the portable AppImage even with system WebKitGTK installed |
| `--bin-dir DIR` | | CLI to `DIR` instead of `/usr/local/bin` or `~/.local/bin` |
| `--version 1.31.4` or `$RUSTCODE_VERSION` | `-Version 1.31.4` or `$env:RUSTCODE_VERSION` | that release instead of the latest (`v` optional, a beta like `1.32.0-beta.2` too); a release that does not exist stops with its URL. `rc machines add-ssh` uses it to put the other computer on this one's version |

```bash
curl -fsSL https://rustcode.lhagfoss.com/install.sh | bash -s -- --no-app
```

```powershell
& ([scriptblock]::Create((irm https://rustcode.lhagfoss.com/install.ps1))) -NoApp
```

### Testing the installers without a release

Set `RUSTCODE_INSTALL_ARTIFACTS` to a directory holding release assets under
their release names plus a `SHA256SUMS`; the installers read from it instead
of GitHub. On a Mac:

```bash
cd apps/desktop && bun run bundle                      # release engine + RustCode.app
mkdir -p /tmp/rc/art /tmp/rc/cli
cp ../../target/release/rc /tmp/rc/cli/rc-macos-aarch64
tar czf /tmp/rc/art/rc-macos-aarch64.tar.gz -C /tmp/rc/cli rc-macos-aarch64
bun scripts/release-assets.ts /tmp/rc/art --sums       # app zip + SHA256SUMS
HOME=/tmp/rc/home RUSTCODE_INSTALL_ARTIFACTS=/tmp/rc/art bash ../../scripts/install.sh --yes --no-app --bin-dir /tmp/rc/bin
```

Use a temporary `HOME` and `--bin-dir` for installer tests. The Linux suite
(`python3 scripts/test-install-linux.py`) supplies isolated homes, verified
local fixtures and a fake service manager, and drives the piped installer
through a PTY. Never point a test installer at your real home or service.

### Updating the app

- macOS: Settings › About › **Check for Updates**, then **Update to X**. The
  app downloads the release's app zip, checks it against `SHA256SUMS`, its
  code signature and bundle id, then quits, swaps `RustCode.app` and reopens.
  It needs write access to the folder the app is in; otherwise the button
  opens the release page. Running the installer again works too.
- Linux AppImage: **Update to X** downloads the new AppImage next to the
  running one, checks it against `SHA256SUMS`, replaces the file and reopens.
  It needs write access to the AppImage's folder (`~/Applications` is); no
  root.
- Linux `.deb`: **Update to X** downloads the package, checks it and installs
  it with `pkexec apt-get install -y` (or `pkexec dpkg -i`), which asks for
  your password through polkit, then reopens. Without `pkexec` or a polkit
  agent, install the new `.deb` yourself (`sudo apt install ./RustCode-<ver>-linux-x86_64.deb`).
- Linux system-WebKitGTK archive: **Update to X** verifies the archive,
  replaces both binaries and reopens. The CLI symlink follows the updated
  engine. No root access is needed.
- Windows: **Update to X** downloads the setup, checks it, runs it silently
  (`/S /UPDATE /R`) and quits; the installer replaces the app in place and
  reopens it. No administrator prompt.
- Other installs (an unrecognised folder layout, Flatpak, a folder RustCode cannot write, arm
  Linux or Windows): the button links to the release;
  run the installer again to update.

### Uninstalling

- macOS: quit RustCode and move `/Applications/RustCode.app` to the Trash.
  Its data is in `~/Library/Application Support/com.lhagfoss.rustcode.desktop`,
  `~/Library/Caches/com.lhagfoss.rustcode.desktop` and
  `~/Library/WebKit/com.lhagfoss.rustcode.desktop`; threads and settings stay
  in `~/.config/rustcode`, shared with the CLI.
- Windows: Settings › Apps › Installed apps › RustCode › Uninstall (or
  `%LOCALAPPDATA%\RustCode\uninstall.exe`).
- Linux AppImage: delete `~/Applications/RustCode.AppImage`,
  `~/.local/share/applications/rustcode.desktop` and
  `~/.local/share/icons/hicolor/128x128/apps/rustcode.png`.
- Linux `.deb`: `sudo apt remove rustcode` (the package name `dpkg -l | grep -i rustcode` shows).
- Linux system-WebKitGTK: remove `~/.local/share/rustcode/desktop`, its
  `rc` CLI symlink, and the menu entry and icon listed for AppImage above.
  A custom `XDG_DATA_HOME` replaces `~/.local/share`.

### Taking over from the SwiftUI app

The Tauri app ships with the SwiftUI app's bundle id,
`com.lhagfoss.rustcode.desktop`, so the Dock pin, Launch Services, Spotlight
and notification permissions carry over. Their data does not clash: the
SwiftUI app keeps its files in `~/Library/Application Support/RustCode` and
its preferences in `com.lhagfoss.rustcode.desktop.plist`, which the Tauri app
does not read; the Tauri app writes to
`~/Library/Application Support/com.lhagfoss.rustcode.desktop`, and its web
view's storage (origin `tauri://localhost`) is separate from the localhost
pages the SwiftUI preview stored in the shared WebKit folder. Reinstalling
the SwiftUI app later finds its own data untouched. A `tauri dev` build keeps
the identifier `dev.rustcode.desktop` (`tauri.conf.json`); only the bundle
(`tauri.bundle.conf.json`) takes the release identity, so development data
stays apart from the installed app.

An old SwiftUI RustCode app no longer finds updates: releases up to 1.2.0
carried it over to this app, and later ones do not. Download the app zip from
the release page instead.

Until releases are signed with a Developer ID and notarized
([macOS release signing](macos-release-signing.md)), the app is ad-hoc
signed. The installer's download is not quarantined, so it opens normally; a
copy downloaded with a browser needs right-click › Open once, or
`xattr -d com.apple.quarantine RustCode.app`.

## Desktop app development

The desktop app lives in `apps/desktop` (Tauri 2, React, Tailwind). Build
and run it as described in [desktop.md](desktop.md).

## Updating

RustCode comes with a built-in cross-platform self-updater for macOS, Linux, and Windows.
Native installations update from GitHub Releases; Homebrew installations use Homebrew.

- **In CLI:** Run `rc --update` (or `rc --upgrade`)
- **Inside standalone `rustcode` TUI:** Type `/update` (or accept the update modal on startup)
- **Homebrew (macOS), app CLI:** `brew upgrade lhagfoss/tap/rustcode`
- **Homebrew (macOS), harness:** `brew upgrade lhagfoss/tap/rustcode-cli`
- **Desktop app:** see [Updating the app](#updating-the-app)

A machine can hold several copies, and the one first on `PATH` is what a shell
runs: the app's bundled engine, Homebrew's, the install script's copy in
`~/.local/bin` or `/usr/local/bin` (and `~/.rustcode/bin`,
`%USERPROFILE%\.rustcode\bin\rc.exe` on Windows), or `cargo install`'s.
`rc server status` reports when the `rc` a shell finds is another
version than the engine that answered, with both paths and the command that
fixes it: update that copy, or remove it so the shell finds the one the app runs
([server](server.md#status)). After a desktop app update the app also does it
itself: the next start replaces the copy a shell runs when it is an older one
the install script or the app wrote in its own folders, and names a Homebrew or
`cargo install` copy, or any other (your own build in `~/bin`, a tarball under
`/opt`), as not the app's, leaving it as it is ([server](server.md#update-cli)).

### Updating pre-v0.31.0 native installs

Native binaries released before v0.31.0 predate the GitHub Release updater and
cannot bootstrap themselves without Homebrew. Reinstall once from the current
release, then `rc --update` will use the matching GitHub archive for
future upgrades:

```bash
curl -fsSL https://rustcode.lhagfoss.com/install.sh | bash
```

The installer verifies the downloaded archive with the release SHA256 manifest
before replacing the existing binary. Homebrew installations should instead
continue to use `brew upgrade lhagfoss/tap/rustcode`.

### Arch Linux: system WebKitGTK

For smaller downloads (under 50 MB), install the system web view, then run
the installer:

```sh
sudo pacman -S webkit2gtk-4.1
curl -fsSL https://rustcode.lhagfoss.com/install.sh | bash -s -- --system-webkit
```

The installer checks the release checksum and the app's shared-library
dependencies before installing. By default it selects this archive when
WebKitGTK 4.1 is available; `--system-webkit` requires it and fails with
installation guidance when it is missing. `--appimage` explicitly keeps the
portable bundle. No system packages are installed automatically.

The app lives in `${XDG_DATA_HOME:-~/.local/share}/rustcode/desktop` with a
menu entry. When the CLI is requested, the installer links it to the app's
engine instead of downloading another copy. A background server installed
from this app also uses that stable engine without copying it.

To migrate an AppImage installation, run the command above, close the old app
and open RustCode from the applications menu. Reinstall an existing background
server from the new app so it uses the new engine path. After checking that
the app, CLI and server work, remove `~/Applications/RustCode.AppImage` and
the old service engine at `~/.local/share/rustcode/bin/rustcode`. The installer
leaves these files intact because an existing process or service may use them.
`--no-cli` preserves the existing terminal command.

For a manual installation, download
`RustCode-<ver>-linux-x86_64.tar.gz` and `SHA256SUMS` from the same release,
then verify the archive with `sha256sum --ignore-missing -c SHA256SUMS`.
Unpack it into a folder you own:

```sh
mkdir -p ~/Applications/RustCode
tar xzf RustCode-<ver>-linux-x86_64.tar.gz -C ~/Applications/RustCode
~/Applications/RustCode/usr/bin/rustcode-desktop
```

Keep both binaries together in `usr/bin`. The archive also includes the desktop
entry and icons under `usr/share`; to add a menu entry, copy these into
`~/.local/share`, changing the desktop entry's `Exec` to the absolute path of
`usr/bin/rustcode-desktop` in your installation.
The app's **Update to X** button verifies and downloads the tarball, replaces
both binaries and reopens without root. The install folder must stay writable.
Use the AppImage instead on systems without WebKitGTK 4.1.
