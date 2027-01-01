# Computer use: browser preview

RustCode can expose six browser tools through its own `rustcode` MCP server:
`browser_open`, `browser_navigate`, `browser_read`, `browser_screenshot`, `browser_click` and
`browser_type`. External harnesses use the same injected server as the thread
and orchestration tools; the built-in harness exposes matching tools through
its normal tool permission gate. Every call is forwarded to the engine, authenticated
with the thread token, and asks through RustCode's approval card. Missing
approval channels, denial and cancellation fail closed.

## Enable

**Browser on localhost** is on by default: every harness gets the browser
tools (Claude Code, Codex and the others over MCP),
and they open this computer's own servers (`localhost`, `127.0.0.1`, `::1`, any
port), so an agent can check the dev server it started. Turn it off in
**Settings → Voice & computer use** (`localhost = false` under `[computer_use]`).
The built-in harness loads the browser and desktop tools on demand: they are
not in its fixed tool list but in its MCP menu, as server `rustcode`, so the
conversation (a request to open a page or use an app), a `list_mcp_tools`
lookup or an earlier call brings them in without spending the fixed list's
byte budget.

Other sites are **off by default**. In the same page, turn on the switch in the
**Computer use** title (Browser tools) and add allowed domains. The section
reports when Chrome/Chromium needs installing. Every action asks for approval
unless the thread holds a site grant (below).
Only headless mode is currently supported. You can also edit your user
`~/.config/rustcode/config.toml` (or `RUSTCODE_CONFIG_DIR/config.toml`), add:

```toml
[computer_use]
localhost = true
enabled = true
allowed_domains = ["example.com", "*.example.org"]
# Optional, when Chrome/Chromium (or Edge on Windows) is not in a standard location:
# executable = "/path/to/chromium"
```

Start a new thread after changing the setting. Ask it to open
an allowed URL, approve the action in RustCode, then read, click a CSS selector,
or type into a CSS selector. Each step asks for approval, including reads and
screenshots, until you allow the site for the thread. Auto-approve does not skip these cards on any harness,
and a headless `rc` run, which has nobody to ask, refuses the tools. Plan mode
refuses `browser_open`, `browser_navigate`, `browser_click` and `browser_type`; reads and
screenshots still ask. Turn `enabled` and `localhost` off to refuse subsequent calls. No browser is
installed or launched until the first approved action.

### Navigate the current page

Use `browser_navigate` with `{"action":"back"}`, `{"action":"forward"}` or
`{"action":"reload"}`. Each call asks for approval, even with a site grant.
History can cross origins. RustCode checks the destination against the current
browser settings and returns `ok: false` without navigating if the entry is
unavailable or disallowed. A dispatched navigation clears element refs.
Use `browser_read` to verify the result and obtain fresh refs, especially
when `loaded` is false after the 15-second wait.

### Work with tabs

Use `browser_navigate` for tab actions. Each call asks for approval and returns
the active tab ID and the open tab IDs on success. IDs are local to the
running browser. Listing does not expose background titles or URLs.

- `{"action":"new"}` activates a blank tab. Use `browser_open` to load a URL.
- `{"action":"list"}` shows up to eight tabs.
- `{"action":"switch","tab":2}` brings tab 2 into Preview. Use `browser_read`
  for fresh refs after switching.
- `{"action":"close","tab":2}` closes tab 2. Closing the active tab selects
  the oldest remaining tab. The last tab stays open.

Tabs share the thread's browser profile and site grants. They keep separate
page state and history. Preview follows the active tab. Switching exits
inspection mode. Take control pauses agent access to all tabs. Closing the
thread browser ends every tab.

### Use Preview beside chat

Open **Preview** in the thread panel or choose a listening server. The
agent runs muted Chrome on the thread’s machine even with Preview closed.
Opening Preview attaches to the active tab. Closing it ends the stream to
this window. Agent work never opens a floating window or moves the desktop
pointer. Approval cards and activity history still apply.

- Use **+** for another tab. The address field accepts allowed HTTP(S)
  addresses and sends searches to Google only if the browser can visit it.
  The menu offers find, hard reload, system browser, appearance and zoom.
  New tabs list up to five recent addresses from this thread without query
  strings or fragments. Remove one with its ×. The menu can clear cookies
  or cache for all tabs in this isolated browser after confirmation.
  With focus inside Preview, use Ctrl or Command with L, F, R, T, W (with
  multiple tabs), plus, minus or 0.
- Click the dimensions for Fill, Desktop, Tablet, Mobile, rotation or a
  custom size. The viewport applies across tabs. Zoom scales the stream.
- **Float preview over chat** lets you drag and resize it. Dock it again
  or close it. **Take control** pauses the agent until **Resume agent**.
- **Pick element** attaches one element. In **Annotate**, click elements
  or drag rectangles, add notes and choose **Add to composer**. Element
  context includes the sanitized selector, component stack, styles and
  available crop. A region includes its crop, coordinates and viewport.
  Review the chips and images before sending. Images can show private data.
