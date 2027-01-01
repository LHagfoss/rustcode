# Desktop shell, panels, and settings

Part of [docs/desktop.md](../desktop.md).

## Shell, panels, and settings

- **3D Design.** Open a [model](../configuration.md#plugins-and-3d-design)
  from a reply or choose **Open 3D Design** before drawing. The side panel
  follows saved revisions in the selected thread. The inline and panel
  viewers share the camera. The panel prompt targets the displayed revision.
- **Dashboard.** “Show the dashboard” in the command palette opens the project at a glance (`ui/Dashboard.tsx`,
  `ui/DashboardWidgets.tsx`, `ui/DashboardCards.tsx`, `state/widgets.ts`).
  Four figures lead, each with its trend and 30 days as a line: spend this
  month against the last, turns this week against the last, tokens in 30 days
  against the 30 before, and the threads that ran this week with what is running
  and waiting. Under them a grid of cards fills the page: the activity heatmap
  with its streak, this project's recent threads, what needs you, what is
  running, the month's models and harness split, turns per weekday,
  pull requests and today against yesterday (Spend waits in the tray). The grid
  is four columns wide, two below 880px and one below 520px; rows grow between
  112 and 280px to fill the window, and each card lays out for its size (a wide
  card splits its lists in two columns, a list shows the rows its height holds).
  Customize drags, resizes, removes and adds cards; the layout is kept on the
  device. One `_rustcode/data/usage` read grouped by day and two by model feed
  every figure, so the screen adds no engine call. A new thread shows only its
  heading and the centred composer.
- **Open in Editor.** The header's project button (and the project picker
  anywhere) offers *Open in Editor* beside *Open in Finder* and *Open in
  Terminal*: the thread's folder opens in the first editor with a command
  line tool installed, VS Code, Cursor or Zed (`open_folder_in_editor` in
  `src-tauri/src/native.rs`); with none, a toast says which to install.
