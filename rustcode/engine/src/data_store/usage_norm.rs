//! What a harness's token counters mean, and one shape to read them in.
//!
//! Every adapter reports its own provider's counters, and they disagree: an
//! inclusive `input` already holds the cache reads (Codex, and RustCode's own
//! network harness, which folds Anthropic's three prompt fields into one), an
//! exclusive one does not (Claude Code, Pi). Summing the raw columns across
//! harnesses therefore counts cache reads twice — the audit behind #4855 found
//! 557.86M input beside 3.476B cache reads in one install.
//!
//! This module keeps the raw counters exactly as the harness sent them, and
//! answers the five normalized ones beside them: `uncached_input`,
//! `cached_read`, `cache_write`, `output` and `reasoning`. Each is a number,
//! `unknown` (the harness reports this counter and this turn has no value) or
//! `not_applicable` (the harness has no such counter), and the reason travels
//! with it: nothing here is an invented zero.

use serde_json::{Map, Value, json};

/// Whether a harness's `input` counter contains the cache reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputCounts {
    /// `input` = uncached input + cache reads + cache writes (RustCode's own
    /// network harness, which folds Anthropic's `input_tokens`,
    /// `cache_read_input_tokens` and `cache_creation_input_tokens` into one
    /// prompt total).
    CachedAndWrites,
    /// `input` = uncached input + cache reads, with no cache-write counter to
    /// subtract (Codex's `total.inputTokens`).
    CachedReadsOnly,
    /// `input` is the uncached input alone and the cache counters are
    /// separate (Claude Code's log, Pi's log, Antigravity's ACP `usage`,
    /// RustCode's ACP prompt totals).
    Uncached,
    /// The harness passes its provider's counters through and does not say
    /// which convention it used (Gemini CLI, OpenCode and any
    /// other ACP agent). Uncached input stays `unknown` rather than guessed.
    Unverified,
}

impl InputCounts {
    fn name(self) -> &'static str {
        match self {
            Self::CachedAndWrites => "input counts cached reads and writes",
            Self::CachedReadsOnly => "input counts cached reads",
            Self::Uncached => "input counts uncached tokens only",
            Self::Unverified => "input counts are unverified",
        }
    }
}

/// Whether a harness has a counter at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Counter {
    /// The harness reports it, so a turn without a value is `unknown`.
    Reported,
    /// The harness has no such counter, so the value is `not_applicable`.
    Absent,
}

/// What one harness's usage fields mean, as its adapter records them. This is
/// the audit the issue asks for, in the one place a reader can check it; the
/// prose lives in `docs/harness-usage.md`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Semantics {
    pub input: InputCounts,
    pub cached_read: Counter,
    pub cache_write: Counter,
    pub reasoning: Counter,
}

const fn semantics_of(
    input: InputCounts,
    cached_read: Counter,
    cache_write: Counter,
    reasoning: Counter,
) -> Semantics {
    Semantics {
        input,
        cached_read,
        cache_write,
        reasoning,
    }
}

/// [`Semantics`] for a harness id. A harness nobody checked — a new adapter —
/// is `Unverified`, so its normalized counters are `unknown` rather than a
/// quiet zero.
pub fn semantics(harness: &str) -> Semantics {
    match harness {
        "rustcode" => semantics_of(
            InputCounts::CachedAndWrites,
            Counter::Reported,
            Counter::Reported,
            Counter::Reported,
        ),
        "codex" => semantics_of(
            InputCounts::CachedReadsOnly,
            Counter::Reported,
            Counter::Absent,
            Counter::Reported,
        ),
        "claude-code" | "pi" | "antigravity" => semantics_of(
            InputCounts::Uncached,
            Counter::Reported,
            Counter::Reported,
            Counter::Reported,
        ),
        "gemini-cli" | "opencode" => semantics_of(
            InputCounts::Unverified,
            Counter::Reported,
            Counter::Reported,
            Counter::Reported,
        ),
        _ => semantics_of(
            InputCounts::Unverified,
            Counter::Reported,
            Counter::Reported,
            Counter::Reported,
        ),
    }
}

/// One turn's counters, exactly as the harness reported them: `None` is a
/// counter the harness did not send, which is not the same as a zero.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RawCounters {
    pub input: Option<i64>,
    pub output: Option<i64>,
    pub cached_read: Option<i64>,
    pub cache_write: Option<i64>,
    pub reasoning: Option<i64>,
}

/// One normalized counter.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Norm {
    Count(i64),
    Unknown(&'static str),
    NotApplicable(&'static str),
}

impl Norm {
    fn reason(self) -> Option<&'static str> {
        match self {
            Self::Count(_) => None,
            Self::Unknown(reason) | Self::NotApplicable(reason) => Some(reason),
        }
    }
}