- The image button adds the viewport to the composer. Shift-click records
  the tab for up to a minute in windows supporting MediaRecorder. Click
  again to download the silent video. Leaving the tab ends recording.

### Control the headless viewport

Use these `browser_navigate` actions with approval. Coordinates are CSS
pixels from the top left. Read the page again for fresh refs and dimensions.

| Action | Example arguments |
| --- | --- |
| Resize, including before opening a page | `{"action":"resize","width":390,"height":844,"preset":"mobile"}` |
| Hover | `{"action":"hover","x":100,"y":150}` |
| Scroll down, or up with a negative delta | `{"action":"scroll","x":100,"y":150,"deltaY":400}` |
| Drag with the left button | `{"action":"drag","x":45,"y":90,"toX":210,"toY":90}` |

Each dimension must be 320–2560. The optional preset selects desktop
(default), tablet or mobile emulation. Scroll deltas range from −10000 to
10000. These actions run inside the thread browser on every harness.

### Follow computer activity

In the desktop thread header, click **Activity** to see recent browser and
desktop calls since the last prompt. The list shows up to 12 actions from
the last 120 transcript items, newest first. **Done** means the tool
finished. Check the result in the transcript for confirmation. The panel
shows the latest available screenshot. A marker on a window capture shows
the requested click position when the following action gives coordinates
for that window and the capture dimensions are available.

Choose **Open Preview** for browser takeover controls. **Stop turn** stops
the entire running turn, including desktop work. Screenshots may contain
sensitive information even though the summary omits typed values.

### Take control in Preview

Open the thread’s Preview and press **Take control**. Wait for **You have
control** before interacting. The engine finishes the current browser action
first, then refuses browser tools for this thread, including reads and
screenshots on granted sites. You can operate the existing page without
reloading. Closing Preview leaves the pause in place for this engine session.

Press **Resume agent** to restore normal approval rules. Refused calls do
not replay. Tell the agent when to continue if it stopped. The pause only
covers the thread’s browser tools. Desktop control, other tools and other
connected Preview clients remain independent. Another client can resume
control, so reopen Preview to refresh the status after switching clients.

### Allowing a site for a thread

When the card knows the page's site, it also offers **Allow staging.example.com
for this thread**. After that, in that thread, `browser_read`,
`browser_screenshot` and `browser_open` on the same origin (scheme, host and
port) run without a card. `browser_click` and `browser_type` still ask unless
**Also allow clicks and typing on granted sites** is on
(`grant_covers_actions = true` under `[computer_use]`). Another origin, another
thread or a restarted engine asks again: grants are kept in memory only and end
when the thread closes.

While a thread holds a grant, its header shows a **Browser: staging.example.com**
chip. Clicking it is the stop control. The grant ends, the thread's browser
closes, and a browser card still waiting is answered as revoked. The same grants
are listed by `_rustcode/permissions` under `browser`, and
`_rustcode/permissions/revoke` with `id: "browser:<thread id>"` revokes one.
The grant covers calls through RustCode's MCP hub (Codex, Claude Code and the
other external harnesses) and calls the built-in harness makes through the
desktop app's approval card. That card offers the same site option once it
knows the page's origin; a call whose origin is still unknown (no browser open
yet) asks once with only **Allow once**. A redirect lands on another origin and
that one asks again.

Exact domain entries match only that host; `*.example.org` matches subdomains,
not the apex. HTTP and HTTPS only; credentials in URLs are refused. Empty lists
allow nothing. Every connection the browser makes, including page loads, third-party
resources, WebSockets, workers and iframes, goes through a proxy RustCode runs
on a loopback port for that browser (Chrome's `--proxy-server`, with the
implicit localhost bypass removed). It opens a connection only to a host on the
current list, so turning `enabled` off or removing a host takes effect on the
next connection; a connection already open stays open. WebRTC is limited to
proxied connections. The page target's requests are also checked by URL with
Chrome's [Fetch domain](https://chromedevtools.github.io/devtools-protocol/tot/Fetch/),
which refuses other schemes and URLs with credentials. Add resource hosts
explicitly if a page needs them. This is a browser request policy, not an OS
network sandbox: hosts are matched by name, so a listed name that resolves to a
private address is still reached.

## Using Ardia in background tabs

