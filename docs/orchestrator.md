# Orchestrator v2

Builds on orchestration M1 ([cross-session-orchestration.md](architecture/cross-session-orchestration.md)):
the engine offers orchestration tools to an agent, forwards each call to the
client as a `_rustcode/orchestration` request, and the client (which hosts the
threads) checks the rules, asks the user, and carries the call out. v2 adds
worktree threads, thread status, starting threads on any harness, fan-out,
per-turn checkpoints, and the same tools for external harnesses.

Long, multi-step work (an objective) runs as a workflow run whose starting
thread coordinates it: [ADR 0009](adr/0009-objectives-and-coordination.md).

## Contents

- [Worktrees, thread status, pull requests, and checkpoints](orchestrator/threads-and-worktrees.md) — [Worktree threads](orchestrator/threads-and-worktrees.md#worktree-threads), [Thread status](orchestrator/threads-and-worktrees.md#thread-status), [Linked pull requests](orchestrator/threads-and-worktrees.md#linked-pull-requests), [Checkpoints](orchestrator/threads-and-worktrees.md#checkpoints) and [No app attached](orchestrator/threads-and-worktrees.md#no-app-attached)
- [Orchestration tools v2 and waking parent threads](orchestrator/tools-v2-and-waking.md) — [Orchestration tools v2](orchestrator/tools-v2-and-waking.md#orchestration-tools-v2), [Retrying a call](orchestrator/tools-v2-and-waking.md#retrying-a-call), delegate access/presets/switching/forks, [Waking a parent thread](orchestrator/tools-v2-and-waking.md#waking-a-parent-thread) and [Live delegate status](orchestrator/tools-v2-and-waking.md#live-delegate-status-and-status-issue-3651)
- [Orchestration tools v3–v17](orchestrator/tools-versions.md) — [v3](orchestrator/tools-versions.md#orchestration-tools-v3) through [v17](orchestrator/tools-versions.md#orchestration-tools-v17-one-way-messages): fan-out, PR tracking, projects, paired machines, [Worktree handoff](orchestrator/tools-versions.md#worktree-handoff), one-way messages and user threads
- [External harnesses and orchestrator context](orchestrator/external-and-context.md) — [External harnesses as orchestrators](orchestrator/external-and-context.md#external-harnesses-as-orchestrators), [Capabilities added](orchestrator/external-and-context.md#capabilities-added), [Keeping an orchestrator's context small](orchestrator/external-and-context.md#keeping-an-orchestrators-context-small), [Private secret requests](orchestrator/external-and-context.md#private-secret-requests), [Relocating a project through MCP](orchestrator/external-and-context.md#relocating-a-project-through-mcp) and [Read and replace thread to-dos](orchestrator/external-and-context.md#read-and-replace-thread-to-dos)
