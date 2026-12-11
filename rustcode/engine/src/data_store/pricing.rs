//! Price catalogs: each names its source, its date and its rates (issue 4855).
//! RustCode ships one of public list prices ([`shipped`]), and a file of the
//! user's own stands in front of it.
//!
//! The file is `prices.toml` in the configuration directory, beside
//! `index.sqlite`. A model may give one flat set of rates or several
//! effective-dated versions, may add context tiers, and may be reached
//! through an alias, so the same catalog can answer an estimate for a turn
//! that ran months ago and one that ran today.
//!
//! ```toml
//! source = "https://platform.openai.com/docs/pricing"
//! as_of = "2026-12-01"
//!
//! [models."gpt-6.2-sol"]
//! input = 1.25
//! cached_input = 0.125
//! cache_write = 1.5
//! output = 10.0
//!
//! [[models."claude-opus-5.5".versions]]
//! effective_from = "2026-11-01"
//! input = 5.0
//! output = 25.0
//!
//! [[models."claude-opus-5.5".versions]]
//! effective_from = "2026-12-01"
//! input = 4.0
//! output = 20.0
//!
//! [[models."gpt-6.2-sol".tiers]]
//! above_input_tokens = 200000
//! input = 2.5
//! output = 20.0
//!
//! [aliases]
//! opus = "claude-opus-5.5"
//! ```
//!
//! Rates are USD per million tokens. A rate a model leaves out falls back to
//! its `input` rate, which is what a provider that charges cache writes as
//! input does.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::LazyLock;

use serde::Deserialize;

/// The name a catalog has beside the data store, which is the configuration
/// directory: `prices.toml`.
pub const FILE_NAME: &str = "prices.toml";

/// The user's catalog beside `store`, or `None` when there is no file.
pub fn load_beside(store: &Path) -> Option<Catalog> {
    let path = store.parent()?.join(FILE_NAME);
    path.is_file().then(|| Catalog::load(&path).ok()).flatten()
}

/// The public list prices RustCode ships. `apps/desktop/src/state/pricing.ts`
/// holds the same ones for a connected machine whose engine is older; its test
/// reads this file.
pub fn shipped() -> &'static Catalog {
    static SHIPPED: LazyLock<Catalog> = LazyLock::new(|| {
        Catalog::parse(include_str!("prices.toml")).expect("the shipped prices parse")
    });
    &SHIPPED
}

/// A loaded catalog.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Catalog {
    pub source: String,
    pub as_of: String,
    #[serde(default)]
    pub models: BTreeMap<String, ModelCatalog>,
    #[serde(default)]
    pub aliases: BTreeMap<String, String>,
}

/// One model's prices: flat rates, or effective-dated versions of them.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelCatalog {
    pub input: Option<f64>,
    pub output: Option<f64>,
    pub cached_input: Option<f64>,
    pub cache_write: Option<f64>,
    #[serde(default)]
    pub tiers: Vec<Tier>,
    #[serde(default)]
    pub versions: Vec<Version>,
}

/// A set of rates in force from a day.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Version {
    pub effective_from: Option<String>,
    pub input: Option<f64>,
    pub output: Option<f64>,
    pub cached_input: Option<f64>,
    pub cache_write: Option<f64>,
    #[serde(default)]
    pub tiers: Vec<Tier>,
}

/// A set of rates for prompts above a size.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Tier {
    pub above_input_tokens: i64,
    pub input: Option<f64>,
    pub output: Option<f64>,
    pub cached_input: Option<f64>,
    pub cache_write: Option<f64>,
}

/// USD per million tokens, resolved for one request.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rates {
    pub input: f64,
    pub cached_input: f64,
    pub cache_write: f64,
    pub output: f64,
}

/// The counters an estimate is made from, already normalized: a counter the
/// harness did not report is `None` here, and no estimate is.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Counters {
    pub uncached_input: Option<i64>,
    pub cached_read: Option<i64>,
    pub cache_write: Option<i64>,
    pub output: Option<i64>,
}