- **Pull requests.** A panel lists the project's pull requests
  (`_rustcode/pulls`), shows one (`/view`: description, checks, files,
  activity) and posts a review you write (`/review`: comment, approve or
  request changes, at the head commit). Its *Diff* tab (`ui/PullDiff.tsx`,
  `state/pullReview.ts`) draws the diff (`/diff`) file by file with +/-
  counts, a rename's old path, and files over 400 lines folded, with the
  review conversations on their lines: replies threaded, resolved ones folded
  to a marker that opens, outdated ones marked above their file, review
  summaries and plain comments above the files. The engine reads each
  conversation's resolved state and id (`gh api graphql`, `reviewThreads`)
  and each comment's side. *Add to chat* on a conversation, or *Add all
  unresolved*, puts the comments with their file, lines and author into the
  composer draft; nothing is sent. Replying and resolving from the app
  (#3768) and `#`/`@` completion (#3769) are not there yet.
  Its *Guide* tab (`ui/PullGuide.tsx`, `state/reviewGuide.ts`) is a tour of
  the change in reading order. *Write guide* sends the title, description and
  the diff with every line numbered to the text generator (kind
  `review_guide`, `engine/src/review_guide.rs`: up to 120,000 characters,
  four minutes). The answer is checked against the same diff: an excerpt the
  diff does not show is dropped, and files no stop names gather in a last
  *Everything else* stop. Each stop has a summary, up to three excerpts, a
  *Look closely* line for a call only the maintainer can make, and questions
  that start a thread about that stop. The last 30 guides are kept on this
  computer; after a push the guide says it was written for an earlier push
  and hides its excerpts until *Rewrite*. The header's one
  button merges (`state/pullMerge.ts`): *Merge* once every check passed,
  *Merge when checks pass* while they run (the first press arms it, "Confirm
  merge?", the second merges), a disabled "N checks failed" when one failed.
  It calls `_rustcode/pulls/merge`, the path `merge_when_green` uses (waits up
  to 25 minutes, squash-merges, deletes the branch, advisory jobs ignored);
  the wait shows as *Waiting for checks · Cancel* and survives closing the
  panel. Checks fold under a headline ("2 checks running · 4 passed"), with
  only what needs attention listed, and a skipped matrix job's
  `${{ matrix.name }}` is dropped from its name. The rest sits behind `…`:
  Open on GitHub, *Ask an agent to review* (a thread draft naming the
  commit), Work on this in a thread, Write a review. *Work on this in a thread* (an open pull
  request on this computer) opens a sheet: tick the description, the review
  comments still on the diff and the failing checks, edit the instruction
  ("Address the review comments and fix failing checks."), and *Start*. The
  engine fetches the head into a local branch (`_rustcode/pulls/branch`,
  `prepare_branch` in `engine/src/pull/requests.rs`; a fork's through
  `refs/pull/N/head`, pushing back to the fork when maintainers may edit, else
  read-only with a note), a worktree thread starts on it with the message in
  its composer to read and send (`startPullThread`, `state/pullThread.ts`),
  and the pull request is linked so new checks and comments wake it. A
  thread already linked to it is offered first. Opening the same pull request
  again lands on the same branch: a fork's local branch is recorded in
  `branch.<name>.rustcode-pull`, an existing branch is fast-forwarded to the
  head (in the worktree that has it checked out, where the new thread then
  starts) and left as it is, with a note, when it has commits the head lacks.
  The message is written from that answer, so it names the branch's real name
  and says how to push, or that commits stay local for a fork without
  maintainer edits. Each `gh` read is a process, so the answers
  live in one store (`state/pullQueries.ts`) shared by the panel, the sidebar and
  the review view: a list, a detail or a diff the app already holds paints at
  once and is read again behind, and the lists and details are saved on the
  device (8 projects, 40 details, a week) so a reload paints them too. A row
  the pointer or the keyboard rests on for 150 ms reads its detail — the same
  read the click makes, so nothing is wasted — and the review view's pull
  segment reads that pull's diff the same way.
- **Use reset.** Settings › Usage shows available resets for the local
  Codex CLI login and Claude logins with file credentials. Select **Use
  reset** and confirm to spend one credit on the displayed account.
  Keychain-only Claude logins and remote rows have no reset action.
  The account must have a known fingerprint. Older CLIs may omit credits.
- **Settings › Usage.** Every subscription this machine is signed in to, with
  no thread open: `_rustcode/usage/plans` (engine `acp/usage.rs`) answers
  `{plans: [{id, name, via, status, plan?, error?, reason?, windows}]}`. ChatGPT
  comes from the Codex CLI's `account/rateLimits/read` for the Mac's own
  `~/.codex` login (a thread's meter asks with its own account's `CODEX_HOME`);
  Claude from Claude Code's OAuth sign-in (the Keychain item for that login's
  config directory — `Claude Code-credentials`, or
  `Claude Code-credentials-` plus the first 8 hex digits of the directory
  path's SHA-256 for a named account — and `<config dir>/.credentials.json`,
  the copy with the freshest token winning) against
  `api.anthropic.com/api/oauth/usage` (5-hour, weekly, weekly per model),
  read-only and never refreshed (`provider_auth/claude_usage.rs`). Antigravity
  (macOS and Linux) comes from `agy --print /usage --output-format json`, run
  with the executable and environment Settings › Harnesses › Antigravity
  configures (`provider_auth/antigravity_usage.rs`); a failed read shows what
  `agy` said, and a read that hangs (a CLI waiting for a sign-in) points to
  Sign in. An Antigravity thread's meter shows the quota group of its model
  (Gemini, or Claude and GPT), so those numbers stay on the thread. The first
  read happens when Usage opens or a Claude account is used; macOS may ask to
  allow Keychain access. A thread on a paired machine reads that machine's
  login instead: the plans call only reaches this computer's engine, so the
  composer meter takes the thread's own `_rustcode/usage/limits`, which for
  Claude Code off macOS reads that machine's `.credentials.json` (no Keychain
  to ask), and keeps those numbers on the thread rather than in this
  computer's plan cache. ChatGPT's numbers are cached a minute; Claude's five
  minutes, with a failed read retried after one. That is one Anthropic request
  per login per interval however often the view is opened, because the endpoint
  rate-limits: when it answers 429 the engine waits out its `Retry-After` (or
  doubles its own wait per refusal, up to about 30 minutes) and keeps the last
  numbers on screen, marked with when they were read, instead of showing an
  error. Showing the page is an explicit look and reads every Claude login; the
  background reads one at a
  time, the default login and the account of the thread on screen
  (`claudeAccount`). While the page is open it reads again every three minutes
  (`PLAN_CACHE_POLL_MS`, the meter poll's interval, `watchUsageRefresh` in
  `state/usagePage.ts`), and once on coming back to the window when what it
  draws is older than that. That tick is a background read: it asks for the same
  logins the app's poll asks for (`backgroundPlansAsk`, through
  `state/plans.ts`), so it never reads a login nothing was read for or one a
  failed read paused, and it keeps the rows it did not ask rather than dropping
  them; the foot keeps the time of the last whole read, since a background read
  does not ask for every named login. It reads even when the app's own poll just
  filled the plan cache — the rows on screen come from the page's read, and the
  engine shares a read that is already under way. A read that fails doubles the
  wait, up to fifteen minutes, and a read that answers puts it back on the
  interval; a read in flight is never doubled, and Refresh still reads at once,
  past the engine's cache. What the page reads fills the same cache
  `list_harnesses` reports to an agent (`state/harnessUsage.ts`,
  `docs/orchestrator.md`), which answers without a Keychain read or a request of
  its own and refreshes the stale named logins in the background.
  A Claude access token lives hours and is renewed only when Claude Code runs,
  so a login nobody ran a thread on since reads as lapsed. The row then draws
  the numbers RustCode last read for that login, from `claude-usage.json` in
  the config directory, marked `asOf` with when they were read and drawn as
  "as of" then; only a login with nothing recorded is `unavailable`.
  A Claude row that has no numbers is `unavailable` and says why: `expired`
  (the stored token passed its expiry and nothing was recorded yet — run a
  Claude Code thread on that account, which renews it), `refused` (Anthropic
  answered 401), `forbidden` (Anthropic answered 403: renewing the same sign-in
  does not grant the usage read), `denied` (macOS would not hand the Keychain
  item over) or `transient` (no answer). The page retries `expired` and `refused`
  on its own
  and sends `force: true` then, which reads again instead of answering from the
  engine's cache (`WINDOWS_TTL`, five minutes for numbers, a minute for a
  failure) — so a sign-in renewed in Claude Code shows on return
  to the page, and the background poll picks it up within its three minutes. A
  429 is not an error for the user to fix: the engine waits it out (its
  `Retry-After`, else a doubling wait up to about 30 minutes) and keeps serving
  the login's last numbers, marked `asOf` so the row says how old they are. A
  `forbidden` login is not retried on its own (renewing does not fix it), nor is
  a `denied` one (that would only prompt again); Settings › Usage, Refresh and
  Check in Settings › Harnesses read them again, and Refresh always forces. Reads
  of one login are serialized in the
  engine (`provider_auth/claude_usage.rs`), and a forced read whose login was
  read after the user asked shares that answer instead of asking macOS again. A
  Keychain refusal is remembered while the engine runs: the background reads
  then use the credentials file only, so a denial cannot prompt again even when
  that file answers and its numbers keep showing; Refresh asks macOS once more.