/// The five normalized counters of one turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Normalized {
    pub uncached_input: Norm,
    pub cached_read: Norm,
    pub cache_write: Norm,
    pub output: Norm,
    pub reasoning: Norm,
}

const NO_INPUT: &str = "the harness reported no input count";

/// [`RawCounters`] read through `harness`'s [`Semantics`].
pub fn normalize(harness: Option<&str>, raw: &RawCounters) -> Normalized {
    let harness = harness.unwrap_or_default();
    let semantics = semantics(harness);
    let reported = |value: Option<i64>, counter: Counter, why: &'static str| match (value, counter)
    {
        (Some(count), _) => Norm::Count(count),
        (None, Counter::Absent) => Norm::NotApplicable(why),
        (None, Counter::Reported) => Norm::Unknown(why),
    };
    Normalized {
        uncached_input: uncached_input(semantics, raw),
        cached_read: reported(
            raw.cached_read,
            semantics.cached_read,
            "the harness reported no cache-read count",
        ),
        cache_write: reported(
            raw.cache_write,
            semantics.cache_write,
            "the harness reported no cache-write count",
        ),
        output: reported(
            raw.output,
            Counter::Reported,
            "the harness reported no output count",
        ),
        reasoning: reported(
            raw.reasoning,
            semantics.reasoning,
            "the harness reported no reasoning count",
        ),
    }
}

fn uncached_input(semantics: Semantics, raw: &RawCounters) -> Norm {
    let Some(input) = raw.input else {
        return Norm::Unknown(NO_INPUT);
    };
    match semantics.input {
        InputCounts::Uncached => Norm::Count(input),
        InputCounts::CachedAndWrites => match (raw.cached_read, raw.cache_write) {
            (Some(cached), Some(write)) => Norm::Count((input - cached - write).max(0)),
            _ => Norm::Unknown(
                "input counts cache reads and writes, and one of them was not reported",
            ),
        },
        InputCounts::CachedReadsOnly => match raw.cached_read {
            Some(cached) => Norm::Count((input - cached).max(0)),
            None => Norm::Unknown("input counts cache reads, and they were not reported"),
        },
        InputCounts::Unverified => {
            Norm::Unknown("the adapter does not say whether input counts include cache reads")
        }
    }
}

/// The uncached input of one turn, when its harness's convention is known.
pub fn uncached_input_of(harness: Option<&str>, raw: &RawCounters) -> Option<i64> {
    match normalize(harness, raw).uncached_input {
        Norm::Count(count) => Some(count),
        Norm::Unknown(_) | Norm::NotApplicable(_) => None,
    }
}

/// A counter summed over a group of turns, with what it rested on.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Total {
    /// The sum of the turns that had a value, or `None` when none did.
    pub sum: Option<i64>,
    /// Turns that had a value.
    pub counted: usize,
    /// Turns the harness reports the counter for, but which had none.
    pub unknown: usize,
    /// Turns whose harness has no such counter.
    pub not_applicable: usize,
}

impl Total {
    fn add(&mut self, norm: Norm) {
        match norm {
            Norm::Count(count) => {
                self.sum = Some(self.sum.unwrap_or(0) + count);
                self.counted += 1;
            }
            Norm::Unknown(_) => self.unknown += 1,
            Norm::NotApplicable(_) => self.not_applicable += 1,
        }
    }

    fn merge(&mut self, other: Total) {
        if let Some(sum) = other.sum {
            self.sum = Some(self.sum.unwrap_or(0) + sum);
        }
        self.counted += other.counted;
        self.unknown += other.unknown;
        self.not_applicable += other.not_applicable;
    }

    fn value(self) -> Value {
        match self.sum {
            Some(sum) => json!(sum),
            None if self.not_applicable > 0 && self.unknown == 0 => json!("not_applicable"),
            None => json!("unknown"),
        }
    }
}

/// Token and cost counters over one group of turns, each with the turns
/// behind it.
#[derive(Debug, Clone, Default)]
pub(crate) struct Group {
    pub turns: usize,
    pub uncached_input: Total,
    pub cached_read: Total,
    pub cache_write: Total,
    pub output: Total,
    pub reasoning: Total,
    cost_usd: Option<f64>,
    cost_counted: usize,
    estimated_usd: Option<f64>,
    priced_turns: usize,
    estimated_unknown: usize,
    /// Turns left unpriced, by the model the catalog has no rate for.
    unpriced: std::collections::BTreeMap<String, usize>,
    unpriced_no_counters: usize,
    /// The first reason each counter gave for having no value, so a reader is
    /// told rather than left to guess.
    reasons: std::collections::BTreeMap<&'static str, &'static str>,
}

