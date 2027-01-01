# Desktop app (Tauri)

`apps/desktop` is the RustCode app, the orchestrator: Tauri 2 with a React,
TypeScript and Tailwind UI. It replaced the SwiftUI app (removed from the
tree; it lives on in git history). It runs the engine as `rc --acp`
and talks ACP to it, so every harness
(the built-in one, Codex, Claude Code, Gemini CLI, OpenCode, Pi, any ACP agent;
see [harnesses.md](harnesses.md)) runs a thread through the same UI.

Status: usable day to day. A chat for a thread on any harness with
approvals, attachments, link chips, Smart UI views, thread actions, find,
rewind, subagents, pull requests and plan usage. A few things
the SwiftUI app had are not ported yet; see [Not yet ported](desktop/release.md#not-yet-ported).

## Contents

- [Status and roadmap](#status-and-roadmap) — shipped milestones, multi-machine (*Several machines*), scoped settings (*Settings on one machine or all*, *Settings a project overrides*), and *Permissions*
- [Run it](#run-it) — dev server, mock mode, native app and bundle commands
- [Checks](#checks) — typecheck, Biome lint, unit tests, design lint and E2E
- [Architecture](desktop/architecture.md) — Tauri shell, ACP transport, state store and UI layers
- [Chat, composer, and threads](desktop/chat-and-threads.md) — composer, sending, approvals, tool calls, orchestration, checkpoints, [Smart UI](desktop/chat-and-threads.md#smart-ui) and [Native text fields](desktop/chat-and-threads.md#native-text-fields)
- [Shell, panels, and settings](desktop/shell-and-settings.md) — dashboard, sidebar, title bar, command palette, Autopilots, pull requests, Settings pages, toasts and notifications
- [Performance](desktop/performance.md) — browser/native frame-rate harnesses, budgets and [Native frame rate](desktop/performance.md#native-frame-rate)
- [Release and remaining ports](desktop/release.md) — sidecar bundling, signing, notarization, [Updater](desktop/release.md#updater) and [Not yet ported](desktop/release.md#not-yet-ported)

## Project icons

Right-click a thread, the project in its header or a project in the
picker and choose **Set project icon…**. Upload or
drop a PNG, SVG, WebP, JPEG or ICO image, or pick a built-in icon and color.
**Save** applies the preview to the project’s threads and worktrees. **Cancel**
discards the preview. **Reset to initials** restores the original marks.

This desktop keeps a small copy for each project path and machine. Each
thread shows its own project icon. Folder headings always show a folder,
even when all the threads belong to one project. The desktop sends saved
icons and resets to the project’s machine for its paired phones. Reopen
Threads on the phone to refresh. This requires an updated desktop and gateway.

## Thread groups

New threads start outside groups. Right-click a thread or a selection and
choose **Add to group → New group…**. Give the group a name, icon and
color. You can also drag a loose thread onto the middle of another loose
thread in the same section. Edit the suggested name or press Escape to
cancel. Drop near the edges to reorder. Drag threads under an existing
heading to add them or use **Remove from
group** to take them out. Grouping leaves projects, worktrees and files
where they are. **Ungroup threads** removes the heading on paired desktops
and keeps the conversations.

Groups appear above loose threads under **Threads**. Click a heading to
fold it. Right-click a member and choose **Set as main thread** to keep
it first with a star. **Clear main thread** restores the usual order.
The main and open threads stay visible when folded. Counts show hidden
threads that need you, are working or have finished. Click the request
count to open the first hidden thread that needs you. Opening another
thread leaves the groups as you arranged them. Running members stay in
their group even with a separate Working section. Pinning one brings
the active group into Pinned. Settled and snoozed members appear under
their own collapsed copy of the heading in the corresponding section.

Use the plus on a heading or **New thread in group** in its menu. Pick a
project if the group spans projects or machines. The draft joins on send.
You can also choose **Thread group** in the project picker. Forks and
standalone threads started from a top-level thread through this desktop
join its group or form one with it. An automatic group hides its heading
when only one active member remains. Reopening another member brings it
back with its previous fold state. Manually created groups keep their
headings. Delegates and side chats keep their
own nesting.

Choose **Thread options → Project folders** or search for **Sidebar:
Project folders** in the command palette to switch to automatic filing.
Turn it off to go back to groups. Groups start empty. Existing memberships and order stay in Project folders.
Changing one layout leaves the other intact. Project and title matching only run in the folder view.
Icons, colors, main thread choices, view and folds stay on this desktop.
Paired devices and the existing folder actions use the shared folder names
and membership described below.

## Thread folders

In the **Project folders** view, the sidebar has separate **Folders** and
**Threads** headings.

Choose **New folder** beside **Folders** or right-click threads and choose **Add to folder**.
Empty folders stay hidden in the active list until you drag a thread or choose
**Show empty folders** beside **Folders**. Choose **Hide empty folders** to tuck
them away again. Creating a folder shows it so you can use its plus right away.
The new-thread picker and **Add to folder** always include empty folders.
Open **Thread options** (…) beside **Threads** to create a group, show empty groups, sort or filter.
Folders can include threads from different machines. Paired desktops with
Full access share folder names, membership, manual order and removals from
folders automatically. A desktop exchanges the layout with its engine and
connected peers on edits, connection, focus and every 15 seconds. Edits made
offline travel on reconnect. A computer can pass the layout on to another
paired computer, including folder names and machine-qualified thread IDs.
Each computer still needs its own access to see the threads.

Existing folders are imported on first sync. Independently created folders
with the same name stay separate and receive numbered labels on desktop.
The newest edit to a folder or a thread's placement wins. Deleting a folder
removes it across the paired desktops and keeps the threads. Default
directories, filters, folds, sort mode, selection and the folder’s own
Settled or Snoozed placement stay local. Changes to individual thread
status, pins and snooze times go to each thread’s host. Older
engines keep their local behavior. The iPhone defaults to Groups. Choose Project folders to see the saved folders of
saved threads on its connected host. Edit folders from desktop.

Set a default project when creating a folder or use its three-dot menu later.
The plus on a folder starts a thread in its default directory, otherwise in its
newest member’s project. An empty folder without a default starts at Home.
In the new thread’s project picker, choose **No project** to use the current
machine’s home directory. **Sidebar folder** lets you choose **Automatic**,
**Keep loose** or a specific folder. Automatic previews the matching folder
as you change projects. A unique default directory takes priority over a
repository or folder name. If no match exists, a draft started from a filed
thread can use its folder while the project and computer stay the same.
A specific folder or **Keep loose** overrides automatic placement.
Choosing a folder with a local default
also selects that project on this machine. You can change the project again
without changing where the thread appears.

Right-click a heading or open its three-dot menu to pin, rename or delete a
folder. **Settle folder** and **Snooze folder** move the folder and its listed
threads together, even when the folder is empty. Open **Settled** or **Snoozed**
and choose **Reopen folder** or **Wake folder** to bring them back. A new
active thread filed by you, automatic matching or an agent brings the folder
back in its previous order. Older settled threads stay settled. Deleting a
folder leaves its threads and files intact.

**Thread options → Create folders from repositories** imports repository groups
as editable folders. The same action is in the command palette. If you previously
enabled grouping by project, the desktop imports your groups once. Repeating
the import keeps existing assignments and threads you explicitly left loose.

Unfiled threads follow a matching default directory or repository name.
Worktrees follow their main checkout. If there is no match, the first title
and opening message can place a new thread when exactly one folder name
matches as whole words. Other threads stay under **Threads**.

Choose **Select threads** on a folder, then Cmd-click (Ctrl-click on Windows
or Linux) to toggle individual rows. Drag a selected row to move the selection
into another folder or **Threads**. **Remove from folder**
keeps threads loose. A closed folder highlights its name and shows a compact preview near
the pointer. Open folders and **Threads** show a gap where the thread will land.
Inside a folder the gap lines up with its indented threads. Press Escape to cancel.
Folders stay above **Threads** in every sort order. Opening a loose
thread collapses the folders. Drag a folder by its heading to move it with its
visible threads. The other folders slide aside to show where it will land.

Drop a thread into Pinned, Threads or Settled to change its status. Dropping
a snoozed or settled thread into a folder also brings it back. Right-click a thread to snooze it
or choose **Add to folder → New folder…**.
For several threads, select them and right-click any selected row. Choose **Snooze**
to set one wake time or **Unsnooze** to wake the sleeping threads.
Dragging never changes the working directory.
Use **Move to project** to change it. Confirming a move away from a worktree
leaves files and local commits in the original worktree. On the phone web
layout, **Archive on this device** hides a thread locally. Choose **Undo**
or open **Archived** and choose **Restore thread** in its actions.
Confirm deleting a folder to release its threads
without deleting them. Pinning one member brings the folder's active threads
with it. Shift-click headings to keep several open.

The **+** on a folder starts a thread there. Choose **Set default directory…**
to use a local directory and its latest thread settings. Otherwise the folder
follows its newest thread, including machine, directory, harness and model
when available. An empty folder without a default starts at Home.

Agents connected to this desktop can use `organize_threads` with `folder_action` set to
`list`, `create`, `reorder`, `move` or `delete`. Give the `folder` name except for list,
`thread_ids` in order for move, and an optional one-based `position` (defaults to first).

## Status and roadmap

Press ⌘K and type a sidebar folder or local project name. Choose **New thread in …** to open a draft with the latest thread’s harness and model. Named folders keep the new thread in that folder. Use **Add project folder** to browse for another local folder. Thread results appear only when you type.

The active thread header shows the shortest current plan window, prioritizing an exhausted window. Hover for reset details or click to open Usage. Narrow panes drop the countdown first. Remote threads use only their own report.

Where the desktop work stands, so the next session (in any harness) can pick
it up. Direction: this app is the product; external coding agents
run threads as harnesses ([harnesses.md](harnesses.md)); agents can start
and message other threads ([orchestrator.md](orchestrator.md)). The design
rules are in [design.md](design.md), themes in [themes.md](themes.md), and
reply formatting in [output-style.md](output-style.md).

Shipped in **1.0.0** (2026-11-02, #2788 to #2837): the app on every harness,
orchestration, worktree threads, checkpoints and review; a compact
sidebar (live clock, Pin/Settle on hover, threads idle for three days settle,
Settled paged); harness settings with live model lists (Claude Code first,
RustCode as the local harness); approvals with Allow/Decline/More; tool-call
groups, a working line that says what the agent does, a context inspector
and plan usage card, report panels, copy everywhere, ⌘O/⌘⇧O folders;
compaction on any harness (`/compact`, Codex through `thread/compact/start`);
a SQLite thread index with full-text search (`index.sqlite`); background
update checks with an "Update to X" sidebar row and What's New; installers
for macOS, Windows and Linux (the Windows and Linux bundle jobs ran for the
first time in 1.0.0). The SwiftUI app was removed (tag `swiftui-app-final`).

Next, in rough order:

1. Signing and notarization once the Apple secrets exist (#2034).
2. #2799, cross-harness delegation: the live test plan with Claude Code
   and Codex parents, a harness/model discovery tool, one approval per
   delegation, waking a parent when its child ends.
3. Compaction follow-ups: the built-in harness's context bar marks its
   auto-compact point and the card compares the context before and after a
   compaction; a harness that reports no threshold keeps the total-only view.
   RustCode now also decides its own auto-compaction from the app: right after
   a turn ends above the size threshold, while the prompt cache is warm.
4. SQLite as the store, not only an index: pins and status first, then an
   event table with projections, the
   sidebar listed from the index, lazy transcript import.
5. The rest of [Not yet ported](desktop/release.md#not-yet-ported).

Several machines (#3202): **Machines** in the sidebar (a machine is a computer the app can run threads on; called Environments for a while) pairs the app with another
computer's RustCode server and keeps the connection, so one app reaches its
own threads here and other machines' threads there. The sidebar lists local and paired threads by default,
including threads started through connections such as ChatGPT. Uncheck a machine
under **Thread options → All threads from** to hide it here. Check it again to
restore it while keeping individually hidden threads and folders hidden.
**Show all projects** clears the current project filter. Across machines the
filter matches the checkout by path, Git remote or folder name, excluding
known conflicting remotes. Focusing **Search threads** refreshes connected
machines. The filter menu identifies machines whose live list is unavailable.

It is one flat
list: every thread sits in the same sections, in the order this
computer's own use, with no machine heading. Editable folders can group
threads across machines. A thread that runs on another machine carries that machine's
glyph (a laptop for macOS, a monitor for Windows, a terminal for Linux, a
question mark when it has not said) and its name in muted text on its row
(hover: `Runs on ‹name›`); a thread on this computer carries nothing. A delegate
stays under its parent whichever machine it runs on. When a machine is away, the normal lists show only threads with a conversation
in memory, in the quick cache or in the disk mirror. **Thread options → Show hidden
on this computer** also reveals title-only rows. Right-click a remote thread and
toggle **Show on → Show offline copies here** to hide or restore its offline row
on this computer. This leaves storage and access unchanged. A copy opens
read-only and its chat says
“‹Machine› is offline since HH:MM. This is the last copy this computer saw; it
updates when the machine is back.”; the Settings gear shows an amber dot while any paired
machine is not connected. To keep chatting while it is away, the notice's **Continue here**, its machine pill
(or the row's **Continue on Machine**) lists the connected machines: picking one
imports the conversation this computer kept as a new thread there, with a fresh
id, and the toast says “Continued on ‹machine› · ‹folder›. The original stays on
‹machine›.” The original is left alone, since it cannot be read or removed while
its machine is away and may have moved on there (`state/threadTakeover.ts`).
Which computer lists a thread is chosen per computer
(`state/threadVisibility.ts`). A row's **Hide on This Computer** or **Show on This
Computer** changes it here, and **Show on** lists every paired computer, so a
thread can be put in another one's sidebar or taken out of it from here. The choice
is kept with the thread on the computer it runs on (`_rustcode/session/show`,
`docs/acp.md`); one made here while that computer is away, or runs a RustCode
without the method, works here at once and is sent when it can be. Another
machine's thread is also listed when you started or moved it from here, while it
is open, or when a listed thread started it as a delegate. The filter menu's **All
threads from** (and **Show its threads in the sidebar** on the machine's Settings
page) lists a whole machine, and **Show hidden on this computer** (also in ⌘K)
draws everything so you can pick. Hiding only leaves a thread out of the sidebar,
Board, Recent threads and the phone layout's All machines list: ⌘K and agents
still find it, and the Needs you inbox and Dock badge still count it. Use **Thread options → Repository visibility** to hide or restore a repository on this computer. Settling is the way to take a thread out of every list. A thread on a connected paired machine also has
**Delete on ‹machine›**, which removes it there for good after a confirmation. New thread and ⌘N reuse the current thread’s folder and machine, even while the first prompt is still starting. Press ⌘N or New thread again to return to automatic placement and use the default folder on this computer or home if unset. On a paired machine the second press uses its home folder. ⌘⇧N always starts here in the configured default folder. The draft's Run on selector picks another machine (each with its status and address, and *Add machine…* at the end), and Settings › Machines keeps the
pairing, Reconnect and each machine's own page. A machine that is away while
the app retries it on its own reads **Reconnecting…** rather than Offline (in
Machines and in the notice of its open thread), because it is coming
back without anyone pressing anything. Every client that lists threads
hears of one another makes there (`_rustcode/threads/created`), a just-made
thread stays listed until that machine's own list names it, and one trashed in
any app leaves the others' lists (`_rustcode/threads/deleted`).
The Needs you inbox counts
threads across every machine. A delegate that runs on another machine than its
parent is nested under the parent as usual and also keeps a row in its own
machine's list, saying `from <thread> on <machine>`; the hint opens the parent
(`crossMachineDelegates`, `src/state/sidebarGroups.ts`).
A thread key carries its machine (`local` keeps its bare id, another one reads
`‹host›/‹id›`, `src/state/threadKeys.ts`), and every operation on it goes over
that machine's own connection: `connectionFor` in `src/state/store.ts` returns
the local engine or the machine's `AcpConnection`, open the thread and its
permission answers travel there, and its `session/update` stream keeps it live.
Copies stay readable across app restarts. The app keeps what it last read from each machine in its own
storage (`state/machineCache.ts`: the 200 newest threads per machine, and the
transcript of each thread opened in the last 30 days, capped in size; never a
token), and a live read replaces it when the machine is back. The same reads also go to this
computer's disk, through its own engine (`state/machineMirror.ts`, `docs/data-store.md`
› Thread mirror): every thread a machine listed and the last transcript read
from each, filled in for every thread while the machine is connected, not only
the ones opened here (`state/mirrorBackfill.ts`), without the web view's caps, so a wiped web view, a reinstall or a
machine that is wiped or removed does not take its threads with it. If the app starts while a machine
is away, the mirror fills gaps beyond the 200 cached rows using the IDs and
settlement or review status from the last complete list. Older caches with
only IDs use the mirrored status. Caches without an index show just their
saved rows until reconnect. With no cache, the mirror provides recovery. Once that machine has
sent a complete list, disconnects use its latest list and the local transcript
index. Historical titles absent from that list stay out. **Continue on machine →
Continue here** can use a disk copy directly without opening the chat first.
It imports conversation text under a new ID, even if the owner reconnects while
the action is in progress. Files, attachments and running processes stay behind. A thread whose transcript the web view no longer
holds still opens from the mirror. It is read-only, never deleted
and never sent back; Settings › Machines › **Thread copies** switches it off
and lists projects to leave out. The chat says
"‹Machine› is offline since HH:MM. This is the last copy this computer saw; it
updates when the machine is back.", the composer is disabled, and the
header shows the machine glyph and name; the controls that read
this computer (working tree, pull requests, Finder, worktrees,
checkpoints and undo) stay disabled with "Runs on ‹machine›" where the action
would be. Settling a thread there (or Review, Unsettle, pin and unpin) still
works: the row changes at once, the toast says "Syncs when ‹machine› is back",
the row carries a cloud glyph, and the change waits in the app's storage
(`state/machineOutbox.ts`, one per thread and kind, so a settle undone before
then sends nothing). When the machine lists its threads again
(`machines.ts` `readThreads`) the changes go to it in order. A change the
machine already has is not sent again; one the machine overrode is dropped,
the newer one winning: the machine's when its thread was active there after
the change was made (its `updatedAt` is later), the user's otherwise. A change
the machine refuses (an older server) puts the row back and says so. The Rust
shell owns one connection supervisor per machine
(`src-tauri/src/machines.rs`, `rustcode/client`) and the webview gives each a
channel (`MachineTransport` in `src/acp/transport.ts`, `src/state/machines.ts`),
because a web view cannot dial a gateway and the pairing token belongs in the
credential store. `?machines=paired|connect|offline|revoked` in the mock walks
the page without a second computer; `paired` is a Mac, a Windows PC with
threads, and an offline Linux box, so the sidebar shows three headings, the
Linux box folded to a muted row.

A machine's name is shared across the fleet and its glyph is this app's own:
Machine settings (including this computer’s settings) gives each one a
**Rename** popover (name and icon). A rename is stamped with the time and spread
to the machine itself and to every other paired computer (`state/fleet.ts`,
[Machine names and the fleet](remote/machines.md#machine-names-and-the-fleet)),
where the newest rename wins; a computer that was offline shows it after its next
sync. The name is stored as `display_name` with `name_updated_at` in
`machines.json`; **Reset** (or a blank field) goes back to the name the machine
reports, which spreads the same way, and pairing the same machine again keeps the
name. The glyph is one of a small fixed set (laptop, desktop, Mac Studio/mini, server,
Windows tower, Linux, cloud, phone), defaulting to the platform's own, with an
optional tint from the chart palette. Everywhere a machine is named uses both:
a thread row's machine tag, a thread's `Runs on ‹name›` header, the composer's
**Run on** control and its menu, and `list_machines`, which keeps the reported
`name` and adds `display_name`, `icon` and `icon_tint`.

**Machines** starts in List. Choose **Grid** for cards or **View** to show
resource metrics. Click an online computer’s name for live stats. Choose
**Share this computer** to open Remote access, then **Pair phone** or
**Invite computer**. **Add machine** connects to another computer instead.
**Map & sync** opens Settings › Machines for the network map, sync, thread
copies and the optional hub. Select a map node for its controls. **Open
Machines** returns to the fleet.

A machine's own **Machine settings** page (`src/ui/MachineSettingsPage.tsx`) is
one screen per computer, reached from the settings button on a Machines row. Its header
says the local name and glyph, the platform, the RustCode version it runs (with
the skew warning), the state, the route and when it was last seen. The controls are Reconnect,
Disconnect (keeps the machine saved), Forget and **Pause new threads here**:
there is no main machine, every computer is a peer and **Run on** starts on this
one unless it names another. A paused machine keeps its
connection and its existing threads, and **Run on** refuses it until it is
resumed. Below them are its **Routes**: each saved address (the VPN route is
saved with its port like the others) with the last test of it, reachable,
refused, timed out or unreachable, with the latency, **In use** on the one
connected, a switch to turn each off and Remove, **Add route** (an SSH route or
an address, tested when added; [remote.md › SSH routes](remote/machines.md#ssh-routes)),
and a **Test routes** button that connects to every address now (a plain
connect with no sign-in; the shell's `machines_probe`). A LAN route on this
computer's own loopback is a port something else forwards and reads
**Forwarded port**. Then that machine's harnesses with their install and
sign-in state and one **Check** (re-detect there, read its snapshot again), and
**What syncs**: one row per Settings row, generated from the same registry the
scope pill reads, in three columns — Shared, This machine only, This
app only — with **Differs** where that machine's value differs from this Mac's.
Choosing a row opens its page with the scope pill set to the machine, and the
footer says a value set remotely takes effect there on its next launch. An
offline machine shows what was last read, read-only.

Agents across machines: the orchestration tools take a `machine` (v12), so a
thread here can list the paired computers (`list_machines`), start, message,
read, wait on and stop threads there, and be woken when a remote delegate
finishes — the delegate is nested under its caller and its stack mark names the
machine. The app executes those calls over the machine's own connection; see
`docs/orchestrator.md` › Delegation tools v12 for the tool set, the approval
card and what v1 leaves out (this app must be running, and a remote delegate
keeps the title its first message gives it there).

**Run on** is the new-thread composer's own choice of machine
(`src/ui/Composer.tsx`), in the strip beside the folder: this computer first,
then each paired machine with its connection state, and a machine that is away
disabled with "Offline". It is hidden until a second computer is paired. Moving
it reads that machine's `_rustcode/harnesses` — its harnesses, models, logins
and default — over the machine's own connection and keeps the answer per
machine (`remoteHarnesses` in `src/state/store.ts`), so the model picker, the
`@` agents and the harness defaults are the machine's; this computer's list is
untouched. That snapshot carries only the models a harness has learned there,
so a machine set up fresh lists none: the picker (and an agent's
`list_harnesses` or `start_session` on it) asks the machine's own
`_rustcode/harnesses/models`, which starts the harness briefly, and reads the
snapshot again. The composer's Run on pill starts a thread there
(`startNewThread(folder, host)`), and any other new thread starts here. A folder picked on this disk — "Choose Folder…", "New
Thread in Folder…", the palette's Add project folder — always starts here: a
path alone never names a machine, so two Macs that share a checkout path cannot
mistake each other; ⌘O with no thread open starts here in the folder it picks. "New Thread Here" in a thread's folder menu and `/new` in
its composer keep that thread's machine and folder.

**Settings on one machine or all.** Settings is not synced from a main machine
unless you ask for it (#3202): each paired machine's Settings page has **Use
<this computer>'s settings**, off by default (`src/state/settingsFollow.ts`),
and Settings › Machines › Sync & thread copies has **Use ‹this computer›’s settings on every machine**, one switch that turns
it on for every paired machine, including ones paired later.
Turned on, this computer's shared server settings are copied to that machine
at once, again each time its connection opens, and whenever they change here
(from the app, the CLI or an agent). A value changed on that machine itself is
put back on its next connection. The config directory's skills, themes and
prompt commands go with it, each under its own switch (on by default), whole
skill folders included (`src/state/configFilesFollow.ts`): copied when the
connection opens, when a setting changes, and within 30 seconds of an edit
here. A copy replaces the follower's entry of the same name; deleting one here
removes only the follower's copy of it, and the follower's own entries under
other names stay. **Fetch from ‹machine›** on the same page copies that
machine's skills, themes and commands here once without following, like
`rc config sync from <machine>` (docs/configuration.md). **Sync appearance** includes theme name and mode, text size, chat width,
sidebar density and the Working section when settings are shared. Pick one source
computer. Turn off **Sync appearance** on any desktop to keep those preferences
local. Turning it back on applies the last shared values it received. Older servers
without this setting still take the other shared rows. Credentials, accounts,
local paths, shortcuts, filters and window positions stay on each computer. A server-setting page — General's server rows,
Harnesses, MCP Servers and Skills — carries a scope pill beside its title
(`src/ui/SettingsScope.tsx`): This machine (the default), one paired machine, or
All machines, and the choice persists across pages
(`src/state/settingsScope.ts`). The pill reads the current choice and opens one
menu with both dimensions, and it shows only when there is a choice to make —
a second project or machine, or a scope other than the default. The pill keeps its
width and wraps under the title when the window is too narrow for both, so the
page's title is never cut short. A row whose connected machines disagree
shows **Mixed** with a layers mark; its hover card lists each machine's value.
Picking a value under All machines writes it to every connected machine, and
an offline machine is listed as keeping its value rather than being changed.
Every row's kind is in one registry (`src/state/settingsRegistry.ts`):
appearance, shortcuts and window state have no scope selector. Only the appearance preferences above follow shared settings.
Credentials, accounts, the default project folder, Remote access and
the machines list are machine-only and shown for one machine at a time —
credentials are never editable over a remote connection.

**Settings a project overrides.** The scope pill has a second choice: All
projects (the default) or one project (`useProjectScope` in
`src/state/settingsScope.ts`). With a project chosen, the rows a project may
set show the project's value and where it comes from (Built-in default,
Machine's value, or This project) with the layers mark; the hover card gives
each machine's layer, and **Use the machine's value** removes the override.
Those rows are the default harness, model and effort, Default access,
Continue threads after a restart, Continue threads on their own, Auto-compact
and its threshold (`PROJECT_SETTING_KEYS` in `src/state/settingsRegistry.ts`).
Settings › Agents then adds **Text generation and voice in <project>**
(`src/ui/ProjectGenerators.tsx`): the text generator and its model, and the
transcription provider, model, language and Clean up dictated text, each on
the machine's value until the project sets it. They are kept on this machine
only, as the `text-generator` and `voice` overrides.
On this machine, Settings › Agents also lists saved memory
(`src/ui/ProjectMemory.tsx`): **Memory for <project>** (the repository's facts,
shared by its worktrees) and **Global memory**, each fact with its category,
key, value, source, age and a Tentative tag for a low-confidence guess, and a
Forget button. Forget all empties the project's facts after a confirm; global
facts stay. The engine answers `_rustcode/memory/list { cwd? }` and
`_rustcode/memory/forget { cwd?, category?, key?, all?, global? }`
(`rustcode/engine/src/acp/memory.rs`); an unreadable file is an error, never
an empty list.
Other server rows are read-only with a short reason: delegation limits, wake
batching, workflow limits, presets and limit fallback act across every thread
on a machine. Credentials, accounts, machine-only rows and app preferences are
never per project. Under All machines a project override is written on every
connected machine that has the project, matched as **Run on** matches it
(`src/state/projects.ts`); the bar lists the machines without it as skipped.
The engine keeps the overrides with each machine's `settings.json` and
resolves default → machine → project (docs/configuration.md). Settings ›
Permissions › Projects and a project's harness (`update_project`) write the
same override on this machine, and the app's earlier per-project values are
moved into it once.

**Permissions.** What a thread may do without asking is one of three modes:
Ask, Auto-edit and Full access (`src/state/permissions.ts`). Settings ›
Permissions (`src/ui/PermissionsPage.tsx`) holds the default (a server
setting), a project's own default, the threads that picked their own mode,
the approvals the app remembers ("Allow for 1 hour" and "Allow for This
Thread", each revocable), and the few prompts that still come at Full access.
A thread follows its project's default, then the default, until a mode is
picked under its composer (the shield pill, which also offers "Use default");
so raising the default to Full access reaches the threads already open. A
delegate is pinned at start to the lower of its parent's mode and its
project's default. Every control applies at once: the row and the app change
first and the server confirms, and a machine that refuses goes back with a
toast (`useScopedSetting` in `src/state/settingsScope.ts`).

Skills and MCP servers are listed per machine on their own Settings pages. **Add server
to all** adds an MCP definition to every connected machine; **Copy to ‹machine›**
on a row copies its definition. Values of MCP environment variables and
headers never travel: the machine you type them on keeps them, the others get
the key names blank with a note to set them there, and a definition whose
target carries a secret-looking part (`--token`, `KEY=value`, a URL with
userinfo, a query or a fragment) is added to this machine only and refused on
the others, naming the part. A command whose target has a masked secret is not
offered for copying. **Edit environment** or **Edit headers** on a user
server updates its saved values on the machine that owns it; saved values are
never shown, and saving reconnects the server so a new key applies at once. A skill copies its `SKILL.md`, read with
`_rustcode/skills/get` only when a copy is chosen; other files in its folder
stay on the source machine (settings follow and **Fetch from ‹machine›** copy
whole folders). The default harness/model/effort reads through
`_rustcode/harnesses`, and harness switches write through
`_rustcode/harnesses/set` on each chosen machine. The other server settings
live in each machine's `~/.config/rustcode/settings.json` through
`_rustcode/settings/get|set` (docs/configuration.md); the app applies this
computer's values when it starts, so a value set from another machine is in
force there next launch. Its first-start seed writes only the keys the server
does not already hold (`stored`), so it cannot revert a value another machine
wrote before this app's first start. The design's machine-only line (§6.1)
covers binary paths, credentials and accounts; the enabled harness switches
and MCP definitions are server settings here and fan out, with every copy
leaving secrets behind.

The project follows the machine: `src/state/projects.ts` finds the same project
there by path, then by git remote (`_meta.rustcode.remote`, normalized so
`git@…` and `https://…` compare equal), then by folder name, and otherwise the
composer offers that machine's most recent project and its other folders from
its thread list. The project picker's bottom actions offer **New Project…**
(`src/ui/NewProjectDialog.tsx`, also in ⌘K as *New project* and remappable in
Settings › Keyboard) to create a folder by name and parent location on this
computer or any connected machine with optional `git init`
(`_rustcode/project/create`), register it, and start a new thread there. Beside
it is "Choose Folder…" locally, or "Browse Folders…" on a paired machine (whose
disk has no file dialog here): a dialog
(`src/ui/MachineFolderBrowser.tsx`) that lists that machine's folders one at a
time through its engine (`_rustcode/project/browse`, from its home folder or the
thread's), goes up and home, and with **New Project** makes a folder in the one
shown and runs `git init` there (`_rustcode/project/create`). **Open** starts the
next thread there (**Move Here** for an open thread). A fresh server with no
threads gets the same row under "No projects on … yet", and a machine on an
older RustCode answers that it needs an update. The folder list shows each folder once, without
Windows' `\\?\` prefix, and never RustCode's own data or install folder. With
no folder chosen and none to go on, a new thread starts in that machine's home
folder (the composer shows *Home folder*; `session/new` is sent no folder,
which the engine resolves to its home). An engine that does not report a remote falls back to
the folder name; the mock's Studio reports one. `session/new` is sent over the
machine's connection with its folder and harness, and the thread is keyed with
its host, so it appears in the list at once; a thread created
there is named by the title it is made with (`session/new`'s
`_meta.rustcode.title`), since `thread_rename` is this shell's. Until that
machine's own `session/list` lists the thread, the app keeps listing it rather
than reading a list from before it as a deletion (issue 3523). Its
`read_activity` and its delegates' `last_provider_error` are read from that
machine's store over the same connection (issue 3525).
A machine on an older RustCode that does not answer `_rustcode/harnesses` is
shown as the builtin harness, as this computer's engine is, so a thread can
still start there. A harness whose models that machine has not learned yet
keeps no model from here: the machine's own default decides. Removing a
machine in Settings › Machines sends Run on back to this computer and drops
the harness list kept for it. Reopening a thread uses its own machine's
connection (`openThread`), including a thread listed before its machine went
away.

Item 4 and the rest of the orchestration work move the domain model from
sessions to an execution graph:
[architecture/execution-graph.md](architecture/execution-graph.md) records that
decision, the current → target mapping and the migration order (#2879).

Checking UI: `bun run mock-window open` in `apps/desktop`, one shared, headless
Chrome on the mock at native scale (`open --show` for a visible window) (`eval`, `click`, `dblclick`, `hover`,
`drag`, `scroll`, `move`, `type`, `press`, `screenshot`, `close`), never a
browser pane in the user's terminal; WebKit
(the app) can differ from Chrome, so check alignment-sensitive changes in the
app. End-to-end: `bun run e2e` in `apps/desktop` runs the Playwright flows in
`e2e/` against a mock production build in the installed Chrome (`E2E_CHROME`
names another binary); Desktop CI runs them in a job of their own. Add a flow
for a user path a unit test cannot reach, not for each component. For a desktop UI PR, open **Checks → UI screenshots → Summary** to see
which mock views changed in light and dark. Download the before/after PNGs
from the summary when changes are detected. The download is available for
30 days. Add a view to `VIEWS` in `scripts/ui-shots.ts` when the mock can
reproduce a screen that matters for review.

Attach a screenshot of the affected view to a visual bug report and include
the steps, theme, platform, and relevant text. For a visual PR, capture the
same state on the base and proposed builds. Embed the focused before/after
pair in the PR description. Upload in the GitHub editor or use
`scripts/pr-screenshots.sh <pr-number> <image>...` and paste its Markdown into
the description.

To keep workflow results on GitHub and stop workflow emails, go to
[GitHub notification settings](https://github.com/settings/notifications)
and set **System → Actions** to **On GitHub** without **Email**. For email
about issue and PR conversations, use the **Watching** and **Participating**
settings on the same page.

Releases:
`scripts/release-notes.sh > notes.md`, edit, then
`scripts/release.sh --version X --notes-file notes.md --yes`.

How to continue: run the app with `bun tauri dev` in `apps/desktop` (it uses
`target/debug/rc`; rebuild with `cargo build -p rustcode-cli --bin rc`), check with `bun run check`, and measure with `bun run perf` /
`bun run perf:native`. Screenshots: `?transport=mock` in the browser dev
mode gives a stable thread to capture.

## Run it

Everything uses Bun from `apps/desktop`; nothing is installed globally.

```bash
cd apps/desktop
bun install

# The UI in a browser, against the real engine through a local bridge.
bun run dev:web            # http://localhost:1420

# The UI against a canned mock engine: no engine, no model turns.
bun run dev:mock           # or open http://localhost:1420/?transport=mock
                           # first run: ?transport=mock&scenario=onboarding

# The native app (starts Vite itself).
bun tauri dev

# A debug .app bundle with a debug engine sidecar (fast, for a smoke test).
bun run bundle:debug       # src-tauri/target/debug/bundle/macos/RustCode.app

# A release bundle with a release engine sidecar.
bun run bundle
```

The engine is found in this order: `$RUSTCODE_ENGINE`; in a debug build the
workspace's `target/debug/rc`; an `rc` next to the app binary (the
bundled sidecar); `rc` on `PATH`. Build the engine with
`cargo build -p rustcode-cli --bin rc` from the repository root.

The mock and `dev:web` never copy credentials; `dev:web` uses your real
`~/.config/rustcode`, exactly as the SwiftUI app does. Completing onboarding
or toggling a harness there writes your real config.

## Checks

```bash
cd apps/desktop
bun run typecheck && bun run lint && bun run test && bun run build
cd src-tauri && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
```

`bun run test` covers the design system's guard rails (`design.test.ts`),
theme parsing and resolution, themes, pins and Settled against the mock,
the orchestration rules and v2 parsers
(`orchestration.test.ts`), `rustcode-viz` parsing, a fan-out end to end
against the mock (grant, two worktree threads, answers), status marks, the
JSON-RPC peer, the ACP and extension parsers, the
reducer, the harness and onboarding rules, composing prompt blocks, link
metadata sanitizing, the Smart UI parser, page and limits (and that the app
and the shell serve pages under the same CSP), and the store end to end
against the mock engine (replay, a turn with an approval, a question and
cancel, first-run onboarding, a thread on another harness, thread actions,
edit and resend with rewind, subagents and usage limits). `cargo test`
covers the link fetcher's parsing and address rules, the thread folder
check, UTF-8 across PTY reads, the Smart UI page store, and what
`open_path` opens and `skill_create` writes. `.github/workflows/desktop-ci.yml`
runs the same on pull requests that touch `apps/desktop`.

`src-tauri` is its own Cargo workspace (the root workspace excludes it), with
its own `target/`. Engine changes never build it.
