# Local data store

`~/.config/rustcode/data.sqlite` (`engine/src/data_store.rs`) answers questions
the thread folders cannot answer cheaply: tokens per harness and model per
day, how many turns and tool calls a thread spent, which tools failed.

It is separate from `index.sqlite` on purpose. The thread index is a cache of
the folders and is rebuilt when it breaks; this file holds things the folders
cannot reproduce — above all the per-turn token deltas of an external harness,
whose session counters are cumulative and are gone once the session ends — so
an unreadable file is reported, never deleted and rebuilt.

## Metadata only

The store keeps identifiers, counts, names, timestamps and outcomes. It never
keeps message text, tool arguments, tool output, prompts or file contents;
those stay in the thread's `history.json`. Thread titles and project paths are
stored, and a title can come from the first words of a message, so treat the
file as private.

The link book is the one exception, and it is the app's own record rather than
a harness's: a link keeps the message its parent sent and the answer the child
returned (the `body` column below), because that is what the book is for. It
holds nothing that `history.json` does not already have.

Command receipts keep even less: the orchestration tool, a hash of its
arguments and the answer. No prompt, message or argument text is stored, so a
receipt cannot leak what a call said.

The request and protocol tables below record metadata by default. They hold a
payload only when the user turns payload capture on ("Captured payloads").

## Schema

