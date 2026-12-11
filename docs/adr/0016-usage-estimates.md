# 0016: Every turn has a cost, worked out when it is read

Status: accepted, 2026-12-11. Code:
`rustcode/engine/src/data_store/estimates.rs`,
`rustcode/engine/src/data_store/prices.toml`,
`apps/desktop/src/state/pricing.ts`.

## Why

RustCode never guessed: a turn whose harness reported no cost had none. Codex
never reports one, so most totals were missing a large part, and the app, `rc
usage` and `thread_usage` each said something different about the same turns.

The reported numbers were wrong too. Claude Code's cost meter restarts with its
process while the token counts keep growing, and turns after a restart were
recorded as `$0` until the new meter passed the old reading: a quarter to a
third of its turns in a week.

## Decisions

**A guess with a label beats a blank.** Every turn gets the first cost it can
have: reported, rebuilt, estimated or rough. The total adds all four. A total
that is not all reported says `≈`, and its parts are always given beside it.

**Nothing stored changes.** Costs are worked out on each read. A better rule or
a corrected price then covers the whole history at once, with no migration to
undo. `cost_usd` and `rc data query` still show only what was recorded.

**A `$0` answer from Claude Code is not believed.** Such a turn, and the one
after it, is priced from its tokens when that comes out higher.

**Cache writes by Claude Code cost 2x input.** It keeps its cache for an hour;
the listed 1.25x is for five minutes. Estimates then came out at a median of
0.92 of the reported cost, with the 75th to 95th percentile at 1.00.

**Prices are written down twice.** The engine needs them for every reader, and
the app for a paired machine on an older engine and a delegate still running.
`pricing.test.ts` fails when the two differ.

**The phone keeps reported costs.** Its usage screen reads `get_usage`, which
has no place for the parts, and a total without them would hide the guess.