- **Settings › Statistics.** **Overview** shows totals, daily activity and
  costs by harness and model for the selected period (30 local days by default).
  **Activity** ranks models by harness above lifetime totals, streaks and the
  busiest days. **Threads** filters all-time usage by harness and delegate
  status. Search by title, project, harness or a thread's shared model.
  Select a column heading to sort either list. Time sums recorded turn
  durations (`total_turn_ms`), including overlapping turns. An asterisk marks
  partial data when `timed_turns` is below the turn count. The machine selector
  applies to all three tabs. Subscription limits live in **Settings › Usage**.
  The page reads `_rustcode/data/usage` by model, day and thread. A
  thread's total includes the threads it started, from the parent recorded in
  its metadata or the link book, so delegated work is counted once; a parent
  known only by title is listed on its own and says so. Parents ride on the
  usage rows from the store, along with the harness and model its turns share
  (`model_harness`/`model`, present only when every turn ran the same pair) so
  its row can be priced; a thread that switched harness or model is not
  estimated, since one rate would be wrong for the other turns. When a row has
  no parent id, the link book that started it is the fallback, and an older
  engine also falls back to the session list, which the page marks as
  incomplete if it was capped or missing threads. Tokens stay blank where a
  harness reported none, and each token column marks the turns that reported
  no value for it rather than treating them as zero. A read truncated at the
  store's 1,000-group cap says so. Every row's **Cost** is the engine's
  `best_cost_usd` ([ADR 0016](../adr/0016-usage-estimates.md)): what its
  harness reported, plus an estimate for each turn that reported nothing. `≈`
  marks a cost with any part that is not reported, and pressing the Cost
  tile's value splits it into reported, rebuilt, estimated and rough, each
  with a line saying how it was worked out. Estimates are list prices, not
  what a subscription bills. `apps/desktop/src/state/pricing.ts` holds the
  same prices for what the engine does not answer: a paired machine on an
  older engine and a delegate still running. Tokens are the fresh part,
  because the built-in harness and Codex count cached input inside
  `input_tokens` while the others do not; cached tokens are their own column.
  The page draws the
  harness rows with each harness's four costliest models under it and one line
  standing for the rest, which opens on a click or for every harness at once
  (`Show all models`); a model row hides with the eye beside it, and every
  hidden model can be restored by expanding **Hidden models** below the table, kept in app storage
  (`rustcode.usage.hiddenModels`, `state/usagePrefs.ts`). Hiding shortens the
  table and leaves the harness row, the share bar and the totals untouched. A
  hidden model stays hidden across periods, machines and windows.
  The period's figures cover the machines named under **Machines** (All
  machines, this computer, or one paired machine,
  `apps/desktop/src/state/fleetUsage.ts`): under All machines the totals add
  up each store that answered, and a line beneath them says so — `Covers this
  computer and Lagos VPS. Not in these figures: Mac (it is not connected).` —
  naming every paired machine the figure leaves out and the reason, so a
  total is never read as the whole fleet when a machine was away or refused
  the read. A machine in scope that never answered is uncovered, not idle, and
  its turns are not counted as zero.
  The new thread page's *Usage* and *This month* spend use the same rule,
  read by model.
  The CLI's `rc usage` stays reported-only.
- **Settings › Diagnostics.** Built in for debugging the RustCode server
  (the `rc --acp` process; "server" is its user-facing name,
  [terminology.md](../terminology.md)) on macOS, Linux and Windows
  (`src/ui/DiagnosticsPage.tsx`, `src-tauri/src/diagnostics.rs`). *Server*:
  running, starting, stopped or crashed (an exit nobody asked for), process
  ID, version (`rustcode --version`), binary, uptime, config folder and its
  `debug.log`, restarts after a crash and the last exit's code or signal and
  time (`engine.rs` keeps them), with *Restart server* and *Open logs
  folder*. *Server log*: the last 1000 stderr lines live, a level filter,
  search, Pause/Follow, Copy and Save (redacted). *Memory* lists local harnesses
  by memory use, largest first. Select a thread title to open it. Activity
  describes the thread, not whether its process can be released. The idle
  timeout defaults to 30 minutes. Above the process cap, memory pressure can
  trigger earlier release. The next message resumes the session.
  *System*: OS and version
  (`sw_vers`, `/etc/os-release` and the kernel, `ver`), architecture, app
  and Tauri versions, the web view (WKWebView, WebView2, WebKitGTK) and its
  version, the GPU WebGL names, display scale, `data-platform` and the
  environment that changes how WebKitGTK composites. *Harnesses*: what
  Settings › Harnesses last detected, with the binary this app's `PATH`
  resolves. *Open thread log* opens the open thread's `logs/debug.log` (also
  in every thread's menu); the shell finds the folder with `rc threads path`.
  *Copy debug report* puts all of it, the last 200 log lines and the last 50
  `operational_events` in one Markdown block for a GitHub issue, with
  tokens, API keys, email addresses and the home folder (`~`) taken out
  (`src/lib/diagnostics.ts`); *Save…* writes it where the save panel says.