impl Counters {
    fn prompt_tokens(self) -> i64 {
        self.uncached_input.unwrap_or(0)
            + self.cached_read.unwrap_or(0)
            + self.cache_write.unwrap_or(0)
    }
}

/// Why a turn could not be priced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Unpriced {
    /// The catalog does not name this model, or names it only for other days.
    NoRate,
    /// The counters the rates apply to are not all known.
    NoCounters,
}

impl Catalog {
    pub fn load(path: &Path) -> Result<Self, String> {
        let text = std::fs::read_to_string(path)
            .map_err(|error| format!("cannot read {}: {error}", path.display()))?;
        Self::parse(&text).map_err(|error| format!("{}: {error}", path.display()))
    }

    pub fn parse(text: &str) -> Result<Self, String> {
        let catalog: Self = toml::from_str(text).map_err(|error| error.to_string())?;
        if catalog.source.trim().is_empty() {
            return Err("the price file must name its `source`".to_owned());
        }
        if chrono::NaiveDate::parse_from_str(catalog.as_of.trim(), "%Y-%m-%d").is_err() {
            return Err("`as_of` must be the day the prices were read, YYYY-MM-DD".to_owned());
        }
        if catalog.models.is_empty() {
            return Err("the price file names no `models`".to_owned());
        }
        for (model, entry) in &catalog.models {
            entry.validate(model)?;
        }
        for (alias, target) in &catalog.aliases {
            if !catalog.models.contains_key(target) {
                return Err(format!(
                    "alias `{alias}` names `{target}`, which has no price"
                ));
            }
        }
        Ok(catalog)
    }

    /// The versioned model id an alias or provider-namespaced name stands for,
    /// else the name as given: never a guess at what an old alias meant.
    pub fn model_id(&self, model: &str) -> String {
        if let Some(target) = self.aliases.get(model) {
            return target.clone();
        }
        let tail = model.rsplit('/').next().unwrap_or(model);
        match self.aliases.get(tail) {
            Some(target) => target.clone(),
            None => model.to_owned(),
        }
    }

    /// The rates in force for `model` on `day` (`YYYY-MM-DD`) for a prompt of
    /// `prompt_tokens`, or `None` when the catalog has none: an unpriced model
    /// stays unpriced.
    pub fn rates(&self, model: &str, day: &str, prompt_tokens: i64) -> Option<Rates> {
        let entry = self.models.get(&self.model_id(model))?;
        let (base, tiers) = entry.in_force(day)?;
        let mut rates = base?;
        for tier in tiers {
            if prompt_tokens > tier.above_input_tokens {
                rates = tier.rates_above(rates);
            }
        }
        Some(rates)
    }

    /// [`Self::estimate`], at the price of the closest version of the same
    /// model tier when the catalog does not name this one.
    pub fn estimate_closest(&self, model: &str, day: &str, counters: Counters) -> Option<f64> {
        match self.estimate(model, day, counters) {
            Ok(usd) => Some(usd),
            Err(Unpriced::NoCounters) => None,
            Err(Unpriced::NoRate) => self.estimate(self.closest(model)?, day, counters).ok(),
        }
    }

    /// The model of the same tier whose version is the newest at or below
    /// `model`'s, else the oldest above it: `gpt-6.2-sol` is priced as
    /// `gpt-6.1-sol` until it has a price of its own.
    fn closest(&self, model: &str) -> Option<&str> {
        let wanted = Tiered::of(model)?;
        let version = wanted.version.unwrap_or(f64::INFINITY);
        let mut below: Option<(f64, &str)> = None;
        let mut above: Option<(f64, &str)> = None;
        for id in self.models.keys() {
            let Some(listed) = Tiered::of(id).filter(|listed| listed.tier == wanted.tier) else {
                continue;
            };
            let at = listed.version.unwrap_or(0.0);
            if at <= version {
                if below.is_none_or(|(best, _)| at >= best) {
                    below = Some((at, id.as_str()));
                }
            } else if above.is_none_or(|(best, _)| at < best) {
                above = Some((at, id.as_str()));
            }
        }
        below.or(above).map(|(_, id)| id)
    }

