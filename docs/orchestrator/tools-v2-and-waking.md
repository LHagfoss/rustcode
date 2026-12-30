# Orchestration tools v2 and waking parent threads

Part of [docs/orchestrator.md](../orchestrator.md).

## Orchestration tools v2

Built (`rustcode/engine/src/orchestration.rs`). Offered to root coding turns
while the client advertises `_meta.rustcode.orchestration >= 2` (and
delegation is on, as in M1). M1 clients send `1` and get exactly the M1
tools, descriptions and prompt hint; a version 2 call from a version 1
session (a made-up one) is refused in the engine and nothing is sent. Plan
mode and subagents never get any of them. Each call is forwarded as today:
`_rustcode/orchestration` `{ "tool": <name>, "args": {...}, "sessionId": <calling session>, "callId": <the engine's name for this call> }`, plus `clientRequestId` and `argsHash` when the call carries a retry key (see [Retrying a call](#retrying-a-call)).

The engine drops a call when the harness stops waiting for it (its own tool
timeout, a cancel, the MCP server closing). It then sends the client
`_rustcode/orchestration/cancelled` `{ sessionId, callId }`, and the client ends
that call where it is: a `wait_session` releases its links without marking
anything heard — an answer the wait had already sent is handed back to the
ordinary wake, since the engine threw it away unread — so nothing is lost and
nothing arrives twice. A harness whose drop the engine never sees has a second
signal: the caller's own `wait_session` row ends in the app's transcript, and
the wait is released the same way.

| Tool | Args | Answer |
| --- | --- | --- |
| `list_sessions` | M1 + `all_projects?: bool` | M1 + `harness`, `status`, `worktree`, and `project` with `all_projects` |
| `read_session` | `{ session_id, last_turns?: 1..10, offset?: bytes }` (default 3 turns, offset 0) | `{ session_id, title, status, project, offset, text, next_offset?, complete }`: the rendered answer as text, one page at a time (16 KiB); when `next_offset` is present, pass it as `offset` for the rest. Pages join with nothing lost or repeated, cut on a UTF-8 character boundary. Any project's thread |

| `start_session` | `{ prompt, title?, harness?, model?, effort?, account? (v5), worktree?: bool, project?: path, client_request_id? }` | `{ session_id, link_id, harness, account?, access, model?, effort?, links_left, replayed? }` — `links_left` is the smaller of this thread's room and the app's total — the client asks the user once, creates the thread (in a new worktree when `worktree: true`, default true for a git project), sends `prompt` as its first message. `harness` must be installed, on and signed in, `model` one the harness lists (a missing provider prefix is filled in when only one model fits), and `account` a named login that harness's `list_harnesses` entry lists; otherwise nothing starts and the error names the usable harnesses, the closest models or the accounts it does have. Without `account` the child runs on the caller's own account when it stays on the same harness, else on the login a new thread would start on. The answer reports the access, account, model and effort the thread actually runs, and the approval card shows harness · account name (id) · model · effort |
| `message_session` | M1 + `client_request_id?`, `attachments?: [absolute path]` and `return_to?: "me" \| "none"` (v17, default `none`) | A one-way message creates no link and no reply. `return_to: "me"` returns a `link_id`, puts the sender in Waiting and delivers the reply. Sender and link IDs travel in prompt metadata. Attachments must be absolute paths inside the caller's project or worktree, at most 10 files of 5 MB each. |
| `wait_session` (a settled link whose child still works) | — | answers that link as `state: "working"` with `turns`, `last_tool` and `idle_ms`, and keeps waiting: the answer it would carry is not the child's last |
| `wait_session` | M1 (`link_id` / `link_ids`) | M1 + `status`, `files_changed`, and per link `turns`, `last_tool` and `idle_ms` (how long the child has done nothing) so a timeout says whether it thinks or is stuck; a timeout also carries `status: "timeout"`, `waited_until` and a note that a wake will come. With no `timeout_ms` a wait lasts 20 minutes: it returns as soon as a link finishes, and each wait that ends with nothing done is another request that resends the caller's whole context. An answer cut at 8 KiB carries `answer_truncated: true` and the `session_id`, whose `read_session` has the rest |
| `fan_out` | `{ prompt, harnesses: [{ harness, model?, effort?, account? (v5) }] (2..4), title?, client_request_id? }` | `{ links: [{ session_id, link_id, harness, account?, access, model?, effort? } \| { harness, error }], fan_out_id, links_left, replayed? }` — one worktree thread per harness, same prompt, each checked like `start_session`; the user compares results in the app |

Checked in the engine before anything is sent (`validate`): `prompt` and
`message` are required and at most 32 KiB; `title` at most 200 characters;
`harness`, `model`, `effort` non-empty strings when given; `account` is the
same but only a version 5 client may send it (below); `worktree` a boolean;
`project` an absolute path; `offset` a whole number of bytes; `fan_out` takes
2 to 4 entries, each with a `harness`, and no entry twice (the same harness on
two models, or on two named accounts, is fine); `client_request_id`, when
given, is 1 to 128 characters of `A-Z`, `a-z`, `0-9`, `.`, `_`, `:` and `-`
(see [Retrying a call](#retrying-a-call)). The engine waits for the
client's answer 15 min for `start_session` and `fan_out` (approval, worktrees,
harness start),
`timeout_ms` + 30 s for `wait_session`, and 10 min otherwise.

A blocking call never outlives its cap. `wait_session` and `merge_when_green`
wait at most 25 minutes per call: a longer `timeout_ms` is cut to that, not
refused, and the descriptions tell the model to call again to keep waiting. An
MCP client aborts a call that sends neither an answer nor progress (Claude Code
did after about 1950 s: `sent no response or progress for 1956s; aborting`), so
while any call is pending, `rc mcp-orchestrator` sends
`notifications/progress` `{ progressToken, progress, message }` every 30 s when
the `tools/call` carried `params._meta.progressToken` (`progress` rises with
each one; nothing is sent for a call answered sooner, and none after its
result). The server also bounds the wait itself: if the app has not answered
`timeout_ms` + 5 s after a `wait_session` began (a slow or suspended app, a
machine that slept; the check also reads the wall clock, which the runtime's
timers do not follow during sleep), it answers `{ status: "timeout", links: [],
note }` on its own and drops the forwarded call, which ends the wait in the
app. `merge_when_green` gets `{ state: "pending", merged: false, detail }` at
`timeout_ms` + 3 min, the engine's own deadline for it.

A dropped `merge_when_green` never merges afterwards. The client tracks it by
`callId`: a drop while the approval card is up takes that card away (a late
click changes nothing), and a drop while the engine waits for checks sends
`_rustcode/pulls/merge/cancel` `{ mergeId }` (the merge request carries the same
id as `mergeId`), which ends the loop with a `cancelled` error before
`gh pr merge` starts. The deadline check reads `CLOCK_MONOTONIC` on macOS and
`CLOCK_BOOTTIME` on Linux, which keep counting through sleep, and a reading that
went backwards counts as the deadline passed. The client bounds
an answer: `wait_session` at 8 KiB (with `answer_truncated`), `read_session`
at a 16 KiB page (with `next_offset`).

The version 2 prompt hint replaces the M1 one (about 110 tokens, tested), and
it says what the tools make a thread: one started with `start_session` or
`fan_out` is a delegate of the caller, shown nested under it, so it gets a
whole task, while a quick read-only lookup belongs to the harness's own
subagents.

Delegates inherit neither the caller's conversation nor its local
instructions. Repeat the repository rules that apply, the acceptance criteria
and any file:line pointers in the prompt, and tell the delegate to read
`AGENTS.md`. Never rebase a delegated branch: merge `origin/main` with
`--no-edit`, and pass `-m` to commits rather than expecting an editor. A
delegated shell has no TTY and no default timeout, so a command that waits for
input, or a one-off script whose timers keep it alive, holds the turn until
someone interrupts it: make scripts exit and bound anything that can block with
`timeout`, using a longer explicit limit for a known long check. A command that
timed out leaves the worktree mid-state, so inspect it before rerunning.

Rules (enforced by the client, as M1): same project unless `project` is given
and the user approves it, or `all_projects` reads it (see the v3 note below);
at most 8 delegates working for one thread at once by default, set to 2 to 32
in Settings › Delegation, and at most 16 delegates running at once across this app
instance, set to 2 to 64 (a `busy` refusal names the limit it hit and the
current count, says `links_left` and that `wait_session` on one comes first).
The CLI and TUI start no delegates, so the total is one app's own. A message
to a thread it already works with is a follow-up: it queues on that thread and
takes no slot, though its link is still created and waitable. Delegation
goes two levels deep — a top-level thread may start children, and they may
start grandchildren, while a thread at that depth is refused with the limit in
the reason (`MAX_DEPTH` in `state/orchestration.ts`); both limits count live
delegates at every depth and free a slot as soon as one finishes; a message
that would close a loop — to a thread that already works for the caller,
directly or further up — is refused; the user can stop any link;
Full access covers starts and account use. Below Full access, starts need approval (*Allow for This Thread* / *Allow
Once* / *Don't Allow*). A delegated thread's login is never chosen silently when
the agent named one: an `account` that harness does not list is refused with
the ids it does list, and an ambiguous one is refused with the ids it matches
instead of picking one. The approval card names the login's display name and
id. `fan_out` refuses two entries that resolve to the same harness, model,
effort and login, however they were spelled. `account` and the answers'
`account` are version 5 only: an older client is not shown the field, and the
engine refuses one it sends rather than letting that app ignore it (see
[Orchestration tools v5](tools-versions.md#orchestration-tools-v5)).

### Retrying a call

An agent's `start_session`, `message_session` or `fan_out` can time out at the
MCP layer after the app already started the thread or delivered the message,
and a blind retry starts or delivers a second time. Those three tools take an
optional `client_request_id`: a key the caller picks, which makes the call safe
to repeat.

- Same key, same tool, same arguments: the call is not made again. The app
  answers with the result it recorded the first time, plus `replayed: true`, so
  the retry gets the same `session_id` and `link_id` as the original.
- Same key, another tool or other arguments: refused with
  `client_request_id reused with different arguments`. Nothing is started or
  sent; the model should use a new key for a different call.
- No key: exactly the behaviour above, unchanged.
- A second copy of the same call while the first is still running (the user
  has not answered the card yet) waits for the first and answers with its
  result, marked `replayed`, instead of asking the user twice.
- Only a call that succeeded is recorded, so a refusal or a failure leaves
  nothing behind and a corrected call under the same key runs.

The check happens in the app **before** it acts and the receipt is written
**right after** the call succeeds, before the answer goes back — which is what
makes it work when the answer is what got lost. Receipts live in the engine's
data store (`command_receipts` in `docs/data-store.md`), so they survive an app
restart: a key is usable for 7 days and the store keeps the newest 10,000. The
engine forwards `clientRequestId` and an `argsHash` (sha256 of the tool and the
call's arguments, keys sorted, so a reordered retry matches) with the request;
the app asks `_rustcode/data/receipts/get`
(`rustcode/engine/src/acp/data.rs`) and writes `_rustcode/data/receipts/put`.
Nothing about the prompt or message is stored: only the tool, the hash and the
answer. Keys are scoped to the calling thread, so two threads may use the same
one.

The field is additive and needs no new orchestration version: an app that does
not know receipts ignores it, and such a retry behaves as it did before. The
dropped-call errors the engine returns say whether the call carried a key.

### A delegated thread's access

A thread started by a Full-access agent on the same machine runs at Full. Any
other runs at `effectiveMode(parentAccess, defaultAccess)` (`delegateMode` in
`state/permissions.ts`): the lower of the access of the thread that started it
and Settings › Permissions › Default access (or the project's own default), which is what a new thread would get
anyway. So a thread at Ask or Auto-edit never hands out Full access, whatever
the default is, and the cap holds at every depth — a grandchild is capped by its
own parent, which is already capped by the thread above it. The app sets it
before the child's first turn (`newThread` in `state/host.ts`), and it is stored
for that thread like the composer's own choice, so changing the default later
does not move it.

- The approval card says the access the new thread will run at, and
  `start_session` / `fan_out` answer with `access`, so an agent is not misled
  about what it started. `configure_session` reports it and never changes it.
- A person can still raise a child above its parent in that child's own
  composer (the shield under its message box): that is the user's explicit
  choice, not an agent asking for more. Lowering a parent later leaves the
  children it already started as they were — the grant was made when they
  started, as with every other grant in the link book.

### Delegate presets

A preset is a named set of `start_session` / `fan_out` arguments the user keeps
in Settings › Delegation › Delegate presets (#3391), so an orchestrator does not
restate the harness, model, effort, account, access, worktree and the same
boilerplate instructions in every call. They are the `delegate-presets` server
setting (`acp/settings.rs`), a list of
`{ name, harness?, model?, effort?, account?, access?, worktree?, default?, instructions? }`,
empty by default, edited per machine or on all of them like any other server
setting (`ui/DelegatePresets.tsx`, `state/delegatePresets.ts`).

- `start_session` takes `preset`; each `fan_out` entry takes `preset` for its
  harness, model, effort and account, and a top-level `fan_out` `preset` gives
  the shared prompt's instructions and the access (every `fan_out` thread has
  its own worktree anyway).
- The engine expands the name before the call is forwarded to the app or
  answered with no app attached (`orchestration/presets.rs`, called from
  `orchestration::execute` and the hub), so every client version sees ordinary
  arguments, and checks the result like any other call.
- An argument the call passes itself (non-empty) wins over the preset's. The
  preset's `instructions` go before the prompt, with a blank line between.
- An unknown name is an `InvalidArguments` error that lists the saved names;
  nothing is sent. Names match without regard to case.
- `access` (`ask`, `edits` or `full`, also a plain argument now) only lowers
  what the thread gets: the app takes the lower of it and the access above
  (`narrowed` in `state/host.ts`).
- An agent does not choose what a delegate runs on
  (`orchestration/model_choice.rs`). `start_session` and `fan_out` go through
  when the user named the harness or model (`chosen_by_user: true`, which the
  engine takes out before forwarding) or a preset alone decides. A
  `start_session` that names nothing gets the preset marked `default`
  (Settings › Delegation › Delegate presets › Make default). Anything else is
  refused, telling the agent to ask the user. Standalone threads, workflow
  workers and agents outside RustCode are not checked.
- `list_harnesses` ends with the saved presets, by name and what each sets, so
  an agent learns what it can pass.

### Switching a delegate at a limit

By default a delegate that stops on a subscription limit waits for the reset
and carries on (Settings › General › Continue threads on their own,
`state/limitResume.ts`). With the opt-in `limit-fallback` server setting
(Settings › Delegation › Switch a delegate at a limit, #3392) it instead goes on
at once on the other provider, at the same tier, from a table the user keeps.

- The table is the `limit-fallback-map` server setting, a list of
  `{ from: { harness, model? }, to: { harness, model?, effort?, account? } }`,
  empty by default. A row's `from.model` matches part of the thread's model id or
  name, without regard to case, and beats a row for the harness alone; the
  harnesses of a row must differ (moving between the user's own accounts of one
  harness stays manual). The reading and checking live in
  `state/limitFallback.ts`.
- Only a plan limit, not an overload or a network stop, and only a delegate
  (a thread another one drives, that the user has not written in) on this
  computer. The thread must have a row for what it ran on, and the target must
  be an installed harness; otherwise it waits for the reset as before.
- The app does it as `transfer_session` does, with `_rustcode/session/harness`
  and the mapped model, effort and account (the target harness's usual account
  when the row names none), then sends the thread the turn's continuation. The
  links the stop settled are reopened and answered by that turn, exactly as
  after a reset (`switchOnLimit` in `state/store.ts`). A thread never goes back
  to a harness it already left on a limit, so two providers at their limits do
  not trade it; the one it ends on waits for its reset.
- The thread shows the harness divider the engine writes and a notice, “Moved to
  Codex · gpt-5.5 because Claude Code hit its usage limit.”, and the engine
  records a `thread.limit_switch` event (`from_harness`, `from_model`,
  `to_harness`, `to_model`, `reason`) that `read_activity` returns
  (`docs/data-store.md`). `_rustcode/session/harness` takes the optional
  `reason: "limit"` for it.

### Forks and side chats

The parent record carries a `relationship`: `delegate` (an agent started the
thread), `fork` (the user copied the conversation) or `side_chat` (a question
asked beside the parent). A record from before the field has none and is a
delegate. `session/new` takes it in `_meta.rustcode.relationship` beside
`.parent` (a delegate when absent or unknown), `/fork` records `fork` itself,
and `session/list` returns it in `_meta.rustcode.parent.relationship`. Only a
delegate belongs to orchestration: the reach rules (`startedBy`), the
auto-compaction guard and the Statistics roll-up (`threads.parent_id`) ignore
forks and side chats, which are the user's own threads with their own cost.

The app nests both under the parent like a delegate, with a fork or
message glyph, and lists them as indented rows under it. Writing in a fork
makes it a row of its own, as for a delegate; a side chat stays under its
parent. The parent's transcript draws `Forked to ‹title›` and `Side chat
‹title›` lines and the fork's header says `Forked from ‹title›`, all read from
the recorded parents (`state/branches.ts`), so they survive a reload and the
parent's history stores nothing. "Ask in a side chat" on a reply opens the
new thread in the right panel's Thread tab (`openSideChat` in
`state/store.ts`): same harness, model, effort and folder, no worktree, the
reply quoted in a field of its own. Closing the panel keeps the thread.

### A delegated thread's place in the sidebar

A thread an agent started is never a stray top-level row. The parent is kept in
the child's own `metadata.json` (`parent` in `rustcode-session`, written at
`session/new` from `_meta.rustcode.parent`), so pruning the link book's oldest
finished links (`prune` in `state/orchestration.ts`) cannot forget it.
`topLevel` (`apps/desktop/src/state/topLevel.ts`) picks one of two places:
*nested* under a parent that exists, with no row of its own (the parent's row
shows the ones still working or waiting on you as a stack of marks,
`ui/AgentStack.tsx`); or *shown* where it would be anyway, which is what a
child whose parent is gone from the app entirely gets — with no parent row to
sit under anywhere, hiding it would take it out of the app. Nesting is resolved
against every session, not the filtered list: a project filter or a search
changes what is drawn, never who a thread belongs to, so neither can turn a
delegate into a top-level row. While the user has a delegated thread open it is
drawn as an indented row, with a subtle tree line, directly under its parent's
row (and the threads between it and its nearest row of its own); navigating away
folds that row out again and leaves the child in the parent's stack of marks.
If the parent sits in the Settled shelf, the shelf opens and its slice grows far
enough to show the row the child hangs under. A search still lists every match,
including delegates, and each such row says `in <parent title>` instead of
un-nesting the tree. The same
record is on the row `session/new` adds to the list, so a thread being spawned
is nested from its first frame instead of showing as a row of its own until the
engine lists it. The user's own actions win: a
pinned child stays in Pinned, and one the user sent a message to is a row of its
own — a message a person typed, not a wake, a restart resume, a link or the turn
that continues after a usage limit (`userTypedPrompt`).
Threads started before the record existed are classified once, before
the first session list, from the first message's `From thread “…” (agent):`
heading, with a surviving `thread_links` row for the parent's id when there is
one (`rustcode/engine/src/threads/parent.rs`).

### Who sent a message

A message another thread delivers and the wake a parent gets are `user`
messages in the receiving thread's transcript, told apart by their text alone:
`delivered` starts one with `From thread “<title>” (agent):`, `wakeMessage`
ends one with `<!-- rustcode:wake -->`, and the continue prompt after a
compaction ends with `<!-- rustcode:continued -->`. The text is what every
harness keeps, so it is the record. The engine reads it back in one place
(`rustcode/engine/src/message_origin.rs`) for clients that did not write it:

- The remote protocol sends `origin` on each `user` message of a snapshot or a
  history page and on `turn_started` (`docs/remote-protocol/README.md` › "Who
  sent a message"), so the phone draws a delegate's report as a notice.
- ACP carries the same in `_meta.rustcode.origin` on a `user_message_chunk`
  the engine builds from a whole message: the built-in harness's history
  replay, the prompt a client that loads mid-turn is sent, and the echo of one
  client's prompt to the session's other clients.
  `{"kind": "delegate", "threads": [{"sessionId": "…", "title": "…", "status": "done", "linkId": "…"}]}`,
  with `kind` one of `user`, `agent`, `delegate` or `system`. A chunk an
  external harness replays itself has no `_meta`, and the app reads the text
  there, as it does today (`isWakeMessage` in `state/thread.ts`).

The wake's lines are the contract the engine parses: one
`- link_id <id> · <state> · “<title>” · … · session <thread id>` per delegate
(`linkLine` in `state/orchestrationWake.ts` and `delegates_text` in
`orchestration/local_wake.rs`), with a delegate's answer indented
under it. Change them together with `message_origin.rs` and its tests.

### A link's events

Each link keeps a short list of what happened to it (`LinkEvent` in
`apps/desktop/src/state/orchestration.ts`): the thread started on a harness and
model, the message sent, the turn it began, the question it asked the user, the
answer with the time it worked, the failure, a stop or a restart's interruption,
and a merge or a cleanup of its branch. The list is written where the link's
state changes — `addLink`, `updateLink`, `waitStarted` / `waitEnded`,
`linksFinished`, `interruptActive`, `failQueuedLinks`, and `noteLinkEvent` after
`merge_when_green` / `cleanup_worktree` — so a link settled by one path reads
the same as one settled by another. It is saved with the book (the data store
and the local copy), merged between two windows by `kind@at`, and bounded to
the last 12 (`MAX_LINK_EVENTS`), so a long-lived link does not grow its saved
row.

The strip above the composer — and the same row in the details tree and the
Agents panel — shows the last event as its status word instead of the state's
(`linkStatusText`): `Started`, `Message sent`, `Asked you`, `Answered`,
`Failed`, `Stopped`, `Merged`. Its hover tip lists the events oldest first,
each with how long ago it happened (`relativeAge`); a link saved before the
list existed keeps its state word. A wait reads `Asked you` while its child
waits on the user, whatever the link's own state says. Clicking the row still
opens the child.

A delegation that starts or answers is also a row in the parent's transcript,
not only a chip: the threads a turn started read as one row (or a group card)
once they settle (`StartedThreadsRow`), and a finish or a question the app woke
the parent for is a divider row (`WakeRow`), both derived from the history, so
they survive a reload. The strip is the live place until then and does not draw
the same thread twice.

## Waking a parent thread

Built in the app (`apps/desktop/src/state/host.ts`, rules in
`state/orchestration.ts`). With no app that hosts orchestration connected to
the engine, the engine wakes a parent for the links it ran itself
(`engine: true`) and the workflow runs it drove
(`orchestration/local_wake.rs`, #4382): finished and failed links are
gathered per parent for `wake-batch-seconds` from the first, claimed with
`notifiedAt` so an app that attaches later does not repeat them, and told in
one turn shaped like the app's (*Delegate finished: …*), after the parent's
current turn. A parent at Ask access is not woken that way. Stall notices
and questions stay the app's. A thread that starts or messages others is told when
they finish or ask, instead of having to poll with sleeps.

- **Batched (issue 3649).** Every wake is a model turn that resends the
  parent's whole context, and one wake per finished delegate was about a fifth
  of all reported spend. So wakes are merged: the parent hears nothing until the
  *oldest* unreported finish or stall of its delegates is `wake-batch-seconds`
  old (default **60**, Settings › Harnesses › Delegation › *Merge delegate wakes
  within*, 0 to 600; 0 is off), and then one turn lists every delegate that
  finished, failed or stalled in that window, each with its answer summary. The
  window runs from the first event, not from the last, so a steady trickle
  cannot hold a wake back forever, and an event after the flush starts the next
  window. A delegate that **asks the user a question** is never held: it goes at once and
  takes whatever else is waiting along. A busy parent still gets one queued row
  that later wakes fold into (`queueWake`). A stall is announced once per
  silence: the mark is the activity timestamp it covered (`stallNotifiedFor`),
  so it repeats only after the delegate showed new activity and went quiet
  again, and a delegate that finished inside the window is reported as
  finished, not as stalled. The silence that counts is still
  `STALL_NOTICE_MS` (10 minutes). The app cannot tell a stalled turn from a
  child process that is still running a long command, so no stall is withheld on
  that ground; that signal belongs to issue 3650. Each wake the engine sees is
  recorded as a `thread.wake` event with the delegate counts
  (`docs/data-store.md`), and its tokens and cost are on that turn's `turns`
  row. The rules are pure (`wakesDue`, `nextWakeAt` in `state/orchestration.ts`,
  `batchMs` on `WakeContext`) and tested there.
- **Done or failed.** When every link under a parent has settled, the parent
  gets one message in a turn of its own (with the window off). While any of its
  links is still running, a settled child waits in a coalescing window of 3 s
  (`WAKE_COALESCE_MS`) for its siblings, so a fan-out that finishes together is
  one message. A settled child is reported only when its own subtree is quiet:
  no link of its is active, none of its own children waits to be reported to
  it, and no turn of it runs (`quietTree` in `state/orchestration.ts`). A
  middle thread that ended its turn after starting a leaf has *not* finished
  for its parent then — its answer was "I started it" — so the parent waits
  through the leaf's result and the wake turn that follows, and is told the
  middle's **latest** answer: a settled, not-yet-reported link takes the answer
  and `settledAt` of each later turn of its target (`restateLinks`). The message
  names each delegate: `link_id`, status, title, harness, how long it worked,
  its `session`, files changed, how long ago, and its answer cut to 1 KiB each
  (`WAKE_ANSWER_CHARS`); a link that settled without one (its reply's rows
  reached the app a moment later) is completed from the child's last reply
  before anyone reads it, and a later turn
  that answers nothing never erases an answer; it says
  the rest is in `read_session` on the child's session or `wait_session` on a
  `link_id`, and that the message is the notification. A child that was
  stopped, or interrupted and left interrupted, is no result to wait for:
  nothing ever reports it, so it does not hold its parent back.
- **No progress.** A child whose turn runs but that has shown nothing for 10
  min (`STALL_NOTICE_MS`) wakes its parent once per silence. The processes the
  child's harness started count as progress: while the turn runs, the engine
  samples its process tree every 30 s (`harness/child_activity.rs`) and sends
  `_rustcode/session/childActivity` `{ sessionId, processes, cpuMs, busiest?,
  activeAgoMs? }` (capability `childActivity`). A tree that added at least
  500 ms of CPU between two samples is active, and its time resets the stall
  timer like a line of output, so a `cargo test` that compiles for half an hour
  is no stall. The notice names the last tool and its command, and when child
  processes exist, how many, the busiest, and the CPU they used in all. `wait_session`'s
  `idle_ms` and `stalled` read the same activity. The built-in harness runs its
  commands in-process and sends no sample.
- **A delegate on another machine whose channel goes.** The prompt request that
  ran a remote turn dies with its machine's connection; the turn there does
  not. Nothing is settled from the rows that had arrived — a half-written
  answer is not an answer — so the links keep working and the machine is asked
  how the thread ended once its channel is back (`state/store.ts`
  `lostTurn`): a turn still running there is followed, and its rows and answer
  are read through a reload of the thread (`openThread`'s replay) when the
  machine reports it stopped; a thread that is idle settles `done` with its
  last turn's answer, or `failed` with the error it ended in. A machine that
  stays unreachable for two minutes (`LOST_MACHINE_MS`) fails the links with
  `MACHINE_LOST_TURN`, the sentence the thread's own row carries. A `Failed`
  row is the turn's own failure, never a channel that blinked.
- **A thread a machine has not listed yet.** `session/new` answers at once,
  while that machine's own `session/list` lists the thread only from its next
  read. A list read from before it is not news that it is gone: a thread this
  window made is kept listed until its machine lists it (`state/store.ts`
  `justMade`, `mergeMachineLists`), and `wait_session` fails a working link as
  `That thread is gone.` only when no project lists it **and** the app holds no
  copy of the thread. A wrong `Failed` here carried the answer as its preview
  and no reason anywhere (issue 3523). A failure says why wherever it is read:
  `link.error` is in `wait_session`'s answer, in the chip's line under its
  state, and in the `Failed` event the hover card lists.
- **After a restart.** A restart resumes the threads it cut off
  (`state/store.ts` `resumeInterrupted`), and the resume is what answers the
  links the quit severed: it is tied to that one turn, never to a turn that
  merely happens later. As the resume turn starts, each interrupted link to
  that thread goes back to `working` with its clock, its wait and a `resumedAt`
  mark reset from the resume (`host.ts` `linksResumed`), and the turn carries
  the links, so the ordinary link path settles them when it ends
  (`linksFinished`) — the parent that was waiting reads the answer in a wake,
  and the time it says the branch worked is the time after the restart, not
  the time before the quit. Several links one resume turn answers settle in one
  write to the book and one wake tick, so a parent hears about them in one
  message that says each was *resumed after a restart* (`orchestration.ts`
  `linkLine`). A user's own turn in the child never settles an interrupted
  link; one whose message the quit caught still queued is no resume's (its row
  is read back and run on its own, see *Across a restart*). A thread whose own
  turn outlived the window takes the resume behind it as a queued row, which
  starts a turn that does carry the links, and at most 8 resumes are started.
  A resumed turn the user stops is a stopped link, and reports nothing.
- **Waiting on the user.** A child's *question* wakes its parent once per
  request (its rpc id): the parent is told to use `list_pending_requests`, and
  to answer with v10's `answer_request` (below) only when the user already told
  it what they want. A child's *approval* wakes nobody: each was a whole parent
  turn that could only say "please approve this". The user sees either card in
  the child's chat and at the foot of the parent's transcript, and answers it
  in either place. A queued wake that named a question is rebuilt as its turn
  starts (`currentWake`): an answered question is dropped from it, a child that
  finished meanwhile is reported as finished, and a row with nothing left to
  say starts no turn.
- **Not twice.** Each link is marked in the link book (`notifiedAt`,
  `askedRequest`), which now lives in the data store (`docs/data-store.md`),
  so a restart does not deliver it again. A queued row is guarded the same
  way on its own: the id of a row that left a loaded thread's queue is kept as
  spent in app storage, so a queue read back after a restart holds nothing that
  was already sent (see *Across a restart* below). A parent blocked in `wait_session`
  on that link already has the answer — the wait marks it heard — and is not
  sent a second copy. That hold lasts only while the turn that asked runs: a
  wait whose turn ended (the user stopped it, or the harness dropped the call)
  stops at its next poll and marks nothing, so the result still comes as a wake
  instead of being answered into a turn nobody reads. A thread that is itself a child is woken the same way a
  top-level parent is: its children's results are its to read, and its own
  parent hears about it when its own subtree is quiet, not before. A wake turn
  carries no link, so being woken never settles the woken thread in its
  parent's book while that turn runs. A link that was already reported and whose
  target then answers again is reported a second time only when that turn was
  started by the wake from the target's own child — once, marked by
  `answerChangedAt`, so nothing loops and a user's own turn in the child does
  not wake the parent again. A parent whose thread is gone is dropped, and the
  link is marked so a thread reopened under the same id cannot be woken for old
  work.
- **Stopping takes the tree.** Stopping a thread — `interrupt_session`, or the
  user's own stop — also stops the links it is working through, and theirs, once
  each; the tool's answer says how many (`stopped`). A normal finish does not
  cascade: the children keep running and are woken into the thread that started
  them.
- **No loops.** A wake is a message from the app, not a delegation: it creates
  no link and grants nothing, and waking a parent does not in turn wake anyone.
  A wake turn that starts new children is ordinary work and its own completion
  is reported when it settles.
- **Delivery.** If the parent is idle the wake starts a turn at once. While it
  is running, a child that **needs the user** (an approval or a question) is
  steered into that running turn when its harness takes a live steer that leaves
  its tools running — Codex, and an ACP agent that advertised
  `_session/steering` — by the same rule a typed ⌘⏎ message follows
  (`sendDecision` / `wakeDelivery` in `apps/desktop/src/state/queue.ts`, read in
  `state/host.ts` `sendWake`): the parent sees the request now, no tool call is
  interrupted and no turn is stopped. Its links are marked heard once the engine
  takes the steer, exactly as a queued row's marks are written when its turn
  starts. Where the harness takes no live steer, a steer would have to stop the
  turn (`interrupt_restart`) or there is none (`queue`), the wake is **queued**
  behind the turn as a typed message is — a child's notice never takes a
  parent's tool calls down. A turn that waits on the user reads no steer on the
  built-in harness (`while_awaiting_user`), and it stays queued there too. A
  **completion** still waits for the next turn, so a busy parent is not steered
  by every finished grandchild.
- **Across a restart.** A queue is the app's memory, so what waits in one is
  kept in app storage per thread id (`state/queues.ts`, `state/host.ts`): the
  id, text, attachments, kind (`user` or `wake`), order and `created_at` of
  every row, written as the queue changes and read back when a thread is opened
  again. A thread that kept a queue is opened at start-up and, once idle, its
  head starts a turn (`resumeQueue`), so a message or a child's result queued
  before a quit, a crash or an update is not left sitting in storage. An id that
  left a loaded thread's queue was sent or dropped, and is recorded as spent: a
  restart never delivers it twice. A wake row whose links the parent already
  heard — the marks were written and the queue was not — is dropped when the
  queue is read back (`wakeStillOwed`), and one whose links another waiting row
  already reports is not added beside it. Edit, remove and send now work on a
  restored row as on any other. Settings' *Threads can start and message other
  threads* turns the waking half off with the rest of orchestration; the queue
  itself is kept either way.
- **In the transcript** a wake turn is a quiet divider row built from the
  message, not a message that reads as the user's own. Its first line names the
  delegate ("Delegate finished: Fix composer focus") and its detail lines add
  the harness and how long it worked; the row shows all of it. Several
  delegates show up to three harness marks, their titles and the longest worked
  time. A wake steered into a running turn is a steer row there, which says the
  turn reads it after its current step.

## Live delegate status and `status` (issue 3651)

An orchestrator thread (one with delegates) shows where they stand without a
model turn:

- **The panel.** While any delegate works or waits on the user, a panel is
  pinned above the composer (`ui/DelegateStatus.tsx`, mounted in `ChatView`),
  with a header line (`Status · 2 working · 1 needs you`) that folds it. Each
  delegate is a row: its state and, while it works, how long it has shown
  nothing (`active`, `idle 2m 5s`), then its last tool, model and account,
  branch, and pull request number with its checks (`#3649 · checks passing`,
  `· 2 failing`, `· 3 pending`, `· merged`). Clicking a row opens that thread.
  Everything but the pull request is read from the app's own state every two
  seconds; the pull request is the same read `thread_status` makes
  (`readDelegatePull` in `state/host.ts`, `_rustcode/pulls/state`), shared and
  kept for 30 s, repeated every 25 s while the panel is open and the window is
  visible, and skipped for a delegate outside a worktree.
- **`/status`.** Typing `/status` alone in a thread with delegates adds a
  *Status* card to the transcript, marked **Local reply · no model turn**. When
  the harness answers `/status` as a report, that report still opens in its
  panel above the composer; otherwise the message goes into the transcript
  with the card and nothing is sent to the harness. The card carries the same
  rows as the panel and fills in the pull requests as they arrive. A plain
  `status` is a message for the model, and `/status` in a thread with no
  delegates goes to the harness as before. The card is the app's, not the
  thread's: it is not stored by the engine, so a reload drops it. The matcher
  and the rows are pure (`state/delegateStatus.ts`).
