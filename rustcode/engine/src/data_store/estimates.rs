//! A cost for every turn, and where each one came from.
//!
//! `turns` keeps what a harness reported and is never rewritten: a figure here
//! is worked out on each read, so a better rule or a new price reaches the
//! whole history at once. A turn's cost is the first of these it has:
//!
//! 1. **reported**: the USD its harness sent.
//! 2. **rebuilt**: the difference between two session totals, for the Claude
//!    Code turns recorded before each turn was counted on its own (#3182).
//! 3. **estimated**: its tokens at list prices.
//! 4. **rough**: its length at what similar turns cost per minute, or its
//!    tokens at list prices when the harness does not say whether its input
//!    already holds the cached part.
//!
//! One reported cost is not believed: a Claude Code turn that answered and
//! says it cost nothing. Its cost meter restarts with its process, and until
//! that was handled the turns after a restart were recorded as $0, the first
//! one past the old reading too low. Those are estimated instead.
//!
//! Why guesses are in the total at all: `docs/adr/0016-usage-estimates.md`.

use std::collections::HashMap;
use std::path::Path;

use serde_json::{Map, Value, json};

use super::pricing::{Catalog, Counters, Unpriced, load_beside, shipped};
use super::usage_norm::{InputCounts, semantics};

/// Claude Code turns before this were recorded as running session totals.
const COUNTED_PER_TURN_FROM: &str = "2026-11-08T06:00";

/// Similar turns needed before their typical cost stands for another.
const ENOUGH_SAMPLES: usize = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Source {
    Reported,
    Rebuilt,
    Estimated,
    Rough,
}

impl Source {
    const ALL: [Self; 4] = [Self::Reported, Self::Rebuilt, Self::Estimated, Self::Rough];

    fn column(self) -> &'static str {
        match self {
            Self::Reported => "reported_cost_usd",
            Self::Rebuilt => "rebuilt_cost_usd",
            Self::Estimated => "estimated_cost_usd",
            Self::Rough => "rough_cost_usd",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Cost {
    usd: f64,
    source: Source,
}

/// The user's own price file in front of the prices RustCode ships.
struct Prices<'a> {
    own: Option<&'a Catalog>,
    /// The shipped model that prices each one the shipped list leaves out.
    stand_ins: HashMap<String, Option<&'static str>>,
}

impl<'a> Prices<'a> {
    fn new(own: Option<&'a Catalog>) -> Self {
        Self {
            own,
            stand_ins: HashMap::new(),
        }
    }

    fn own(&self, model: &str, day: &str, counters: Counters) -> Option<f64> {
        self.own?.estimate(model, day, counters).ok()
    }

    fn shipped(&mut self, model: &str, day: &str, counters: Counters) -> Option<f64> {
        match shipped().estimate(model, day, counters) {
            Ok(usd) => Some(usd),
            Err(Unpriced::NoCounters) => None,
            Err(Unpriced::NoRate) => {
                let stand_in = match self.stand_ins.get(model) {
                    Some(known) => *known,
                    None => {
                        let found = shipped().closest(model);
                        self.stand_ins.insert(model.to_owned(), found);
                        found
                    }
                };
                shipped().estimate(stand_in?, day, counters).ok()
            }
        }
    }
}

struct Turn {
    id: i64,
    thread: String,
    started_at: String,
    harness: String,
    model: String,
    input: Option<i64>,
    output: Option<i64>,
    cached: Option<i64>,
    cache_write: Option<i64>,
    cost: Option<f64>,
    tool_calls: i64,
    status: String,
    duration_ms: Option<i64>,
    before_versions: bool,
}

/// A turn's uncached input, and whether its harness says how to find it.
struct FreshInput {
    tokens: i64,
    known: bool,
}

impl Turn {
    fn is_claude_code(&self) -> bool {
        self.harness == "claude-code"
    }

    fn is_session_total(&self) -> bool {
        self.is_claude_code()
            && self.before_versions
            && self.started_at.as_str() < COUNTED_PER_TURN_FROM
    }

    fn did_nothing(&self) -> bool {
        self.output.unwrap_or(0) == 0 && self.tool_calls == 0 && self.status != "completed"
    }

    fn minutes(&self) -> Option<f64> {
        self.duration_ms
            .filter(|ms| *ms > 0)
            .map(|ms| ms as f64 / 60_000.0)
    }

