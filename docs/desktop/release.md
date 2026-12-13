# Desktop release and remaining ports

Part of [docs/desktop.md](../desktop.md).

## Release

`bun run bundle` builds the engine in release mode and copies it to
`src-tauri/binaries/rustcode-<target triple>` (`scripts/bundle-engine.ts`),
then runs `bun run bundle:app`: `tauri build` with
`src-tauri/tauri.bundle.conf.json`, a generated
`src-tauri/gen-version/tauri.conf.json` and a generated
`src-tauri/gen-icon/tauri.conf.json`. `bundle:app` alone bundles whatever
sidecar is already in `binaries/`, which is how CI reuses the engine it
built for the CLI. Extra arguments go to `tauri build`, e.g.
`bun run bundle:app --bundles app`.

- **Identity.** `tauri.bundle.conf.json` gives the bundle the SwiftUI app's
  identifier, `com.lhagfoss.rustcode.desktop`, so the released app replaces
  it in place (Dock pin, Launch Services, notification permissions); why that
  is safe for both apps' data is in
  [install.md](../install.md#taking-over-from-the-swiftui-app). `tauri.conf.json`
  keeps `dev.rustcode.desktop`, so `tauri dev` never shares data with the
  installed app. It also adds `"externalBin": ["binaries/rustcode"]`, so
  `tauri dev`, clippy and CI never need the engine built, and the targets
  (`app`, `nsis` per-user, `appimage`, `deb`; each platform builds its own).
- **Version.** `scripts/bundle-version.ts` writes the root `Cargo.toml`
  version (the engine's, the release tag's) into `gen-version`, so the
  bundle, the installer and the engine agree. `tauri.conf.json`'s `0.1.0` is
  only the dev build's.
- **Icon.** The bundle carries the SwiftUI app's layered macOS 26 icon:
  `scripts/app-icon.ts` compiles `src-tauri/icons/AppIcon.icon` with `xcrun
  actool` into `Assets.car` (mapped into `Contents/Resources` by `gen-icon`),
  and `src-tauri/Info.plist` sets `CFBundleIconName = AppIcon`, with
  `icons/icon.icns` as the fallback when actool is missing. `tauri dev` runs
  the bare binary, so the Dock shows the flat icon there.
- **Sidecar.** The shell finds the engine next to its binary
  (`Contents/MacOS/rustcode`; a debug build still prefers the workspace's
  `target/debug/rc`).
- **Assets.** `scripts/release-assets.ts <dir> [--sums]` copies the bundles
  under their release names: `RustCode-<ver>-macos-aarch64.app.zip`,
  `RustCode-<ver>-windows-x64-setup.exe`,
  `RustCode-<ver>-linux-x86_64.AppImage` and `.deb`; `--sums` writes a
  `SHA256SUMS` for a local installer test (see
  [install.md](../install.md#testing-the-installers-without-a-release)).
- **CI.** `build.yml`'s `desktop-macos` job (also for a beta) and `desktop`
  job (Windows, Linux) build these from the CLI jobs' engine artifacts, and
  the release lists them in `SHA256SUMS`. Releases up to 1.2.0 also published
  the macOS zip as `rustcode-macos-aarch64-swift-app.zip` so SwiftUI installs
  could update into this app; that bridge has ended.
- **Signing.** The macOS bundle is ad-hoc signed (`signingIdentity: "-"`);
  with the `MACOS_*` secrets (docs/macos-release-signing.md) the job passes
  the Developer ID as `APPLE_SIGNING_IDENTITY` and notarizes and staples the
  app. Windows and Linux packages are unsigned.

### Haptics

On macOS the shell's `haptic` command plays an NSHapticFeedbackManager
pattern (`generic`, `alignment`, `level`) on the main thread
(`src-tauri/src/native.rs`), through `src/lib/haptics.ts`. Callers name an
intent (`send`, `stop`, `toggle`, `dragCross`, `step`, `edge`, `pick`,
`copy`, `hoverAction`), and a profile maps it to a pattern or a two-tap
sequence: `crisp` (default) snaps `alignment` on switches, segments, pickers
and copy, ticks `level` per slider step and `generic` at its ends, keeps the
Send-hover tap, and sends `generic`; `subtle` is the same without the hover
tap; `tactile` is firmer, with a double-tap on send and copy. Repeats within
40 ms drop. Only a Force Touch trackpad with a finger on it feels them.
Settings › General › Trackpad haptics turns them off (`rustcode.haptics`)
and picks the feel (`rustcode.haptics.profile`), with rows for comparing
patterns and slider detents.

### Updater

Per-OS first-run and post-update steps (PATH, quarantine, launcher entry, the
background server) and their Settings page are in [system-setup.md](../system-setup.md).

The app checks for an update 5 s after launch, every 30 seconds while its
window is in front (every 30 minutes behind it), when its window comes back,
and 30 s after a failed check, doubling to 5 minutes (`src/state/updates.ts`).
A check is a HEAD request to the release page on Stable, and the release feed
on Beta: neither is the GitHub API, which a 30-second check would exhaust. A
release counts as out only once the package this copy installs from is
uploaded and its `SHA256SUMS` lists it: the release goes public minutes before
the other platforms and the sums land, and an install verifies against them.
When a newer release is out, an *Update to X* row
sits at the foot of the sidebar: it installs in place where the app can
(below), else opens the release page; while it installs, the row shows a
progress bar (`Downloading · 39% of 58.2 MB`, then Verifying and Installing)
fed by the `update_install` command's progress channel. The first launch of a
new version shows *What's New* with that release's notes at the configured
toast position (bottom right by default). It decides from the
app's own version (`getVersion`, no network) against the version seen last
launch and the `rustcode.updatedFrom` marker an in-app install writes, so it
shows even offline or after a failed check; the notes are that version's
section of the repo's `CHANGELOG.md` at the release's tag — what
`scripts/release.sh` writes from each PR's `## Changelog` line — fetched by the
shell's `release_notes` command, which falls back to the GitHub release body
when the tag has no section. The card opens at once with the notes' shape as
a skeleton, and reads either form through `src/lib/releaseNotes.ts`: one badge
per category, GitHub's `by @user in <pull url>` tail as a compact `#N` link,
and the release commit and full-changelog line out of the way. A first install
and a dev build skip
it; Settings › About opens it on demand and shows why the last background check failed. `?updatePreview` in the dev browser
shows both with sample data.

`src-tauri/src/updater.rs` ports the SwiftUI app's `Updater.swift`; Settings ›
About shows the version with **Check for Updates**. **Update channel**
(Stable, the default, or Beta) picks what a check looks for: Stable reads the
tag that `github.com/LHagfoss/rustcode/releases/latest` redirects to, and Beta
reads the release feed (`releases.atom`, which lists the prereleases
`releases/latest` never points at) and offers the newest version of either
kind, so `1.21.0-beta.3` is offered above `1.20.0` but `1.21.0` takes over
when it ships. Both compare versions as semver does, prereleases included
(`1.20.0-beta.2 < 1.20.0`) and with build metadata ignored, and only a release
whose app zip and `SHA256SUMS` are uploaded is offered, so a tagged beta with
nothing to install yet stays hidden. The picker asks the shell for the
channels it offers (`update_channels`, no release check), so it is there
before a check answers and when one fails offline; a change re-checks, and an
answer for the previous channel is dropped rather than shown, which is why
the row only draws an offer whose `channel` is the selected one. A beta ships
the macOS app only, so the channel row is hidden on platforms without one,
and switching back to Stable never offers a downgrade (a beta is already newer
than the release before it). On Beta the row reads **Update to
1.21.0-beta.3**, with **Skip this beta** under it: that version is kept out of
the row across restarts (`rustcode.skippedBeta`) and the next beta is offered
as usual. **Install updates automatically** (Settings › About, off by default,
`rustcode.autoInstallUpdates`) installs an offered release by itself once no
thread is working: no running turn, no background command a turn waits on, no
pending approval or question (`autoInstallDecision` in `state/updates.ts`).
While something works it asks again every 10 seconds and never interrupts a
turn; the row and Settings › About say what it waits for (*Waiting for 2
running threads and 1 thread that needs you*) and offer **Install now and
resume threads** (just **Install now**, after a confirmation, when *Continue
threads after a restart* is off). Another machine's **Update** (Settings ›
Machines, [server.md](../server.md#updating-from-another-machine)) puts the app
in the same wait whatever this setting says; a skipped beta stays skipped and a dev build never installs. An automatic
install that fails is tried again after 1, 5 and 15 minutes
(`AUTO_INSTALL_BACKOFF_MS`), and then left to the sidebar row; every failure
stays on the row (*Retry update to X*, with the reason under it) until the next
install starts. A click on **Update to X** while a thread is working asks
first (`requestUpdate`): **Update When Idle** waits for the threads and then
installs by itself (the row reads *Waiting for threads to finish*), **Update
Now** quits and ends their turns. The download itself is tried up to three
times when the network drops or GitHub answers 5xx/429 (waits of 2 and 6
seconds, the bar starting over), has no cap on its total time but fails after
30 seconds without a byte, and a 404 says the release has no app for this
platform yet instead of a bare status. Each step (`update.started`,
`download.retry`, `update.verified`, `update.installing`, `update.failed`)
is written as a line to `updates.log` in the config folder, next to
`debug.log`. It shows *Updating to X…*, installs and
reopens like **Update to X** does, so the app starts its bundled engine anew
and, in a release build, its start-up catch-up restarts a background server
onto the new binary with `rc server restart --when-idle`. **Update to X** installs in place on macOS, Linux (AppImage and
`.deb`) and Windows; how depends on how this copy was installed
(`Install` in `updater.rs`, decided from `$APPIMAGE`, the binary's path,
`dpkg-query -S` and the files beside it). Every route first downloads the
package, checks it against the release's `SHA256SUMS` in memory and refuses a
mismatch, so nothing unverified is written or run:

- **macOS app bundle**: `RustCode-<ver>-macos-<arch>.app.zip`, unpacked with
  `ditto`; `codesign --verify --deep --strict` and this app's bundle id are
  required, then a detached shell waits for the app to quit, swaps the bundle,
  re-registers it with Launch Services and opens it.
  Run `scripts/macos-stable-signature.sh` once so Keychain stops asking after updates; the updater signs ad-hoc bundles with that local certificate before relaunching. `scripts/install.sh` signs the app it installs the same way, and `scripts/macos-stable-signature.sh /Applications/RustCode.app` re-signs an app that is already installed.
- **Linux AppImage** (`$APPIMAGE` is set): `RustCode-<ver>-linux-x86_64.AppImage`
  is written next to the running file, made executable and renamed over it
  (atomic, no root); a detached shell then starts it once the app has quit.
- **Linux `.deb`** (a dpkg-owned binary under `/usr`, no `$APPIMAGE`, not
  Flatpak or Snap): `RustCode-<ver>-linux-x86_64.deb` is saved in a new
  `0700` folder and installed with `pkexec apt-get install -y <file>` (`pkexec
  dpkg -i` when there is no apt-get); polkit asks for the password. A
  dismissed dialog, a missing `pkexec` or a failing package tool shows the
  reason in a toast with a **Release page** button. The app reopens from the
  path it started from.
- **Windows** (an NSIS install: `uninstall.exe` beside the app):
  `RustCode-<ver>-windows-x64-setup.exe` is saved to a new temp folder and run
  as `setup.exe /S /UPDATE /R` (the flags Tauri's NSIS template reads: silent,
  keep the install and skip its pages, start the app again), the path passed as
  one argument and never through a shell. The app quits so the installer can
  replace its files; it needs no administrator rights (`installMode:
  currentUser`). The background server and remote gateway keep running the
  bundled `rc.exe`, which Windows locks, so the app first renames it to
  `rc.updating-<n>.exe` (a running program may be renamed) and the setup
  writes the new one; the next start deletes the renamed copies, or renames
  one back if the setup wrote no `rc.exe`, and restarts the server onto the
  new engine once it is idle (`sidecar_swap.rs`).

Any other copy (a tarball or AUR/manual install, Flatpak, an AppImage or
bundle in a folder RustCode cannot write, Linux or Windows on arm) cannot
replace itself: the button opens the release page, and a read-only folder says
so in the row. A `tauri dev` build always sees an update but never installs it.
An install that fails leaves the running app as it was and shows the reason
with a **Release page** button. The channel is the app's own: Homebrew and the
CLI updater stay on stable (`scripts/release.sh --beta` publishes a GitHub
prerelease both skip).

**After an update, the copies outside the app catch up.** The updater replaces
the app and its engine; the next start of the new app brings the rest to the
same version (`src-tauri/src/service.rs` `catch_up_after_update`, issue #3487):

- The `rustcode` a terminal runs — the install script's copy in `~/.local/bin`
  or `/usr/local/bin`, `~/.rustcode/bin`, or whatever the login shell finds
  first — is replaced by `rc server update-cli` when it is older and this
  app may own it. Homebrew's copy and `cargo install`'s are named as theirs and
  left to `brew upgrade` / `cargo install`, a development build is never
  touched, and a link that already points at the app needs nothing.
- A service installed from an AppImage gets the new engine copied to it.
- A background server still running the engine from before the update is
  restarted (`rc server restart --when-idle`, so a running turn finishes
  first). When its definition names another `rustcode`, the app rewrites the
  definition to its engine while that is still the program it installed the
  service with, and otherwise leaves it alone and the Machines page says
  *Server runs an older rustcode at `<path>`*, once per version pair.

Paired machines that lose this computer while its server restarts reconnect on
their own, as they do after any drop.

It does not use `tauri-plugin-updater`: that plugin requires its own
signing key pair, and a release without the private key in CI would fail.
`SHA256SUMS` over HTTPS from the release is what the installers and the
SwiftUI updater already trust; Developer ID signing adds to it once set up.

## Not yet ported

Linked pull request watches (`_rustcode/pulls/watch`) deliver each pending event
once into the linked thread through its ordinary turn queue, including after
a reconnect. The live thread status update also applies the review badge.

The mock’s `?pullWatchPreview` path seeds a linked PR check failure.

From the SwiftUI app, still missing or partial:

- Picking diff lines for a message. Files dropped in
  the browser are inlined as text rather than linked.
- Slash commands the app answers itself (`/terminal`, `/remote`,
  `/visualize`).
- The retention sweep, swipe actions; loading
  the thread list page by page. Trash moves the folder into `~/.Trash`
  (macOS); Finder's Put Back does not know it.
- A file reference that is changed in the turn does not open the Changes
  or Review diff yet.
- Sticky turn bar, stream pacing, quote in reply.
- Switching a thread to Full access from an approval card. The composer's
  permission menu and Settings › Permissions set the mode, and a card offers
  Always allow for that call.
- Subagents' verification status and background agents of threads off
  screen (subagents of a thread whose agents were listed nest under it).
- Replying to, resolving and adding pull request line comments (#3768), and
  `#`/`@` completion in those fields (#3769).
- Changes panel: branch mode, renames' old paths.
- Localhost preview, the Smart UI agent preview (`smart_ui_preview`,
  `smartUi = 2`). `rustcode-viz` cards have Copy source but not Copy as
  Text or VoiceOver summaries.
- A link's `cancel_session_turn` and the target's *Pause messages* / *Detach*
  are not offered.
- The vibrancy was not checked by eye in a native window yet (the display
  was off during the change); the CSS and config were.
- Model account switching (Connections signs GitHub in and out, and model
  accounts out, but adding one is still `/login` in a thread).
- An E2E driver for the native window; Developer ID signing and
  notarization run only once the secrets exist (#2034). The
  Smart UI `rcui://` path was checked by unit test and the page itself in
  Chrome; a click in a view inside the native window was not exercised.

### Windows child processes

New non-interactive engine process launches must use `platform::command` or `platform::tokio_command`; shared core code uses `rustcode_command::hidden_command`, and the desktop shell uses `process::command`. These helpers prevent console windows when the engine runs under the desktop app. PTY-backed interactive terminals retain their own console handling.

### Text generation

Settings › Harnesses › Text generation picks the model that writes thread
titles and git drafts: a separate model, or else the thread's own model in RustCode threads; other harnesses keep the first prompt as the title.
**Add model** opens a short form (provider, model ID, write-only key; an
OpenAI-compatible server needs its base URL instead of a key). Saved models
list under the picker, each with a remove icon. This is a machine-only
setting, available locally.

Commit opens immediately with the existing draft and selected files. A
background request replaces the message only if you have not edited it.
Changing the selected files requests a fresh draft. Create Pull Request opens
an editable title/body sheet with the same protection. Generation failures
leave the draft and show a quiet status message. No git write happens until
you confirm the sheet. The selected generator also writes first-prompt titles
for every harness; title renames made while it runs are preserved.

### Voice dictation

Say a prompt instead of typing it. The microphone button in the composer's
tray (beside the model picker) and `⌘⇧D` (Ctrl+Shift+D elsewhere; rebind it in
Settings › Keyboard) start a recording. The button turns into a red dot with
the elapsed time; press the button or the shortcut again to finish, or Esc to
discard. In **Hold to talk** mode, recording lasts while the button or the
shortcut is held. The audio is transcribed and the text is put at the caret
(replacing a selection) in the draft. It never sends on its own.

Nothing is recorded or sent until the switch in the title of Settings › Voice &
computer use › **Voice** turns dictation on (off by default). Off, the group is
that one row, and the composer has no microphone button and the shortcut does
nothing; turning it on picks the first usable provider and the button appears
at once. With no usable provider yet, the group says to add one under Text
generation first. **Transcribe with** then picks among the providers, which
are the OpenAI and custom OpenAI-compatible entries from Text generation, with
their keys (any endpoint that serves `/audio/transcriptions`).
Anthropic and OpenRouter entries are not listed: neither offers a
speech-to-text endpoint. The model defaults to `gpt-4o-mini-transcribe`, and an
optional language code (`en`, `nb`) skips detection. A recording stops at five
minutes and is transcribed. A denied microphone, a missing provider, a
recording that is too long or a network failure each shows a message, and the
draft stays as it was. The audio is never stored: it is not in the thread's
history, the logs or a file.

**Clean up dictated text** (off by default) runs the transcript through the
text generator before it reaches the draft: punctuation and capitalisation are
fixed and filler words such as "um" are dropped, without changing what was
said. With no text generator, or when that call fails, the raw transcript goes
in and a short note says so; there is no error dialog. A project can set its
own provider, model, language and cleanup, and its own text generator
([Settings a project overrides](../desktop.md#status-and-roadmap)).

On macOS the app's `Info.plist` carries `NSMicrophoneUsageDescription`, so
the system asks for the microphone the first time.
Before each recording the macOS app checks its microphone access
(`microphone_access`, AVFoundation's authorization status) and shows the system
prompt if the user was never asked. When access is off, nothing is recorded:
a notice over the composer's tray says so, with **Open System Settings** for
Privacy & Security › Microphone. Other systems record as before.

### App links

Installed desktop builds register `rustcode://` on macOS, Windows and Linux.
Opening a link starts the app or brings its existing window forward.

When another app, or another copy of RustCode (an older install, a copy in
Downloads), opens `rustcode://` links instead of this one, Settings › General
shows a **Links** warning at the top with **Open Links Here**, which makes this
copy the handler (`url_scheme_status`, `claim_url_scheme`). Development builds
that are not an app bundle are not checked.

- `rustcode://new?prompt=Fix%20the%20build` opens a new-thread draft. The prompt
  is plain text, capped at 8,000 characters. Read it and press Send yourself.
  Optional `repo=owner/name` selects a matching git remote among projects on the
  draft's machine; `harness` and `model` select installed, enabled harnesses
  and known model ids. Unknown options are ignored. A link cannot change
  permission mode, branch or worktree settings, or send a message.
- `rustcode://thread/<id>` opens a known thread; remote threads use
  `rustcode://thread/<machine-id>/<id>`. An unknown thread shows a toast.
- `rustcode://connect/<code>` opens **Settings → Machines → Add machine**
  with the link filled in. Press Connect to pair; opening the link never pairs.

In the command palette, **Copy prompt link** copies the current composer text,
and **Copy thread link** copies the selected thread's address. A thread's menu
also offers **Copy link**. Thread links in messages keep their inline navigation.

Settings › Harnesses includes Cursor (the `agent acp` CLI), and an Advanced
disclosure on every external harness for its executable, arguments and masked
environment variables. Save re-detects it; Reset to default restores a known
harness's launch command. See [harnesses.md](../harnesses.md).

### Private secret card

`request_secret` shows the requesting thread and harness, key, reason and where
the value goes above the composer: the dotenv path, and with `env` a line
saying `$KEY` is set for the thread's commands, in memory only. Enter a value in the masked field, optionally Show it,
then Save or Decline. Values stay out of drafts and transcript items. A remote
thread warns that its machine receives the value; the reply uses that thread's
connection. Other threads can list the pending request but cannot answer it.
In mock transport, send `secret card` to stage this request without an engine.

### Copying a thread reference

The thread menu's **Copy Thread ID** copies one reference: the session ID for
this computer, or `machine-id/session-id` for another machine. The prefix
is the stable machine ID, not its editable display name; keep it when passing
a remote reference to MCP tools such as `read_session` so the app routes the
request to the right computer. **Copy Link** (also in the command palette)
copies one `rustcode://thread/<reference>` deep link. Opening that link selects
the thread; thread tools also accept the link as `session_id`.
