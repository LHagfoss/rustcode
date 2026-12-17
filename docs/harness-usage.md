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
| `codex` | Codex's `tokenUsage.total` (missing counters stay unknown) | uncached input **+ cache reads** | reported | none: Codex has no such counter | session reading only | never |
| `claude-code` | the harness's own session log, one `message.usage` per assistant line, deduplicated by `message.id` | uncached input only | reported | reported | not in the log | `costUSD` when the log carries it |
| `pi` | the harness's own session log, one `usage` per response, deduplicated by nonempty entry ID within the file | uncached input only | reported | reported | not in the log | `cost.total` when the log carries it |
| `antigravity` | the agent's `usage` on its `session/prompt` answer | uncached input only: its turns often cache more than their whole input | reported when sent | reported when sent | prompt thought count when sent | never |
| `gemini-cli`, `opencode` | the agent's `usage` on its `session/prompt` answer | unverified: the agent passes its provider's counters through and does not say | reported when sent | reported when sent | prompt thought count when sent | never |
| any other ACP agent | the same | unverified | reported when sent | reported when sent | prompt thought count when sent | never |

What is never done: a harness that reports no counter is not recorded as `0`,
a turn with no counts keeps NULL, and nothing in the store is priced by
RustCode — a `cost_usd` is only ever an amount a harness reported. The cost of
every turn, estimates included, is worked out on each read beside it
(`best_cost_usd`, [data-store.md](data-store.md) › CLI).

## Provider totals

Migration 28 preserves the scope of explicit provider readings. For ACP
agents using prompt usage, `totalTokens` goes to `turns.reported_total_tokens`
and `thoughtTokens` to `turns.reasoning_tokens`. Missing prompt counters stay
unknown even if the previous prompt reported them. Codex exposes cumulative
`tokenUsage.total` readings in `session_total_tokens` and
`session_reasoning_tokens`. They can repeat or reset. Never sum them across
turns or treat the last model response as a whole turn. Older rows and
adapters without these readings keep NULL. No total is inferred by adding
possibly overlapping counters.

```sql
SELECT id, thread_id, started_at, harness, reported_total_tokens,
       reasoning_tokens, session_total_tokens, session_reasoning_tokens
FROM turns WHERE id > 0 ORDER BY id LIMIT 100
```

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
  the number it reports is not a per-turn charge. `best_cost_usd` adds
  reported and estimated costs, and always comes with its parts so the two can
  be told apart.

## Pricing

RustCode ships API list prices (`rustcode/engine/src/data_store/prices.toml`),
and an estimate is never presented as a charge. A `prices.toml` of your own in
the configuration directory (beside `index.sqlite`) comes first: it names its `source`, the day its prices were read (`as_of`), the
models and their USD per million tokens, and nothing else is priced. A model
may give one flat set of rates or several effective-dated `versions`, may add
context `tiers` above a prompt size, and may be reached through
`[aliases]` — so `opus` resolves to `claude-opus-5.5` for reporting but an old
`default` alias stays unresolved rather than being guessed at. A rate a model
leaves out falls back to its `input` rate. `rustcode/engine/src/data_store/pricing.rs`
reads both, so a price means one thing in `rc usage`, the app and
`thread_usage`. For `best_cost_usd` a model the shipped prices do not list is
priced as the closest version of its tier.

`thread_usage` with `sections: ["tokens"]` then reports three numbers per
group that are never merged:

- `cost_usd` — what the harnesses themselves reported, blank (`"unknown"`)
  when they reported none. This amount alone does not establish a billed charge.
- `estimated_api_equivalent_usd` — the catalog's rates applied to the
  normalized counters, per turn, so a tier is chosen on that turn's prompt
  rather than on a group's total. `"unknown"` with `unpriced_models` naming
  what the file does not price, or with `unpriced_no_counters` counting turns
  whose counters the harness did not report.
- `billed_usd` — always `"unknown"`: the store records no charge, and a
  subscription turn has an API-equivalent value and no per-turn charge at all.

Without a file of your own, the shipped list prices stand in and `pricing` says
so.

## Adding a harness

Add its row to the table above and to `semantics()` in `usage_norm.rs` in the
same change. An adapter that omits it is read as unverified: its uncached
input is `unknown` and the section still reports its raw counters, which is the
honest answer for a counter whose meaning nobody has checked.