    fn is_free(&self) -> bool {
        let model = self.model.to_lowercase();
        model.ends_with("-free")
            || model.ends_with(":free")
            || ["local/", "ollama/", "lmstudio/"]
                .iter()
                .any(|prefix| model.starts_with(prefix))
    }

    fn fresh_input(&self) -> Option<FreshInput> {
        let input = self.input?;
        let found = |tokens: i64, known: bool| {
            Some(FreshInput {
                tokens: tokens.max(0),
                known,
            })
        };
        let writes = self.cache_write.unwrap_or(0);
        match semantics(&self.harness).input {
            InputCounts::Uncached => found(input, true),
            InputCounts::CachedReadsOnly => match self.cached {
                Some(cached) => found(input - cached, true),
                None => found(input, false),
            },
            InputCounts::CachedAndWrites => match self.cached {
                Some(cached) => found(input - cached - writes, true),
                None => found(input - writes, false),
            },
            InputCounts::Unverified => {
                let cached = self.cached.unwrap_or(0) + writes;
                found(
                    if cached <= input {
                        input - cached
                    } else {
                        input
                    },
                    false,
                )
            }
        }
    }

    /// Its tokens at list prices: the user's own price file first, then the
    /// prices RustCode ships.
    fn listed(&self, prices: &mut Prices) -> Option<Cost> {
        if self.is_free() {
            return Some(Cost {
                usd: 0.0,
                source: Source::Estimated,
            });
        }
        let fresh = self.fresh_input()?;
        let output = self.output?;
        let cached = self.cached.unwrap_or(0);
        let writes = self.cache_write.unwrap_or(0);
        if fresh.tokens + output + cached + writes <= 0 {
            return None;
        }
        let model = match self.model.as_str() {
            "default" if self.is_claude_code() => "opus",
            model => model,
        };
        let day = self.started_at.get(..10).unwrap_or_default();
        let counters = Counters {
            uncached_input: Some(fresh.tokens),
            cached_read: Some(cached),
            cache_write: Some(writes),
            output: Some(output),
        };
        let usd = match prices.own(model, day, counters) {
            Some(usd) => usd,
            None => {
                let counters = Counters {
                    cache_write: Some(self.writes_at_list_rate(writes)),
                    ..counters
                };
                prices.shipped(model, day, counters)?
            }
        };
        Some(Cost {
            usd,
            source: if fresh.known {
                Source::Estimated
            } else {
                Source::Rough
            },
        })
    }

    /// The shipped cache-write rates are the 5-minute cache's 1.25x input.
    /// Claude Code keeps its cache for an hour, which costs 2x.
    fn writes_at_list_rate(&self, writes: i64) -> i64 {
        if self.is_claude_code() {
            writes.saturating_mul(8) / 5
        } else {
            writes
        }
    }
}

/// What turns of one kind usually cost.
struct Typical {
    samples: usize,
    turn_usd: f64,
    usd_per_minute: Option<f64>,
}

impl Typical {
    fn of(samples: &[(f64, Option<f64>)]) -> Option<Self> {
        Some(Self {
            samples: samples.len(),
            turn_usd: median(samples.iter().map(|(usd, _)| *usd).collect())?,
            usd_per_minute: median(
                samples
                    .iter()
                    .filter_map(|(usd, minutes)| minutes.map(|minutes| usd / minutes))
                    .collect(),
            ),
        })
    }

    fn cost(&self, minutes: Option<f64>) -> f64 {
        match (self.usd_per_minute, minutes) {
            (Some(rate), Some(minutes)) => (rate * minutes).min(self.turn_usd),
            _ => self.turn_usd,
        }
    }
}

fn median(mut values: Vec<f64>) -> Option<f64> {
    values.sort_by(f64::total_cmp);
    values.get(values.len() / 2).copied()
}

/// A harness and a model, either of them `*` for any.
type Kind<'a> = (&'a str, &'a str);

/// The kinds of turn to learn from, closest first: the same model on the same
/// harness, the same harness, anything.
fn kinds(turn: &Turn) -> [Kind<'_>; 3] {
    [
        (turn.harness.as_str(), turn.model.as_str()),
        (turn.harness.as_str(), "*"),
        ("*", "*"),
    ]
}

/// What each kind of turn usually costs, from the turns whose cost is known.
fn typical_costs<'a>(turns: &'a [Turn], costs: &[Option<Cost>]) -> HashMap<Kind<'a>, Typical> {
    let mut samples: HashMap<Kind<'a>, Vec<(f64, Option<f64>)>> = HashMap::new();
    for (turn, cost) in turns.iter().zip(costs) {
        if let Some(cost) = cost
            && cost.usd > 0.0
            && cost.source != Source::Rough
        {
            for kind in kinds(turn) {
                samples
                    .entry(kind)
                    .or_default()
                    .push((cost.usd, turn.minutes()));
            }
        }
    }
    samples
        .into_iter()
        .filter_map(|(kind, samples)| Some((kind, Typical::of(&samples)?)))
        .collect()
}