    /// The estimated API-equivalent USD for one turn, or why it has none.
    pub fn estimate(&self, model: &str, day: &str, counters: Counters) -> Result<f64, Unpriced> {
        if counters.output.is_none() && counters.uncached_input.is_none() {
            return Err(Unpriced::NoCounters);
        }
        let rates = self
            .rates(model, day, counters.prompt_tokens())
            .ok_or(Unpriced::NoRate)?;
        let per_million = |rate: f64| rate / 1_000_000.0;
        Ok(
            counters.uncached_input.unwrap_or(0) as f64 * per_million(rates.input)
                + counters.cached_read.unwrap_or(0) as f64 * per_million(rates.cached_input)
                + counters.cache_write.unwrap_or(0) as f64 * per_million(rates.cache_write)
                + counters.output.unwrap_or(0) as f64 * per_million(rates.output),
        )
    }
}

/// A model id as its tier (`gpt-sol`, `claude-opus`) and its version.
#[derive(Debug, PartialEq)]
struct Tiered {
    tier: String,
    version: Option<f64>,
}

impl Tiered {
    fn of(model: &str) -> Option<Self> {
        let name = model.rsplit('/').next()?.to_lowercase().replace(' ', "-");
        let mut parts: Vec<&str> = name.split('-').collect();
        if parts.first() == Some(&"claude") {
            parts.remove(0);
        }
        let family = *parts.first()?;
        let rest = &parts[1..];
        let number = |part: &str| {
            part.starts_with(|first: char| first.is_ascii_digit())
                .then(|| part.parse::<f64>().ok())
                .flatten()
        };
        match family {
            "opus" | "sonnet" | "haiku" | "fable" => {
                let major = rest.first().copied().unwrap_or_default();
                let version = match rest.get(1) {
                    Some(minor) if minor.len() <= 2 && number(minor).is_some() => {
                        number(&format!("{major}.{minor}"))
                    }
                    _ => number(major),
                };
                Some(Self {
                    tier: format!("claude-{family}"),
                    version,
                })
            }
            "gpt" | "gemini" => Some(Self {
                tier: format!("{family}-{}", rest.get(1..)?.join("-")),
                version: Some(number(rest.first()?)?),
            }),
            "deepseek" => {
                let (version, tier) = match rest {
                    [tier] => (None, tier),
                    [version, tier] => (number(version.strip_prefix('v')?), tier),
                    _ => return None,
                };
                Some(Self {
                    tier: format!("deepseek-{tier}"),
                    version,
                })
            }
            _ => None,
        }
    }
}

impl ModelCatalog {
    fn validate(&self, model: &str) -> Result<(), String> {
        let flat = self.rates();
        if flat.is_none() && self.versions.is_empty() {
            return Err(format!("`{model}` has no rates"));
        }
        for version in &self.versions {
            if let Some(day) = &version.effective_from
                && chrono::NaiveDate::parse_from_str(day.trim(), "%Y-%m-%d").is_err()
            {
                return Err(format!(
                    "`{model}` has an `effective_from` that is not a day"
                ));
            }
        }
        let mut all: Vec<Rates> = Vec::new();
        all.extend(self.rates());
        all.extend(self.versions.iter().filter_map(Version::rates));
        all.extend(
            self.tiers
                .iter()
                .map(|tier| tier.rates_above(Rates::default())),
        );
        for rates in all {
            if [
                rates.input,
                rates.cached_input,
                rates.cache_write,
                rates.output,
            ]
            .into_iter()
            .any(|rate| !rate.is_finite() || rate < 0.0)
            {
                return Err(format!("`{model}` has a negative or invalid price"));
            }
        }
        Ok(())
    }

    fn rates(&self) -> Option<Rates> {
        Rates::from((
            self.input?,
            self.cached_input,
            self.cache_write,
            self.output.unwrap_or(self.input?),
        ))
    }

