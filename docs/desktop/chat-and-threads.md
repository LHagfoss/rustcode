# Desktop chat, composer, and threads

Part of [docs/desktop.md](../desktop.md).

## Chat, composer, and thread features

- **Floating Thread info.** The card shows the worktree folder, a delegate’s
  parent, observed test results and the next scheduled automation when available.
  Select a listed parent to return to it or the next run to open the job.
  Select a local worktree to open its folder. A single local server opens in
  Preview. With several ports, select **Servers** to see them in the full panel.
  **Delegates** keeps the total and prioritizes requests for input. Hover for
  the working count or select it to see the list.
- **Verification.** Open Thread info and hover over the verification result to
  see the latest recognized test command. Later observed edits flag the result
  until another test runs. This uses loaded tool history. External edits,
  custom scripts and compound shell commands can go undetected.
- **Context usage.** Open Thread info and select **Context** under **This thread**
  to see estimated token counts when the harness reports categories. Each bar
  shows that category’s share of the listed estimates. Expand a category to
  inspect individual items when available. Select **Context** again to collapse.
- **Composer.** One glass card: the field, then a single footer row inside
  it, **+** (attaching and new threads), the project folder, *Worktree*
  (new threads) and the branch, the permissions mode,
  the model pill, agents working, and send/queue/stop. A
  narrow window shortens the labels and then drops them (the permission
  label, the branch chip, the agents pill); controls stay. A slash command
  from `available_commands_update` that
  takes arguments becomes a token in front of the field (picked from the
  popup or typed as `/name `). The popup opens for the `/token` at the caret,
  at the start of the message or after whitespace anywhere in it, and a pick
  mid-message writes `/name ` into the message instead. The engine's skills
  (`_meta.rustcode.action: "skill"`, one per enabled skill it discovers) are
  offered beside the harness's own commands, which on Claude Code only cover
  `.claude/skills`. A skill a harness advertises itself under a name the
  catalog uses for one (`worklog`, or Pi's `skill:worklog`) is that same row:
  the popup badges it *Skill*, a pick stages it as a chip with a sparkle rather
  than running it at once, and the field stays open for its arguments.
  Commands the engine marks for the client
  (`_meta.rustcode.action`) never go out as a prompt: `new_session`
  (`/clear`) opens a new thread on the same project, harness, model and
  effort; `model_picker` (`/model`) opens the model picker;
  `session_picker` the thread switcher; `copy_response` copies the last
  reply (`runCommandAction`). `/fork` leaves you in the thread, as the
  engine does, and a toast offers *Open* on the fork. A report command
  (`_meta.rustcode.report`: `/status`, `/stats`, `/context`…) answers in
  a dismissible transcript row (`ReportPanel`). A bare report command leaves files in
  the composer and keeps the original turn intact during edits. Its
  bold first line is the title, `Label: value` lines (with `###` or bold
  headings) become rows, anything else stays Markdown
  (`state/report.ts`). It scrolls past 360px, has Copy and Close, and
  Escape or a click outside closes it after any popover over it; the
  command's message and footer leave the transcript. Images and files can be pasted, dropped or
  picked: images are ACP `image` blocks when the thread's harness takes
  them (`capabilities.images`, or `promptCapabilities.image` on the
  built-in one); files with a path go as an "Attached files" list on the
  built-in harness (it ignores `resource_link`) and as `resource_link`
  blocks on others; a file without a path (the browser) is inlined as text
  up to 200 KB. A long paste becomes a chip above the field while the draft
  is written, and the message puts its text back where it was pasted, as
  plain text, when it is sent (`state/compose.ts` `splicePastes`).
- **Recent images.** In the desktop app, open **+** to attach the current clipboard
  image or choose **Recent images** to browse the local computer’s Downloads folder.
  The gallery lists up to 36 PNG, JPEG, GIF and WebP files by modification time,
  newest first. It skips subfolders, symlinks, dotfiles and files over 20 MB.
  Each click adds an image to the draft. Choose **Done** to return to the composer.
  Remove unwanted images from the draft before sending.
- **Sending.** ⏎ answers at once, whatever the harness or the worktree
  costs: `session/new` starts a harness and may check out a worktree, which
  can take a minute, so the message is shown before it is asked for
  (`state/setup.ts` `PendingSetup`). From the new-thread screen the message
  bubble and the `Starting…` line (with the setup's clock) take the place the
  thread's first row will keep, with its pictures and files, its links and
  its command, and the composer glides down to the foot as that send's own
  motion; the prompt goes out the moment the session exists, and the thread's
  own transcript takes over without moving the bubble (`createThread` and
  `startSetup` in `state/store.ts`). The bubble is drawn at rest and never
  animated in: this screen is unmounted the moment the session exists, so
  anything it started would stop halfway through. The message's title is the
  thread's from the first frame, so the row never
  blinks back to "New thread". A failure keeps the message, its attachments
  and the reason on the bubble with *Retry*, which sends exactly that again,
  and *Dismiss*, which gives up and puts the text and its attachments back in
  the field; a second ⏎ while one is starting starts nothing. Attachments are
  read when they are attached, not when they are sent, and the prompt's blocks
  are built after the bubble is on screen, so a long paste or a 20 MB picture
  does not hold the row back.
- **Link chips.** A pasted URL becomes a chip in front of the field; bare
  links in replies and messages render as chips: the site's favicon, or a globe
  when it has none or it will not decode, and the title on a tint of the page's
  `theme-color`, else neutral. The favicon sits on a small white tile so a dark
  mark still reads on the chip in the dark theme. The prompt still carries
  the plain URL. Settings › Chat › Link previews turns fetching off.
- **Thread actions.** A row's ⋯ menu or right-click: Mark for Review,
  Settle, Pin, Rename, Move to Trash. Settle is **Unsettle** once the thread
  is settled, in the row's menu, on hover in the row, in the thread's status
  menu and in one glass capsule above the field in the chat — the same
  `.rc-glass-overlay` as the jump-to-latest pill, a `success` tick, *Settled*
  and a quiet *Unsettle* pill — so the way back out is one click wherever you
  are. Pins go to the engine
  (`_rustcode/session/pin`, read back from `_meta.rustcode.pinned`) when it
  has the method; pins kept by an older build move there once, and
  without the method they stay in app storage. Archive is gone: the Settled
  shelf holds exactly the settled threads, and threads an older build
  archived are settled once. ⌘F finds in the thread (CSS highlights, ⏎/⇧⏎ step). Edit opens
  a sent message and its attachments in the composer. Cancel or send to
  return to your draft. With `_rustcode/rewind`, sending the edit or choosing
  Retry rewinds first, asking before removing later messages. A rejected
  rewind keeps the edit intact. Without rewind, both send a new message.
  A finished turn shows a summary card: files changed with
  +/−, and whether the checks it ran (test, lint, build, …) passed on their
  last run, from its tool calls only.
- **Subagents.** Every harness's subagents take one row:
  Claude Code's `Agent`/`Task` calls (their steps fold under them by
  `_meta.claudeCode.parentToolUseId`) and RustCode's `spawn_agent` (status
  from `_rustcode/agents`, polled every 2 s while a turn runs or a child
  works; steps from the child's conversation). A Claude Code thread RustCode
  starts with orchestration on has that tool disallowed
  ([harnesses.md](../harnesses.md#starting-a-thread-on-a-harness)),
  so its calls only come from an older session or another harness. While one
  works the row says the step it is on; once done, how many steps and how
  long. A subagent sent to the background keeps its row running until the
  turn ends. A thread launch stays in the conversation with its live status.
  Open the thread from its title or stop a running delegate from its row.
  Other active delegates share an expandable list at the corresponding
  launch, with Open and Stop for each thread (`ui/DelegateStatus.tsx`).
  Standalone threads open from their launch and do not report back.
- **Workflow runs** (`docs/workflows.md`, issue 3394). A run an agent starts with
  `run_workflow` stays in the transcript. **The card** sits
  under the `run_workflow` call's row in the chat (`ui/WorkflowRuns.tsx`): its
  name, status, elapsed time, the phases as steps (`review 2/3 · 1 failed`),
  the workers done, running and failed, the last log line or why it ended, and
  Stop while it goes. **The status row** appears in the transcript when
  the launch card is missing. It shows `review-pipeline · verify · 2 of 5 workers done ·
  2m 19s`, with its own Stop, and it opens to the phases and every worker. The
  panel is one place for what a thread has going; there is no second strip.
  **The run panel** is that opened list, in the card and in the row: each
  worker is a delegate thread of the thread that started the run, so a click
  opens it. A run the engine has not been driving since a restart says it
  resumes when its thread is open. Runs come from `_rustcode/workflows/list`
  when a thread opens and from `_rustcode/workflows/changed` notifications
  (the engine coalesces them to one summary per run every 300 ms), kept in
  `state/workflows.ts`. When a run ends the starting thread is told once, as a
  notice row (`Workflow review: done · 5 workers · 4m 12s`) that wakes it after
  its turn like any delegate finish; the engine hands that claim to one client
  (`_rustcode/workflows/wake`), so a second window or a reload cannot repeat it,
  and a run that ended more than an hour before the app first saw it is not
  announced. Settings has a **Workflows** group under Orchestration: workers at once, agent
  calls per run and the run time limit, per machine like the delegate limits.
- **Background work.** Claude Code's background commands and the turns it
  starts on its own when one finishes reach the app as
  `_rustcode/session/activity` (the engine asks the adapter for its async
  tasks, `harness/background.rs`): the thread shows "Waiting on a background
  command", a command the harness backgrounded says `Started in background`
  on its row once the call returns (the task is the thread's waiting line, not
  a spinner on a call that already answered), and a turn Claude starts
  itself shows as working with a quiet "Background task finished" line saying
  why it ran again. A call whose task state never comes back can then only
  leave the wrong waiting line, never a row spinning forever.
- **Composer meter poll.** The app's one poll (`startPlanPolling`, every three
  minutes while the window is visible, and when it comes back) also re-reads the
  limits of the thread on screen (`_rustcode/usage/limits`, `pollPlans` in
  `state/store.ts`) when they are a poll old, never read or marked stale, since
  the footer draws a thread's own windows before the harness's cache. Claude
  Code answers none there, so its meter keeps coming from the plans read; the
  limits read never touches the Keychain.
- **Usage.** In the composer row, after the SwiftUI app's `UsageCapsule`
  and `PlanUsageMeter`: a ring filling with the context window in use, and
  the plan's shortest window from `_rustcode/usage/limits` as a short bar
  with the percentage left. Clicking the ring opens the context inspector:
  a stacked bar and each category's tokens from the `usage_update`'s
  `_meta.rustcode.context` (the conversation in accent shades, the fixed
  overhead in greys), then the thread's in/out/cached totals. Clicking the
  bar opens Settings › Usage (Open Usage in ⌘K). Hovering the
  bar opens every window at once with a bar, quarter ticks and the time to
  its reset. The plan numbers refresh on hover, when a thread is selected,
  when a turn in it ends, every 3 minutes while the app is in front and just
  after a window resets; a failed refresh keeps the last numbers and says so.
  Each login has its own numbers: the meter shows the account the thread runs
  on, read when the thread first opens, never another login's. A new thread
  shows the limits the last thread learnt. The chat header no longer repeats
  them.
- **Model picker.** Click the model name to search across harnesses. Use ↑↓
  and Enter to select a model. Scroll up or down over the effort beside the
  model to raise or lower it one level. Click the effort to open
  its slider. Click a level by name, drag the thumb or use the arrow keys.
  Home and End jump to the lowest and highest levels. Esc closes the picker.
  Each model remembers its effort across logins for the same harness,
  so picking the model again returns to that level; a level the model no longer
  offers falls back to its default. Fast mode appears for eligible models once the harness
  starts. Codex reads availability from its model list and applies the switch on
  the next turn. A new thread starts with the harness’s default speed. The
  new-thread picker keeps the harness, model, effort and login picked there for
  the session, so opening a thread and
  coming back to a new one shows that choice rather than the default again.
- **Changes.** Diffs wrap long lines by default. Toggle *Wrap long lines*
  in the toolbar to scroll horizontally instead. The app remembers your choice.
- **Git actions.** The git button on the side panel's Changes tab shows the one action the thread's
  folder calls for: *Commit* (with the number of changed files), *Pull* when
  the branch is behind, *Push* when it has commits the remote lacks or was
  never pushed, and *Create Pull Request* for a pushed branch the open pull
  list shows without one (`planGitActions` in `state/gitActions.ts`); while
  that list is still read, or cannot be (`gh` not signed in), it is not
  offered. Creating one reads the open list again at once. Its menu adds *Commit & Push*,
  the open pull request and *Refresh*. *Commit* opens a sheet with a drafted
  message (the thread's title, else the files) and a checkbox per file. Selecting extra
  files keeps partially staged files at their staged versions. To leave out
  another staged file in that case, unstage it first. On the default branch
  the sheet warns and offers *Commit to new branch*, and the engine
  refuses a default-branch commit the app did not confirm. The engine runs
  git itself (`_rustcode/git/state`, `_rustcode/git/run`,
  `engine/src/git_actions.rs`), so hooks and signing apply and a failure shows
  the hook's output. A pull request opens with `gh pr create` and is linked
  to the thread, so its checks wake it. The state reads again when a turn
  ends and when the window regains focus; it belongs to the thread and folder
  it was read for, so a thread switch shows *Reading git…* until the new
  folder's answer is in, and a late answer to an older read is dropped. A thread on another computer shows
  the pill disabled.
- **Smart UI.** See [Smart UI](#smart-ui) below.
- **A failed turn** is one card over the composer, its text read out of what
  the provider sent (`state/turnError.ts`), the raw text under *Details*. It
  offers what fixes it, and only that (`turnErrorAdvice`): a refused login
  reads `‹Harness› is signed out.` with **Sign in** (Settings › Agents);
  a refusal with the conversation 90 % full or more offers **Compact**; and
  **Try again** sends the failed message again wherever that can work (after
  those fixes, with no network, on a server error, a timeout, a conflict or a
  rate limit). A bad request with room left offers neither, since it fails
  the same way again.
- **Questions and approvals.** The active thread keeps requests directly
  above the composer while you scroll through earlier messages. This
  includes permissions, plan reviews, secret requests and questions.
  Scroll within this area to read a long plan or inspect later requests.
  A blocking question hides the draft until answered. An asynchronous
  question leaves the composer available. Answers and tool results
  appear in chat. Secret values never enter the transcript. A thread in
  the side panel offers *Open to answer* when a request is waiting.
  The first approval shows the action, its risk, *Deny* and *Allow once*.
  Press the command to inspect its folder, paths and diff. Later requests
  can be inspected before they become actionable. *More* offers available
  grants and batch actions. To approve a destructive request, click *Allow once*
  or focus that button and press Enter or Space. Esc still denies the request.
  Batch approval shows how many waiting requests in that thread can be allowed
  once. Destructive requests and requests offering only standing grants stay pending.
  Send a different instruction to deny the current approval and redirect
  the agent. If an approval arrives while you are writing, the first Enter
  keeps your draft and the request intact. Press Enter again to redirect.
  Composer suggestions open above pending requests. Enter selects from the
  open list and Escape closes it with the draft intact. After a decision,
  chat briefly shows the result.
  *Plan ready* shows the proposed Markdown and a Copy button. Choose
  *Show the whole plan* to expand a long proposal. *Keep planning* (Esc)
  and *Build* (Enter, ask for each edit) stay together below the plan.
  *More* lists the harness’s other ways to build under their own names.
  A plan has no risk badge. After a decision the result reads
  *Plan allowed · ‹answer›* or *Kept planning*.
  A timed grant is kept by the engine beside the permanent always-allow
  rules and listed with its minutes left under Details › Allowed, where
  Revoke drops it. For ordinary approvals, keys 1–9 select answers in the card's
  shortcut order. A child thread's approval or question
  also appears above the parent’s composer. Click the child’s name to
  open it. Answering from either thread clears the request in both. The composer is glass
  (`--rc-composer-bg`: 80% of the raised surface, 88% on focus; blur 12px,
  16px in dark), solid under Reduce transparency. Queued messages are rows above the composer that can be
  edited in place, moved up, sent now as a steer, or removed. Whether a message
  steers is the harness's `steering` record and the turn's state read by one
  rule (`state/queue.ts` `sendDecision`), the same one the composer's
  running-state hint shows: a message with links, a command token or a file
  queues whole for the next turn, as does a picture on the built-in harness
  (its steer is text) and anything sent while an approval or question waits
  there. Each waiting message shows its status and position in the queue.
  Open that control with Enter to send, edit, reorder, or remove the message.
  The menu explains when a message must wait. The queue
  outlives the window. The desktop app and web client keep queued messages and
  their attachments on this device, including screenshots and long pastes.
  At start-up the app opens threads with saved queues and starts the next
  message when the thread is idle. If a stopped or failed turn held the queue,
  it stays **Held** across restarts. Press **Resume** to send the next message.
  If the thread's computer is disconnected, the message stays held so you can
  resume it once the connection is back.
  If a queued send loses its reply, a supported engine can confirm the
  outcome when the thread reconnects. A message with **Delivery unconfirmed**
  stays in the queue. Press **Resume** to check its receipt again. This sends
  the message only if the engine still has it marked ready to submit.
  **Edit in the composer** opens a queued message in the composer. That edit is saved on
  this device separately from the normal draft. If the original leaves the
  queue while you edit, press **Enter** to add your changes as a new message or
  choose **Discard edit** to return to your original draft. A new copy in an
  idle thread waits for **Resume**.
  An id that was already sent is never run twice. That is
  also what makes a busy parent's wake durable: a child that needs the user is
  steered into the parent's running turn where its harness takes a live steer
  that keeps its tools running, and queued — never a stopped turn — everywhere
  else ([orchestrator.md](../orchestrator.md) › Waking a parent thread).
- **Continuing on their own** (`state/limitResume.ts`, `state/internetWait.ts`):
  a turn that ends on a plan's limit waits for the reset. Claude Code says it as
  a reply, not a failure (`You've hit your 5-hour limit · resets 2:50pm
  (Europe/Oslo)`), so the whole reply must be that message; the turn's error is
  read the same way, with its `Internal error:` prefix and `{"errorKind":…}` tail
  taken off (a delegate ended on exactly that), and a message of several
  paragraphs counts when each one says the limit. A harness that names no time
  uses the plan's latest full window, and with neither there is no wait. The wait
  is saved with the links the stop settled as failed: the turn that continues
  reopens them and settles them with its answer, and the check also runs when
  the window gets focus after a sleep. The parent is woken once for a wait, not
  at each retry: a link that fails on the limit again stays heard until the
  thread settles for good or gives up. Stopping or archiving the parent cancels
  those links and lets go of the delegate's wait. Codex's `try again at 3:47 PM`
  / `try again in 3 days 2 hours` and Gemini's `quota will reset after 3h42m18s`
  are read as well. A thread the restart cut short is sent its resume, never
  that and a due wait.
  A provider that was overloaded (HTTP 529/503, `overloaded_error`) is tried
  again after 30 s, 1 m, 2 m and 4 m, each with up to a quarter of it added at
  random so an account's threads do not wake together, and no fifth time. A turn
  that failed because the machine had no network at all (Claude Code "Can't
  reach the API server", Codex's dropped stream, Pi's "fetch failed";
  `state/turnError.ts` `networkFailure`) waits for the connection instead of
  dying: while any thread waits the app asks the webview every 5 s, and at once
  on `online` or a wake, then sends "Please continue." once the connection has
  stayed up for 5 s, 30 s, 2 m and then 5 m on later retries, so flaky Wi-Fi
  cannot burn them; after 6 h it stops and says so. A credit or spend limit is
  never retried. A row over the composer says what is waited for and when, with
  **Send now** and **Cancel**. A wait ends without a turn when the thread moves
  to another harness or account, when the user sends anything or stops the turn,
  or under Settings › General (Continue threads on their own). Queued messages
  hold until then. After three waits a limit stays stopped and after four an
  overload; waits survive a restart, and the timer catches up after sleep.
  **Continue threads after a restart** is the same idea for a turn a quit, an
  update or an engine restart cut off (`state/store.ts` `resumeInterrupted`,
  the decision in `state/restartResume.ts`). The turn continues once, with a
  "Resumed after restart" divider in the transcript in place of a message that
  reads as the user's. A turn the user stopped stays stopped, even when the
  quit came before the harness finished cancelling, and a thread whose resume
  was cut off again within ten minutes is left for the user instead of being
  restarted in a loop. A turn that lost the network resumes by the internet
  wait above.
- **Thread peek.** Hover a thread this one started and press *Show beside this
  thread*: the side panel's Thread tab reads it live, and *Open* goes there
  (`src/ui/ThreadPeek.tsx`). It does not write; a full pane layout is not built.
- **Timeline minimap.** The gutter left of the chat shows a strip for each
  turn. The outline summarizes automatic updates and gives grouped delegate
  results one jump target under the group summary. Strips start 8 px apart and tighten to 5 px as the thread
  grows. After that, neighboring turns share a strip. Strips for turns on
  screen read brighter. Hover to open the full outline and preview a message
  and its answer. Click to jump there. Use *Filter turns* to find text in a
  prompt or its reply. Results show the recorded time and outcome when
  available, alongside the reply preview and rewind controls. Select a match
  to preview it in the transcript. Escape returns to where you started, and
  clicking outside the outline keeps the new position. Chevrons step a turn, and
  arrows, Home and End move it from the keyboard. With under 48px of gutter it
  shows on hover. A turn whose checkpoint a rewind can return to is named in
  its hover card (`Checkpoint · turn N`, plus `current` for the head, the
  newest) with *Rewind here* when the harness can go back; the strips carry no
  mark of their own. It reads the virtualizer's row offsets on scroll and
  re-renders only when the turns on screen change (`src/ui/TimelineRail.tsx`).
- **Harness marks.** `HarnessIcon` draws each harness's real mark, inline
  (no fetch, no dependency), in the model pill, the harness picker and list
  (onboarding, Settings), the composer's footer, the sidebar's rows and the thread's
  header: the OpenAI blossom for Codex (currentColor), the Claude mark in
  its orange, the Gemini spark with its gradient (all three from
  `@lobehub/icons-static-svg` 1.102.0, MIT), OpenCode's own mark from
  `anomalyco/opencode` `packages/identity/mark.svg` (MIT; its two greys as
  currentColor at 100 % and 35 %), and the app icon for RustCode; any other
  harness gets a letter. `mono` draws the coloured marks in currentColor.
  The marks are their owners' trademarks, used only to identify the
  integration (a NOTICE in the file says so). A harness `icon` URL is
  preferred when the engine sends one.
- **Model picker.** An external harness lists its models only when asked
  (`_rustcode/harness/models`): a new thread on one asks once per engine
  run (`ensureHarnessModels`), so the model list, effort and the rest are
  there before the thread exists; a stale default model falls back to the
  harness's first.
- **Turn folding.** A finished turn's work (thoughts, tool calls,
  subagents, the replies between steps) folds into one row above its final
  answer. Select “Worked”, “Failed” or “Stopped by you” to review the steps.
  In Compact mode, the clock under your opening message shows elapsed time and the
  tool call count. A small red dot flags a failed call. Select the row to expand or collapse activity.
  The animated status names the current action below all activity, steered messages and queued follow-ups. The latest update, questions,
  answers and approvals stay visible; when no assistant reply follows the
  latest thought, that thought stays readable above the animated status. Running calls update the count
  without adding temporary rows. Open the row to inspect all work
  in order (up to ten steps visible before scrolling), or search the thread
  to reveal matching steps. New steps leave
  the expanded list in place while it has keyboard focus. Opening a finished
  turn starts its scrollable history at the first step and keeps the reply outside. If the assistant
  repeats a question and its options verbatim, only the question card or
  answered exchange appears. Expand a database command to see its SQL and
  output. A completed
  compaction and its immediate continuation share one divider.
  Replayed threads fold the same way (`src/state/fold.ts`, tests in
  `fold.test.ts`; recipe in [design.md](../design.md)).
- **Tool groups.** Inside what shows (the live turn, or an opened fold),
  two or more finished tool calls in a row fold into one row in the tool
  rows' grammar: "Read 4 files and ran 2 commands", the two most frequent
  actions by tool kind and "performed N other actions" for the rest, with
  "N failed" in danger. A call still running and a subagent keep their own rows; a
  search opens every group (`groupTools`).
- **Tool call detail.** Opening a tool row shows a body by what the call
  did (`src/lib/toolBody.ts`): a command shows its command line, its output
  in its terminal colours, and its exit code (non-zero in danger). The
  colours (`src/lib/ansi.ts`) are theme tokens: red danger, green success,
  yellow warning, blue and cyan accent, black and grey muted, magenta plain;
  256-colour and truecolor take the nearest of those by hue, and bold, dim,
  italic and underline are kept. Every other escape sequence is dropped, a
  `\r` progress line keeps what was written last, and Copy copies the plain
  text. Other calls' output has its escape codes stripped; a search or read shows its arguments and its results or content;
  any other call, MCP tools included, lists its arguments as key/value rows
  (scalars inline, long strings wrapped, objects and lists as JSON for that
  value only). Diffs keep the diff view, and every Copy copies the raw value.
- **Activity detail.** Settings › Chat › Activity detail
  (`rustcode.activityDetail`, `src/lib/activityDetail.ts`): Detailed,
  Compact or Hidden. Detailed (the default for a new install) opens every
  finished turn, lists consecutive calls in a scrollable history
  and opens output and changes only when you select a call. Search
  still reveals individual matches. Its "Worked for …" line still closes the turn.
  Compact is the folding and grouping above. An install that already had
  settings starts Compact, or Hidden if it had turned the old Show tool
  calls (`rustcode.showToolCalls`) off. Hidden: a finished turn shows its
  "Worked for …" line, which no longer opens, and the reply; a running
  turn shows its working line, thoughts and replies but no tool rows.
  Approvals (at the foot), questions, errors, the change line and the
  threads and subagents a turn started still show (`foldTurns` `showTools`).
- **Pictures.** A pasted picture's thumbnail and a sent message's pictures
  open in a lightbox (fit to the window, ←→ between the message's
  pictures, a click zooms, Esc or a click outside closes). A reply's
  `![](path)` shows the picture when the path (absolute, `~/`, `file://`
  or relative to the thread's folder) resolves inside the thread's folder
  or its worktree: the shell's `thread_image` follows symlinks and refuses
  anything else, and anything that is not a PNG, JPEG, GIF, WebP or SVG of
  at most 20 MB. Web and `data:` pictures show as they are.
- **Tool pictures.** A picture a tool call returns (an MCP screenshot, a
  computer-use capture) shows as thumbnails under its row, up to 8, and
  opens in the same lightbox (`src/lib/toolImages.ts`, `ui/ToolImages.tsx`).
  They come from the call's image content (Claude Code) or the MCP result
  in `rawOutput` (Codex). The engine keeps a finished call's pictures in
  `attachments/` and names them on its record
  (`engine/src/harness/tool_images.rs`), so a reload replays them by
  `file://` URI and the app reads them back, on a paired computer too.
- **Diagrams.** A ```` ```mermaid ```` block loads mermaid (12.2.0, its own
  chunk) the first time one appears, themed from the tokens (`base` theme,
  re-rendered on a theme change), rendered with `securityLevel: "strict"`,
  200 ms after a streaming block stops changing. Over 12,000 characters or
  300 lines, or when it does not parse, it stays code with a note. A click
  opens the diagram in the lightbox.
- **File references.** Inline code naming a file (`src/a.rs:12`,
  `src/a.rs:12:4`, `Cargo.toml`) and relative links (`[a](src/a.rs#L12)`)
  open the file in the editor at that line, resolved against the thread's
  folder (`open_in_editor`: VS Code, Cursor or Zed when installed, else
  the default text editor).
- **Threads working for threads** ([orchestrator.md](../orchestrator.md),
  M1 rules from
  [cross-session-orchestration.md](../architecture/cross-session-orchestration.md)).
  On by default (Settings › Delegation turns it off). The app answers `_rustcode/orchestration`
  (`src/state/host.ts`, rules in `src/state/orchestration.ts`):
  `list_sessions`, `read_session`, `message_session`, `wait_session`,
  `start_session` and `fan_out`. Same project only — the repository, so a main
  checkout and all its worktrees are one project — and a thread it started is
  always reachable (another project only
  for `start_session`, one the user has opened, with approval), two levels of
  delegation (a top-level thread, its children and their children — no
  deeper, and no message that would close a loop), 8 delegates per thread and
  16 across this app instance, a 32-message mailbox, 8 KiB messages, 16 KiB reads,
  waits up to 1 h. Each needs the user's *Allow for This Thread*,
  *Allow Once* or *Don't Allow*; a grant is per calling thread and kind of
  change, not per harness, model or named login, so an already-granted start
  may name another login without another card. Grants and links are kept in the
  local data store (`data-store.md`), with local storage as the first paint and
  for an older engine, and after a restart active links are *interrupted*.
  Threads the restart cut off are resumed with a *Continue* message (Settings ›
  General, on by default), and that resume turn is what answers the links the
  quit severed: they work again from the resume, and only that turn settles
  them (a turn the user starts there later does not), so the parent that was
  waiting is woken with the answer instead of waiting for good
  (`docs/orchestrator.md`).
  Started threads go through `session/new` with `_meta.rustcode.harness`,
  `.account` (orchestration v5) and `.worktree` and get the prompt as their
  first message, headed
  `From thread "<title>" (agent):`. A child the orchestrator did not name is
  named from the task's first words (`childTitle` in `src/lib/title.ts`), so
  that header never becomes a thread title in the sidebar. The parent is also
  recorded in the child's own metadata (`_meta.rustcode.parent`), so a pruned
  link cannot turn it into a top-level row: it sits under its parent, or in
  Settled once finished when the parent is gone, and only a child that works or
  waits on you, or that you pinned or messaged, is a row of its own
  (`state/topLevel.ts`, `docs/orchestrator.md`). Forks (`/fork`, the fork button under a
  reply) and side chats (the side-chat button beside it) record their parent the
  same way with a `relationship` and nest under it with a glyph
  (`docs/orchestrator.md`, *Forks and side chats*). Select part of a reply and
  choose *Ask in side chat* beside *Quote* to open an unsent draft with the
  selected text and a link to the source thread. Close the side panel to
  resume the parent draft. The transcript shows the thread status,
  Open and Stop controls, and a *Working for* row in the child. Stopping a thread stops the
  work it gave others, and theirs, in one cascade. A thread whose turn ended
  while the threads it handed work to still run says so instead of looking
  finished: *Waiting on 2 threads* at the foot of the transcript (the titles in
  its tooltip) and *Waiting* in its sidebar row's status slot, one state read in
  one place (`src/state/waiting.ts`). A child waiting on an approval or a
  question appears above the composer, oldest request first, with the thread
  it came from in the header. A grandchild's request reaches the top-level
  thread once (`src/state/pending.ts`). Open a waiting delegate or choose a
  request in the Dashboard’s **Needs you** card to go straight to its request.
  The review bar names the thread and machine and counts waiting threads across
  projects. After a decision, **Next** opens the next pending request.
  **Return to thread** brings you back to your original conversation or draft.
- **Worktree threads.** The new-thread composer's *Worktree* toggle starts
  the thread in its own worktree, with a branch name suggested from the
  message (`<type>/<slug>`) that can be edited. A worktree thread's menu
  opens it in Finder or Terminal and removes it, asking first and again with
  the engine's reason (uncommitted changes, unpushed commits).
- **Status and Board.** Running, Needs you, Review and Settled chips on rows
  and in the chat header (a menu marks Review or Settled). *Board* (the
  ⌘K) shows those four columns; drag a card to
  Review or Settled.
  Marks go to `_rustcode/session/status`; on an engine without it the app
  keeps them itself. `_meta.rustcode.status` from the engine (a merged
  branch's auto-done) updates the chip.
- **Starting a delegate** asks with a plan, not a paragraph (`StartPlan` in
  `ui/Links.tsx`): a row per agent it starts (`Claude Code · Opus 5.5 ·
  medium`), with `usually 8m` beside it when at least three delegates have
  finished on that harness and model (the median time worked,
  `typicalRun` in `state/delegates.ts`); where it works (its own worktree
  or this checkout); its access; and what happens when it is done (reports
  back, or a thread of yours). Don't Start, Start, and Start, and Allow for
  This Thread answer it. Nothing starts on a timer: a start is an approval.
- **Fan-out compare.** A `fan_out` adds *Compare* to the chips: one card per
  implementation with model, work time, thread cost or API value,
  tokens, and test evidence from loaded history. Hover for the command.
  A dash means unavailable. Test file counts use common path conventions.
  Compare answers and use Review to inspect the branch changes.
  **Review request** opens a blocked candidate’s decision. **Keep this** is
  available for a completed candidate with an answer. It marks the others
  done and the kept one for review.
- **Checkpoints and Review.** A finished turn has a *Changes* chip from its
  checkpoint (`_rustcode/checkpoints/list|diff`) with *Rewind to before turn N*.
  Review the affected files, expand a path for its patch and confirm or cancel.
  The preview includes later edits. Older servers show a warning instead.
  On confirmation the files go back to before that turn and, when the harness rewinds, the
  conversation with them; the turns it leaves stay below as a faded earlier
  attempt whose *Go back to this attempt* restores the state the rewind
  abandoned (`_rustcode/checkpoints/restore` with `keep`). A turn with nothing
  folded keeps its chip in its footer, so every turn that has a checkpoint can
  say what it changed. The minimap names each turn that has a checkpoint in
  that turn's hover card, with *Rewind here*, which is the chip's rewind: one
  click when the engine keeps the state a rewind abandons, behind its confirm
  when it does not. A harness that cannot rewind the conversation gets the
  files only, after a confirm that says so. The Review screen
  (thread menu, header menu or ⌘K) shows the uncommitted changes, the
  worktree branch since its base (the base named beside the file count, as
  `vs main`, with the full ref on hover), one turn, or the branch's open pull
  request as a file tree and a unified or side-by-side diff coloured by
  Shiki. Click a line number to draft a comment; the drafts go to the agent
  as one message, or to the pull request as one review with line comments
  (`_rustcode/pulls/review`) Drafts belong to the source they were written on and
  are kept in app storage per thread and source (`state/reviewDrafts.ts`), so
  leaving the screen or reloading keeps them; a source with drafts shows
  their count on its segment, and *Discard* offers Undo. A file's *Viewed* box
  marks it read, folds it and moves to the next unread file; the file
  list says "2 of 5 viewed", and a mark keeps the
  hash of the patch it was read on, so a file the agent changes again drops
  its mark and shows a dot (`state/reviewViewed.ts`).
- **Visualizations.** `rustcode-viz` blocks are drawn natively
  (`src/ui/Viz.tsx`): bar chart, table (sortable), tree, line chart (hover),
  stat list and checklist, with the limits and source fallback of
  [visualizations.md](../visualizations.md).
- **Missing engine methods.** At `initialize` the app probes
  `_rustcode/worktrees/list`, `_rustcode/checkpoints/list`,
  `_rustcode/session/status`, `_rustcode/session/pin` and
  `_rustcode/themes`; a method-not-found hides that feature with a
  tooltip saying why (pins stay local, themes are the built-in two). The
  mock engine implements all of them.

## Smart UI

`rustcode-ui v1` blocks in assistant replies run as views
([smart-ui.md](../smart-ui.md), "Runtime" holds the contract shared with the
engine's `smart-ui` skill). The view has no chrome: no title row,
background or border. Copy source, Save as HTML, Show source and Stop/Run
are small icons at its top right on hover or focus. Save as HTML writes the
view as a page that opens in any browser: the block with the app's look as it
is then, Chart.js inlined where it uses it, and the same CSP, so the file still
fetches nothing (the save panel in the app, a download in the browser build). A complete block runs by itself
when it comes into sight, also in a chat opened later, and shows its title
at its reserved height until then; Run stays only for one you stopped or one
that failed. At most six run; starting a seventh stops one out of sight, else
the oldest, which waits until it has left the viewport and come back. 64 KB of source, 5,000 elements,
at least 48 px tall and growing to its content's full height (only `.rc-scroll`
or the view's own CSS scrolls); a page that does not load in 5 s,
goes 3 s without its heartbeat (a busy loop) or builds too many elements is
stopped with its source shown; one out of sight for 30 s is torn down.

Each page gets, before the block (`src/smartui/page.ts`): the CSP
`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline';
img-src data:; font-src data:` (plus `connect-src`, `frame-src`,
`worker-src`, `object-src`, `form-action`, `base-uri` `'none'`); the
variables `--rc-text … --rc-series-8` resolved from the app's theme and
updated live; base styles; the `.rc-*` layout classes and component kit;
Chart.js 4.5.1 (MIT,
bundled from npm, loaded only for a page that names
`rustcode-lib:chart.js`) with `Chart.defaults` and series colours set from
the variables; and `window.rustcode`:

- `send(text)`: the user's next message in the thread, shown tagged "From
  view". Only from a real click or key press: the page checks
  `navigator.userActivation.isActive`, and the app checks again that the
  gesture reached it (activation propagates to the app's frame) and that
  focus is in that view. One per 2 s per view, at most 2,000 characters.
  While a turn runs it is queued.
- `copy(text)`, `theme` (`"light"` or `"dark"`), `onThemeChange(callback)`.

The bridge is postMessage with a random token per frame; the app accepts a
message only when `event.source` is that frame. The frame is
`sandbox="allow-scripts"` (opaque origin: no storage, cookies, popups,
forms or top navigation). In the browser (`dev:web`, mock) the page is the
frame's `srcdoc`. In the app it cannot be: a `srcdoc` frame inherits the
app's CSP, which allows no inline script, so the page is handed to the
shell (`smartui_page`) and served once from `rcui://localhost/<id>` with
its own CSP header. The app advertises `smartUi = 1` while Settings ›
Settings › Chat › Smart UI is on (default), else 0; the engine reads it at
`initialize`, so Settings offers Restart Engine after a change.
`rustcode-viz` blocks are drawn by the app itself (Features, Visualizations).

In dev builds `window.__rustcode` exposes the store and its actions, so an
agent can drive and inspect the UI (as `DebugDriver` does for the SwiftUI
app), for example from a headless browser over the Chrome DevTools Protocol.
In `apps/desktop`, `bun run mock-window open` is the shared, headless browser for
that; see AGENTS.md › Checking desktop app behavior.

## Native text fields

The app's fields hold prompts, paths, branch names and search terms, where the system's text
helpers are noise: they rewrite what the user typed and fight the app's own state. All of them are
off, at three layers, because no single one reaches every macOS version:

- **The fields themselves** (`ui/primitives.tsx` › `noTextHelpers`, spread into every `<input>` and
  `<textarea>` the app draws): `spellCheck={false}`, `autoCorrect="off"`, `autoCapitalize="off"`,
  `autoComplete="off"`. Plus `writingsuggestions="false"`, which WebKit reads on macOS 15+ to stop
  Apple Intelligence's inline completion. `lib/quietNative.ts` puts the same attributes on any field
  that arrives in the document without them, which is the net under a field added without the
  spread. It does not watch the attributes: React writes a prop it is given once, at mount, so a
  re-render does not take them away, and watching them would re-enter the observer for every write
  it makes itself. Smart UI's frame is a separate sandboxed document the sweep cannot reach, so
  `src/smartui/page.ts` › `pageAt` puts the same four attributes on the frame's `<body>`, which
  every field the block draws inherits.
- **The web view's configuration** (`src-tauri/src/webview.rs`, macOS 15+):
  `WKWebViewConfiguration.writingToolsBehavior = NSWritingToolsBehaviorNone`, so Writing Tools does
  not offer itself on a selection's context menu. It is applied behind
  `respondsToSelector:setWritingToolsBehavior:`, so a macOS without the property (14 and earlier)
  builds the window exactly as before.
- **The app's own defaults domain** (`src-tauri/src/webview.rs` › `quiet_text_helpers`, run before
  the window is built, since WebKit reads them when it creates an editor):
  `NSAutomaticSpellingCorrectionEnabled` (autocorrect), `NSAutomaticCapitalizationEnabled`,
  `NSAutomaticQuoteSubstitutionEnabled` and `NSAutomaticDashSubstitutionEnabled` (smart quotes and
  dashes), `NSAutomaticPeriodSubstitutionEnabled` (double-space period),
  `NSAutomaticTextReplacementEnabled` (Text Replacement), `NSAutomaticInlinePredictionEnabled`,
  `WebAutomaticSpellingCorrectionEnabled`, `WebAutomaticTextReplacementEnabled`,
  `WebContinuousSpellCheckingEnabled` and `WebGrammarCheckingEnabled`.

This writes only the app's own preferences (`~/Library/Preferences/<bundle id>.plist`), never the
global domain: no `defaults write -g`, and nothing another app sees. It is done on every launch, so
a user cannot turn one of these back on for this app; that is the point of the round, and Settings ›
Diagnostics is where a future toggle would live if one is wanted.

What the platform does not allow: `autoCorrect`, `autoCapitalize` and `autoComplete` are hints
WebKit honours for form fields and nothing else, and there is no public API to stop the system's
Text Replacement dictionary from expanding on a space — the defaults keys above are the documented
way, and the field attributes are what remains if a macOS build ignores them. Nothing in the app's
own chrome is left to the system; a harness's login, which runs in Terminal, is outside it. The
chat composer used to keep spell checking on for prose; it is off there too, like every other
field, which is the round's point: the app does not tell a prompt from a paragraph.
