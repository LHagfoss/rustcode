---
name: rc-cli
description: Use the rc CLI from a RustCode thread shell for status, threads, delegates, pull requests, terminals, secrets, usage, data queries, and feedback without MCP context cost.
triggers: rc cli, rc status, rc thread, rc pr, rc tools, rc terminal, rc secret, rc feedback
keywords: rc, cli, threads, delegates, pull requests, merge, terminal, secret, usage, data, feedback
---

# RustCode CLI (`rc`)

Inside a RustCode thread shell, `RUSTCODE_THREAD_ID`, `RUSTCODE_ORCHESTRATOR_SOCKET`, and `RUSTCODE_THREAD_CREDENTIAL` are set automatically. Every `rc` command below runs through the same validation and user approval flow as MCP, with zero schema cost in context.

## Context & discovery

- `rc status --json` — current thread id/title/status, cwd, git branch, bridge and server state
- `rc tools list` / `rc tools show <name>` / `rc tools call <name> '<json>'` — inspect or invoke any orchestration tool
- `rc config harness list` — installed harnesses, sign-ins, named accounts, and default

## Threads & delegates (`rc thread` or `rc threads`)

- `rc thread list [--all] [--limit 20] [--json] [--fields id,title,status]`
- `rc thread search <query> [--all] [--json]`
- `rc thread path [self|<id>]` — on-disk thread directory (`history.json`, `logs/`)
- `rc thread read [self|<id>] [--last-turns N] [--offset N] [--json]`
- `rc thread spawn --prompt <text|-> [--title T] [--harness H] [--model M] [--account A] [--worktree|--no-worktree] [--standalone] [--request-id KEY] [--json]`
- `rc thread tell <id> <msg|-> [--steer] [--wait-reply] [--request-id KEY] [--json]`
- `rc thread wait <link_id>... [--all] [--timeout S] [--json]`
- `rc thread status [<id>] [--json]` — delegates' branch, PR, checks, idle time
- `rc thread stop <id>` — interrupt another thread's active turn
- `rc thread compact [self|<id>] [--resume]`
- `rc thread settle|unsettle|review|pin|unpin (--self|<id>...)` · `rc thread rename self <title>`

## Pull requests, terminals, secrets & telemetry

- `rc pr list [--state open|closed|merged|all] [--json]`
- `rc pr link <n>` / `rc pr unlink <n>` / `rc pr status`
- `rc pr merge-when-green (<n>|--thread <id>) [--timeout S]`
- `rc terminal start <name> -- <cmd>` · `wait <name> --contains <text>` · `output <name>` · `stop <name>`
- `rc secret request <NAME>... --reason <why> --file <.env>` — private form; value never enters chat
- `rc usage [--since YYYY-MM-DD] [--pull-requests] [--json]`
- `rc data query "<sql>"` · `rc data schema`
- `rc feedback "<note>" --category bug|ux|cli|performance` · `rc feedback list`