    /// The rates in force on `day`, with the tiers that go with them, or
    /// `None` when no version of this model was in force then.
    fn in_force(&self, day: &str) -> Option<(Option<Rates>, &[Tier])> {
        let mut best: Option<(Option<&str>, Option<Rates>, &[Tier])> = None;
        if let Some(rates) = self.rates() {
            best = Some((None, Some(rates), &self.tiers));
        }
        for version in &self.versions {
            let from = version.effective_from.as_deref().map(str::trim);
            let in_force = match from {
                Some(from) => from <= day,
                None => true,
            };
            if !in_force {
                continue;
            }
            let newer = match (&best, from) {
                (None, _) => true,
                (Some((current, _, _)), from) => *current < from,
            };
            if newer {
                best = Some((from, version.rates(), &version.tiers));
            }
        }
        best.map(|(_, rates, tiers)| (rates, tiers))
    }
}

impl Version {
    fn rates(&self) -> Option<Rates> {
        Rates::from((
            self.input?,
            self.cached_input,
            self.cache_write,
            self.output.unwrap_or(self.input?),
        ))
    }
}

impl Tier {
    fn rates_above(&self, below: Rates) -> Rates {
        Rates {
            input: self.input.unwrap_or(below.input),
            cached_input: self.cached_input.unwrap_or(below.cached_input),
            cache_write: self.cache_write.unwrap_or(below.cache_write),
            output: self.output.unwrap_or(below.output),
        }
    }
}

impl Rates {
    fn from(
        (input, cached_input, cache_write, output): (f64, Option<f64>, Option<f64>, f64),
    ) -> Option<Self> {
        Some(Self {
            input,
            cached_input: cached_input.unwrap_or(input),
            cache_write: cache_write.unwrap_or(input),
            output,
        })
    }
}

impl Default for Rates {
    fn default() -> Self {
        Self {
            input: 0.0,
            cached_input: 0.0,
            cache_write: 0.0,
            output: 0.0,
        }
    }
}