Ask “Use Ardia to read example.com in a temporary tab and close it.”
The built-in `ardia-browser` skill describes [Ardia’s Command Line plugin](https://ardia.dev/docs/cli).
For signed-in web tasks, you can also turn on **Prefer Ardia for signed-in browsing**
in Settings → Voice & computer use → Desktop control on the computer running
Ardia. It starts off. When enabled, `computer_windows` tells Full access threads
to use a named Ardia session on that computer, including paired requests.
Turn it off there to stop recommending Ardia. This is guidance for the agent.
It does not redirect `computer_open`, install a plugin, or grant shell permissions.
The CLI needs to be available on the requested computer. A fresh `ardia browse`
session keeps its tabs, refs and captures separate and leaves the active tab
alone. It shares the browser’s signed-in profile. The CLI runs under shell and
Ardia permissions, outside Preview’s site grants and network policy. Ordinary
Preview calls continue to use an isolated profile.

## Isolation and limits

Chrome runs headless with a separate random profile for each thread below
`<config>/computer-use/`; it never attaches to an everyday browser. Browser
state stays within that profile. A thread's browser closes after 10 minutes
without a browser call, and when the thread is closed or deleted; the next call
starts a fresh one with a new profile, so sign-ins do not carry over. Profiles
are removed when the browser exits. A profile left behind by an engine that
crashed or was killed is removed the next time any thread starts a browser. External harnesses receive a screenshot as an MCP image. On the
built-in harness the tool result is a short note, and the image is saved with
the thread's attachments and shown to the model after the tool batch, like a
pasted image (a model without image input gets it described by the configured
`vision_model`). Each request carries the latest three tool screenshots in
full; older ones are sent as a one-line note, left out five at a time so the
provider's prompt cache is not invalidated on every screenshot. Typed values are redacted from the engine's approval preview;
the harness may retain its own tool arguments in its transcript.

To investigate a failed save, pass `{"network":true}` to `browser_read`.
The untrusted page content includes `sampled_http_status_counts`, for example
`{"200":12,"500":1}`. This samples the navigation and last 255 buffered resource
entries after any wait, counting same-origin HTTP statuses only. The sample
covers the current document, including earlier actions. It cannot attribute a
failure to a particular click. Missing or unsupported statuses, network errors
without HTTP responses and evicted entries are absent. An empty sample is
inconclusive. The counts include no request URLs, headers or bodies.

Use `{"wait_for":"Saved","console":true}` to diagnose a stalled update.
`untrusted_page_content.wait_console_counts` counts new main-frame console
warnings, errors (including failed assertions) and runtime exceptions during
the wait. It is null if the main context is unavailable. The engine discards
replayed messages and returns no log text or arguments. Events before the
read, including errors raised synchronously by a click, are outside the sample.
An immediate match can leave almost no time to observe errors.

After an asynchronous update, call `browser_read` with `{"wait_for":"Saved"}`
to wait up to ten seconds for a case-sensitive substring of the rendered body
text. The result includes `matched` and fresh element refs even on timeout.
Omit `wait_for` for an immediate read. A navigation that destroys the page
context can interrupt the wait. Read again on the new page.

`browser_read` returns the URL, the title, the visible text (capped at 32000
characters) and up to 100 interactive elements from Chrome's accessibility
tree, each with a ref such as `e12`, a role, a name and states like `disabled`
or `checked`. Text fields' contents are never listed, so a password is not
returned. The page's text and elements are wrapped as untrusted content, with a
note telling the model not to follow instructions in them. `browser_click` and
`browser_type` take a `ref` from the latest read (preferred) or a CSS
`selector`. A click uses a real mouse press and release
after scrolling it into view. Before hover and again before pressing, RustCode
waits up to two seconds for a stable, visible, enabled target that receives
pointer input at the visible center. A blocked click returns `ok: false`
and a reason without pressing or closing the page. Read again before retrying.
`ok: true` means input was sent. Check the intended result with `browser_read`.
A stale ref fails with a message to read again. Every script RustCode
runs in the page runs in an isolated world, so the page's own scripts can
neither see nor change it. `browser_open` waits up to 15 s for the page's load
event and says when it had not finished.

RustCode checks standard Chrome locations. On
Windows, Chrome or Chromium under Program Files or `%LOCALAPPDATA%`, else
Microsoft Edge. Calls time out, and a failed or cancelled call closes that thread's
browser. Popups are blocked. No arbitrary JavaScript tool, desktop control,
uploads or downloads UI is provided.

To check a save in one call, use `browser_click` with
`{"ref":"e12","wait_for":"Saved successfully"}`. Choose a case-sensitive
substring that should appear only after this click. If it is already visible
before pressing, the tool skips the press and returns `ok: false`. After a
press, `ok: true` still means input was sent. The tool waits up to ten seconds
in the original document. `outcome: "text_appeared"` records a visible match,
which cannot prove a server committed the change. On timeout or interruption
(such as navigation), `outcome: "unconfirmed"` means to inspect the page with
`browser_read` before considering another click. The tool never retries input.

### Keyboard input

Use `browser_type` with `{"ref":"e4","text":"rust","key":"Enter"}` to
type and submit, or `{"key":"Tab"}` to move from the current focus. Text
requires a ref or selector. A key alone can also target a ref or selector.
Supported keys are Enter, Tab, Shift+Tab, Escape, Space, the four Arrow keys,
Home, End, Backspace and Delete. A targeted key is skipped if focus cannot
be confirmed. Check `text_sent` and inspect the page before retrying.
The same approvals as typing apply. Verify submissions with `browser_read`.

### Checking click behavior

With the desktop dependencies installed, run
`CHROMIUM=/path/to/chromium bun scripts/check-browser-click.mjs` from the
repository root. This exercises the isolated click guard through Chrome DevTools
and checks which elements received mouse presses without running a model.
Append `--json` to capture a report for comparison on the same machine and
Chromium version. Each scenario uses a fresh page. The command exits nonzero
if any scenario fails.

- `inputMs` measures the guard and input dispatch or refusal. `totalMs` also
  includes the optional confirmation wait. Both exclude page setup. Compare
  individual scenarios since some deliberately wait for a timeout.
- `wrongTargetPresses` counts presses outside the original button.
  `blockedCasePresses` counts presses in scenarios expecting refusal.
  `extraPresses` counts presses beyond the first in each case. Counts can
  overlap. Check `missingPressRecords` before interpreting zeros.

These fixtures exercise the production JavaScript through a CDP driver.
They do not measure Rust orchestration, agent task completion or model costs.

## Desktop control

Desktop control lets any harness see and use this computer's own apps with
twelve tools from the same `rustcode` MCP server: `computer_windows`,
`computer_snapshot`, `computer_wait`, `computer_screenshot`, `computer_click`, `computer_type`,
`computer_key`, `computer_scroll`, `computer_drag`, `computer_drag_end`, `computer_batch` and `computer_open`. It runs on **macOS 14 or later**,
**Windows 10 or later**, **Linux X11** and **Hyprland**. GNOME and KDE Wayland have experimental read-only access
([ADR 0011](adr/0011-os-computer-use.md)).
The built-in harness offers them too, loaded on demand (see Enable), with the same
per-app approval card; it drives this computer only, never another machine's.
Windows and Linux differ from macOS where noted under [On Windows](#on-windows)
and [On Linux](#on-linux).

### Enable

On by default, per machine; turn it off under **Settings → Voice & computer
use** › **Desktop control** on the Mac itself. Nothing runs until macOS grants
**Accessibility** (to read apps and act on them) and **Screen Recording** (for
window screenshots). The section shows each one with **Open System
Settings** for the exact Privacy & Security list, and **Ask macOS** shows the
prompts, as does the **Allow desktop control** step under **Settings › System
setup**. While a permission is off the section checks again every two seconds,
and a grant applies without restarting anything. While the app is open it hosts the worker, so macOS checks RustCode's
own grants and lists them as **RustCode**. With the app closed the engine
starts its own worker, which macOS treats as the bare `rc` binary (that
Settings names) with grants of its own. Or set it in `config.toml`:

```toml
[desktop_control]
enabled = false
background_only = true
max_actions_per_turn = 200          # app actions one turn may make (1 to 10,000)
sensitive_apps = ["com.example.Vault"]  # bundle ids (macOS) or executable names such as "vault.exe" (Windows) or "vault" (Linux) that ask on every action
keep_screenshots = false            # save each computer_screenshot in the thread's folder
```

**Background only** (formerly **Never take my cursor**) (`background_only`) defaults to on. Change it in
**Settings → Voice & computer use → Desktop control** on the computer being
controlled. It blocks foreground clicks, keys, typing, scrolling and drags
before any approval prompt, including paired requests, existing grants and
Full access. The agent gets `foreground_disabled` if a gesture needs the
real pointer. The switch also stops subsequent foreground batch steps.
Turning it off allows the separate foreground approvals described below.
Hyprland isolates input and the Wayland portal is read-only, so neither
shows the switch. Launching an app can still change focus.

Use `computer_*` for desktop input. If background input fails and foreground
is blocked, report the limitation. See the [command guard](command-guard.md)
for shell coverage and its limits.

Start a new thread after changing `enabled`. With desktop control on, the
section also sets **Actions per turn**: once a turn has made that many
`computer_*` calls on apps (listing windows does not count), the next one is
refused with `action_limit` and nothing runs until you send another message.
Successful local and paired calls report `action_limit` (used, cap and left)
from the calling thread, including screenshots and free window listings.
Each batch step counts. With a fifth or one action left, the answer also
prompts the agent to checkpoint before starting work it cannot finish.
For a long run, set **Actions per turn** before starting or send “continue”
after a checkpoint. Verify the target and any pending submission before
resuming to avoid duplicate input.
**Always ask in these apps** adds bundle ids to the fixed list of password
managers and system settings that ask on every action, whatever the thread
was allowed.

### On Windows

- **No permissions to grant.** Settings shows no Accessibility or Screen
  Recording rows. Windows does keep a normal process from sending input to
  an app that runs as administrator (UIPI): those actions fail with a message
  to hand the app to the user. The secure desktop (UAC prompts,
  Ctrl+Alt+Del) is never automated.
- **Apps are named by their executable.** The app key that grants and
  **Always ask in these apps** match is the executable's file name in lower
  case, such as `chrome.exe`; the card shows its file description ("Google
  Chrome"). Store apps hosted by `ApplicationFrameHost.exe` are listed under
  their own process. Windows Settings, the credential prompt, UAC's
  `consent.exe` and the common password managers (1Password, Bitwarden,
  KeePass, KeePassXC, LastPass, Dashlane) always ask.
- **Background input is posted to the window.** `computer_snapshot` reads UI
  Automation. A click on a ref uses the element's Invoke, Toggle,
  SelectionItem or ExpandCollapse pattern; typing into a ref appends to its
  Value pattern; scrolling a ref uses its Scroll pattern. Otherwise clicks,
  scrolls, single-window drags (with `release: true` and no modifiers), keys
  and typing are posted to the window's child under the point (or its focused
  control) as window messages (`how: "event"`), so RustCode does not move the
  user's physical pointer or change foreground focus. Message delivery is
  separate from app support: whether a given app (including covered Electron
  or Chromium windows) honors posted drag messages or key combos with
  modifiers depends on the app and remains to be verified on native Windows;
  check the `after` screenshot before assuming a gesture took effect.
  Cross-window or cross-app drags (`to.pid`), drags with `modifiers`, held
  drags (`release: false`), and apps that ignore posted window messages
  require `foreground: true` (and separate foreground approval), which brings
  the window to the front and sends the input through `SendInput`
  (`how: "foreground"`); `foreground: false` refuses ineligible gestures
  without moving the pointer. `cmd` in a combo means Ctrl; `win` is the
  Windows key.
- **Screenshots** use `PrintWindow`, which draws a covered window too;
  minimized windows are not listed. Pixels are physical (the worker is
  per-monitor DPI aware), longest side 1600 px.
- **Agent cursor.** Pointer actions (clicks, scrolls and drags) show
  RustCode's own click-through, non-activating layered cursor overlay at the
  target monitor's DPI, excluded from captures (`WDA_EXCLUDEFROMCAPTURE`; if
  capture exclusion fails, the overlay fails closed and stays hidden without
  blocking input), without moving the user's physical pointer or taking focus.
  The app does not host the worker: the engine starts `rc computer-worker`
  itself on the first desktop call (log:
  `<config>/computer-use/desktop-worker.log`) and stops it after two idle
  minutes.

### On Linux

- **GNOME and KDE Wayland (experimental, live verification pending).**
  Enable Desktop control in Settings › Voice & computer use. Each read asks
  for approval, including window lists. AT-SPI2 supplies accessible windows,
  snapshots and waits. Windows may be missing or unordered. Use an explicit
  window ID. Bounds are window-relative and can be unavailable.
  For each screenshot, select the requested window in the system picker.
  Cancel if unsure. The portal cannot confirm which process owns your selection.
  RustCode reads one frame and closes the session without saving a grant.
  The picker and frame must finish within 16 seconds. Capture needs
  `/usr/bin/python3`, PyGObject, GStreamer 1 with PipeWire, PNG and appsink
  plugins, and a ScreenCast portal that reports window sources. Input,
  batches and app launches are disabled, including actions by ref.
- **X11 and Hyprland** need an X11 desktop with `DISPLAY` or a Hyprland
  session with `HYPRLAND_INSTANCE_SIGNATURE`. Other Wayland compositors and
  servers without a desktop are unsupported.
- **On Hyprland**, `computer_windows` lists Hyprland's windows (front to back:
  the workspaces on screen first, most recently focused first) through its
  IPC socket, and `computer_screenshot` captures one window through
  `ext-image-copy-capture-v1`, even when it is covered or on another
  workspace, with no portal dialog. Snapshots and ref actions work as below.
  RustCode refuses raw pointer and keyboard input on your Hyprland desktop,
  even with `foreground: true`. Existing windows support accessibility
  clicks and insertion into editable fields by ref.
- **For full input on Hyprland**, ask the agent to open a fresh app with
  `computer_open`. The approval names the temporary profile. Each thread
  gets its own 1440 × 900 X11 desktop, keyboard, clipboard and pointer.
  Pick a window marked `"desktop": "agent"` in `computer_windows`. The agent
  can click, scroll, type, use shortcuts and drag there without switching
  your workspace. Its orange arrow appears in screenshots. Omit
  `foreground`. If startup fails, RustCode never retries on your desktop.
- **Requirements and lifetime.** Install Xvfb (`xorg-server-xvfb` on Arch)
  and `dbus-run-session`. Use system-installed X11-compatible apps with
  desktop entries. Launching uses `gio` or the desktop launcher, and URLs
  need `xdg-open` and a browser configured in the fresh environment.
  Wayland-only apps cannot run there. The temporary home and session bus
  keep your usual profile and logins separate. Apps still run with your
  Unix permissions and can access files on disk. Save work outside the
  temporary home before ending the thread. The engine allows four private
  desktops at once and removes them on thread teardown, when desktop
  control is disabled, or after 30 minutes without a private desktop call.
- **Apps are named by their executable**, such as `firefox`. GNOME Settings,
  KDE System Settings, Seahorse, KeePassXC, 1Password, Bitwarden and the
  polkit password prompt always ask.
- **Background actions on X11 and Hyprland go through AT-SPI2.** `computer_snapshot` reads the
  accessibility bus (RustCode turns `org.a11y.Status.IsEnabled` on, so apps
  started afterwards expose their tree; Chrome and Electron apps read that
  switch when they start, so restart one opened before, or start it with
  `--force-renderer-accessibility`). WebKitGTK apps, the RustCode app
  included, are read through the role numbers they report. A click on a ref runs the element's
  click, press, activate or toggle action, and typing into a ref inserts the
  text at the end of an editable field, both behind the user's windows.
- **On a regular X11 session**, X11 has no way to send
  input to a background window that apps accept, so pixel clicks, scrolls,
  keys and typing without a ref answer with a message to pass
  `foreground: true`. That brings the window to the front (`_NET_ACTIVE_WINDOW`)
  and sends the input through XTEST. A click or scroll puts the pointer back
  where it was. Characters the keyboard map lacks are typed through a spare
  keycode mapped for the moment. `cmd` in a combo means Ctrl; `super` (or
  `win`) is the Super key.
- **X11 screenshots** read the window with `GetImage`, cut to the screen. Under
  a compositing window manager a covered window captures whole; without one
  the covered parts show what covers them. Minimized windows are not listed.
- On a regular X11 desktop there is no separate agent cursor.

### Action record

Every `computer_*` call on an app is recorded for its thread as a
`computer_use.action` event: the tool, the app's bundle id, `ok` or `failed`,
how long the action took (`action_ms`) and the capture after it (`after_ms`),
and the machine that asked when another one did. Typed text and other
arguments are never recorded. Read it back with `read_activity` or
`rc data query` ([data-store.md](data-store.md)); the
`computer_use_actions_daily` view sums actions, failures and timings per day,
tool and app. **Keep screenshots** (off by
default) also saves each window screenshot an agent takes under the thread's
`artifacts/computer/` (`rc threads path <id>` prints the thread's folder) and
names the file in the event's `screenshot` field. Screenshots a paired
machine asks for are not kept on the computer that took them.

### How an agent works

1. `computer_windows` lists on-screen windows with their `window_id` and `pid`.
   On macOS it omits WindowManager icon and gesture overlays and windows
   smaller than two points on either side.
2. `computer_snapshot` reads one window's accessibility tree (defaulting to
   the app's main or largest window when `window_id` is omitted). Each element
   gets a ref such as `e12`. Pass `query` for a case-insensitive substring
   filter on role, label or value when a large browser or Electron window
   truncates. Password fields are marked and their values never listed;
   everything read is wrapped as untrusted screen content.
3. `computer_click`, `computer_type` and `computer_scroll` act on a ref, and
   the app works behind the user's windows: the user's pointer, keyboard focus
   and front window stay theirs. A click presses the element through
   Accessibility when it can (falling back to a background click if `AXPress`
   is unsupported, or noting when an element vanished mid-press so a closed
   sheet is not clicked twice). On Mac, `computer_type` first tries to insert at
   the referenced field's selection through `AXSelectedText` without asking it
   to focus. It checks the raw field value after the write. Only a field that
   started empty and stayed empty qualifies for a keyboard retry. RustCode
   confirms the same field still has focus and is empty before sending keys.
   An ambiguous edit stops the action. Check the field when `verified` is false.
   A direct edit reports `target` instead of `focus`. When a key follows in the
   call or more steps follow in a batch, it keeps the keyboard path so subsequent
   input reaches that field. If direct insertion is unavailable and the field's
   `AXFocused` attribute does not take in Chromium or Electron, RustCode clicks the
   element in the background first to move focus there. Otherwise clicks, keys
   and typing are posted to the app's process through WindowServer
   (`SLEventPostToPid`), after its window is made key without being raised;
   keyboard events carry the authentication message Chromium asks for, and a
   left click is preceded by a move and an off-screen press, so Chromium and
   Electron apps (Discord, Slack, Chrome, VS Code) take it as a real gesture.
   `computer_type` and `computer_key` also accept an optional `window_id` to
   keep focus and the `after` capture on that window. If the target brings
   itself to the front anyway, RustCode tries to restore the previous app or
   its covered window unless hardware input suggests the user switched apps.
   This is Cua Driver's recipe (MIT) on private interfaces; when they are
   missing the public per-process post is used. Only when the switch allows it and an app still ignores
   the input does the agent pass `foreground: true`, which brings the app to
   the front and sends the input through the system's own input stream (it
   takes focus; a click or scroll moves the user's pointer for the moment and
   puts it back where it was). Foreground input is approved separately from
   background control of the same app.
4. The answer to `computer_click`, `computer_type`, `computer_key` and
   `computer_scroll` carries `after` when the window can be captured. It uses
   the action's window when available, the app's main window for macOS
   keyboard actions when Accessibility identifies it, or the largest listed
   window for that app. Capture starts 60 ms after the action and samples
   the window every 150 ms until frames have agreed for 300 ms or the
   three-second deadline is reached. Frames are compared on a 64-pixel
   grayscale thumbnail, so a blinking caret or a small spinner does not keep
   the window from settling. The latest
   successful frame supplies the pixels for the next action.
   `after.settled` reports frame agreement, which cannot prove navigation
   finished. When the window is still changing, the result suggests
   `computer_wait` for the expected control. If a wait times out, inspect
   the window with `computer_snapshot`. Check completed steps before resuming
   a stopped batch. An unchanged screenshot or expired wait alone cannot
   tell you whether a submission succeeded. Retry in the foreground only
   when you have verified failure and repeating the action is safe.
   Wait for the intended content or take a fresh screenshot if
   Accessibility returns no elements and the screen is safe to capture.
   On macOS a changed window title invalidates pixel coordinates. Identical
   titles can hide tab switches, so use a separate window for the run.
   The automatic capture is scaled to 1024 px on its longest side, smaller than a
   `computer_screenshot`'s 1600, so it costs fewer image tokens: the worker
   scales the window itself and keys the next `x` and `y` to that capture's
   size, so a click or scroll that follows still lands where it aimed. On
   macOS, `computer_type` also reports the role and label Accessibility
   exposed for the element focused just before typing.
   Typing 4–8 ASCII digits (optionally separated by spaces or hyphens)
   suppresses the automatic screenshot for that call or batch. This cannot
   detect all codes or protect later captures. Use `after: false` throughout
   sensitive flows and avoid explicit captures there.
   Pass `after: false` to skip that capture when the next step does not
   depend on what the window shows, and `key` on `computer_type` (such as
   `return`) to press it right after the text is in, in the same call.
5. `computer_screenshot` captures one window (ScreenCaptureKit, longest side
   1600 px). To inspect small controls, add `"region":[50,0,50,50]` for the
   top right quarter. The four whole percentages are left, top, width and
   height relative to the full window, even after another crop. The rectangle
   must fit inside the window and have positive size. The worker captures
   the whole window locally at up to 4096 pixels on its longest side, then
   crops and scales the result to fit 1600 pixels. This is a detail aid,
   not a privacy boundary. Use matching versions on paired machines.
   Use the returned image’s top left as the origin for the next pixel input.
   A full screenshot (omit `region`) or a new full-window `after` image
   restores full-window coordinates. Pixel coordinates for `computer_click` and `computer_scroll`
   (`x`, `y` with `window_id`) are pixels of the latest screenshot of that
   window, for canvases and custom views without a usable tree. If macOS
   reports that the window moved or resized, take a fresh screenshot and
   retry the click or scroll before sending input that depends on it.
   Open and save panels, sheets and other modal panels need
   `foreground: true` from the start: background input can hide them while
   the app still waits. A background key combo can also reach an app's menus
   but miss a web view's own key handler.
6. `computer_wait` waits for an element matching `query` to appear (or, with
   `gone: true`, to disappear) in a window, checking its accessibility tree
   immediately, again after 100 ms, then every 300 ms for up to `timeout_ms` (default 5 s, at most 20 s). It
   answers like `computer_snapshot`, with refs, plus `found`, `timed_out`
   and `waited_ms`, so a page load or an opening sheet takes one call
   instead of a screenshot after every guess. It is approved like a
   snapshot.
7. `computer_drag` takes `from` and `to`, each a ref or screenshot coordinates.
   On macOS and Windows, ordinary drags within one window are delivered in the
   background (`how: "event"`). RustCode moves its own cursor and posts the
   gesture to that window without moving the real pointer (app support for
   posted background drags varies by app, especially for covered Windows
   Electron/Chromium windows; check the `after` screenshot before retrying).
   On macOS, for an `AXSlider` with a range in the snapshot, use
   `{"pid":700,"from":{"ref":"e4"},"to":{"value":65}}` to set an exact value
   without dragging. Check `value` for the readback (null if unavailable).
   Use `duration_ms` (50–5000) and `steps` (2–200) to adjust the move. Background
   defaults to 160 ms over 12 moves, foreground to 400 ms over 24. `hold_ms`
   adds time at the target. Gesture setup and the `after` capture take extra time.

   On Hyprland, drag only between private desktop windows and omit
   `foreground`. Elsewhere, set `foreground: false` to refuse real pointer
   input. Cross-window drops,
   `to.pid` for another app, `modifiers`, held drags and drags on regular X11
   require foreground approval and visible endpoints. If two refs resolve
   to different windows, request `foreground: true` explicitly. Update both
   machines before relying on background drags over a paired connection.
   Check the result before retrying an ignored background gesture.
   With `release: false` the drag
   stays hovering and `after` shows the target's drop state; then
   `computer_drag_end` drops (`drop: true`) or cancels it, without asking
   again. A cancel presses Escape and lets go back at the start. Until then
   other input is refused, and a drag nobody finishes is cancelled after 60
   seconds or when the turn ends.
8. `computer_batch` runs up to 20 `steps` (click, type, key, scroll or wait)
   in one app in one call, so a form takes one model call instead of one per
   field. `pid`, `foreground`, `purpose` and `machine` are set once for all of
   them. It stops at the first step that fails, a wait that times out
   included, and `stopped` says which; `after` is one screenshot at the end.
   A wait renumbers the app's refs, so a step after one cannot use `ref`. End the batch with a successful wait to
   get its matching `elements` and fresh refs for the next call. No
   step starts after 60 seconds, or once you turn desktop control off or end
   the thread's access to the app.
9. `computer_open` opens an http(s) `url` in your default browser, or an
   installed `app`, so an agent does not drive the address bar or the Dock.
   Apps go by name or bundle id on macOS, Start menu name on Windows, and
   name, id or executable on Linux (desktop entries your launcher shows). On
   Hyprland it uses the private desktop described above and returns only
   its windows. On macOS it opens behind the app you are in. Files, commands and other kinds
   of link are refused. The answer lists the windows on screen afterwards.

On macOS, before each action the **agent's cursor**, a rounded arrow in RustCode's
colour, glides to where it is about to act and stays there afterwards. It is
drawn by RustCode in a click-through window that screen captures leave out.

### Approval

- With Full access, ordinary background actions and captures run without a
  prompt. Switching back to Ask ends this coverage without leaving an app grant.
  When enabled, foreground input still needs separate approval.
- Otherwise the first action on an app in a thread asks: **Allow ‹App› for this thread**,
  **Allow once** or **Deny**. Listing windows does not ask.
- Password managers (1Password, Bitwarden, LastPass, Dashlane, Passwords,
  Keychain Access) and System Settings ask on every action.
- `computer_batch` asks like one action, and the card lists its steps. Each
  step counts toward the action cap: a batch that does not fit in what is
  left is refused whole. The apps that ask on every action refuse it.
- Full access covers validated HTTPS links in `computer_open`. HTTP links,
  app launches and all opens below Full access ask every time. Approving an
  open never saves a grant. Its record names the app but not the page.
- `computer_type` refuses password fields: hand those to the user.
- One thread drives an app at a time; another thread gets `app_busy` until
  the controlling thread's turn ends, or for two minutes after its last
  action when no turn of it is running (a call from a paired machine).
- Typed text is redacted on the card. Each action is logged as the
  `computer_use.action` operational event (thread, tool, app, outcome).

### Stop

The agent's cursor glides to each target on a short eased arc (longer moves
take longer, up to about 0.4 s), starting from the user's pointer the first
time, and eases through a brief press on each click. It then floats smoothly
at 60 fps inside a layer-backed overlay for about 12 seconds before settling
onto its resting point. Moving your own pointer or typing does not dismiss it;
pressing it pops it away (it swells, blurs and fades in about a quarter of a
second), and after 30 seconds untouched it fades away on its own. Either way
it comes back when the agent acts again.
After the app restarts it stays hidden until the agent acts again, then glides
from where it last rested (`<config>/run/cursor-position`). Its outline is Cua
Driver's default cursor (MIT). Nothing is added to the menu bar.
Turning the switch off, closing the thread, or revoking `desktop:<thread>`
through `_rustcode/permissions/revoke` also ends a thread's grants. The worker
(`rc computer-worker`) runs as a child of the RustCode app, listening on
`<config>/run/computer-worker.sock` for the engine (the same `rc` binary, or
one with the same stable signature, so an engine started before an update
still connects), and starts again if it exits. When a check finds a
permission missing, the worker asks a fresh copy of itself every three seconds
for 15 minutes and starts over in place once the user has granted it, so a
grant in System Settings applies without restarting the app; its log is
`<config>/computer-use/hosted-worker.log`. With the app closed, the engine
starts a worker of its own on the first desktop call, which exits after two
idle minutes; its log is `<config>/computer-use/desktop-worker.log`.

