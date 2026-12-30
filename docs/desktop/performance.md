# Desktop performance

Part of [docs/desktop.md](../desktop.md).

## Performance

`bun run perf [prod|dev] [--seconds 30] [--rate 100] [--replay file.jsonl]`
builds the UI (`prod`: `vite build` + `vite preview`; `dev`: a Vite dev
server with its own dependency cache, on ports 1434/1433) and drives it in
headless Chrome against `?transport=perf` (`src/acp/perf.ts`): the mock
engine plus 500 threads, `perf-long` (2,000 messages, 5,000 rows),
`perf-stream` (reply chunks at `--rate` per second with a running tool call
every 40 chunks) and, with `--replay`, `perf-real`, a recorded real
`session/load` (record one with `initialize` + `session/load` against a
copy of a thread folder in a scratch `RUSTCODE_CONFIG_DIR`). Every engine
line arrives as its own task, as Tauri channel messages do. It prints
startup, time to the transcript's first rows, React commits, long tasks,
frames, key-to-next-frame latency while typing in the composer during the
stream, ⌘K and search from the sidebar, and idle main-thread time. `--profile`
(with `--inclusive`) prints the hottest functions of an unminified
production build, `--trace` main-thread time by trace event. Chrome stands
in for WKWebView: compare runs with each other.

It finds Chrome or Chromium on macOS and Linux (`CHROME_PATH` names another).
CI runs it on every desktop pull request with `--budget
scripts/perf-budget.json`, which fails the job when a metric passes its
budget, and keeps the JSON as the `desktop-perf` artifact. Only what a shared
runner measures steadily is budgeted: React commits while idle, while
streaming and when reopening the long thread, the stream's backlog after it
ends, heap, time to the thread list, first open and reopen times, and p95
key-to-frame latency in the command palette. Both the shortcut and sidebar
search probes use the same palette with different queries. They check
the typed query and frame sample count. Timing limits leave room for
shared runner variance. A leak check then switches between four threads 40 times
and fails on growth after the first round: more than 5 MB of heap after a
forced collection, 200 DOM nodes, 20 event listeners or any document
(`leak.*`; a healthy run grows by under 1 MB and no nodes). It reads the
counters three times over two seconds and keeps the lowest, so memory a
collection has not freed yet does not fail the run (one run on unchanged
code read 1,732 listeners and 23 MB more after a single sample). The commits while first opening the
long thread (`open2000.commits`) are recorded but not budgeted: they scale
with how long the load takes on the runner, 24 to 500 on the same code. Raise a budget
only with the change that needs it, and say why in the pull request.

A thread counts as open only once its load says `loaded`, the transcript on
screen is that thread's (its `role="log"` names one in `data-thread-id`) and
it has drawn its rows: four, or every row of a shorter history. A wait that
gives up reports `>ms (reason: phase, rows, items, shown)` instead of a
number, so a short `--open-timeout` fails the budget rather than passing as a
fast open. `--replay` with no lines skips `perf-real` and says so. The rule
and its tests are `scripts/perfReadiness.ts`.

What was slow, and what changed:

- **The transcript did not virtualize.** The chat column had no
  `min-height: 0`, so it grew to the full transcript height and every row
  (5,000 in `perf-long`) was in the DOM; switching threads re-rendered and
  re-measured all of them. Now the column is bounded, the transcript is
  keyed by thread and starts at its end, measured row heights are kept by
  item id, and a newly mounted row keeps its estimate until its
  ResizeObserver entry (reading `offsetHeight` in the ref forced a layout
  per row).
- **Every engine line was a store update and a render**, notifying every
  subscriber. Lines are now queued and applied once per animation frame
  inside one batch (`state/batch.ts`): state updates at once, subscribers
  hear once. Inside the batch the reducer changes arrays it made in that
  batch in place (`foldingBatch`), so a replay no longer copies the
  transcript per update, and a streamed chunk closes open thoughts by
  looking back to the last reply, not over the whole thread.
- **The sidebar re-rendered all rows per chunk** (it subscribed to every
  thread). Rows are memoized and read only their flags; row selectors look
  sessions up by id instead of scanning the list. The composer ignores
  transcript changes.