/// What an estimate says about itself, for a tool answer that must not pass an
/// estimate off as a charge.
pub fn describe(catalog: &Catalog) -> serde_json::Value {
    serde_json::json!({
        "source": catalog.source,
        "as_of": catalog.as_of,
        "models": catalog.models.len(),
        "kind": "API-equivalent estimate at the rates of the source above; never a charge and never merged with what a harness reported",
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const FILE: &str = r#"
source = "https://platform.openai.com/docs/pricing"
as_of = "2026-12-01"

[models."gpt-6.2-sol"]
input = 1.25
cached_input = 0.125
output = 10.0

[[models."gpt-6.2-sol".tiers]]
above_input_tokens = 200000
input = 2.5
output = 20.0

[[models."claude-opus-5.5".versions]]
effective_from = "2026-11-01"
input = 5.0
output = 25.0

[[models."claude-opus-5.5".versions]]
effective_from = "2026-12-01"
input = 4.0
output = 20.0

[aliases]
opus = "claude-opus-5.5"
"#;

    fn counters(uncached: i64, cached: i64, output: i64) -> Counters {
        Counters {
            uncached_input: Some(uncached),
            cached_read: Some(cached),
            cache_write: None,
            output: Some(output),
        }
    }

    #[test]
    fn a_model_without_a_price_takes_the_closest_version_of_its_tier() {
        let closest = |model: &str| shipped().closest(model);
        assert_eq!(closest("gpt-6.2-sol"), Some("gpt-6.1-sol"));
        assert_eq!(
            closest("openrouter/openai/gpt-5.6-sol"),
            Some("gpt-6.1-sol")
        );
        assert_eq!(closest("claude-opus-5-6-20261201"), Some("claude-opus-5-5"));
        assert_eq!(closest("claude-opus-4-9"), Some("claude-opus-4-8"));
        assert_eq!(
            closest("deepseek-v4.2-flash"),
            Some("deepseek/deepseek-v4.1-flash")
        );
        assert_eq!(closest("some-new-model"), None);
        assert_eq!(closest("gpt-6-unheard-of"), None);
    }

    #[test]
    fn a_price_file_must_name_its_source_a_day_and_its_models() {
        assert!(Catalog::parse(FILE).is_ok());
        assert!(
            Catalog::parse(&FILE.replace("https://platform.openai.com/docs/pricing", "")).is_err()
        );
        assert!(Catalog::parse(&FILE.replace("2026-12-01", "last week")).is_err());
        assert!(Catalog::parse("source = \"x\"\nas_of = \"2026-12-01\"\n").is_err());
        assert!(Catalog::parse(&FILE.replace("input = 1.25", "input = -1.0")).is_err());
        assert!(
            Catalog::parse(&FILE.replace("opus = \"claude-opus-5.5\"", "opus = \"nope\"")).is_err()
        );
    }

    #[test]
    fn an_effective_date_picks_the_rates_that_were_in_force() {
        let catalog = Catalog::parse(FILE).unwrap();
        let october = catalog.rates("opus", "2026-10-15", 1000);
        assert_eq!(october, None, "no version was in force yet");
        assert_eq!(
            catalog.rates("opus", "2026-11-20", 1000).unwrap().input,
            5.0
        );
        assert_eq!(
            catalog.rates("opus", "2026-12-02", 1000).unwrap().input,
            4.0
        );
        assert_eq!(
            catalog.estimate("opus", "2026-10-15", counters(1, 0, 0)),
            Err(Unpriced::NoRate)
        );
    }

    #[test]
    fn a_long_prompt_moves_to_its_tier() {
        let catalog = Catalog::parse(FILE).unwrap();
        assert_eq!(
            catalog
                .rates("gpt-6.2-sol", "2026-12-02", 150_000)
                .unwrap()
                .input,
            1.25
        );
        let long = catalog.rates("gpt-6.2-sol", "2026-12-02", 250_000).unwrap();
        assert_eq!(long.input, 2.5);
        assert_eq!(long.output, 20.0);
        assert_eq!(
            long.cached_input, 0.125,
            "a tier keeps the rate it does not set"
        );
    }

    #[test]
    fn an_alias_resolves_to_the_versioned_id_and_nothing_else_is_guessed() {
        let catalog = Catalog::parse(FILE).unwrap();
        assert_eq!(catalog.model_id("opus"), "claude-opus-5.5");
        assert_eq!(catalog.model_id("anthropic/opus"), "claude-opus-5.5");
        assert_eq!(catalog.model_id("gpt-6.2-sol"), "gpt-6.2-sol");
        assert_eq!(catalog.model_id("default"), "default");
        assert_eq!(
            catalog.estimate("default", "2026-12-02", counters(1, 0, 0)),
            Err(Unpriced::NoRate)
        );
    }

    #[test]
    fn an_estimate_prices_each_counter_at_its_own_rate() {
        let catalog = Catalog::parse(FILE).unwrap();
        let estimate = catalog
            .estimate(
                "gpt-6.2-sol",
                "2026-12-02",
                counters(100_000, 50_000, 10_000),
            )
            .unwrap();
        assert!((estimate - (0.125 + 0.00625 + 0.1)).abs() < 1e-9);
        let long = catalog
            .estimate("gpt-6.2-sol", "2026-12-02", counters(250_000, 0, 10_000))
            .unwrap();
        assert!((long - (0.625 + 0.2)).abs() < 1e-9);
    }

    #[test]
    fn a_counter_the_harness_did_not_report_makes_no_estimate() {
        let catalog = Catalog::parse(FILE).unwrap();
        let silent = Counters {
            uncached_input: None,
            cached_read: None,
            cache_write: None,
            output: None,
        };
        assert_eq!(
            catalog.estimate("gpt-6.2-sol", "2026-12-02", silent),
            Err(Unpriced::NoCounters)
        );
        let partial = Counters {
            uncached_input: None,
            cached_read: Some(10),
            cache_write: None,
            output: Some(5),
        };
        assert!(
            catalog
                .estimate("gpt-6.2-sol", "2026-12-02", partial)
                .is_ok()
        );
    }

    #[test]
    fn a_rate_a_model_leaves_out_falls_back_to_its_input_rate() {
        let catalog = Catalog::parse(FILE).unwrap();
        let rates = catalog.rates("gpt-6.2-sol", "2026-12-02", 1000).unwrap();
        assert_eq!(rates.cache_write, 1.25);
    }
}