- **Settings › Diagnostics › Record request bodies.** The two payload-capture
  switches (`docs/data-store.md` › Captured payloads), off by default:
  *Provider requests (built-in harness)* for the built-in harness's request
  bodies, *Harness messages* for each ACP or Codex JSON-RPC message. They are
  the engine's own global config keys, read and written with
  `_rustcode/config/telemetry` / `_rustcode/config/telemetry/set`
  (`engine/src/acp/telemetry.rs`), so a terminal and this page change one
  setting; a project file still cannot turn either on. The engine reads them
  from the config it started with, so changing one shows *Restart the server
  to apply* right under the switches, the same row the Smart UI and
  orchestration settings use.
- **Auto-compact.** Settings › General › Threads owns *Off* or *After a turn*
  and a size threshold. RustCode sends the harness's own `/compact` only in the
  4.5 minutes after a turn ended above the threshold, while the prompt cache is
  warm: opening or coming back to a thread later, a restart or a settings
  change never compacts it. When a queued message or a delegate's wake follows
  the turn, it compacts first and that message then runs on the small context,
  so long work carries on. The retired *Also before the cache expires* mode
  (`cache`) reads as *After a turn*. Claude Code, Codex and any ACP agent that
  advertises `/compact` get the rule; the built-in harness keeps its own
  pre-request compaction. The decision is pure
  (`state/autoCompact.ts`): it never fires while a turn runs, a message waits,
  an approval is open, the user is typing, the thread is settled, or a
  delegate's orchestrator has stopped talking to it, and it runs at most once
  per idle period. The thread menu turns it off for one thread. The compaction
  turn writes no rows of its own (`state/thread.ts` `beginQuietTurn`): the
  answer above it stays the last answer and one row under it says
  *Compacted automatically*, and the context inspector compares the context
  before and after it. A thread the compaction caught while a delegate was still
  working carries on afterwards by itself, with one turn of its own drawn as a
  *Continued after compaction* divider rather than a message the user typed
  (`state/autoCompact.ts` `shouldContinueAfterCompaction`). It is skipped when
  the compaction or the turn before it was stopped or failed, while the user is
  typing or another turn or message already carries the thread, when the user
  snoozed or settled the thread meanwhile, and when nothing is owed any more
  (every delegate finished while it compacted: its wake carries the thread on).
  A background command neither holds a compaction nor is a reason to continue.
  A thread left alone over its threshold gets an `auto_compact` event with the
  reason in its log (`_rustcode/session/compactionSkipped`).
  That turn stays in the idle period the compaction spent, so it cannot compact
  and continue again in a loop. It is not a message the user sent: the
  composer’s Alt+↑ does not recall it, and a reloaded thread replays it as the same
  divider (`state/thread.ts` `CONTINUE_MARK`).