- **Markdown was re-parsed whole per chunk and per remount.** A streaming
  reply is split into blocks and only the last one re-parses; finished
  text is parsed once and its element tree is cached by its text; Shiki
  output is cached, so a remounted code block is coloured in its first
  frame.
- **Engine stderr** was appended to the store per line; it is now batched.

Before (HEAD before these changes) and after, `perf-long` at 2,000
messages, streaming 100 chunks/s for 30 s with a key press every 120 ms,
Chrome headless on an Apple silicon Mac:

| | prod before | prod after | dev before | dev after |
|---|---|---|---|---|
| Thread list after load | 270 ms | 400 ms | 1.26 s | 1.08 s |
| Open 2,000-message thread, first rows | > 120 s (200 messages: 25.5 s) | 131 ms | > 60 s at 200 messages | 180 ms |
| Open recorded real thread (1,437 updates, 3.5 MB) | 51.2 s | 110 ms | > 60 s | 251 ms |
| Switch back to an open long thread | 189 ms (500 rows) | 13 ms | 757 ms | 61 ms |
| Streaming: frames per second | 32 | 60 | 4.8 | 60 |
| Streaming: dropped frames in 30 s | 838 | 3 | 1,701 | 15 |
| Streaming: long tasks > 50 ms | 3 (max 72 ms) | 0 | 143 (max 325 ms) | 2 (max 192 ms) |
| Streaming: main thread busy | 100 % | 22 % | 97 % | 31 % |
| Streaming: backlog after the stream ends | 110 s | 0 | > 120 s | 0 |
| Key to next frame while streaming, p50 / p95 | 31 / 40 ms | 9 / 16 ms | 85 / 188 ms | 10 / 16 ms |
| Sidebar filter over 500 threads, p95 | 64 ms | 28 ms | 408 ms | 54 ms |
| Idle main thread | 2 % | 2 % | 96 % (backlog) | 3 % |

The streaming and sidebar "before" rows were measured with 10-message
threads, as the larger ones did not finish loading. Most of the dev-mode
gap is React's development build (StrictMode double renders, dev-only
checks and the Performance-track logging); in dev mode streaming and
opening threads are now smooth too. Natively (`tauri build --debug`, debug
engine, a scratch config) the engine now starts 0.85 s after launch
instead of when the page asks for it (1.4 s); idle, the shell, the
WebContent process and the engine sit at 0 % CPU.

After the loading, toast, glass header, full-window Settings, pictures,
diagrams and turn folding round (`perf prod`, same machine, before / after):
startup thread list 261 / 244 ms; first rows of the 2,000-message thread
149–163 / 152–221 ms (runs vary by about 60 ms; its longest task 62–80 ms
in both); reopening it 6.5 / 5–13 ms; streaming 60 fps with 2 dropped
frames, key-to-frame p95 15.3 / 15.7 ms, main thread 22 / 23 % busy; idle
1–2 %. Mermaid is its own lazy chunk; the opening thread's skeleton shows
only after 200 ms, so a fast open never draws it.