### Across paired machines

Every `computer_*` tool accepts an optional `machine` argument (the machine id
or name from `list_machines`). A thread running on another paired computer—for
example a headless Linux server—can control your Mac's desktop while the
RustCode desktop app is open on the Mac and Desktop control is switched on
there:

- On machines where desktop control is off or unsupported locally, the
  `computer_*` tools are still listed to every harness (Claude Code, Codex
  and the others) whenever an app supporting orchestration version 23 or
  newer is attached; a harness given the short deferred list finds them with
  `tool_search` (`computer` or `computer_use`). Search by name to load specific
  tools together, such as `computer_snapshot computer_wait computer_batch`.
  Use a targeted wait for a control that is still loading. When the click
  and expected control are known, a batch ending in a wait returns fresh
  refs in one call. The MCP instructions tell the agent to use desktop tools
  for any request to work in the user's apps, with `machine` when the user's
  computer is not the one the thread runs on, even when its harness has no
  computer-use tools of its own.
- The call routes from the remote thread's engine through the RustCode app on
  the controlled computer to that computer's local engine
  (`_rustcode/desktop/call`).
- `_rustcode/desktop/call` is never exposed over remote ACP (`acp_relay.rs`),
  and remote `_rustcode/settings/set` cannot enable `desktop-control`: no
  paired device can turn desktop control on or drive a desktop without the app
  open on that computer.
- The approval dialog opens on the controlled computer, names the remote
  machine and thread, redacts typed text, and still appears for permitted foreground requests,
  app launches, HTTP links and sensitive apps. For HTTPS links and ordinary background actions the controlled
  app checks the calling thread’s explicit Full access setting on each request.
  A global default alone does not qualify.
- Remote `computer_screenshot` results that exceed 600 KiB as PNG are
  re-encoded as JPEG at the same pixel dimensions so they stay inside the
  remote ACP frame limit without shifting click coordinates.