- **Chat background.** Settings › Appearance › Chat background
  (`ui/ChatBackgroundGroup.tsx`): a picture behind the chat, filling the whole
  pane from the title bar down, behind the field and the cards so their glass
  has a picture to frost, under a frosted title bar. The picture is copied into
  the app's data folder (`src-tauri/src/banner.rs`; the setting keeps the copy's
  name) and decoded once. *Effect* draws it in coloured text (ASCII, inverted
  on a light background, drawn once per size on an offscreen canvas so a
  resize scales the last drawing), as is (None), blurred and faded (Haze), or re-printed as a 4×4 Bayer Dither, a Halftone of dots on a 4px grid
  or Scanlines. Those three run once per picture, effect and theme in a Web
  Worker on plain pixel buffers (`lib/bannerEffects.worker.ts`, pure pixel
  functions in `lib/bannerEffects.ts`), from a copy at most 2048px on its long
  edge, and are kept as PNG blob URLs (six at most; a new picture drops the
  old one's; the CSP's `img-src` allows `blob:` for them): a resize never
  renders again, and with no picture nothing runs.
  The page scales the picture in a canvas and encodes the PNG, so the worker
  needs no OffscreenCanvas or ImageBitmap (WebKitGTK); where no worker runs,
  the page processes the pixels itself. It fades
  in, and does not move under Reduce motion. *Darken* (0–80%, black over it)
  and *Blur* (0–40px) apply everywhere: macOS blurs live in CSS, and Windows
  and Linux, which paint no live blur, have the same worker bake it (and
  Haze's) into the picture or the text drawing once, with a three-pass box
  blur (`boxBlur`), re-rendered only after a resize or a drag settles; *Show on* is New threads (default) or
  All threads, and *Visibility* (0–60%, 20% by default) is how strongly an open
  thread shows it, behind the transcript. 20% is the 80% wash of the pane
  colour first measured: a white photo in the dark theme left the body text at
  4.4:1 and its muted lines at 2.0:1 at 40%, where 20% keeps 9.4:1 and 4.3:1. A
  new thread keeps a 35% wash. Kept with the banner (`lib/banner.ts`); in the
  browser build and the mock, `showSampleBanner("dither")` from that module
  shows a bundled sample (`src/assets/banner-sample.png`).
- **Live background.** Settings › Appearance › Live background
  (`ui/LiveBackgroundGroup.tsx`, stored under `rustcode.liveBackground` by
  `lib/backdrop/config.ts`): a field of dithered light behind the chat, ported
  from Sable (https://github.com/Leonxlnx/sable, MIT; the engine in
  `lib/backdrop/field*.ts`, the host in `ui/DitherField.tsx`). On by default at
  a quiet strength. A new thread shows it across the pane (`NewThreadLight` in
  `ui/ChatLight.tsx`); an open thread shows a band of it under the composer
  (`ThreadLight`) that quickens while a turn runs, turns amber and stills when
  the thread waits on you, and settles while the end of a turn plays. Sending
  plays a wave from the composer, a finished turn a ring that closes on it, a
  failed one a dip. Presets (Quiet, Glow, Streaks, Corner, ASCII, Halftone,
  Still, Mono, Vivid), Pattern, Texture, Colour (the harness's: Claude orange,
  Codex blue, Gemini a spectrum, OpenCode grey, the accent for RustCode and the
  rest; Mono; or a custom hue), strength on new and open threads, Speed,
  Detail and React; the group's Reset also puts back what a preset sets
  without a row (focus, reach, angle). A chosen chat background picture takes
  its place on new threads. The chat's field holds still while Settings is open
  over it; the swatches in Settings keep moving. On a light theme the field is drawn as ink below the pane colour
  instead of light above it.
- **Remote access.** Settings › Remote access ([remote.md](../remote.md)) is the
  machine's switch: **Pair device** turns remote access on (the switch is the
  **Remote access** row at the bottom of the page) and starts the remote gateway
  (or uses the one the RustCode server runs, which keeps this computer
  reachable when the app closes) and
  lets paired devices reach every thread on this computer, across all
  projects, not only the ones open here; open threads are also streamed live —
  on the built-in harness and on Codex, Claude Code, Pi or any other external
  harness — and a prompt, cancel, question or approval from the phone acts on
  the desktop thread. The page shows the gateway's address and its **Routes**
  (the LAN, VPN and host-name addresses a phone can dial, best first), the
  pairing QR code and the eight-digit code with the challenge's countdown and
  the wrong codes left, and the paired devices with when each was last seen. A new device appears as *Paired ‹name›* and the used code is taken
  down, not left until it expires. A phone that asks to connect gets a card
  in the window's corner over any page (`src/ui/ConnectRequests.tsx`):
  *‹name› wants to connect*, Deny or Accept; Accept shows the code with
  Copy and a countdown until the phone pairs or it runs out. The app reads
  the machine's status every 2.5 s while the gateway runs for that. Each
  paired device has *Revoke*. It asks the engine's `_rustcode/remote`,
  `_rustcode/remote/start`, `_rustcode/remote/pair`,
  `_rustcode/remote/answer`, `_rustcode/remote/revoke` and
  `_rustcode/remote/stop` over ACP, with no `sessionId` for the machine's own
  switch and pairing; the engine owns the gateway, the shares and pairing
  (`rustcode/engine/src/acp/remote.rs`). The QR code is the engine's own rows
  (`qrRows`) when it sends them, else it is encoded in the app
  (`src/lib/qr.ts`), so no pairing material leaves it. Its *Routes* group lists
  the addresses the gateway reports, marking the advertised one; the phone
  learns the same list from the handshake and reconnects over whichever
  answers. A thread's header carries a chip while it is shared, with its
  attached count.
- **Window.** The window opens at the size it was last closed with
  (`webview.rs` keeps it as logical points in `window.json` under the app's
  config folder; closing the window or quitting writes it, and a missing or
  nonsense file falls back to the default in `tauri.conf.json`).
- **Look.** Neutral and opaque, after [design.md](../design.md): every pane
  paints solid token colours. In the macOS app the sidebar alone lets the
  window's `sidebar` vibrancy (`windowEffects` in `tauri.conf.json`) show
  through its tint; Settings › Appearance › Transparency sets how much, for
  the sidebar and the glass together. What floats (the
  composer, popovers, menus, tooltips, dialogs, toasts, the lightbox)
  shares one glass, `--rc-glass-bg` + the shared `glass-filter`, on every platform (Linux goes
  solid where WebKitGTK does not composite; design.md › Platforms). Reduce transparency
  (Settings › Appearance, the media query, or the system setting read by the shell's
  `reduce_transparency`) makes the glass solid too. Hover is
  colour only, in 60 ms and out 120 ms; focus rings show for the keyboard
  only; scrollbars are thin and appear on hover, with a stable gutter on
  long scrollers.
- **Command palette** (⌘K) starts with common actions, then recent threads.
  Type `>` for actions only. Tab changes project scope. Backspace in an empty
  theme or model search goes back. More actions include new thread (on
  any harness, or in a worktree), review, mark for review, settle the
  open thread (unsettle it while it is settled),
  compare a fan-out, panels, every Settings page, appearance, restart.
