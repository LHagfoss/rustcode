# Simulators and emulators

The **Simulator** tab in the right panel shows an iOS Simulator or Android
emulator live, on this computer or on any paired machine. Open it from the
panel's tabs or the command palette (**Open Simulator**).

- The tab lists the machine's devices, grouped by platform. **Open** shows a
  running one; **Start** boots one that is off and shows it once it runs.
- **Click** taps, **click and hold** long-presses, **drag** swipes, the
  **wheel** scrolls, and keys pressed over the screen type into the focused
  field. The rail beside the phone has Home and Lock (Android adds Back and
  Recent apps), **Save screenshot**, **All devices** and **Shut down**.
- **Machine** (shown when paired machines are online) picks whose devices to
  show: a thread on a Linux server can show the iPhone simulator of a paired
  Mac. The panel starts on the machine the selected thread runs on.
- A device that is off has **Start**; a running emulator or simulator has
  **Shut down**. Android emulators start without a window of their own,
  since the panel is their window.

## Agent tools

Agents use the same devices through four tools, from any harness's
`rustcode` MCP server, RustCode's own harness (this computer only) or
`rc tools call`:

| Tool | Does |
|------|------|
| `simulator_devices` | Lists the devices, whether each runs, and what a platform lacks (Xcode, the Android SDK, AXe) |
| `simulator_screenshot` | The screen as an image |
| `simulator_describe` | The screen as text: each labelled or tappable element with its role, label, value, id and centre |
| `simulator_control` | `tap`, `long_press`, `swipe`, `type`, `key`, `button`, `open_url`, `launch` (a bundle id or package name), `boot` and `shutdown`; answers with the screen after the action unless `after` is false |

Coordinates are pixels of the screenshot the agent was shown (its shorter
side is at most 540), and `simulator_describe` gives centres in the same
pixels, so an agent can tap what it read without a screenshot first.

Each tool takes `machine`, an id or name from `list_machines`. A thread on
a Linux server passes the paired Mac to use its iOS Simulators: the engine
running the thread sends the call to the app (orchestration version 25),
and the app runs it on that machine's engine with
`_rustcode/simulator/call`. The user can watch the same device in the
Simulator tab while the agent drives it. No approval is asked: a simulator
holds what threads build, as the `threads` access level already allows.

## What each machine needs

Nothing is bundled with RustCode; each machine uses the tools it already has.

| Platform | Needs | Without it |
|----------|-------|------------|
| iOS | macOS with Xcode (`xcrun simctl`) | The machine lists no iOS devices and says why |
| iOS input | [AXe](https://github.com/cameroncooke/AXe): `brew install cameroncooke/axe/axe` | The screen streams but taps and typing fail; the panel shows the install command |
| Android | The Android SDK's `platform-tools` (`adb`) and `emulator`, found through `ANDROID_HOME`, `ANDROID_SDK_ROOT`, Android Studio's default folder or `PATH` | The machine lists no Android devices and says why |

Android works on macOS, Linux and Windows; a Linux server needs KVM for a
usable emulator. Phones plugged in over adb are listed too, and can be driven
but not shut down.

## Cost

The engine captures a device's screen only while a panel streams it: about
four captures a second, sent only when the screen changed, as JPEG frames
whose shorter side is at most 540 pixels. A closed tab costs nothing.

## Protocol

The app calls `_rustcode/simulator/{devices,boot,shutdown,stream,input,screenshot,call}`
on the engine of the machine it shows (`rustcode/engine/src/acp/simulator_panel.rs`)
and receives `_rustcode/simulator/frame` notifications with `deviceId` and a
`frame` or an `error`. Inputs carry coordinates as fractions of the screen
(0 to 1 from the top left), which the engine maps to points on iOS and pixels
on Android. A paired device reaches these methods with `threads` access
(`rustcode/engine/src/remote_gateway/access.rs`).