A later round, measured with `perf prod` on a Linux server without a GPU
(Chrome's software renderer, so compare only before with after):

- **A thread's load replay rendered once per frame behind the skeleton.**
  The transcript is not drawn until `session/load` answers, yet every frame
  of replayed updates notified the store and re-rendered the chat view, the
  details panel and the sidebar: 341 commits and 10.2 s to open `perf-long`.
  While the thread on screen is loading, its `session/update` lines are now
  applied once per 100 ms (`state/replayPace.ts`, `frameQueue`'s `pace`);
  an answer or a request from the engine is applied at once, so the load
  ends when it did before. 38 commits, 1.4 to 1.7 s. A stream in a loaded
  thread is not paced.
- **Pinning the word fade asked each new span for its animations**, and
  each `startTime` it set made the next `getAnimations` flush style again:
  2.8 s of a 30 s stream. One `getAnimations({ subtree: true })` on the
  reply reads them all after one flush (`pinReveal` in `ui/Markdown.tsx`):
  1.6 to 1.8 s.
- **The ⌘K switcher** worked out each thread's project name (two path
  normalizations) and re-ranked actions inside the sort's comparator on
  every key: an 82 ms task with the profiler on. `projectName` keeps the
  names it has worked out and `ranked` ranks each action once: no long
  task, key-to-frame p95 85 to 50 ms.
- Smaller: the details panel serialized the previous turns again on every
  transcript change, `whenText` built two `Intl` formatters per draw of a
  scheduled message, and every shortcut label read the user agent.

A follow-up round addressed the streaming shell, command palette, and
sidebar list (measured with alternating `perf prod --seconds 12 --rate 100`
runs on one Linux host):

- **Streaming shell & command palette**: `ChatView` now subscribes to a
  thread shell that ignores streaming `items`/`toolIndex`/`usage` churn
  (`state/threadShell.ts`), `CardPopover` defers `paneBoundary()` until open,
  `ProjectPicker` skips its sessions subscription while closed, `Transcript`
  avoids redundant pinned `scrollTop` writes and `onScroll` scans, and
  `CommandPalette` uses `GlideHighlight` with cached search haystacks.
  Streaming `renderRootSync` fell ~30 % and main-thread busy time dropped
  from 67.6 % to 64.1 %.
- **Sidebar virtualization & selector narrowing**: lists above 30 rows now
  window to the visible viewport plus overscan (`state/sidebarVirtual.ts`,
  `ui/SidebarVirtualList.tsx`) while preserving section landmarks, custom
  folders, keyboard navigation and drag-and-drop; `Sidebar` and `waiting.ts`
  selectors short-circuit when there are no delegates, picks or links.
  Against the 500-thread perf fixture: `startup.threadListMs` dropped from
  1,512 to 716 ms (−53 %), `startup.heapMb` from 26.9 to 10.1 MB (−62 %),
  `stream.mainThreadBusyPct` from 62.8 % to 58.2 % (−4.6 pp),
  `stream.heapMb` from 41.5 to 21.6 MB (−48 %), `sidebar.keyToFrameP95Ms`
  from 118 to 75 ms (−37 %), and `sidebar.longestTaskMs` from 117 to 0 ms.
  (The vibrancy and `backdrop-filter` cost this section used to suspect was
  measured natively; see below: it is not measurable.)

### The word reveal is not the streaming cost

A reply streaming at 100 chunks/s keeps the main thread about 74 % busy (28
fps, key-to-frame p95 77 ms). The fade on the words being written
(`lib/reveal.ts`, `pinReveal` in `ui/Markdown.tsx`) was the first suspect:
every chunk that draws new words reads the reply's animations with one
`getAnimations({ subtree: true })`, and that read flushes style.

Six alternating runs per variant of `bun run perf prod --seconds 12 --rate
100` on one Linux host (`--port 18548 --cdp 19548`, an isolated `TMPDIR`),
the second variant rebuilt with `renderLive` returning the plain blocks so
only the word reveal was off, medians with the range across runs:

| | reveal on | reveal off | change |
|---|---|---|---|
| Main thread busy | 73.7 % (71.0–75.4) | 70.2 % (67.5–74.7) | −3.5 pp, −4.7 % |
| Frames per second | 27.9 (21.1–30.3) | 29.1 (22.8–35.5) | +4 % |
| Key to next frame p50 | 29.6 ms (26.7–37.6) | 27.2 ms (21.8–33.9) | −2.4 ms |
| Key to next frame p95 | 76.6 ms (70.4–107.6) | 73.2 ms (52.0–79.6) | −3.4 ms |
| React commits per second | 56.6 (45.9–60.5) | 58.6 (47.4–71.1) | +2 |
| Dropped frames in 12 s | 400 (373–486) | 382 (302–467) | −18 |
| Long tasks over 50 ms | 13.5 (12–27) | 13 (12–18) | −0.5 |
| Backlog after the stream | 12.9 ms (9.4–214) | 25.9 ms (12.1–245) | noise |

The reveal was really on: in the dev mock window on `?transport=perf` the
streaming reply kept 68 fading spans at its peak, a sampled span's pinned
`startTime` equalled its `data-birth`, and with the reveal off the stream
drew no span at all. The stream ends with the UI applied either way (the
backlog above, a few milliseconds past the last chunk, with the same
outliers in both variants).

Where the layout goes, from `--trace` on one 12 s stream: Layout 1.5 s,
UpdateLayoutTree 0.9 s, Paint 0.7 s, Layerize 0.8 s, PrePaint 0.6 s. A
trace taken with `disabled-by-default-devtools.timeline.stack`, each
Layout event charged to the last script callback before it, puts 45 % of
that layout under the perf transport's `channel.port1.onmessage` (one
engine line, one render), 30 % after a script callback the trace leaves
unnamed, 7 % under the transcript's `MutationObserver` subtree callback
and 5 % under rAF callbacks. A layout dirties 27 nodes at the median and
128 at p95: it
re-measures the reply's own rows, not the 5,000-row transcript.
`--profile --inclusive` (sampler on, so everything above it is inflated)
names `pinReveal` the largest function of the stream at 751 ms of 12 s,
722 ms of it inside `getAnimations`; but most of that read is the style
pass the frame pays anyway, which is why removing the whole reveal takes
3.5 points of busy time and not 6.