fn rough(turn: &Turn, typical: &HashMap<Kind<'_>, Typical>) -> Option<Cost> {
    if turn.did_nothing() {
        return Some(Cost {
            usd: 0.0,
            source: Source::Rough,
        });
    }
    let kinds = kinds(turn);
    let last = kinds.len() - 1;
    let found = kinds.iter().enumerate().find_map(|(index, kind)| {
        typical
            .get(kind)
            .filter(|found| index == last || found.samples >= ENOUGH_SAMPLES)
    })?;
    Some(Cost {
        usd: found.cost(turn.minutes()),
        source: Source::Rough,
    })
}

/// The cost of each of `turns`, which are ordered by thread, then time.
fn costs(turns: &[Turn], own: Option<&Catalog>) -> Vec<Option<Cost>> {
    let mut prices = Prices::new(own);
    let mut costs: Vec<Option<Cost>> = Vec::with_capacity(turns.len());
    let mut thread = "";
    let mut session_total: Option<f64> = None;
    let mut meter_lost = false;
    for turn in turns {
        if turn.thread != thread {
            thread = &turn.thread;
            session_total = None;
            meter_lost = false;
        }
        let mut cost = turn.cost.map(|usd| Cost {
            usd,
            source: Source::Reported,
        });
        if let Some(now) = turn.cost
            && turn.is_session_total()
        {
            if let Some(before) = session_total
                && now >= before
            {
                cost = Some(Cost {
                    usd: now - before,
                    source: Source::Rebuilt,
                });
            }
            session_total = Some(now);
        }
        if let Some(found) = cost
            && turn.is_claude_code()
        {
            let free_answer = found.usd <= 0.0 && turn.output.unwrap_or(0) > 0;
            if (free_answer || meter_lost)
                && let Some(better) = turn
                    .listed(&mut prices)
                    .filter(|listed| listed.usd > found.usd)
            {
                cost = Some(better);
            }
            meter_lost = free_answer;
        }
        costs.push(cost.or_else(|| turn.listed(&mut prices)));
    }
    if costs.iter().all(Option::is_some) {
        return costs;
    }

    let typical = typical_costs(turns, &costs);
    for (turn, cost) in turns.iter().zip(&mut costs) {
        if cost.is_none() {
            *cost = rough(turn, &typical);
        }
    }
    costs
}

fn read_turns(path: &Path) -> Result<Vec<Turn>, String> {
    let connection = super::open_readonly(path)?;
    let mut statement = connection
        .prepare(
            "SELECT id, thread_id, started_at, COALESCE(harness, ''), COALESCE(model, ''), \
             input_tokens, output_tokens, cached_tokens, cache_write_tokens, cost_usd, \
             tool_calls, status, duration_ms, rustcode_version IS NULL \
             FROM turns",
        )
        .map_err(super::query_error)?;
    let mut turns = statement
        .query_map([], |row| {
            Ok(Turn {
                id: row.get(0)?,
                thread: row.get(1)?,
                started_at: row.get(2)?,
                harness: row.get(3)?,
                model: row.get(4)?,
                input: row.get(5)?,
                output: row.get(6)?,
                cached: row.get(7)?,
                cache_write: row.get(8)?,
                cost: row.get(9)?,
                tool_calls: row.get(10)?,
                status: row.get(11)?,
                duration_ms: row.get(12)?,
                before_versions: row.get(13)?,
            })
        })
        .map_err(super::query_error)?
        .collect::<Result<Vec<Turn>, rusqlite::Error>>()
        .map_err(super::query_error)?;
    if turns.iter().any(Turn::is_claude_code) {
        turns.sort_unstable_by(|a, b| {
            a.thread
                .cmp(&b.thread)
                .then_with(|| a.started_at.cmp(&b.started_at))
        });
    }
    Ok(turns)
}

/// What a group of turns adds up to.
#[derive(Default)]
struct Sums {
    parts: [Option<f64>; 4],
    fresh_input: Option<i64>,
    unknown_turns: u64,
}