- **Autopilots** (formerly Loops and Jobs). ⌘K › *Show Autopilots* opens
  `ui/Loops.tsx`: prompts the scheduler daemon runs once, on a schedule,
  manually, or from a webhook, each run in a fresh thread or one chosen thread
  (`docs/daemon.md` › Autopilots). The **Director** template makes a job that checks
  one stopped thread of its project each hour and messages it when the next
  move is obvious (`docs/daemon.md` › Director). Each card puts the job's name, project, schedule
  and latest outcome/verdict first with calm next-run timing underneath, and
  expands across the full row header to show the prompt, pre-check script,
  agent/access/timezone chips and timestamped run history with durations and
  each run's Autopilot note (*Remembered: …*, `docs/daemon.md` › Autopilot memory);
  active runs show a **Stop** button (`_rustcode/loops/cancel`), and the
  overflow menu holds Edit, Duplicate, Open last run and Delete. A job the
  daemon paused after three failed runs (or immediately on a signed-out login)
  says why under its row. *Review* lists the last seven days' failed runs and
  runs whose thread is still open (not archived), showing each run's captured
  verdict; *Mark reviewed* clears one (kept in app storage). *New autopilot* / *Edit
  autopilot* (`ui/LoopDialog.tsx`) offers quick starter templates (CI watch, Security
  sweep, Issue triage, Perf & tech debt) and takes a name, project, prompt, an
  optional pre-check script (the agent starts only when it prints something), a
  schedule preset (`Hourly`, `Daily`, `Monthly`, `Once`, `Cron`, `Manual`) with
  a timezone selector, an optional webhook trigger, where each run goes (a new
  thread each run, or one thread of the project) and the agent (harness,
  account, model, effort), read-only by default. A run that found nothing
  archives its thread and reads "Nothing to report"; one whose script printed
  nothing reads "Script printed nothing". Threads a job ran in carry a badge in
  the sidebar (`ui/LoopBadge.tsx`, read from the jobs list at startup and every
  five minutes). With the daemon not running, the page says so and offers
  *Start scheduler* (`_rustcode/loops/start_daemon`). The words, states and
  review list are `state/loops.ts`; the mock serves five jobs
  (`acp/mockLoops.ts`).
- **Sidebar.** One list, top to bottom: Pinned, then one **Threads** list,
  then Snoozed and Settled as shelves at the foot. **Threads** leads with the
  threads whose turn runs and the threads still waiting on work they handed
  out, the thread you last sent work to first, then the threads waiting on an
  approval or an answer, the one that has waited longest first, then the rest,
  the one that last came back to you first with the completions and failures
  you have not opened above them. A pinned thread that works or needs you
  stays in Pinned and says so in its chip, so no row is drawn twice; a thread
  that asks you something is not a section of its own, the chip is the whole
  of it. A section sorts itself from marks the app already keeps, so it never
  reorders as a turn streams; a row you dragged keeps the place you put it, in
  any section. Only Pinned names itself when it is there; Threads carries a
  heading only while Pinned is drawn above it, and a lone list needs none.
  Section headers never fold and are always open, and a stale `working` or
  `threads` id in `rustcode.sidebar.folded` is dropped on mount so an older
  release cannot shut a list with no control to open it. With Sidebar: Working
  at the top off (⌘K) the list is what it was: Pinned and Threads lead, and
  Working folds into the shelf at the foot beside Snoozed and Settled.
  Settled holds the threads marked Settled and threads untouched for three
  days unless they wait for review. Viewing a thread on this computer restarts
  its idle timer without changing its message time or an explicit settlement.
  Choose **Settled** or **Open settled threads** in the command palette to
  replace the sidebar list with settled threads. Search titles and project
  paths, filter by project or sort by activity or title. Search covers all
  settled threads. More rows appear automatically as the end of the list
  comes into view. Back or Esc
  returns to the previous list and scroll position. When idleness alone emptied
  Threads and no preference is saved, the shelf still shows idle threads inline.
  A folded shelf still draws the open thread's row. A thread that works, waits or needs
  you stays in the list and says so in its row, unless it is Snoozed: a sleeping thread
  keeps its place in the Snoozed shelf while its turn runs, while it waits on an
  approval or a question, and after it finishes, and none of that marks it
  unread, counts in *Needs you*, badges the Dock or notifies the system. It
  comes back when its snooze ends, or when you write in it, with the state it
  reached then and one notification at most (`snoozed` in the store;
  `state/store.ts` `wakeSnoozed`, `state/sidebarRows.ts` `placeThread`).
  The inbox counts distinct threads across every project. Approval and question
  rows keep their sort position. Thread rows show
  the status or age on the right (`docs/design.md` › Sidebar rows).
  Titles always truncate on one line. Cards are the default and show the project and status above the title in every grouping. The footer shows the
  machine or branch, delegates, pull request, model name and harness icon.
  *Sidebar rows: Compact* (Settings › Appearance, or ⌘K *Sidebar: Compact rows*,
  `rustcode.sidebar.rows`) keeps just the title line, with a project mark in the flat list.
  A thread parked on background work reads **Waiting**, including before you open it.
  The branch, agent and model appear on the hover card and in Thread info. The sidebar opens 288px wide. Renaming edits the title in place, at the row's height. A turn that ended while you looked elsewhere keeps its row at
  full strength until you open the thread (`finished`/`failed` in the store;
  *Mark Unread* in the menu brings it back). Hovering swaps the state for Snooze and
  Settle (or Unsettle), in the same place; the rest is in the row's right-click menu.
  Dragging a row slides the others aside to show where it lands, and the list
  scrolls near its edges.
  ↑ ↓ move through the rows without opening them, ⏎ opens the
  focused row. Shift+F10 and the ContextMenu key open its menu.
  Cmd/Ctrl+P toggles pinning for the open thread and Cmd/Ctrl+W settles it.
  Use the selection bar for bulk actions.
  Clicking the open thread again keeps the caret in the message or question
  answer field so typing D still enters text. Double-click or F2 renames. Settling is marking a thread Settled, with an
  Undo toast (the row, the selection bar, the chat's menu and the palette
  all offer it); a new message brings it back. Settling the selected
  thread while the chat is showing closes its panel and leaves it for the
  new-thread screen in the same folder. Settling from a page view, review or
  compare stays on that view, settling any other thread changes nothing on
  screen, and a status set by an agent or the engine never moves it. The
  Filter menu beside Threads can limit the list to the current project,
  turn on **Project folders** or import repositories. By default,
  [thread groups](../desktop.md#thread-groups) sit above loose threads. Choosing
  *Move to project* in a thread’s menu moves it into that folder on the
  thread's own machine, or on a computer that has the folder when its machine
  has none (the thread moves there with it). A folded group keeps the open thread visible below its heading.
  Search matches titles and folders at once, and from three characters
  also what was said: the engine's SQLite index (`index.sqlite`,
  `_rustcode/threads/search`) adds threads whose messages match, with the
  matching words under the title.
  The sidebar nests active delegates and delegates that failed under their
  parent. Finished delegates are rows of the Settled shelf instead, and
  nest again when they work again; what one started moves up to its parent.
  The parent's agent stack shows delegates still working or waiting on you.
  The title row carries RustCode, Search and Hide sidebar. Search opens the
  command palette (⌘K on macOS or Ctrl+K on Windows and Linux). Search for a
  thread by title, project, branch, pull request or message, or run a command.
  Open **Thread options** (…) beside **Threads** to sort, filter or choose **New group**.
  Hover over the plus button beside the first **Threads** heading to see
  **New thread** and its current shortcut (⌘N or Ctrl+N by default).
  The footer shows Settings, Pull requests, Issues, Statistics and the
  installed version beside the update button. When the sidebar is hidden,
  the header holds Show sidebar and Settings. Open Machines with ⌘K › *Show Machines*.
  Snoozed folds in place and Settled opens its own sidebar view. Choose the project per thread in the composer's footer.
