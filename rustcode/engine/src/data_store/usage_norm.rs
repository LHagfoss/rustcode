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

use serde_json::{json, Map, Value};

/// Whether a harness's `input` counter contains the cache reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InputCounts {
    /// `input` = uncached input + cache reads + cache writes (RustCode's own
    /// network harness, which folds Anthropic's `input_tokens`,
    /// `cache_read_input_tokens` and `cache_creation_input_tokens` into one
    /// prompt total).
    CachedAndWrites,
    /// `input` = uncached input + cache reads, with no cache-write counter to
    /// subtract (Codex's `total.inputTokens`).
    CachedReadsOnly,
    /// `input` is the uncached input alone and the cache counters are
    /// separate (Claude Code's log, Pi's log, RustCode's ACP prompt totals).
    Uncached,
    /// The harness passes its provider's counters through and does not say
    /// which convention it used (Gemini CLI, Antigravity, OpenCode and any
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
pub(crate) enum Counter {
    /// The harness reports it, so a turn without a value is `unknown`.
    Reported,
    /// The harness has no such counter, so the value is `not_applicable`.
    Absent,
}

/// What one harness's usage fields mean, as its adapter records them. This is
/// the audit the issue asks for, in the one place a reader can check it; the
/// prose lives in `docs/harness-usage.md`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Semantics {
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
pub(crate) fn semantics(harness: &str) -> Semantics {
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
        "claude-code" | "pi" => semantics_of(
            InputCounts::Uncached,
            Counter::Reported,
            Counter::Reported,
            Counter::Reported,
        ),
        "gemini-cli" | "antigravity" | "opencode" => semantics_of(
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
pub(crate) struct RawCounters {
    pub input: Option<i64>,
    pub output: Option<i64>,
    pub cached_read: Option<i64>,
    pub cache_write: Option<i64>,
    pub reasoning: Option<i64>,
}

/// One normalized counter.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Norm {
    Count(i64),
    Unknown(&'static str),
    NotApplicable(&'static str),
}

impl Norm {
    fn value(self) -> Value {
        match self {
            Self::Count(count) => json!(count),
            Self::Unknown(_) => json!("unknown"),
            Self::NotApplicable(_) => json!("not_applicable"),
        }
    }

    fn reason(self) -> Option<&'static str> {
        match self {
            Self::Count(_) => None,
            Self::Unknown(reason) | Self::NotApplicable(reason) => Some(reason),
        }
    }

    fn counted(self) -> Option<i64> {
        match self {
            Self::Count(count) => Some(count),
            Self::Unknown(_) | Self::NotApplicable(_) => None,
        }
    }
}

/// The five normalized counters of one turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Normalized {
    pub uncached_input: Norm,
    pub cached_read: Norm,
    pub cache_write: Norm,
    pub output: Norm,
    pub reasoning: Norm,
}

const NO_INPUT: &str = "the harness reported no input count";

/// [`RawCounters`] read through `harness`'s [`Semantics`].
pub(crate) fn normalize(harness: Option<&str>, raw: &RawCounters) -> Normalized {
    let harness = harness.unwrap_or_default();
    let semantics = semantics(harness);
    let reported = |value: Option<i64>, counter: Counter, why: &'static str| match (value, counter) {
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
        output: reported(raw.output, Counter::Reported, "the harness reported no output count"),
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
        InputCounts::Unverified => Norm::Unknown(
            "the adapter does not say whether input counts include cache reads",
        ),
    }
}

/// A counter summed over a group of turns, with what it rested on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Total {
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

    fn value(self) -> Value {
        match self.sum {
            Some(sum) => json!(sum),
            // Every turn lacked it: say which kind of lacking it was, and never
            // answer 0 for a counter nobody filled in.
            None if self.not_applicable > 0 && self.unknown == 0 => json!("not_applicable"),
            None => json!("unknown"),
        }
    }
}

/// Every normalized counter over one group, with the counts behind each.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct NormalizedTotal {
    pub uncached_input: Total,
    pub cached_read: Total,
    pub cache_write: Total,
    pub output: Total,
    pub reasoning: Total,
}

impl Default for Total {
    fn default() -> Self {
        Self {
            sum: None,
            counted: 0,
            unknown: 0,
            not_applicable: 0,
        }
    }
}

impl NormalizedTotal {
    pub(crate) fn add(&mut self, normalized: &Normalized) {
        self.uncached_input.add(normalized.uncached_input);
        self.cached_read.add(normalized.cached_read);
        self.cache_write.add(normalized.cache_write);
        self.output.add(normalized.output);
        self.reasoning.add(normalized.reasoning);
    }

    /// The group's row: each value with the turns it rested on.
    pub(crate) fn value(&self) -> Value {
        let pair = |name: &str, total: &Total| (name.to_owned(), total.value());
        let mut row = Map::new();
        for (name, total) in [
            pair("uncached_input", &self.uncached_input),
            pair("cached_read", &self.cached_read),
            pair("cache_write", &self.cache_write),
            pair("output", &self.output),
            pair("reasoning", &self.reasoning),
        ] {
            row.insert(name, total);
        }
        row.insert(
            "counted".to_owned(),
            json!({
                "uncached_input": self.uncached_input.counted,
                "cached_read": self.cached_read.counted,
                "cache_write": self.cache_write.counted,
                "output": self.output.counted,
                "reasoning": self.reasoning.counted,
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
        Value::Object(row)
    }
}

/// Why a value came out `unknown` or `not_applicable`, keyed by counter, so a
/// reader is told rather than left to guess.
pub(crate) fn reasons(harness: Option<&str>, raw: &RawCounters) -> Value {
    let normalized = normalize(harness, raw);
    let mut out = Map::new();
    for (name, norm) in [
        ("uncached_input", normalized.uncached_input),
        ("cached_read", normalized.cached_read),
        ("cache_write", normalized.cache_write),
        ("output", normalized.output),
        ("reasoning", normalized.reasoning),
    ] {
        if let Some(reason) = norm.reason() {
            out.insert(name.to_owned(), json!(reason));
        }
    }
    Value::Object(out)
}

/// The per-harness table as the tool prints it, so a reader can see which
/// adapter's counters are comparable before adding them up.
pub(crate) fn semantics_table() -> Value {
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