impl Sums {
    fn add_part(&mut self, source: Source, usd: f64) {
        let part = &mut self.parts[source as usize];
        *part = Some(part.unwrap_or(0.0) + usd);
    }

    fn add_fresh(&mut self, tokens: Option<i64>) {
        if let Some(tokens) = tokens {
            self.fresh_input = Some(self.fresh_input.unwrap_or(0) + tokens);
        }
    }

    fn merge(&mut self, other: &Self) {
        for source in Source::ALL {
            if let Some(usd) = other.parts[source as usize] {
                self.add_part(source, usd);
            }
        }
        self.add_fresh(other.fresh_input);
        self.unknown_turns += other.unknown_turns;
    }

    /// Adds its columns to a usage row: a part no turn had stays out.
    fn write(&self, fields: &mut Map<String, Value>) {
        let mut total: Option<f64> = None;
        for source in Source::ALL {
            if let Some(usd) = self.parts[source as usize] {
                total = Some(total.unwrap_or(0.0) + usd);
                fields.insert(source.column().to_owned(), json!(usd));
            }
        }
        if let Some(total) = total {
            fields.insert("best_cost_usd".to_owned(), json!(total));
        }
        if let Some(tokens) = self.fresh_input {
            fields.insert("uncached_input_tokens".to_owned(), json!(tokens));
        }
        fields.insert(
            "turns_without_best_cost".to_owned(),
            json!(self.unknown_turns),
        );
    }
}

enum TurnLookup {
    Dense(Vec<(Option<Cost>, Option<i64>)>),
    Sparse(HashMap<i64, (Option<Cost>, Option<i64>)>),
}

impl TurnLookup {
    fn from_turns(turns: &[Turn], costs: Vec<Option<Cost>>) -> Self {
        let mut min_id = i64::MAX;
        let mut max_id = i64::MIN;
        for turn in turns {
            min_id = min_id.min(turn.id);
            max_id = max_id.max(turn.id);
        }
        let max_dense = turns.len().saturating_mul(4).saturating_add(64);
        if min_id >= 0 && usize::try_from(max_id).is_ok_and(|max| max < max_dense) {
            let mut entries = vec![(None, None); max_id as usize + 1];
            for (turn, cost) in turns.iter().zip(costs) {
                entries[turn.id as usize] = (cost, turn.fresh_input().map(|fresh| fresh.tokens));
            }
            Self::Dense(entries)
        } else {
            let mut entries = HashMap::with_capacity(turns.len());
            for (turn, cost) in turns.iter().zip(costs) {
                entries.insert(
                    turn.id,
                    (cost, turn.fresh_input().map(|fresh| fresh.tokens)),
                );
            }
            Self::Sparse(entries)
        }
    }

    fn get(&self, id: i64) -> (Option<Cost>, Option<i64>) {
        match self {
            Self::Dense(entries) => usize::try_from(id)
                .ok()
                .and_then(|index| entries.get(index))
                .copied()
                .unwrap_or_default(),
            Self::Sparse(entries) => entries.get(&id).copied().unwrap_or_default(),
        }
    }
}

fn parse_turn_ids(raw: &str) -> impl Iterator<Item = i64> + '_ {
    raw.trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .split(',')
        .filter_map(|part| part.trim().parse::<i64>().ok())
}

/// Adds every turn's best cost and uncached input to usage `rows` and their
/// `totals`, reading each row's `turn_ids` and taking that column away.
pub(super) fn annotate(path: &Path, rows: &mut [Value], totals: &mut Value) -> Result<(), String> {
    let turns = read_turns(path)?;
    let costs = costs(&turns, load_beside(path).as_ref());
    let found = TurnLookup::from_turns(&turns, costs);
    let mut all = Sums::default();
    for row in rows {
        let Some(fields) = row.as_object_mut() else {
            continue;
        };
        let raw_ids = fields.remove("turn_ids");
        let mut sums = Sums::default();
        if let Some(raw) = raw_ids.as_ref().and_then(Value::as_str) {
            for id in parse_turn_ids(raw) {
                let (cost, fresh) = found.get(id);
                match cost {
                    Some(cost) => sums.add_part(cost.source, cost.usd),
                    None => sums.unknown_turns += 1,
                }
                sums.add_fresh(fresh);
            }
        }
        sums.write(fields);
        all.merge(&sums);
    }
    if let Some(fields) = totals.as_object_mut() {
        all.write(fields);
    }
    Ok(())
}

#[cfg(test)]
#[path = "estimates_tests.rs"]
mod tests;