- **Title bar.** The sidebar and main header share a title row,
  48 px on macOS and 36 px on Windows and Linux
  (`src/ui/Titlebar.tsx`; `src-tauri/tauri.conf.json` › `trafficLightPosition`
  centres the traffic lights on it). On macOS the row reserves 106 px for the
  traffic lights. In full screen, where the lights hide, the row starts at
  the edge. On Windows the window has no native decorations
  (`src-tauri/tauri.windows.conf.json`): the page draws minimize,
  maximize/restore and close at the window's top right
  (`src/ui/WindowControls.tsx`, 46 × 52 px each, the close one red under the
  pointer), the row drags the window, and a double-click on it maximizes.
  A docked side panel's card starts at the window's top as on macOS, with
  the controls over its tab row's end (which keeps them clear); the chat
  header leaves them room only when it reaches the window's edge. macOS keeps its traffic lights and Linux its native title bar.
- **One shell.** The sidebar and the main header (`src/ui/MainHeader.tsx`)
  stay mounted for every view. The header floats in glass over its view
  (the chat, new or open), with a soft fade at its foot, and content
  scrolls under it; views leave `HEADER_HEIGHT` (the title row's 52 px) at
  their top.
- **Thread header buttons.** The chat header's buttons come from one
  registry (`ui/ChatView.tsx`, ids in `state/headerButtons.ts`): the
  plan's progress and the side panel's toggle, each on its own with no shared
  pill behind them. The toggle is a quiet pill, its icon then "Thread info". While
  the panel is open on a wide window its card, beside the chat's, carries the
  toggle at the right end of its tab band, and the header leaves it out
  (`ui/PanelToggle.tsx`). The title is a breadcrumb after the
  project (t3code-style): it opens the thread's menu, the sidebar row's own,
  with a chevron on hover, and its Rename edits the title in place. Settings › Chat › Thread
  header buttons lists them as Shown and Hidden: drag a row to reorder it or
  move it across (pointer capture, so the webview's own drops never see it),
  ⌥↑/⌥↓ moves a focused row, and each row's Show/Hide button does the same
  without a pointer. A button's own condition still applies (no plan, no
  pull requests), and hiding every button leaves the title alone. The panel's
  toggle always draws after the rest, so it is the header's last, rightmost
  control; it opens the panel on the thread's last tab and closes it. Changes
  and Pull requests are tabs of the panel, not header buttons. The status menu
  (its actions are on the thread row's menu) and the git button (now on the
  Changes tab) were removed, as were the terminal and project actions; a
  layout saved with any of them drops them. The order is kept as
  `rustcode.headerButtons` (`{shown, known}`), so a button added in a later
  release shows by default. A saved layout keeps
  what it shows.
- **Settings** takes the whole window: the shell (sidebar, chat, right
  panel) stays mounted and laid out underneath, hidden and `inert`, so the
  thread comes back exactly where it was (scroll, drafts, open rows). A
  dedicated navigation rail on the left holds the search field and then the pages, under
  short headings. The breadcrumb stays above the grouped cards while
  scrolling. Close with the X above search, Esc or ⌘,. Chat width, light or dark mode and toast position
  have selectable previews. Search opens folded sections automatically.
  Pages open with the last engine answers and refresh behind them, with
  skeleton rows the first time; a row whose value differs from its default
  offers a reset on hover.
- **Loading.** Skeletons stand where content will appear: the sidebar's
  thread rows, the model pill, an opening thread's transcript and Settings'
  lists (`Skeleton` in `src/ui/primitives.tsx`; the sweep stops under
  Reduce motion). The engine says nothing while it starts quickly; after
  2 s a toast says "Starting engine…" with progress (spawned, then
  initializing). When it stops or crashes, an error toast carries Restart;
  when the shell brings it back, that toast leaves without another (`state/store.ts`,
  `onEngineChange`). The mock takes `?boot=<ms>` (a slow start) and
  `?crash=<ms>` (a crash after the first start) to show these.
- **Toasts** (`src/ui/Toaster.tsx`, one card in `src/ui/ToastCard.tsx`, queue in
  `state/toasts.ts`, `toast()` in `state/toastActions.ts`): up to three, newest in front, at the
  selected position on an opaque popover surface. In chat, notices stay at the selected window
  edge and wrap to the space beside the composer. When there is too little of it, they clear
  pending requests and suggestions. On New thread, bottom positions sit below the centered
  composer and its suggestions. When the stack needs more room, use the notification inbox in the
  header.
  Short notices stay for 5 seconds. Errors and actions stay for at least 8 seconds.
  Longer messages get up to 15 seconds. The pointer or focus on the stack, a drag, and a
  backgrounded window pause every clock. Hover and focus resume with what was left.
  The × on every card dismisses it, as do Escape and a drag, flick or two-finger swipe towards
  the card's edge (`lib/toastDrag.ts` has the distances). A click opens a linked thread or
  dismisses a plain notice. A card with a button, such as Undo, does nothing when clicked beside
  it. The same text again restarts the shown toast, and an `id` replaces one in place.
  Each thread's failure, limit, approval or question has one toast, which its next status
  replaces and reading the thread clears. Threads that finish share one
  (`state/finishedToast.ts`): "3 threads finished" over their names, where a click opens the
  newest and leaves the rest on the card. A thread whose sidebar row is in view gets none when it
  finishes. Use toasts for failures, requests, undo and work that ended elsewhere, not for what
  the screen already shows ([design](../design.md)).
- **Notifications** (`state/notify.ts` decides, `src-tauri/src/notify.rs`
  shows). A thread that needs the user (an approval, a question), hits a
  usage limit, fails or finishes its turn gets one system notification: the
  thread's title, then one line (`Needs your approval`, the question's first
  line, `Finished`). One gate decides all of it: nothing for the thread on
  screen while the window is in front, nothing at all while the window is in
  front under Settings › General › *Only when RustCode is in the background*
  (on by default; a toast says it there instead), and each event once — an
  approval by its request id, a turn's end by its time — so a state seen twice
  says nothing twice and a launch says nothing about the past. A click brings
  the window forward and opens that thread. A thread the user snoozed is out of
  all of it until its snooze ends: the gate is told which threads sleep, so a
  request or a finished turn on one says nothing now and says its one thing when
  the snooze ends (`wakeEvent`, `wakeSnoozed`). Settings › General › *System
  notifications* (on by default) turns them off. On macOS, Notification Center permission
  is requested the first time one is due, from the shell, so nothing on startup
  prompts. The Dock badge counts the threads that need the user, the unread
  finished ones and the failed ones, and clears as they are opened; a sleeping
  thread is counted when it wakes, not before. The
  shell shows them: the page calls `notify_show` and `notify_badge`, and the webview's capabilities gain no notification
  permission.
