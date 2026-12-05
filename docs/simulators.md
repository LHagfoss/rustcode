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

The app calls `_rustcode/simulator/{devices,boot,shutdown,stream,input,screenshot}`
on the engine of the machine it shows (`rustcode/engine/src/acp/simulator_panel.rs`)
and receives `_rustcode/simulator/frame` notifications with `deviceId` and a
`frame` or an `error`. Inputs carry coordinates as fractions of the screen
(0 to 1 from the top left), which the engine maps to points on iOS and pixels
on Android. A paired device reaches these methods with `threads` access
(`rustcode/engine/src/remote_gateway/access.rs`).
