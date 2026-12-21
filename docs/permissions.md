# Permissions

A thread runs at one access level, and a few other layers can still ask or
refuse. This page lists every layer, what Full access covers, and where each
one is changed. A refusal names the layer that refused and the one place that
allows it (`rustcode/engine/src/permission_places.rs` keeps those names).

## What Full access covers

Full access covers everything RustCode itself would otherwise ask about for
that thread: every tool call of a harness that asks (`session/request_permission`),
orchestration on the user's own threads and projects (start, message, fan out,
merge, clean up, hand off), and the management changes its work needs. It is
set per thread in the **Permissions** menu under the composer, and for new
threads in Settings › Permissions › Default access.

The engine answers these itself (`acp/clients_access.rs`), at Ask and Auto-edit
too for what they cover, so a thread on another machine keeps working while the
computer that shows it sleeps or is offline. The app tells the engine when the
access changes during a turn (`_rustcode/session/access`); a change made while
that machine is unreachable arrives when it reconnects. An app too old to
report changes is asked for every call, as before.

A delegate started without an `access` by a Full thread on the same machine
runs at Full too, on every harness, whatever Default access is
(`delegateMode` in `apps/desktop/src/state/permissions.ts`). An `access` in the
call only lowers it. Turning Full access on for the parent later raises the
delegates it already started, except one whose call named an `access` or whose
access the user chose (`handOutAccess` in `apps/desktop/src/state/approvals.ts`).
Otherwise the level is pinned to the delegate, and the engine lists
what a delegate last ran at (`_meta.rustcode.access`), so a follow-up, a restart
or a window that did not start it keeps it. Work the engine does for a Full
thread on itself or its own delegates, such as `merge_when_green`, asks nobody
(`approved_by_access` in `orchestration/local_threads/policy.rs`).

## What still asks at Full access

Each of these has one reason, and Settings › Permissions › "Still asks at Full
access" lists the same three:

| What | Why | Where it is approved |
| --- | --- | --- |
| Questions and plan reviews | Only the user can answer them. | The card in the thread, the toast that opens it, or the thread opened from Dashboard › Needs you. |
| A delegate on a named account | Starting a thread on a signed-in account spends that account's usage, and a thread's access does not cover spending another login. A delegate on the caller's own named login (the same harness with no `account`, or the same one named) is not asked. | The card, once per thread (kept in Settings › Permissions › Remembered approvals), or for all delegates with Settings › Delegation › "Let delegates use my named accounts without asking". That switch (on by default) covers named accounts at every access, and the default sign-in of a harness with named accounts for a thread at Full access on the same machine; otherwise that sign-in is approved per thread. |
| Outside agents | An app connected under Settings › Outside agents is not one of the user's threads. | Its card in the app, or `rc outside update <name> --ask false`. |

When the engine answers a call itself because no RustCode window hosts the
thread's tools (`docs/orchestrator.md` › *No app attached*), the account
question is still asked with the thread's own approval card when the thread is
open in the app. A thread with no window to ask in is refused, and the refusal
says to retry with the thread open, or names the trust switch.

## What access does not control

These refuse at every access level, Full included. No card asks; Settings ›
Permissions › "Not controlled by access" lists them.

- **The project's command rules.** `.rustcode/command-policy.toml` refuses or
  rewrites commands for the whole project (`docs/command-guard.md`). The
  refusal names the rule and the file.
- **The harness's own permission check.** Each harness has a permission layer
  RustCode does not run. Claude Code's auto mode has a classifier that refuses
  a call without asking RustCode, so there is no request to answer; the call
  fails with `Permission for this action was denied by the Claude Code auto
  mode classifier. Reason: [...]`. The engine recognizes that text
  (`rustcode/engine/src/harness/denial.rs`), marks the call
  (`_meta.rustcode.harnessDenial`), records a `harness.permission_denied`
  operational event, and the app shows under the call who refused, why, and
  that Claude Code's own mode (`permissions.defaultMode` in its settings.json)
  is where it is changed.

RustCode does not set Claude Code's permission mode from the thread's access
level, the way it sets Codex's (`Adapter::apply_access`). Claude Code's mode
is the user's own choice in Claude Code's settings, and mapping Full access to
a mode that skips its classifier would override a safety check the user turned
on there. A refusal is shown instead, with where to change it.

## Every layer

| Layer | Code | Covered by Full access |
| --- | --- | --- |
| Thread access (built-in harness tools) | `rustcode/engine/src/acp/permissions.rs` | Yes |
| A harness's approval requests | `acp/clients_access.rs`, `acp/permissions.rs` (`external_tool_approver`), `harness/session.rs`, `apps/desktop/src/state/permissions.ts` | Yes |
| Orchestration hosted by the app | `apps/desktop/src/state/host.ts` (`permitted`) | Yes, except accounts the trust switch does not cover |
| Orchestration with no app hosting | `rustcode/engine/src/orchestration/local_threads.rs` | Only at Full; accounts the trust switch does not cover ask with the thread's card or are refused |
| Management tools | `rustcode/engine/src/manage.rs` (`gate`) | Asked with the thread's card; with no window, refused with the command to run |
| Outside agents | `rustcode/engine/src/orchestration/outside.rs` | No |
| Command guard | `rustcode/engine/src/command_guard.rs` | No (a project rule) |
| The harness's own check | `rustcode/engine/src/harness/denial.rs` | No (not RustCode's) |