- **Settings › MCP Servers and Settings › Skills.** Both pages use
  `_rustcode/capabilities*`: servers with their state, tool count and
  names, errors and the engine log lines that name them, on/off (servers
  from a project config are read-only), Retry (reconnects a failed or dropped
  server in place, through `_rustcode/capabilities/mcp/restart`, without
  rewriting the config), add (command or URL, with environment or headers),
  remove, and Edit config; skills by where they
  were found (project, user, shared, configured, and a harness's own
  `Claude Code (project)` / `Claude Code (~/.claude)` groups, whose rows carry
  `readOnly` and so have no Edit action) with their path, on/off,
  Edit (opens SKILL.md; never for a read-only row), Show in Finder, and New
  skill (the shell writes
  `SKILL.md` from a template under `~/.config/rustcode/skills` or the
  project's `.rustcode/skills`, `skill_create`, and opens it).
- **Themes.** Settings › Appearance lists the engine's themes
  (`_rustcode/themes`) with a preview each, picks one
  (`_rustcode/themes/set`), opens the themes folder and creates one
  (`_rustcode/themes/new`; an engine without it gets the
  `rc theme new` command to copy). `_rustcode/themes/changed`
  (a file edited, or the CLI picking another) applies at once. A theme
  sets the light/dark mode; System uses the built-in pair. The tokens are
  written onto `:root` (`src/lib/themes.ts`), so nothing re-renders, and
  the last theme is cached so a restart does not flash the default.
  Without the methods the app shows its two built-in themes. Theme files
  are described in [themes.md](../themes.md).
- **Right panel.** One resizable card with tabs along its top: Details (the
  default), Changes, Pull requests (where the harness reports them) and a side
  chat. Every tab keeps the card's width, so switching tabs never moves its edge
  or the chat beside it. Details shows the device, a local folder shortcut,
  branch, delegates, and reported context usage. Press ⌘⇧B to toggle the panel and Escape from
  inside it to close it. Each thread remembers its panel. A thread with no saved
  preference opens on Details in a wide window and closed in a narrow one.
  The new-thread screen opens closed. The Changes read belongs to the thread's
  folder: an answer for the last thread's folder is dropped and never drawn
  with this thread's name, and while the turn runs the panel says the changes
  are read when it ends. It is a card of its own beside the chat's, in the slot
  after the main card, so the chat's card narrows to make room and keeps at
  least 360px.