So the reveal is real but small: under 5 % relative, inside the spread of
back-to-back runs, and under the 15 % a fix would need to be worth its
risk. That run used small chunks. For larger bursts, adjacent words in
the same text node that share a start time now share one animation. For
example, 160 words arriving together use 11 spans because the delay stops
increasing after 180 ms. To compare with the block fade alone, turn off
**Settings → Appearance → Effects & layout → Animate streaming text**.

### Native frame rate

`bun run perf:native [prod|dev] [--near60]` runs the same kind of scenarios
in a real WKWebView (`scripts/perf-native.swift`,
`scripts/perf-native-scenario.js`): a floating 1440×900 window set up like
the app's (transparent web view over sidebar vibrancy), against
`?transport=perf`. Per phase it prints the rAF rate, frame-interval p95,
late frames (over 1.5× the display's interval), the main thread's
rendering work after each rAF, long tasks (gaps in a 10 ms heartbeat:
WebKit has no Long Tasks API) and the CPU of the WebContent, GPU and
WindowServer processes. Scrolling is scripted (`scrollTop` per frame): a
proxy, since WebKit scrolls wheel and trackpad input off the main thread
and that input cannot be synthesized here. `sample` cannot attach to the
system WebContent process (SIP), so causes come from this split, a
CDP profile of the same build in Chrome, and A/B runs. "Toggle frame
rate overlay" in the command palette (any build; ⌘⌥F in the dev app) toggles an overlay (`src/lib/perfOverlay.ts`) with the rAF rate,
frame p95, late frames, long tasks, the display's refresh rate, Low Power
Mode and WebKit's 60 fps preference, and logs them to the console every
5 s.

What held the app below 120 fps, and what changed:

- **WebKit renders near 60 fps by default.** Its "Prefer Page Rendering
  Updates near 60fps" feature (on in every WKWebView) runs rAF, CSS
  animations and rendering updates at 60 on a 120 Hz display. The main
  window is now built in `src-tauri/src/webview.rs` (`"create": false` in
  `tauri.conf.json`) on a `WKWebViewConfiguration` with the feature off,
  through the private `_WKFeature` list; every selector is checked first,
  so a WebKit without it leaves the default. WebKit reads it when the page
  is created: set on a live web view it does nothing, so it cannot be
  applied in `setup` to the config-built window.
- **Low Power Mode caps WebKit at 30 fps**, whatever the preference says.
  This Mac had it on for AC power only (`pmset -g custom`: `powermode 1`
  under AC Power), so the app ran at 30 fps whenever it was plugged in.
  The overlay says when it is on; it is the user's setting, not the app's.
- **Shiki's JavaScript regex engine stalled scrolling.** The first
  TypeScript block took 976 ms to highlight in JavaScriptCore (68 ms in
  Chrome, which is why `bun run perf` never showed it), in one main-thread
  task, as a code block scrolled into view; each 200-line block then took
  60 ms. Highlighting now runs in a module worker
  (`src/lib/highlight.worker.ts`) on the Oniguruma WebAssembly engine
  (73 ms first block, 13 ms per 200 lines, none of it on the main thread);
  the main thread keeps the HTML cache, so a remounted block is coloured
  in its first frame. The app's CSP needs no change: Tauri sends it only
  with HTML, and the worker compiles the WebAssembly under the app's
  policy too (checked with it as a meta tag).
- **The right panel animated its slot's width**, so the chat column
  reflowed, every visible row re-measured and the transcript re-rendered
  on each frame for 200 ms (about 40 ms of rendering work per frame). The
  slot now takes its width at once and the frame slides and fades in on
  the compositor (`opacity` with `translate`): one reflow
  per toggle, a quarter of the main-thread work. (Its slide had never run:
  Tailwind 4's `translate-x-*` sets `translate`, which
  `transition-[opacity,transform]` did not list.) The sidebar did the same
  with its own width; at the default 1280 px window the chat column is
  narrower than its 1,036 px maximum, so each frame rewrapped the
  transcript. It now slides out on `translate` and its slot collapses
  after 200 ms (and opens before it slides in).

  The panel was later docked beside the chat rather than floating over it, and
  that one open and close animates the dock's width again (200 ms, a product
  decision: the panel is a column now, so it takes a column's room). What keeps
  it cheap is that nothing else moves: its content is pinned to the card's right
  edge and clipped, a drag writes one custom property per frame with React state
  committed on release, and every other width change (a tab, a window resize, the
  end of a drag) is committed with the transition off in the same frame.
- **Glass costs nothing measurable.** With `--rc-glass-filter: none` and
  the header glass off, frames, WebContent, GPU-process and WindowServer
  CPU stayed within run-to-run noise in every phase, so the blur stays.

`perf:native prod`, built-in 120 Hz display, Low Power Mode off, before
(near-60 preference on, as the app shipped) and after the preference fix:

| | near-60 on | near-60 off | blur off |
|---|---|---|---|
| Idle rAF | 60 fps | 121 fps | 121 fps |
| Streaming 100 chunks/s, composer focused | 59 fps, p95 18 ms | 118 fps, p95 9 ms | 119 fps |
| Scripted scroll of `perf-long` (incl. the Shiki stall) | 45 fps, one 1,010 ms frame | 91 fps, one 979 ms frame | 91 fps |
| ⌘K switcher open/close ×3 | 59 fps, max frame 59 ms | 114 fps, max 57 ms | 114 fps |
| Settings open/close ×2 | 60 fps, max 37 ms | 117 fps, max 34 ms | 117 fps |
| Right panel ×4 | 49 fps, p95 45 ms | 80 fps, p95 41 ms, work p95 39 ms | 79 fps |
| Sidebar ×4 (1440 wide) | 60 fps | 121 fps, p95 10 ms | 121 fps |
| CPU while streaming: WebContent / GPU / WindowServer | 34 / 14 / 54 % | 46 / 21 / 52 % | 46 / 19 / 50 % |

Twice the frames cost the WebContent and GPU processes about a third more
CPU while streaming. The Shiki stall and the panel's per-frame reflow are
fixed after these runs: in WebKit the scroll no longer has a long task
when a code block mounts, and four panel toggles take 77 ms of rendering
work instead of 262 ms (one reflow per toggle, about 56 ms, instead of
one per frame).

Dev mode (`bun tauri dev`) adds React's development build on top: in
Chrome, streaming keeps the main thread 31 % busy in dev against 22 % in
a production build (table above). Native dev and bundled runs on the same display are still to be
recorded with `perf:native dev` and `perf:native prod`.

Still not 120: opening the ⌘K switcher (a 57 ms frame) and Settings
(34 ms) each drop a few frames in one long React render, and the one
reflow when the right panel or (at narrow widths) the sidebar opens or
closes, about 56 ms of re-measuring the visible transcript rows, is a
visible hitch.

### Windows 11 transparency investigation (issue #5598)

Headless Linux Chromium runs on a software rasterizer without Windows 11 DWM,
DirectComposition, or Mica, so Linux timings cannot be equated with native
WebView2 compositing. On unmodified `main` (`c83d9bb6e`) in isolated headless
Chromium (`bun run perf prod --seconds 12 --rate 100` plus a Windows-styled
`data-platform="windows"` + `data-material="mica"` dark-mode probe):

- **Steady-state baseline (`0%`, `100%`, `Reduce transparency`):** Idle typing,
  `perf-long` scrolling, streaming typing, and Settings open/close showed no
  systematic regression at `100%` transparency vs `0%` or `Reduce transparency`
  in software Chromium.
- **Isolated stall while adjusting Window transparency:** Dragging the
  `Window transparency` slider across 100 steps (`0% → 100% → 0%`) called
  `paintAppearance()` on every tick, which re-applied all 46 theme CSS tokens,
  serialized `rustcode.themeTokens` to `localStorage` (`204` writes), forced a
  synchronous `getComputedStyle` layout-tree flush via `syncThemeColor()`
  (`122` calls), and sent redundant `window_theme` Tauri IPC calls (triggering
  Win32 `window.set_theme` on every tick). `paintAppearance()` now skips theme
  re-application and `syncThemeColor()` when the resolved theme and mode are
  unchanged, and `matchWindowTheme()` deduplicates unchanged modes per active
  material.
- **Follow-up outside `lib/`:** While Settings is open, the mounted background
  workspace is hidden with `visibility: hidden` (`invisible` in `App.tsx`), so
  updating `--rc-window-transparency` on `:root` still recalculates styles for
  ~2,896 elements (~69 ms/frame in headless Chromium). Switching that hidden
  container to `content-visibility: hidden` reduced `UpdateLayoutTree` in the
  probe from 1,439 ms (2,896 elements) to 284 ms (845 elements) over 20 steps;
  it is deferred to a dedicated `App.tsx` change to avoid overlapping UI edits.

#### Native Windows 11 WebView2 repro and diagnostics

To isolate any remaining WebView2/DWM Mica compositing lag natively on Windows
11:

1. Launch the bundled Windows desktop app in dark mode at a fixed window size
   with a loaded long thread (idle) and then with an active streaming reply.
2. Open the built-in frame-rate overlay (`Ctrl+Alt+F` in dev, or Command Palette
   › `Toggle frame rate overlay` in any build) and open WebView2 DevTools
   (`Ctrl+Shift+I` → Performance tab, with Screenshots and Paint profiling on).
3. Repeat the four interactions—typing in the composer, scrolling the
   transcript, opening/closing Settings, and dragging the `Window transparency`
   slider—under three settings: default (`0%`), `100%`, and `Reduce transparency`
   enabled.
4. Compare WebView2 Performance traces (`UpdateLayerTree`, `CompositeLayers`,
   `Event Timing` / input-to-paint delay) and Windows Task Manager GPU/DWM
   usage across the three settings. Record whether a key press shows a delayed
   `keydown` → paint frame versus a shortcut never firing `keydown` / `runShortcut`.

## After a desktop freeze

On the computer displaying the window, read the latest local incident.
For a paired Mac, ask the agent to run this read-only command with
`run_machine_command` on that Mac, even if the thread runs on a server.

```sh
file="${RUSTCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/rustcode}/freezes.log"
if [ -s "$file" ]; then tail -n 1 "$file"; else echo "No recorded freeze"; fi
```

Use the desktop app's configuration directory if it differs from the shell's.
On Windows look under `%APPDATA%\rustcode`. Compare the local `recovery`
timestamp and its UTC offset with the report. An older entry or a missing
file leaves the incident unconfirmed. Recording requires the foreground
window to recover. A crash or permanent hang can leave no entry.

- The focused desktop checks every 100 ms. A gap over 250 ms records
  `lastBeat`, `recovery` and `ui.gapMs`. These bound the stall approximately.
  Focus and visibility changes reset sampling. Clock jumps and overlapping
  background monitor pauses over 600 ms suppress likely sleep events.
- `nativeMaxDelayMs` is the longest overlapping main-thread dispatch delay
  sampled every 200 ms. A large value suggests the native shell was also
  delayed. A small value points toward the web view. Null means no evidence.
- The selected thread's turn and streaming flags bracket the gap. Streaming
  means an active turn ends in an assistant row. Up to 12 action categories
  from the gap and preceding five seconds include age at recovery, time to
  the next frame callback, or completed request duration. Prompt duration
  includes the turn itself. Adjacent events do not prove causation.
- Render and style/layout timings cover the tail of the latest overlapping
  long animation frame when the browser exposes it. Missing measurements
  are null. Memory in bytes and macOS pressure are sampled after recovery.
- The local log keeps 400 entries across windows. It excludes text, keys,
  paths and thread IDs. To clear it, quit the app and delete only
  `freezes.log` in the configuration directory.