impl Group {
    /// One turn's counters as the harness reported them, the USD it reported
    /// if it reported any, and what a price catalog makes of them.
    pub(crate) fn add_turn(
        &mut self,
        harness: Option<&str>,
        raw: &RawCounters,
        cost_usd: Option<f64>,
        priced: Option<Result<f64, (&str, super::pricing::Unpriced)>>,
    ) {
        let normalized = normalize(harness, raw);
        self.turns += 1;
        match priced {
            Some(Ok(estimate)) => {
                self.estimated_usd = Some(self.estimated_usd.unwrap_or(0.0) + estimate);
                self.priced_turns += 1;
            }
            Some(Err((model, reason))) => {
                self.estimated_unknown += 1;
                match reason {
                    super::pricing::Unpriced::NoRate => {
                        *self.unpriced.entry(model.to_owned()).or_insert(0) += 1;
                    }
                    super::pricing::Unpriced::NoCounters => self.unpriced_no_counters += 1,
                }
            }
            None => {}
        }
        for (name, norm) in [
            ("uncached_input", normalized.uncached_input),
            ("cached_read", normalized.cached_read),
            ("cache_write", normalized.cache_write),
            ("output", normalized.output),
            ("reasoning", normalized.reasoning),
        ] {
            if let Some(reason) = norm.reason() {
                self.reasons.entry(name).or_insert(reason);
            }
        }
        self.uncached_input.add(normalized.uncached_input);
        self.cached_read.add(normalized.cached_read);
        self.cache_write.add(normalized.cache_write);
        self.output.add(normalized.output);
        self.reasoning.add(normalized.reasoning);
        if let Some(cost) = cost_usd.filter(|cost| cost.is_finite()) {
            self.cost_usd = Some(self.cost_usd.unwrap_or(0.0) + cost);
            self.cost_counted += 1;
        }
    }

    pub(crate) fn merge(&mut self, other: &Group) {
        self.turns += other.turns;
        self.uncached_input.merge(other.uncached_input);
        self.cached_read.merge(other.cached_read);
        self.cache_write.merge(other.cache_write);
        self.output.merge(other.output);
        self.reasoning.merge(other.reasoning);
        if let Some(cost) = other.cost_usd {
            self.cost_usd = Some(self.cost_usd.unwrap_or(0.0) + cost);
        }
        self.cost_counted += other.cost_counted;
        if let Some(estimate) = other.estimated_usd {
            self.estimated_usd = Some(self.estimated_usd.unwrap_or(0.0) + estimate);
        }
        self.priced_turns += other.priced_turns;
        self.estimated_unknown += other.estimated_unknown;
        self.unpriced_no_counters += other.unpriced_no_counters;
        for (model, turns) in &other.unpriced {
            *self.unpriced.entry(model.clone()).or_insert(0) += turns;
        }
        for (name, reason) in &other.reasons {
            self.reasons.entry(name).or_insert(reason);
        }
    }

    pub(crate) fn value(&self) -> Value {
        let mut row = Map::new();
        for (name, total) in [
            ("uncached_input", self.uncached_input),
            ("cached_read", self.cached_read),
            ("cache_write", self.cache_write),
            ("output", self.output),
            ("reasoning", self.reasoning),
        ] {
            row.insert(name.to_owned(), total.value());
        }
        row.insert("turns".to_owned(), json!(self.turns));
        row.insert(
            "cost_usd".to_owned(),
            match self.cost_usd {
                Some(sum) => json!(sum),
                None => json!("unknown"),
            },
        );
        row.insert(
            "estimated_api_equivalent_usd".to_owned(),
            match self.estimated_usd {
                Some(sum) => json!(sum),
                None => json!("unknown"),
            },
        );
        row.insert("billed_usd".to_owned(), json!("unknown"));
        row.insert("priced_turns".to_owned(), json!(self.priced_turns));
        row.insert("unpriced_turns".to_owned(), json!(self.estimated_unknown));
        row.insert(
            "unpriced_no_counters".to_owned(),
            json!(self.unpriced_no_counters),
        );
        if !self.unpriced.is_empty() {
            row.insert("unpriced_models".to_owned(), json!(self.unpriced));
        }
        row.insert(
            "counted".to_owned(),
            json!({
                "uncached_input": self.uncached_input.counted,
                "cached_read": self.cached_read.counted,
                "cache_write": self.cache_write.counted,
                "output": self.output.counted,
                "reasoning": self.reasoning.counted,
                "cost_usd": self.cost_counted,
            }),
        );
        row.insert(
            "unknown".to_owned(),
            json!({
                "uncached_input": self.uncached_input.unknown,
                "cached_read": self.cached_read.unknown,
                "cache_write": self.cache_write.unknown,
                "output": self.output.unknown,
                "reasoning": self.reasoning.unknown,
                "cost_usd": self.turns - self.cost_counted,
            }),
        );
        row.insert(
            "not_applicable".to_owned(),
            json!({
                "uncached_input": self.uncached_input.not_applicable,
                "cached_read": self.cached_read.not_applicable,
                "cache_write": self.cache_write.not_applicable,
                "output": self.output.not_applicable,
                "reasoning": self.reasoning.not_applicable,
            }),
        );
        if !self.reasons.is_empty() {
            row.insert("reasons".to_owned(), json!(self.reasons));
        }
        Value::Object(row)
    }
}

