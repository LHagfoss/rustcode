# What each harness's usage counters mean

Every harness reports the token counters of its own provider, and those
counters do not agree on one point that matters: whether `input` already
counts the cache reads. Summing the raw columns of two harnesses that answer
that differently counts the same cache reads twice, which is what the audit
behind issue 4855 found in one install: 557.86M input beside 3.476B cache
reads, and 886 of 2339 turns with no cost at all.

RustCode keeps the raw counters exactly as the harness sent them (`turns`:
`input_tokens`, `output_tokens`, `cached_tokens`, `cache_write_tokens`,
`reasoning_tokens`, `cost_usd`) and reads them through the table in
`rustcode/engine/src/data_store/usage_norm.rs`. A counter a turn has no value
for stays NULL, and a NULL is never a zero: `thread_usage` with
`sections: ["tokens"]` reports each normalized counter as a number,
`"unknown"` (the harness reports this counter and this turn has none) or
`"not_applicable"` (the harness has no such counter), with the reason beside
it.

## The audit

| Harness | Where the numbers come from | `input` counts | `cached_read` | `cache_write` | `reasoning` | `cost_usd` |
| --- | --- | --- | --- | --- | --- | --- |
| `rustcode` (this app's own network harness) | the provider's `usage` on each answer, normalized into one prompt total | uncached input **+ cache reads + cache writes** | reported | reported | reported when the provider splits it out of `completion_tokens` | only when the provider sends a USD amount |
| `codex` | Codex's `tokenUsage.total` | uncached input **+ cache reads** | reported | none: Codex has no such counter | not read | never |
| `claude-code` | the harness's own session log, one `message.usage` per assistant line, deduplicated by `message.id` | uncached input only | reported | reported | not in the log | `costUSD` when the log carries it |
| `pi` | the harness's own session log, one `usage` per response | uncached input only | reported | reported | not in the log | `cost.total` when the log carries it |
| `gemini-cli`, `antigravity`, `opencode` | the agent's `usage` on its `session/prompt` answer | unverified: the agent passes its provider's counters through and does not say | reported when sent | reported when sent | not read | never |
| any other ACP agent | the same | unverified | reported when sent | reported when sent | not read | never |

What is never done: a harness that reports no counter is not recorded as `0`,
a turn with no counts keeps NULL, and nothing in the store is priced by
RustCode — a `cost_usd` is only ever an amount a harness reported.

## Reading two harnesses together

- `uncached_input` is the only input figure that can be added across
  harnesses: it is the number of prompt tokens the model had not seen before,
  after subtracting whatever the harness's own `input` already contains.
- `cached_read` and `cache_write` are separate from it and separate from each
  other. A harness with no cache-write counter answers `not_applicable`, which
  is a different answer from a turn that wrote nothing.
- `reasoning` is a split of `output`, so a total that adds the two counts
  reasoning twice.
- Cost: a harness that reports `cost_usd` may be a subscription, in which case
  the number it reports is not a per-turn charge. Nothing merges a reported
  cost with an estimate.

## Adding a harness

Add its row to the table above and to `semantics()` in `usage_norm.rs` in the
same change. An adapter that omits it is read as unverified: its uncached
input is `unknown` and the section still reports its raw counters, which is the
honest answer for a counter whose meaning nobody has checked.