| object | holds |
| --- | --- |
| `threads` | one row per thread: `id`, `title`, `project`, `cwd`, `harness`, `model`, `effort`, `parent_id`, `parent_title`, `created_at`, `updated_at`, and (migration 9) `account`, `machine`, `created_with_version`, `branch`, `final_commit`, `pull_request`, `pull_request_state`, `settled_at` |
| `turns` | one row per turn: `thread_id`, `started_at`, `finished_at`, `harness`, `model`, `input_tokens`, `output_tokens`, `cached_tokens`, `cache_write_tokens`, `cost_usd`, `tool_calls`, `status`, `duration_ms`, `time_to_first_token_ms`, `model_time_ms`, `tool_time_ms`, `context_tokens`, `context_window`, `stop_reason`, and (migration 9) `effort`, `account`, `machine`, `rustcode_version`, `diff_files`, `diff_added`, `diff_removed`, and (migration 12) `error_kind`, unique on `(thread_id, started_at)` |
| `approvals` | one row per approval a user was asked for: `thread_id`, `source` (`builtin`, `subagent`, `harness`), `tool_name`, `requested_at`, `decided_at`, `wait_ms`, `decision` (`allow_once`, `allow_hour`, `allow_always`, `reject`, `cancelled`, or the option kind a harness offered) |
| `tool_calls` | one row per finished tool call: `thread_id`, `turn_id`, `tool_name`, `success`, `exit_code`, `at`, `started_at`, `duration_ms`, `output_bytes`, `truncated`, `mcp_server`, `command_name`, `error_kind`, and (migration 12) `harness_tool` |
| `compactions` | one row per history compaction, from any harness: `thread_id`, `turn_id`, `harness`, `model`, `at`, `duration_ms`, `trigger`, `mode`, `tokens_before`, `tokens_after`, `messages_before`, `messages_after`, `idle_secs_before`, `count`, `success`, `error_kind`, `external_id`, `source` |
| `quota_observations` | changes in plan window values returned by local providers: `recorded_at` is when RustCode stored the answer, `source_as_of` is the source reading time when known, and `harness`, `account`, `plan`, `window_label`, `used_percent`, `window_minutes` and `resets_at` retain reported fields. Account is empty for the default login. These are account-level observations, not usage attributable to a thread; sharing between pools is unknown; account labels can refer to the same login. Ambiguous duplicate windows are omitted. |
| `quota_intervals` | consecutive readings per harness, account label, window and duration, with account-level percentage point increases and distinct threads starting turns during the interval |
| `daily_usage` | a view over `turns`: `day`, `harness`, `model`, summed tokens, `cost_usd` and turn count |
| `suspected_repeated_claude_turn_usage` | candidate Claude turns with no tools and the same output tokens and cost as the preceding turn; equal values can be legitimate, so the original rows remain intact |
| `daily_compactions` | a view over `compactions`: compactions, failures, tokens before and after, reclaimed tokens and mean duration per day, harness and trigger |
| `tool_command_time_daily` | calls, timed calls, total and mean duration per day, tool and command name |
| `tool_failure_rates` | a view over `tool_calls`: calls, failures, failure rate, mean duration and truncated results per day and tool (`harness_tool` when recorded, else `tool_name`, so MCP tools are ranked individually instead of collapsing into `other`) |
| `computer_use_actions_daily` | (migration 20) a view over `computer_use.action` events: `day`, `tool`, `app`, `actions`, `failures`, `mean_action_ms`, `max_action_ms`, `mean_after_ms`, `max_after_ms` (the screenshot after the action), for desktop control latency ([computer-use.md](computer-use.md)) |
| `turn_latency_daily` | a view over `turns`: turn count, mean wall, first-token, model, tool and context values per day, harness and model |
| `thread_outcomes` | (migration 16) one row per thread and linked pull request: `thread_id`, `repo` (`owner/name`), `pr_number`, `url`, `title`, `state` (`open`, `closed`, `merged`), `first_seen_at`, `updated_at`, `merged_at`, `closed_at`, `closed_unmerged`, `ci_failures`, `fix_rounds`, `reverted`, `reverted_by`, `head`, `failed_head`; see "Pull request outcomes" |
| `task_tags` | local labels for comparing similar tasks, one row per `thread_id` and `tag` |
| `thread_delivery` | one row per thread with turns, recorded model and effort when consistent, complete reported totals, and PR outcomes for unambiguous one-to-one links |
| `pr_outcomes_by_model` | a view over `thread_outcomes` and `turns`: per harness and model, pull requests, merged, closed unmerged, still open, `merge_share`, `avg_ci_failures`, `avg_fix_rounds`, reverted, summed tokens and cost, and `cost_per_merged_pr`, `tokens_per_merged_pr`, `input_tokens_per_merged_pr`, `output_tokens_per_merged_pr` |
| `thread_links` | one row per link between two threads: `id`, `orchestrator`, `target`, `state`, `started_at`, `settled_at`, `harness`, `files_changed`, and `body`, the whole link record as JSON |
| `orchestration_state` | `key`, `body`: the rest of the link book, under `grants`, `counters` and `fanOuts` |
| `provider_requests` | one row per built-in provider HTTP attempt or retry: `thread_id`, `turn_id`, `round`, `provider`, `model`, `endpoint_host`, `endpoint_path`, `method`, `attempt`, `started_at`, `headers_at`, `finished_at`, `latency_ms`, `status_code`, `request_bytes`, `response_bytes`, `stream_event_count`, `input_tokens`, `output_tokens`, `cached_tokens`, `error_kind`, `request_payload_json`, `response_summary_json`, `payload_truncated`, `redaction_version` |
| `harness_rpc_messages` | one row per ACP or Codex JSON-RPC message: `thread_id`, `turn_id`, `harness`, `protocol`, `direction`, `message_kind`, `rpc_id`, `method`, `at`, `latency_ms`, `byte_size`, `payload_json`, `payload_truncated`, `redaction_version` |
| `operational_events` | one row per allowlisted event: `thread_id`, `turn_id`, `sequence`, `event_type`, `at`, `fields_json`, `original_bytes`, `captured_bytes`, `payload_truncated`, `redaction_version` |
| `command_receipts` | one row per orchestration call or queued prompt with a retry key: `caller` (the calling thread for a tool or the receiving ACP session for a prompt), `client_request_id`, `action`, `args_hash`, `result_json`, `created_at`, keyed on `(caller, client_request_id)` |
| `usage_cursors` | one row per thread, harness and session series (the harness's native session id and its account): the last cumulative session total that series reported (`input_tokens`, `output_tokens`, `cached_tokens`, `cache_write_tokens`, `cost_usd`) and `updated_at` |
| `outside_agent_calls` | one row per tool call an outside agent made through `rc mcp-connect` (`docs/mcp-outside-agents.md`): `at`, `client_id`, `client_name`, `platform`, `scope`, `tool`, `outcome` (`ok`, `error`, `denied`, `declined`, `unavailable`), `duration_ms`, `detail` (a short reason, never an argument); kept 90 days |
| `store_meta` | internal bookkeeping, such as whether the one-time backfill ran |

Settings › Usage › Quota history reads this computer's observations in pages,
newest first. It does not read paired machines or infer a thread's quota use.
`source_as_of` and `resets_at` are Unix seconds when present; `recorded_at`
is the local store's timestamp, not necessarily when the provider read usage.

Choose **Show intervals** to see paired readings, percentage point changes,
reset times and thread counts in recording order. **Show readings** restores
the individual observations. Use `rc data query` or MCP `query_data` on each
machine to read the same view.

```sql
SELECT harness, account, window_label, interval_start, interval_end,
       previous_source_as_of, source_as_of, increase_points,
       threads_starting_turns, resets_at
FROM quota_intervals ORDER BY id DESC LIMIT 50
```

Intervals use source time when available and local recording time otherwise.
Equal timestamps produce no interval. The last reading at that time becomes
the next baseline. An increase is unknown across a plan change, a missing,
changed or expired reset, or a decrease. Thread counts use matching named
accounts and turn starts from the inclusive start to the exclusive end.
Default logins have unknown counts. A thread already running may have no
new turn in the interval. External activity, aliases and other machines
can affect the account. Never assign the increase to those threads or sum
across windows or machines that may share an allowance.

In Settings › Statistics › Compare, **Show quota** reads the selected
machines for the comparison period. Each row shows the latest and peak
recorded percent for a harness, account, reported plan and window on one
computer. The period uses the provider timestamp when available and store
time otherwise. The latest reset belongs to the latest observation. A peak
can precede a reset. Readings are snapshots and can miss the true peak.
The panel has its own coverage, refresh timestamps and CSV and JSON exports
because a machine can answer usage while lacking quota history. Exports
include reported account labels. Shared windows can overlap and percentages
cannot be assigned to a specific model. **Hide quota** closes the panel.

In Quota history, choose **Plan details** on a window to enter a current
plan name, billing period and price with a three-letter currency code.
Blank means unknown. Zero is explicit. Mark the window independent or
give shared windows the same pool name. Clear the fields and choose
Unknown to remove the plan and that window’s pool setting, including
their respective histories. Expand the save lists to see changes. Dates
show local edits, not billing dates. Older entries can have unknown dates.
These manual notes live in desktop local storage keyed by harness,
login label and reported plan, with pool settings also keyed by window
label and duration. Reused login labels can refer to different accounts.
Notes do not change provider observations, historical spend, exports,
CLI or MCP results and are not synced to paired machines.

Tokens and cost are `NULL` when a harness did not report them, and are never
guessed. Only reported USD amounts feed `cost_usd`. Migration 26 preserves
the latest cost reading received during each external harness turn in
`turns.observed_cost_amount` and `observed_cost_currency`. The latter accepts
three-letter currency labels or CREDITS. These are session readings.
**Never sum them across turns.** A reading can repeat or reset after a
restart. No conversion or invoice reconciliation is performed.

`cost_usd_source` records the source of the current USD reading used for
the turn delta. `usage_update` identifies an explicit USD usage update.
`harness_log` identifies a log fallback, which can include a harness’s own
pricing calculation. A non-USD update and a USD log reading can coexist.
Neither establishes an actual debit. The source is blank in grouped turn
reports and NULL in SQL when unknown, including for historical rows.
Use `rc data query` or MCP `query_data` to inspect original readings.

```sql
SELECT thread_id, started_at, harness, observed_cost_amount,
       observed_cost_currency, cost_usd, cost_usd_source
FROM turns WHERE observed_cost_amount IS NOT NULL OR cost_usd IS NOT NULL
ORDER BY started_at DESC LIMIT 50
```

Timestamps are RFC 3339 in UTC. Migrations are numbered and recorded with their
names, like the thread index: a recorded name that does not match refuses to
open instead of skipping a step.

## Counting threads: the folder listing and this store

`list_sessions` and `list_projects` count thread folders; `query_data` reads
this store's `threads` table. The two answers differ, and every difference is
a rule rather than a bug (issue 4856):

| The folder listing | This store |
| --- | --- |
| Counts a thread only when its folder holds `history.json`, so a thread that never saved a transcript is not in it | Has a row for every thread that recorded a turn or a pull request outcome, transcript or not |
| Groups a worktree thread under the **repository** its checkout belongs to | Keeps the `project` recorded at turn time, which for a worktree thread is the worktree's own folder |
| Leaves out the thread doing the asking | Counts it like any other |
| Counts only this computer's folders | Rows from another paired machine are told apart by `machine` |

Both reads now say what they counted instead of stopping at fifty:
`{ total, returned, has_more, next?, counts }`. `total` is what the filters
matched, `returned` how many rows this page holds, and `next` the token to
pass as `after` for the rest. `counts` splits the same set by every axis, so a
narrowed read says how much it hid:

| Filter | Means |
| --- | --- |
| `view` | `all` (default), `open` (active or review), `working` (running or needs input), `done` (settled), or `snoozed` |
| `harness` | Exact harness ID from `list_harnesses` |
| `include_snoozed` | Include snoozed threads (default true) |
| `lifecycle` `active` \| `review` \| `settled` | What the user decided: `settled` is a stored `done` (`settled_at` in `threads`), `review` a stored `review`, `active` everything else |
| `execution` `idle` \| `running` \| `needs_input` \| `stalled` | What its turn does now, which is never stored: a settled thread can still be running |
| `include_children` | Threads another thread started (`parent_id`) |
| `include_worktrees` | Threads working in a worktree |
| `include_unassigned` | Threads with no project folder, counted in `counts.unassigned` instead of vanishing because the path is empty |

There is no separate state for a hidden, archived, imported or orphan thread,
and the reads invent none: archiving a thread is settling it (bring it back
with `update_session` `status: "active"`), a thread imported from another
machine is an ordinary thread, and an orphan is `unassigned`.

## Nothing is deleted by default

The store is a record of what happened, and so are the thread folders.
RustCode keeps them as long as the disk allows, so later questions have data
to answer them:

- **Settling is a status.** `rc threads settle` and the app's Settled
  mark write `status.json` (and `threads.settled_at` here). They never delete
  `history.json`, `logs/`, `performance.json`, usage rows or tool-call rows.
  Removing a worktree on cleanup is fine, since the code is in git, but first
  records the thread's `branch` and `final_commit`; the pull request watch adds
  `pull_request`, `pull_request_state` and, once merged, the merged head as
  `final_commit`.
- **Thread folders are never pruned.** Saving a conversation used to drop all
  but the 30 newest archived threads; it no longer does.
- **Logs are compressed, not deleted.** A thread's `debug.log` that rotates
  keeps the previous segment as `debug.log.gz`, and when the plain logs of
  inactive threads pass 240 MiB in total the oldest are gzipped
  (`debug.log.gz`, `debug.log.1.gz`, numbered when one already exists). An
  active thread's log is never touched. Each live `debug.log` is still capped
  at 50 MiB; that cap rotates it, it does not discard it.
- **Structured rows** (`threads`, `turns`, `tool_calls`, `approvals`,
  `compactions`, `operational_events`, `thread_links`, usage cursors) are never
  deleted by any pass.
- **Raw protocol payloads** are kept under the default
  `telemetry_retention = "forever"`. Only streaming output chunks (text the
  thread already holds) lose their body, and the folded row's counts stay.
  Setting `telemetry_retention` to a number of days opts in to the older
  policy: payloads over 7 days old are cleared, raw `provider_requests` and
  `harness_rpc_messages` rows older than that number of days are deleted, and
  payloads are held under 256 MiB by dropping the oldest first.
- **Command receipts** are the one short-lived table: they age out after 7
  days (newest 10,000 kept) because they exist to make a retry safe, not to
  keep history.
- `tool_output/` and `attachments/` are only touched by the explicit
  `rc storage clean` command, which moves files to `storage/removed`
  first and shows its plan before it does.

`rc data stats` prints each table's row count and size, so growth can be
watched. Raw rows are one per protocol frame, with a folded streaming row per
flush window and chunk kind; a busy machine adds a few megabytes a day.

## What a thread and turn record

Migration 9 is additive: nullable columns and one table, no existing column,
row or view changes. Every value is `NULL` until something records it, never a
guess.

| where | column | meaning |
| --- | --- | --- |
| `turns` | `effort`, `account` | the reasoning effort and named harness account the turn ran with |
| `turns` | `machine`, `rustcode_version` | the host name and RustCode version that wrote the turn |
| `turns` | `diff_files`, `diff_added`, `diff_removed` | uncommitted changes in the thread's checkout when the turn ended (`git diff --numstat HEAD`; a binary file counts as a file with no lines). NULL outside a git checkout. After a commit the next turn reads 0 |
| `threads` | `account`, `machine`, `created_with_version` | latest account; first machine and RustCode version seen |
| `threads` | `branch`, `final_commit` | recorded when the worktree is cleaned up |
| `threads` | `pull_request`, `pull_request_state` | the pull request URL and `open`/`closed`/`merged`, from the pull request watch |
| `threads` | `settled_at` | when the thread was settled; NULL again if it is put back to active |
| `approvals` | all | tool name (a harness approval records only the tool kind such as `execute`) and decision; never the command, path or arguments |

Already stored per turn and tool call, unchanged: model, harness, tokens, cost
as the harness reported it, context tokens and window, stop reason, durations,
and per tool call the duration, exit code, error kind and truncation.

```sql
-- what a settled thread ended as
SELECT id, title, branch, final_commit, pull_request, settled_at
FROM threads WHERE settled_at IS NOT NULL;
-- how long approvals take, by decision
SELECT decision, COUNT(*), AVG(wait_ms) FROM approvals GROUP BY 1;
```

## Failures and tool names

Migration 12 adds two columns, both `NULL` where nothing reported them:

| column | meaning |
| --- | --- |
| `turns.error_kind` | why a failed external-harness turn failed, a short kind from its error: `unknown_session`, `rate_limited`, `usage_limit`, `auth`, `context_overflow`, `provider_error`, `timeout`, `harness_exited`, `harness_start`, `network`, `other`. The error text is not stored. The built-in harness keeps using `stop_reason` |
| `tool_calls.harness_tool` | an external harness's own name for the tool: Claude Code's `Bash`, `Read`, `mcp__rustcode__wait_session`; a Codex item type (`commandExecution`, `fileChange`) or `mcp__<server>__<tool>`; Pi's tool name (`bash`, `read`, `edit`, an `mcp__…` tool its extension registered). `tool_name` stays the ACP kind (`execute`, `other`), and `mcp_server` is filled from either |

A failed external tool call's `error_kind` is `exit_status` (ran and exited
non-zero; Claude Code's `Exit code N` gives `exit_code` too),
`permission_denied` (the harness or its permission check refused it),
`guard_refused` (the command guard), `timeout`, `interrupted` (still running
when the turn ended) or `failed`. `command_name` skips a leading `cd dir &&`
and similar shell setup, so it names the program that did the work.

Migration 13 recovers Claude Code compactions recorded before the detector
knew the adapter's `_meta.jetbrains.air.contextCompaction` shape, from the
captured `session/update` payloads that hold them.

When Claude Code logs extra tokens between prompts, the next prompt records
them separately as a `background` row if the previous baseline and message
timestamps are available. Both time fields use the last background message
time. Duration, model and the split of the combined cost are unknown, so
those background fields and both rows’ reported costs stay null.

## Comparing harnesses

Token columns are what each harness reported, and harnesses count
differently:

- **Claude Code** reports `input_tokens` without the cache: `cached_tokens`
  (cache reads) and `cache_write_tokens` are separate, and the three add up
  to the prompt.
- **Codex** reports `input_tokens` with the cache read already inside it
  (`cached_tokens` is the part of it that was cached), no cache writes, and
  no cost: a ChatGPT sign-in is not billed per token. Compare a Codex
  `input_tokens` with a Claude Code `input_tokens + cached_tokens +
  cache_write_tokens`.
- A turn's `model` is the one it ran on, so a thread that switched models
  has turns on each; group by `turns.model`, not `threads.model`.

## Find long turns

Run this on the machine you want to inspect. It lists the ten turns with
the most calls among those with at least 50 in the past seven days.

```sh
rc data query "
  SELECT t.started_at, h.title, t.harness, t.model, t.tool_calls,
         t.cached_tokens, t.output_tokens
  FROM turns t JOIN threads h ON h.id = t.thread_id
  WHERE julianday(t.started_at) >= julianday('now', '-7 days')
    AND t.tool_calls >= 50
  ORDER BY t.tool_calls DESC, t.started_at DESC LIMIT 10"
```

Check whether repeated searches covered unchanged files or could have run
together. Several tools can share a model round. Cached tokens alone cannot
tell you what a turn cost. Compare similar completed tasks with
`rc usage --group-by thread`, including retries. Keep related fixes together
and start a fresh thread for unrelated work. For routine log triage, compare
a lower-cost model on the same kind of task before changing defaults.

## Tag comparable tasks

Use a separate thread for each run. On the machine where the thread ran,
use its full ID from the local data store. Tags are case-sensitive, trimmed
and limited to 64 characters. They are readable by anyone with data-query
access to that machine, so keep secrets out of labels.

```sh
rc data tag THREAD_ID optimization
rc data query "SELECT thread_id, tag FROM task_tags ORDER BY tag, thread_id"
```

In Settings › Statistics › Compare › Delivery, choose a **Task tag** or
return to **All tasks**. Refresh after changing tags in the CLI. The picker
lists up to 1,000 distinct tags from each selected machine and warns when
the list is incomplete. The chosen label goes to the machines in scope
as a query filter and appears in Delivery exports as `task_tag`. It applies
only to Delivery. Each machine matches exact labels on its own threads.

Use the same filter in `rc data query` or MCP `query_data`. Membership
keeps one row per thread even when several selected tags match.

```sql
SELECT harness, model, effort, COUNT(*) AS runs,
       SUM(recorded_rate_limits) AS interruptions,
       AVG(turn_ms) AS mean_ms, COUNT(turn_ms) AS timed_runs,
       AVG(reported_cost_usd) AS mean_reported_usd,
       COUNT(reported_cost_usd) AS priced_runs
FROM thread_delivery
WHERE thread_id IN (SELECT thread_id FROM task_tags WHERE tag IN ('optimization'))
  AND harness IS NOT NULL AND model IS NOT NULL AND effort IS NOT NULL
GROUP BY harness, model, effort
```

Averages exclude runs with incomplete measures. Remove one label with
`rc data tag THREAD_ID optimization --remove`. Repeating either operation
has no additional effect. Tags stay in the local data store and do not
rename threads or modify transcripts.

## Pull request outcomes

"Completed" only says a turn ended. To compare models and harnesses on
whether the work landed, `thread_outcomes` records what each thread's linked
pull request came to. A pull request is linked by `manage_pull_links`,
`merge_when_green` or a `gh pr create` the app saw; the pull request watch
reads it on its usual schedule and writes the row on each read:

- `ci_failures` counts head commits whose checks failed, once per commit
  however many reads see it, so it is the number of red CI runs before the
  pull request went green or was given up.
- `fix_rounds` counts new head commits after the first one seen: every push
  after the pull request was linked.
- `merged_at` and `closed_at` are GitHub's; `closed_unmerged` is 1 for a pull
  request closed without merging.
- `reverted` is set when a merged pull request in the same repository reverts
  this one, read from GitHub's `Reverts owner/name#N` body or a
  `Revert "<title>"` title; `reverted_by` is the reverting number.

Rows migration 16 filled from the pull requests already on `threads` only
know the state: their `ci_failures` and `fix_rounds` stay `NULL` rather than
a guessed 0, and `pr_outcomes_by_model.counted_pull_requests` says how many
pull requests the averages cover.

`pr_outcomes_by_model` joins those rows to `turns` per harness and model.
`cost_per_merged_pr` and the token columns divide **all** the spend of the
threads that linked a pull request, merged or not, by the pull requests that
merged, so a model that needs two attempts per merge costs twice as much.
`merge_share` is merged over merged plus closed unmerged; open ones are left
out. `tokens_per_merged_pr` adds the cache columns for Claude Code and not
for Codex, whose `input_tokens` already include them (see "Comparing
harnesses"). A thread whose turns ran on two models counts its pull request
for each.

Cost is only what the harness reported. Codex reports none, so its
`cost_per_merged_pr` is blank; RustCode never writes an estimate into
`cost_usd`.

In Settings › Statistics › Compare › Delivery, select a period and machine
scope. The period applies to the thread’s first recorded turn using the
current UTC offset. Whole-thread results are grouped by recorded harness,
model and effort. Delivery shows each machine separately because machines
may track the same PR. Export saves this view as CSV or JSON with coverage,
truncation and the selected period. A missing cost stays blank in CSV and
null in JSON. Summary and Tokens keep their combined comparison export.

Use **Copy SQL** in Delivery or Account quota to run the same filter with
`rc data query` or MCP `query_data` on each selected machine (limit 1,000).
Delivery includes the selected tag and counts closed attempts alongside
merges. Input, output, summed turn milliseconds and reported USD each require
complete coverage independently. Summed durations can overlap. Account quota
uses the period but ignores task tags because other tasks and external clients
can share the same pool. Use Summary for versioned API estimates across turns
in the period, which can include threads outside the delivery cohort.

For a narrower comparison, use `thread_delivery` with `rc data query` or MCP
`query_data`. This example groups whole threads by first turn date, raw
harness model and effort. It counts a merged PR as a delivery outcome.
A completed turn alone does not establish that the task succeeded.

```sql
SELECT harness, model, effort, COUNT(*) AS decided,
       SUM(state = 'merged') AS merged, SUM(recorded_rate_limits) AS interruptions,
       SUM(turns_without_cost) AS missing_costs,
       CASE WHEN COUNT(reported_cost_usd) = COUNT(*)
            THEN SUM(reported_cost_usd) * 1.0 / NULLIF(SUM(state = 'merged'), 0)
       END AS reported_usd_per_merge
FROM thread_delivery
WHERE first_turn >= '2026-11-01' AND first_turn < '2026-12-01'
  AND harness IS NOT NULL AND model IS NOT NULL AND effort IS NOT NULL
  AND state IN ('merged', 'closed')
GROUP BY harness, model, effort
```

PR fields are blank for threads without a PR, threads with several PRs,
and PRs linked to several threads. Each mixed or missing grouping field
is NULL. Each cost, token or duration total is NULL if any turn lacks
that measure. Turn milliseconds can overlap. Interruptions count only
recorded rate-limit errors. The ratio includes closed attempts and uses
harness-reported costs, which may differ from actual charges. Filter by
`thread_id` for a selected set of comparable tasks.

To compare harnesses anyway, opt in to an estimate with a price file you
keep (#3934): `rc usage --pull-requests --prices prices.toml`. The
file must name where its prices come from and the day they were read; rates
are USD per million tokens, and `cached_input` and `cache_write` default to
`input`:

```toml
source = "https://openai.com/api/pricing"
as_of = "2026-11-17"

[models."gpt-5-codex"]
input = 1.25
cached_input = 0.125
output = 10.0
```

The table gains an `est. cost/merged` column printed as `~$`, under a line
naming the file's source and date; `--json` adds `estimated_cost_usd` and
`estimated_cost_per_merged_pr` to each priced row and an `estimate` object
with `source`, `as_of` and `models_priced`. The estimate prices the summed
tokens of the row (Codex's `input_tokens` include the cached ones, so those
are priced once, at the cached rate); a model the file does not name shows
`—`. Nothing is stored, and `cost_usd` and `cost_per_merged_pr` stay the
harness's own.

## Compactions

Every compaction RustCode can see is one row, whichever harness ran it:

| source | how it is seen | trigger |
| --- | --- | --- |
| built-in harness | `AppState::record_compaction`, where the chat card and `context.compaction` event are written | `auto_context` (the history crossed its budget) or `manual` (`/compact`) |
| Codex | the `contextCompaction` item (`item/completed`) | `manual` for a `/compact` turn, else `harness_auto` |
| Claude Code | the ACP adapter's synthetic `Compact conversation` tool call: the facts update under `_meta.jetbrains.air.contextCompaction` (current adapter), or the terminal update with `_meta.claudeCode.toolName = "compact"` (older adapter) | Claude's `trigger`: `manual`, `harness_auto` for its automatic pass, `cache_expiry` for the adapter's idle compaction |

`mode` is `ai_summary` or `deterministic_record` for a RustCode compaction and
`harness_summary` when the harness made it. Token counts, message counts and
duration stay `NULL` when the source did not report them, never `0`. A
harness's own event id (`external_id`) makes a repeated protocol update update
its row instead of adding a second one.

A harness that never reports a compaction has no row: RustCode does not guess
one from timing. The Claude Code adapter of this release does forward the
event (as the tool call above), even though it does not send the newer ACP
`compaction_update` notification RustCode does not advertise.

## Thread links

The link book — who started or messaged whom, what each link is doing, the
answers, and what a thread may do without asking again — is the app's memory
of delegation (`docs/orchestrator.md`). It used to live only in the webview's
local storage, where a reinstall, a second window or a wiped webview lost it
and no agent could read it. It is here instead:

- `thread_links` holds the links: the columns are the fields a question asks
  about, and `body` is the whole link as JSON, so a field a later release adds
  survives a save and a load. A link's message and answer live in that body.
- `orchestration_state` holds what is beside the links: `grants` (what a
  thread may do without asking), `counters` (the next link id of each parent)
  and `fanOuts` (the prompts run on several harnesses at once).
- Writing replaces the whole book in one transaction, so two windows saving in
  turn cannot leave half of each behind. It is bounded like the app prunes it
  (`prune` in `apps/desktop/src/state/orchestration.ts`): every active link,
  the 50 newest finished ones, and the fan-outs whose links survived (at most
  20). A book over 4 MiB is refused rather than stored.
- Reading answers `{ "stored": bool, "book": {...}, "engineLive": [link ids] }`.
  `stored` is false when nothing was ever saved, so the app moves its local copy
  in once instead of replacing it with an empty book. `engineLive` lists the
  links whose turn this engine is running itself (no app was attached when they
  started); the app does not interrupt those when it connects.
- The save is a merge, not a blind replace, for what the engine writes itself:
  a link with `engine: true` that is live keeps the engine's record (and is
  kept when the app's copy lacks it), a settled one is not taken back to a state
  that is not final, a counter only goes up, and a fan-out of a live link is
  kept. The engine opens and settles those links with writes of one link each
  (`open_link`, `change_link`), in transactions of their own.

The app asks through `_rustcode/data/links/load` and
`_rustcode/data/links/save` (`engine/src/acp/data.rs`); an engine without them
answers `unknown method`, and the app keeps its local copy as before.

## Thread mirror

Beside the store, not in it: `~/.config/rustcode/mirror/` is this computer's
own copy of the threads it reads from other machines (paired machines;
`docs/terminology.md` › Machine). The app already keeps a small
copy in its web view's storage so an offline machine still draws
(`docs/desktop.md` › Several machines); that copy is capped (200 threads per
machine, transcripts of threads opened in the last 30 days, 2 MB in all) and a
wiped web view or a reinstall takes it away. The mirror is the durable one.

```text
mirror/settings.json              the switch and the project opt-outs
mirror/<machine id>/index.json    one entry per thread the machine listed
mirror/<machine id>/threads/<id>.json   the transcript last read from it
```

- **The origin owns the thread.** The mirror is written only from what the
  machine reported to this computer, never edited here, never sent back, and
  read-only in the app (a mirrored thread opens like one on an offline machine:
  *Runs on ‹machine›*, composer disabled). It never moves, changes or deletes
  the original, and it never deletes a mirrored thread either: a thread the
  machine stops listing (deleted there, or the machine wiped) stays.
- **Conflict-free.** A machine is the only writer of its own folder, and writes
  commute. An incoming row replaces the stored one only when it is at least as
  new by the origin's own `updatedAt` (ties prefer the higher stored
  `statusVersion`, then the row's JSON); an incoming transcript replaces the stored one only when its
  `revision` (the time the app read it) is not older. Replaying a read, or
  applying reads in any order, leaves the same files. Two machines never share a
  folder, so the same thread id on two machines cannot collide.
- **Incremental and throttled.** The app sends a machine's list at most every
  five seconds while it changes (only while the machine answers: the rows of an
  away machine are this computer's own copy, not something it said), and a
  thread's transcript at most every two seconds while it changes. The engine
  skips a row that did not change and a transcript whose sha256 fingerprint is
  the stored one, so a repeated read writes nothing. A transcript over 32 MiB
  is not mirrored, and the previous copy stays. Files are written to a
  temporary file and renamed; an `index.json` that cannot be read is kept as
  `index.json.broken` before the next write, so nothing is overwritten blind.
- **Complete, not only what was opened.** While a machine is connected and the
  switch is on, the app also reads each of its threads whose copy is missing or
  older than the thread (`apps/desktop/src/state/mirrorBackfill.ts`): newest
  first, in batches of up to four after the machine's thread list arrives.
  Each pass reads at most 200 threads, and the next connection continues. The
  read is `_rustcode/session/replay` (`engine/src/acp/session_replay.rs`): the
  transcript `session/load` would replay, answered from the machine's history
  file without opening the thread, so nothing starts there and a thread someone
  has open there is not touched. Running threads, threads the app already holds
  and projects left out are skipped; a machine on a release without the method
  is skipped too. Settings › Machines › Thread copies says how many threads have
  their conversation copied so far.
- **What is in a transcript.** The conversation the app drew from the machine
  (messages, tool calls with their output), without attachment bytes. It is not
  the machine's `history.json` byte for byte; it is what a client can read over
  the connection today (see "Not yet" below).
- **Settings › Machines › Thread copies** holds the switch (on by default)
  and **Projects left out**, one folder per line. A thread whose folder is
  one of those, or inside one, is not copied (matched by path components,
  case-insensitively). Turning the switch off stops new copies; what was
  already copied stays and stays readable. Removing a machine forgets its
  pairing and keeps its mirror (delete `mirror/<machine id>` to drop it).
- **Metadata only is not promised here.** Unlike `data.sqlite`, the mirror holds
  message text, because a copy of a conversation is the point. Treat the folder
  as private as `threads/`.

The app drives it through `_rustcode/mirror` on its own engine
(`engine/src/acp/mirror.rs`, `apps/desktop/src/state/machineMirror.ts`), one
method with an `action`: `status`, `setSettings` (`enabled`, `excludedProjects`),
`putList` (`host`, `sessions`), `putTranscript` (`host`, `id`, `cwd`,
`revision`, `transcript`), `list` (optional `host`) and `transcript` (`host`,
`id`). A write while the switch is off is refused with "thread mirroring is
off"; reads always work. An older engine answers `unknown method` and the app
keeps its web-view copy as before.

Not yet: replicating a machine's raw `history.json`, `performance.json` and
usage rows (the mirror holds what `session/load` replays; Statistics reads a
connected machine's totals live over `_rustcode/data/usage` instead); mirroring from a computer that has no app or
terminal client paired with the others (every computer mirrors the machines it
is paired with, so a fleet where each pair is paired both ways holds every copy
on every computer).

When the owner is offline, **Continue here** imports the conversation as a new
thread. A mirror index entry with only a title is insufficient. The original
and its copy can diverge and reconnecting does not merge them.

## Command receipts

An orchestration call that can start a thread or deliver a message
(`start_session`, `message_session`, `fan_out`) may carry a
`client_request_id` (`docs/orchestrator.md` § Retrying a call). The app asks
this store, through `_rustcode/data/receipts/get` and
`_rustcode/data/receipts/put`, *before* it acts, and records the answer right
after the call succeeds. So a retry whose answer was dropped — at the MCP
layer, or because the app restarted — replays the recorded answer instead of
starting or delivering a second time.

- The key is the calling thread plus the caller's `client_request_id`, so two
  threads may use the same key and one caller's key never answers another's.
- `args_hash` is the engine's sha256 of the tool and the call's arguments with
  object keys sorted (`orchestration::args_hash`). The same key with another
  action or another hash is a conflict, not a replay.
- `result_json` is the answer the app gave; nothing else about the call is
  written, so no prompt or message text is here.
- The first receipt under a key stays: a later write under the same key does
  nothing, so a race cannot overwrite what actually happened.
- Only a successful call is recorded. A refusal (the user said no, a busy
  limit) or a failure records nothing, so a corrected call may use the key.

Receipts age out after 7 days and the newest 10,000 are kept, pruned by the
same hourly pass as the telemetry tables (the one table that is not kept).

## Request and protocol telemetry

Three tables record what a turn did on the wire, so a slow or failing turn can
be read back instead of guessed at:

- `provider_requests`: one row per attempt of the built-in harness's own HTTP
  request, retries included. `endpoint_host` and `endpoint_path` are stored
  without the query or fragment, which can carry a key. `error_kind` is a
  short classification (`timeout`, `connect`, `cancelled`, `stream`,
  `http_500`, `rate_limit`, `insufficient_balance`), never the provider's message text. A row is written when the
  attempt ends, so `started_at`, `headers_at` and `finished_at` bound the
  send, the wait for headers and the stream separately, and `latency_ms` is
  the whole attempt — the backoff before a retry belongs to no row. `attempt`
  counts the sends of one request from 1, and each retry is a separate row
  with its own status, bytes and error kind. `provider` is the profile's
  credential provider (`openai`, `claude`, `github-copilot`), else its engine,
  else the profile name; `round` is the turn round the request belongs to,
  zero-based like `operational_events`. Tokens are the ones that response
  reported and stay `NULL` for a side request whose usage is not parsed.
- `harness_rpc_messages`: one row per JSON-RPC request, response or
  notification that crossed RustCode's ACP or Codex stdio boundary.
  `direction` is `harness_to_rustcode` or `rustcode_to_harness`, and
  `message_kind` is `request`, `response` or `notification`. `protocol` is
  `acp` or `codex-app-server`. `byte_size` is the frame's length and `at` the
  moment it parsed (inbound) or was handed to the writer (outbound); a
  response carries the method of the request it answers and, for a request
  RustCode or the harness sent through this engine, how long it took as
  `latency_ms`.

  Streamed text is folded, not stored frame by frame: per flush window
  (about a second) one row stands for every `session/update` notification of
  the same chunk kind (`agent_message_chunk`, `agent_thought_chunk`,
  `user_message_chunk`) and for Codex's delta notifications
  (`item/agentMessage/delta`, `item/reasoning/*Delta`). Its `byte_size` is
  the total, and its `payload_json` is metadata that is there even with
  payload capture off: `{"coalesced": <frames>, "update": "<chunk kind>",
  "bytes": <total>}`. Every other message gets a row of its own. The
  recorder batches rows and writes them to the store about once a second, a
  full 128-row buffer, or when the harness stops, so a locked store cannot
  stall a turn; a buffer over 4096 rows drops them and logs the count.
- `operational_events`: a small allowlisted projection for an agent to read,
  with a per-thread `sequence` the store assigns (the cursor a reader pages
  with) and safe, bounded fields only.

The projection is written from the same `operational_event` call that writes
`debug.log` (`engine/src/logger.rs`), off the caller's path and only when the
event has an owning thread. **Only these events are projected**, with the
fields listed; every other event and field stays in `debug.log`:

| event | fields kept |
| --- | --- |
| `turn.start` | `wakeup`, `tool_rounds`, `segment_rounds`, `segment_limit`, `total_round_limit` |
| `turn.finish` | `completed_task`, `tool_rounds`, `content_bytes`, `cancelled`, and the scalar members of `metrics` |
| `turn.performance` | the scalar members of `performance` (wall, model, tool and user-wait times, tokens, rounds, calls) |
| `turn.stream_retry` | `attempt`, `output_phase`, `reason` (never `error`) |
| `turn.stream_recovery` | `attempt`, `kind`, `partial_content_bytes`, `outcome` |
| `turn.budget_exceeded` | `limit`, `tool_rounds`, `elapsed_secs`, `tokens_used`, `failed_mutations`, `segment_rounds`, `segment_limit`, `total_round_limit`, `continuation` |
| `turn.recovery_decision` | `round`, `source`, `decision`, `reason`, `loop_recovery_attempts`, `reasoning_recovery_attempts`, `no_progress_streak` |
| `tools.batch.finish` | `count`, `requested`, `executed`, `deferred`, `queued`, `auto_executed`, `successes`, `failed`, `pending`, `changed_paths` |
| `command_guard.violation` | `rule`, `action` (`deny` or `rewrite`), `harness`; written directly by the command guard (`docs/command-guard.md`), never any command text |
| `context.compaction` | `trigger`, `mode`, `before_tokens`, `after_tokens`, `reclaimed_tokens`, `count`, `history_tokens`, `budget`, `messages_considered`, `summary_generated`, `originating_path`, `deterministic_record` |
| `computer_use.action` | `tool`, `app` (bundle id), `outcome` (`ok` or `failed`), `remote_machine`, `screenshot` (a file in the thread's `artifacts/computer/`, only with `keep_screenshots`) |
| `harness.reaped` | `harness`, `native_session_id`, `reason` (`idle`, `memory` or `cap`), `idle_ms`, `work_in_flight`, `pressure`, `live` |
| `harness.resumed` | `harness`, `native_session_id` |
| `harness.turn_silent` | `harness`, `native_session_id`, `timeout_ms` |
| `stop.received` | `attempt`, `via` |
| `stop.delivered` | `attempt`, `via`, `route`, `active` |
| `stop.harness_cancel` | `harness`, `attempt` |
| `stop.harness_stopped` | `harness`, `attempt`, `outcome`, `elapsed_ms` |
| `subagent.spawn` | `agent_id`, `parent_id`, `agent_type`, `context_inheritance`, `inherited_messages` |
| `subagent.finish` | `agent_id`, `status`, `reason`, `rounds` |
| `thread.wake` | `delegates`, `finished`, `failed`, `asking`, `stalled` (a wake turn: the app telling an orchestrator what its delegates did; counts only, issue 3649). The turn's tokens and cost are on its `turns` row: the first turn of that `thread_id` that starts at or after the event's `at` |
| `thread.limit_switch` | `from_harness`, `from_model`, `to_harness`, `to_model`, `reason` (a delegate moved to another provider at a usage limit, #3392) |

Numbers and booleans are kept as they are, strings are clipped to 96
characters, and an allowlisted object keeps its scalar members only — arrays
(dropped) can name paths with user content, and a provider's error text is
never in the list. The insert bounds the fields object at 8 KiB as well.

**These are protocol messages, not provider traffic.** An external harness
(Claude Code, Codex, Gemini CLI, OpenCode, Pi) is a separate process that owns
its own model login and its outbound provider HTTP; RustCode sees only the
messages that harness sends it. Nothing in these tables is a copy of an
external harness's provider request or response, and no column should be read
as one.

### Captured payloads

Metadata is always recorded; payloads are opt-in, and off by default:

| config key | default | what it adds |
| --- | --- | --- |
| `capture_provider_payloads` | `false` | `provider_requests.request_payload_json` (the serialized request) and `response_summary_json` (a summary, never the raw successful stream) |
| `capture_harness_rpc_payloads` | `false` | `harness_rpc_messages.payload_json` |

`telemetry_retention` (default `"forever"`, or a number of days) is separate
from those two: it only bounds raw protocol rows, never structured rows
("Nothing is deleted by default"). It is global only.

`debug_verbose_network_logging` is a separate flag for `debug.log` output and
does not turn any of this on. Project configuration cannot enable either key:
capturing payloads is a choice about the user's own data, so it is global
only, like skill roots.

The app writes both keys from Settings › Diagnostics › **Record request bodies**
through `_rustcode/config/telemetry` / `_rustcode/config/telemetry/set`
(`engine/src/acp/telemetry.rs`), which edits only these two keys and leaves the
rest of `config.toml` as it was. The engine reads them from the config it
started with, so a change applies after it restarts (the row offers that
directly); the terminal keeps using the keys by hand.

Every payload is redacted and clipped before it is written
(`engine/src/data_store/redact.rs`):

- A value under a key naming a credential — case-insensitive, separators
  ignored, matching `authorization`, `api_key`, `apikey`, `token`, `secret`,
  `credential`, `password`, `cookie` — is replaced with `[redacted]` at any
  depth. The match is deliberately broad, except that a number, `true`/`false`
  or `null` under such a key is kept: `max_tokens` and `input_tokens` are counts,
  and a secret is never a bare number.
- Any `Bearer <token>` inside a string is replaced.
- The result is clipped to the cap below while staying valid JSON: long
  strings are cut, array items and object entries are dropped, and the drop is
  marked (`__truncated` in an object, a `[truncated]` item in an array).
  `payload_truncated` says a row was clipped.
- `redaction_version` records which rules were applied (0 when the row holds no
  payload), so a rule change is visible in the data.

Caps: 64 KiB per provider payload, 16 KiB per RPC message, 8 KiB per
`operational_events` fields object. A caller that sends more is clipped at the
insert, so a mistake cannot write past the cap.

### Retention

A pass runs at most once an hour, from the store's open path: every writer
opens the store. Structured rows are never deleted; see
"Nothing is deleted by default" above for the policy, and
`telemetry_retention` in `config.toml` for the raw-row window.

- streaming-delta bodies and status-ping payloads are dropped on every pass;
- only when `telemetry_retention` is a number of days: payload columns of raw
  rows older than 7 days are set to `NULL` (the metadata row stays) and raw
  protocol rows older than that number of days are deleted; the default
  `forever` does neither;
- command receipts older than 7 days are deleted, then the oldest until at
  most 10,000 are left: they exist to make a retry safe for a while, not to
  keep history (`COMMAND_RECEIPT_RETENTION_DAYS`, `COMMAND_RECEIPT_MAX_ROWS`);
- only when `telemetry_retention` is a number of days: if the raw tables hold
  more than 256 MiB of payload together (estimated as the summed length of the
  payload columns), payloads are dropped first and the oldest raw rows only
  after that;
- the WAL is checkpointed (`PRAGMA wal_checkpoint(TRUNCATE)`), and freed pages
  are reclaimed with `PRAGMA incremental_vacuum` only when the database already
  vacuums incrementally — turning that on for an existing file needs a full
  `VACUUM`, which is not something a background pass starts on a user's store.

Every write logs and returns: a locked or full store cannot fail a turn.

The inserts are the API other modules call: `record_provider_request`,
`record_rpc_message`/`record_rpc_messages` (one transaction for a batch) and
`record_operational_event` (which returns the per-thread sequence). The
built-in harness's provider hook is in `network/stream_request.rs` and the
harness RPC hook in `harness/rpc_capture.rs`.

## Writers

Two hooks, both chosen so no new code sits in a turn's critical path:

- **The built-in harness** writes one turn beside `track_usage`
  (`network/turn/finish.rs`), with the tool calls it made after its last user
  message. `usage_stats.json` is still written, so nothing that reads it
  changes.
- **An external harness** writes one turn when its prompt returns
  (`harness/session.rs`). Its `usage_update` is a session total, so the store
  keeps the growth over the last total the same *session series* reported — a
  `usage_cursors` row keyed by thread, harness and series, where the series is
  the harness's native session id and the account it ran as. It is written in
  the same transaction as the turn, under `BEGIN IMMEDIATE` so a concurrent
  writer cannot leave it with a read snapshot it may no longer upgrade.
  The first committed live turn for a thread and start time wins. Replaying
  that completion leaves both the stored growth and the current cursor
  unchanged, even after a session restart. Backfill summaries are replaced
  on the first live write.

  The summed rows are not the baseline: after a restarted harness that sum
  stays above the running total, and every later turn would be recorded whole
  again (#3169). A turn that reports the same total as the one before it
  records zero, which is what a failed turn that changed nothing gets. A
  series the store has not seen (a restart, a harness switch, another account)
  reports a whole session total, which is that turn's. Within one series only
  every reported counter dropping together — or the series changing — is a
  restart; a single counter that dipped (a rotated or truncated log, a missing
  account directory) records zero and keeps the higher cursor, instead of
  re-counting a session whose other counters say never restarted. No counter
  ever records a negative number.

  A thread recorded before cursors existed (an older release, or a backfill)
  has no cursor to read. Its rows are summed, and the lower of that sum and the
  current reading is used as the baseline, because the sum can already be
  inflated: the first turn after the release counts nothing it had already
  counted rather than adding one more whole total on top. The cost is a
  restart that happened between those rows and this reading, which is not
  counted; that undercounts one turn instead of double counting a session. The
  rows themselves are left alone (see "What the store does not repair").

  Not every harness reports tokens there: Claude Code and Pi send only the
  context gauge (`used`/`size`), which is not a token count and is never
  summed. Their real counts come from their own session logs, read off the
  async runtime at turn end (`engine/src/harness_usage.rs`):

  | harness | log | taken |
  | --- | --- | --- |
  | Claude Code | `<CLAUDE_CONFIG_DIR, ~/.claude and ~/.claude-*>/projects/<slug>/<native id>.jsonl`, every one that holds the session | `message.usage` of `type: assistant` lines, deduplicated by `message.id` because one message spans several lines |
  | Pi | `~/.pi/agent/sessions/<dir>/<started>_<native id>.jsonl` | `message.usage` of `type: message` lines, including its own USD cost |

  Only numbers are read: token counts, cost, timestamps, message and model
  names. Nothing is stored but the numbers, files over 512 MiB and lines over
  8 MiB are skipped, unparseable lines are ignored, and a missing log leaves
  `NULL`.

Every write logs and returns: a full disk or a locked database cannot fail a
turn.

## Backfill

On first open the store scans the thread folders once, on a background thread
at engine start (`threads::index::warm` has a sibling), and writes a `threads`
row for every thread from `metadata.json`, `title.txt`, `workspace.json` and
`harness.json`, plus one summary turn per external thread with
`status = 'backfill'`. The summary's tokens come from the harness's own log
when it has one, else from the session totals in its `usage_update`; its cost
is the harness's reported USD cost, else the log's. The pass carries a
version (`store_meta.backfill_version`); a later release that can read more
runs it again and rewrites only rows still marked `backfill`, so a live turn
is never overwritten and a refreshed summary is never added twice.
`rc usage` and `rc data` run the same pass if they are the first
thing to open the file.

A second one-time pass runs at engine start, before the first session list
is read (`threads::parent::ensure_ready`): it records the parent of threads
delegated before that record existed, reading each thread's first
`From thread “…” (agent):` heading (a byte scan; only a match is parsed) and
writing `metadata.json`'s `parent`, then marks itself done with
`store_meta.thread_parents_version`. It changes no transcript and calls no
model; after the first run it reads that one row and returns.

The backfill cannot invent per-turn history for threads that ran before this
release: an external thread gets one summary turn, a built-in thread gets a
thread row and no turns. It also carries each thread's recorded parent
(`metadata.json`) into `threads.parent_id`/`parent_title`, so a usage read can
roll delegates up without the app's session list; bumping the backfill version
refreshes those columns for existing rows.

## What the store does not repair

Rows written before migration 6 can hold a whole session total where one
turn's growth belongs (#3169). No pass rewrites them. A row does not say
whether it is a growth or a total, so recomputing each row as the difference
from the previous one would undercount the rows that are already right, and
the harness logs cannot stand in: `harness.json` keeps only the thread's
*current* native session id, so the logs of earlier sessions cannot be found
from the store, and a log's per-message usage carries no turn boundary. New
turns are exact from the first turn after the upgrade, and `usage_cursors`
keeps them exact from there.

## Reading

`rc data query "<sql>"` runs one statement through a read-only
connection (`SQLITE_OPEN_READ_ONLY`, `PRAGMA query_only = ON`), with `ATTACH`
disabled, a progress handler that stops a query after two seconds, and at most
1000 rows. Writes, `ATTACH`, a second statement and reads of another database
file are refused. `rc data schema` prints the tables and view.

### Paging through turn activity

Migration 27 adds `turn_activity` for `rc data query` and MCP `query_data`.
Run this on each selected machine. Replace zero with the last returned
`turn_id` for the next page. Keep the same filters and a separate cursor per
machine. IDs are local to the current store. Pages are live reads.

```sql
SELECT * FROM turn_activity WHERE turn_id > 0 ORDER BY turn_id LIMIT 100
```

Each stored turn appears once with raw counters and reported USD cost.
Project comes from the current thread record. The three observed counts
cover retained same-thread events from turn start up to but excluding finish.
HTTP retries count sends after the first attempt. Stream retries count
`turn.stream_retry` events. Keep them separate as one recovery can involve
both. Compactions count recorded operations including failures. Zero means
no matching event remains, even if a harness never reported these events.
Time alone cannot establish cause. Counts are NULL for overlapping turns
within a thread, missing or nonstandard bounds, nonpositive durations,
background usage and backfill summaries. No event adds tokens or cost.

## CLI

```console
rc usage                 # tokens per harness and model, all turns
rc usage --group-by day --since 2026-11-01  # daily totals across time
rc usage --since 2026-11-01 --json
rc usage --limits        # live subscription plan windows and pace forecasts
rc usage --pull-requests  # merged share, CI failures, cost and tokens per merged PR
rc usage --pull-requests --prices prices.toml  # plus a labelled cost estimate
rc data query "SELECT * FROM daily_usage ORDER BY day DESC LIMIT 7"
rc data query "SELECT * FROM daily_compactions ORDER BY day DESC LIMIT 7"
rc data schema
rc data stats            # rows and bytes per table
```

`rc usage` reports tokens and a cost for every turn, in USD. `cost_usd` (in
`--json`) is only what a harness reported. `best_cost_usd`, which the table
shows, adds what RustCode worked out for the other turns, and is the sum of
whichever of these parts a row has:

- `reported_cost_usd`: the harness's own number.
- `rebuilt_cost_usd`: the difference between two session totals, for Claude
  Code turns from before RustCode counted each turn on its own.
- `estimated_cost_usd`: the turn's tokens at API list prices. It also replaces
  a reported `$0` on a Claude Code turn that answered: its cost meter restarts
  with its process.
- `rough_cost_usd`: what similar turns cost, for a turn with no usable token
  counts, or list prices where a harness does not say if its input holds the
  cached part.

`turns_without_best_cost` counts the turns none of these could answer for.
`≈` marks a cost with any part that is not reported, and the table's
`fresh input` column is `uncached_input_tokens`: input without the cached part
Codex and `rustcode` count in it. These figures are worked out on each read
(`rustcode/engine/src/data_store/estimates.rs`,
[ADR 0016](adr/0016-usage-estimates.md)); the store and `rc data query` keep
the raw values. The answer counts missing data per column:
`turns_without_input_tokens`, `turns_without_output_tokens`,
`turns_without_cached_tokens`, `turns_without_cache_write_tokens`,
`turns_without_any_tokens` (any of the four missing), and
`turns_without_cost`. `turns_without_tokens` is the older, narrower count of
turns where **both** input and output are missing. A row with no token counts
prints `—`, not `0`, and the last row totals the table; a total summed from
only the turns that reported a column is marked partial. `rc storage
usage` is a different command: it reports disk space, and lists `data.sqlite`
among the stores.

## For agents

Three orchestration tools (v4 and v6, `docs/orchestrator.md`) read the store
for an agent in a thread, forwarded through the app like `list_sessions`:

| Tool | Args | Answer |
| --- | --- | --- |
| `thread_usage` | `{ since?, group_by?, project?, thread_id?, sections? }` — `group_by` is `harness` (default), `model`, `day`, `day_model`, `model_effort`, `project`, `thread`, `turn`, `account` or `machine`; `since` is `YYYY-MM-DD` or `YYYY-MM`; `project` is an absolute path; `thread_id` restricts the answer to one thread within the allowed project scope; `sections` names `timing`, `failures`, `delivery` and/or `tokens` (below) | `{ group_by, since, project, scope, rows, totals, truncated, note }`, each row with input, output, cached and cache-write tokens, `cost_usd` (reported only), `best_cost_usd` and its parts (above), `uncached_input_tokens`, `turns_without_best_cost`, `turns`, `turns_without_tokens`, `turns_without_any_tokens`, `turns_without_input_tokens`, `turns_without_output_tokens`, `turns_without_cached_tokens`, `turns_without_cache_write_tokens`, and `turns_without_cost`; a group that reported nothing keeps `NULL`, never a `0`, and a thread row also carries its `model` and `model_harness` (only when every turn ran the same harness and model, else `NULL`), `parent_id` and `parent_title` |
| `query_data` | `{ sql, limit? }`, one read-only statement, at most 1000 rows | `{ columns, rows, truncated }` through the guards above; its description lists the tables and their key columns, including `thread_links`, `provider_requests`, `harness_rpc_messages` and `operational_events`, so an agent needs no extra call |
| `read_activity` | `{ session_id, after?, limit?, order? }` — `limit` 1..200 (default 50); `order` is `oldest` (default) or `newest`; pass `next` as `after` with the same order | `{ session_id, items, next, has_more, last_provider_error }`, one merged time-ordered list: `{ source: "event", at, type, fields }`, `{ source: "provider_request", at, provider, model, status_code, latency_ms, error_kind, input_tokens, output_tokens, cached_tokens, attempt }` and `{ source: "rpc_message", at, direction, kind, method, latency_ms, byte_size }`. Items are ordered by `(at, source, row id)`; `next` encodes the last one, so pages join with no gap and no repeat. Payload columns (`request_payload_json`, `response_summary_json`, `payload_json`) are never selected |

## Timing, failures and delivery

`thread_usage` with `sections` answers what a turn's wall time hides (issue
4858). A turn's `duration_ms` is elapsed time, not compute: queueing, waiting
for a person, retries, backoff, a sleep and a reconnect all sit inside it, so
one 10 h 54 m turn and one 2 min turn are not the same kind of "duration" and
an average over both means nothing.

- **`timing`** reports `wall` and the work measured inside it (`model`,
  `tools`, `to_first_token`) as `{ sum_ms, p50_ms, p95_ms, p99_ms, sample }`,
  with `wall_missing` beside it. Percentiles are nearest rank. `unmeasured` is
  `wall - model - tools`: the queueing, waiting, backoff, sleep or reconnect
  that no phase recorded — reported as the rest of the wall time, never as
  idle time. `cumulative_ms` adds every turn's wall time; `elapsed_union_ms`
  is the span the turns really cover, with `elapsed_turns` saying how many
  spans that came from, so turns that ran at the same time count once there
  and twice in the sum. `outliers` keeps the slowest turns as traces. When
  grouping by model, `model_name` holds its name; `model` holds timing.
- **`failures`** splits tool calls by class — `ok`, `nonzero_exit` (the
  command exited non-zero, which a caller often expects), `timeout` (exit 124
  or 137), `rejected` (a person or the command policy refused it), `cancelled`
  (the turn was interrupted), `error` and `unknown` — and keeps each call's own
  identity beside its class: `tool`, plus `server:`, `command:` and
  `harness_tool:` when the store recorded them. A call whose turn was not
  recorded is left out rather than guessed at.
- **`delivery`** counts linked pull requests against completed turns, deduped
  by repository and number, so a thread that names the same pull request twice
  counts once. `delivery.pushed` and `delivery.answered` are `unknown`: the
  store keeps an answer as text and does not record a push. `delegation`
  counts the child threads RustCode started; `harness_native_subagents` is
  `unknown`, because no harness reports how many subagents it started. A pull
  request hangs off a thread, not a day, so `group_by: "day"` answers the
  note instead of a row.

- **`tokens`** keeps each harness's raw counters exactly as it reported them
  and answers the normalized ones beside them (issue 4855, and
  `docs/harness-usage.md` for the per-adapter audit): `uncached_input`,
  `cached_read`, `cache_write`, `output` and `reasoning`, each a number,
  `"unknown"` or `"not_applicable"`, with `counted`, `unknown` and
  `not_applicable` counting the turns behind each one and `reasons` saying why
  a counter had no value. The point is comparability: Codex's `input` already
  holds its cache reads and Claude Code's does not, so adding the raw columns
  from both counts those reads twice. `semantics` carries the per-harness
  table, and an adapter the table does not name is unverified on every field,
  so its uncached input is `unknown` rather than a guess. Three costs sit
  apart and are never merged: `cost_usd` is what a harness reported,
  `estimated_api_equivalent_usd` is `prices.toml`'s rates (the shipped list
  prices when there is no such file) applied to the normalized counters (`"unknown"` with `unpriced_models` when the file does
  not price a model, or `unpriced_no_counters` when the counters are missing),
  and `billed_usd` is `"unknown"` because the store records no charge.
  `pricing` says where the rates came from and when they were read.

`group_by: "model_effort"` groups turns by harness, resolved model and recorded effort; an empty effort means it was not recorded. Pull requests cannot be attributed to one turn's effort, so delivery is not grouped this way.

Settings › Statistics › Compare defaults to this grouping. Use **Group by**
to switch Summary and Tokens to account, project or recorded machine for
the same period and machine scope. These match the corresponding
`thread_usage` groups on each source computer. Identical labels on different
computers stay separate. A single label on one computer can span harnesses.
Recorded machine is turn metadata and may differ from the computer that
answered. CSV and JSON include the selected label and source computer, so
review account names and project paths before sharing. Switch back to
**Model and effort** for Delivery.

Compare shows provider-reported input, output and cached input,
harness-reported cost, estimated API-equivalent value, summed turn time and
turn counts. The estimate uses each machine's versioned catalog and normalized
counters, shows the catalog source and date, and marks missing counters or
unpriced turns as partial. It is not billed spend. Input and cached input can
overlap depending on the harness. A partial value excludes turns missing
that field; a missing value is not zero. The cost is not necessarily a bill,
and concurrent turn durations can overlap. Account quota observations and
completed tasks cannot be attributed to these model rows. The Compare view can
export its displayed groups as CSV or JSON, with the selected period, machine
scope, coverage, catalog dates, missing counts and truncation. Each responding machine has a receipt time on the
viewing computer. Compare flags responses at least 30 seconds old using
the Settings cache threshold. Exports include UTC receipt times and stale
flags at export time in `freshness`. A refresh failure leaves the prior
receipt time intact. These times do not measure provider sync lag. Exports omit prompts, source content and the
catalog source text. CSV prefixes spreadsheet formula-like text with an apostrophe.

`thread_id` (also `rc usage --thread ID`) applies to both the usage rows and their sections before aggregation. Filtered requests do not return delivery, which is recorded on a thread rather than an individual turn. A paired reader rejects a response that does not confirm the requested thread, including from an older peer.

In Settings › Statistics › Threads, click a turn count to inspect that
thread’s own turns on the machine that ran them. Older and Newer page
through five records at a time. Click the count again to collapse.
The ranking includes delegate activity and can include estimated costs.
The details use raw stored token counters and harness-reported cost only.
Input can include cached tokens and output can include reasoning tokens.
A dash marks an unavailable value. The model can fall back to the selected
model when the harness did not report one. The detail query requires a
machine with migration 25. With migration 26 the cost column also shows
the USD source and any original session reading. Session readings may
repeat or reset and are excluded from turn totals. Migration 27 adds
observed HTTP retries, stream retries and compactions from `turn_activity`.
Zero means no retained event matched. A dash indicates an unknown count,
including when turns overlap in the same thread. Older machines show the
available details without the event column. With migration 28 the model
column also shows turn tokens or cumulative session tokens and session
reasoning when the provider supplies them. A session reading can repeat or
reset. Never add it to turn counts. See [provider totals](harness-usage.md#provider-totals).

`group_by: "turn"` (also `rc usage --group-by turn`) returns one row per stored turn, including its thread, start and finish, harness, requested and harness-reported model, effort, account, machine and status. Empty metadata means it was not recorded. Migration 25 adds
`requested_service_tier`, the value sent in Codex `turn/start` after model
fallback. A Fast preference can result in a `default` request. The tier
does not confirm provider execution speed or a charge. An omitted tier,
manual compaction, older records and other adapters (Claude Code, Gemini CLI,
OpenCode, Pi, Antigravity and the built-in harness) have NULL in SQL and
an empty tier in grouped turn rows. Request the `tokens` section for normalized counters, their coverage and estimated API-equivalent value; `timing` supplies measured duration and missing counts. Pull requests cannot be attributed to an individual turn, so `delivery` returns no turn rows. The usage rows are capped at 1,000 and `truncated` reports when more exist; totals cover only the returned rows.

`group_by: "account"` and `group_by: "machine"` answer where the tokens were
spent rather than who ran them: a turn's own `account` and `machine`, with an
empty string for a turn recorded before either. They exist so coverage — how
many turns have no cost, no input count, no cache-write count — can be read
per account and per machine as well as per harness, model, project and day.

Every section states its coverage: `timing.coverage` counts the turns read,
the ones with a duration and the ones without, so a turn recorded before phase
timing is refused a percentile rather than defaulted to `0`; `tokens` counts
the turns behind every counter the same way.

They are reads, so none asks the user. They follow **Let agents read threads
in other projects** (Settings › Delegation, on by default), because the store
crosses projects and holds thread titles and paths:

- With it on, `thread_usage` covers every project, or the one `project` names.
- With it off, `thread_usage` is scoped to the calling thread's project even
  when another project is asked for, and a request naming another project is
  refused.
- `query_data` needs it on: SQL cannot be narrowed to one project safely (a
  join, a subquery, a view), so with the setting off it answers `not_allowed`
  and names the setting.
- `read_activity` applies the same reach `read_session` does: any project
  while the setting is on, this project's threads otherwise. It is a read, so
  it asks no approval, and it refuses the calling thread itself, which has its
  own transcript.

Because `query_data` is refused while that setting is off, `thread_links` (and
its `body`, which carries a link's message and answer) does not widen what a
caller can read: with the setting on, the caller could read those threads
anyway.

A shell has the same data without an app: `rc usage` and
`rc data query`. The engine answers the app through
`_rustcode/data/usage` (whose `sections` carry the four above),
`_rustcode/data/query` and `_rustcode/data/activity`
(`engine/src/acp/data.rs`).

## Not in this store

Prices (only a cost a harness reports is kept), message text, tool arguments
and output, and per-turn history for turns recorded before this file existed.
Opencode reports no token counts RustCode can read, so its turns keep `NULL`
tokens and only its reported cost. Payloads are kept only when captured and
only for 7 days; an external harness's provider HTTP is never visible here at
all ("Request and protocol telemetry"). Live external tool calls measure
duration from announcement to the first completed or failed status; Codex command items use their reported `durationMs` when
available. Session-load replay is not timed. Shell command names retain only
the first program (peeling shell, environment and priority wrappers), never
arguments. `tool_command_time_daily` groups calls and time by command name;
older calls keep NULL durations and names. A turn's `tool_time_ms` is recorded
when the caller measured it. For an external harness it is the union of its tool
calls' spans (overlapping calls count once) and `model_time_ms` is the rest of
the turn's `duration_ms`, which the Thread info panel divides output tokens by
for a turn it did not watch; both stay NULL when a call has no start or end.