/// The per-harness table as the tool prints it, so a reader can see which
/// adapter's counters are comparable before adding them up.
pub fn semantics_table() -> Value {
    let harnesses = [
        "rustcode",
        "codex",
        "claude-code",
        "pi",
        "gemini-cli",
        "antigravity",
        "opencode",
    ];
    let rows: Vec<Value> = harnesses
        .iter()
        .map(|harness| {
            let semantics = semantics(harness);
            json!({
                "harness": harness,
                "input": semantics.input.name(),
                "cached_read": match semantics.cached_read {
                    Counter::Reported => "reported",
                    Counter::Absent => "not_applicable",
                },
                "cache_write": match semantics.cache_write {
                    Counter::Reported => "reported",
                    Counter::Absent => "not_applicable",
                },
                "reasoning": match semantics.reasoning {
                    Counter::Reported => "reported",
                    Counter::Absent => "not_applicable",
                },
            })
        })
        .collect();
    json!({
        "harnesses": rows,
        "unlisted": "a harness this table does not name is unverified on every field, \
                     so its uncached input is unknown",
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(input: Option<i64>, cached: Option<i64>, write: Option<i64>) -> RawCounters {
        RawCounters {
            input,
            output: Some(100),
            cached_read: cached,
            cache_write: write,
            reasoning: None,
        }
    }

    #[test]
    fn an_inclusive_counter_subtracts_what_it_already_holds() {
        let codex = normalize(Some("codex"), &raw(Some(1000), Some(400), None));
        assert_eq!(codex.uncached_input, Norm::Count(600));
        assert_eq!(codex.cached_read, Norm::Count(400));
        assert_eq!(
            codex.cache_write,
            Norm::NotApplicable("the harness reported no cache-write count")
        );

        let native = normalize(Some("rustcode"), &raw(Some(1000), Some(400), Some(50)));
        assert_eq!(native.uncached_input, Norm::Count(550));
    }

    #[test]
    fn an_exclusive_counter_is_taken_as_it_is() {
        let claude = normalize(Some("claude-code"), &raw(Some(600), Some(400), Some(30)));
        assert_eq!(claude.uncached_input, Norm::Count(600));
        assert_eq!(claude.cache_write, Norm::Count(30));
    }

    #[test]
    fn an_adapter_nobody_checked_leaves_uncached_input_unknown() {
        let gemini = normalize(Some("gemini-cli"), &raw(Some(600), Some(400), None));
        assert!(matches!(gemini.uncached_input, Norm::Unknown(_)));
        assert_eq!(gemini.cached_read, Norm::Count(400));
        assert!(matches!(
            normalize(Some("some-new-harness"), &raw(Some(1), None, None)).uncached_input,
            Norm::Unknown(_)
        ));
    }

    #[test]
    fn an_inclusive_counter_without_its_cache_reads_is_unknown_not_whole() {
        let codex = normalize(Some("codex"), &raw(Some(1000), None, None));
        assert!(matches!(codex.uncached_input, Norm::Unknown(_)));
    }

    #[test]
    fn a_genuine_zero_is_a_zero_and_a_missing_counter_is_not() {
        let fully_cached = normalize(Some("claude-code"), &raw(Some(0), Some(400), Some(0)));
        assert_eq!(fully_cached.uncached_input, Norm::Count(0));
        assert_eq!(fully_cached.cache_write, Norm::Count(0));
        let silent = Normalized {
            uncached_input: Norm::Count(0),
            cached_read: Norm::Count(0),
            cache_write: Norm::Count(0),
            output: Norm::Count(0),
            reasoning: Norm::Count(0),
        };
        let mut total = Group::default();
        total.add_turn(Some("codex"), &raw(None, None, None), None, None);
        total.add_turn(Some("claude-code"), &raw(None, None, None), None, None);
        assert_eq!(silent.uncached_input, Norm::Count(0));
        assert_eq!(total.value()["uncached_input"], json!("unknown"));
        assert_eq!(total.value()["counted"]["uncached_input"], json!(0));
    }

    #[test]
    fn a_group_of_only_absent_counters_says_not_applicable() {
        let mut total = Group::default();
        total.add_turn(Some("codex"), &raw(Some(10), Some(4), None), None, None);
        assert_eq!(total.value()["cache_write"], json!("not_applicable"));
    }
}
