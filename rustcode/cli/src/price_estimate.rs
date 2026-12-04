//! An opt-in cost estimate for `rc usage --pull-requests --prices` (#3934).
//! RustCode ships no prices: the user's file names its source and date, and
//! the estimate is printed apart from the cost a harness reported, which it
//! never replaces. The catalog itself lives in the engine
//! (`data_store::pricing`), so one price file means the same thing to this
//! command, to the app and to `thread_usage`.

use std::path::Path;

use rustcode::data_store::pricing::{Catalog, Counters};
use rustcode::data_store::usage_norm::{RawCounters, uncached_input_of};

/// The user's price file, read as an engine [`Catalog`].
pub(crate) struct PriceTable {
    catalog: Catalog,
}

impl PriceTable {
    pub(crate) fn load(path: &Path) -> Result<Self, String> {
        Ok(Self {
            catalog: Catalog::load(path)?,
        })
    }

    #[cfg(test)]
    pub(crate) fn parse(text: &str) -> Result<Self, String> {
        Ok(Self {
            catalog: Catalog::parse(text)?,
        })
    }

    pub(crate) fn source(&self) -> &str {
        &self.catalog.source
    }

    pub(crate) fn as_of(&self) -> &str {
        &self.catalog.as_of
    }

    /// The estimated USD for one `pr_outcomes_by_model` row's summed tokens, or
    /// `None` when its model has no price or its counters cannot be
    /// normalized. Which harness's `input` already counts the cache reads is
    /// the normalizer's answer, so no adapter gets a special case here.
    pub(crate) fn estimate(&self, row: &serde_json::Value) -> Option<f64> {
        let model = row.get("model")?.as_str()?;
        let harness = row.get("harness").and_then(serde_json::Value::as_str);
        let tokens = |key: &str| row.get(key).and_then(serde_json::Value::as_i64);
        let raw = RawCounters {
            input: tokens("input_tokens"),
            output: tokens("output_tokens"),
            cached_read: tokens("cached_tokens"),
            cache_write: tokens("cache_write_tokens"),
            reasoning: None,
        };
        let counters = Counters {
            uncached_input: uncached_input_of(harness, &raw),
            cached_read: raw.cached_read,
            cache_write: raw.cache_write,
            output: raw.output,
        };
        self.catalog
            .estimate(model, &self.catalog.as_of, counters)
            .ok()
    }

    /// Adds `estimated_cost_usd` and `estimated_cost_per_merged_pr` to each
    /// row it can price, and returns how many it priced.
    pub(crate) fn annotate(&self, rows: &mut [serde_json::Value]) -> usize {
        let mut priced = 0;
        for row in rows {
            let Some(cost) = self.estimate(row) else {
                continue;
            };
            priced += 1;
            let merged = row
                .get("merged")
                .and_then(serde_json::Value::as_i64)
                .unwrap_or(0);
            if let Some(object) = row.as_object_mut() {
                object.insert("estimated_cost_usd".to_owned(), cost.into());
                if merged > 0 {
                    object.insert(
                        "estimated_cost_per_merged_pr".to_owned(),
                        (cost / merged as f64).into(),
                    );
                }
            }
        }
        priced
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const FILE: &str = r#"
source = "https://openai.com/api/pricing"
as_of = "2026-11-17"

[models."gpt-5-codex"]
input = 1.25
cached_input = 0.125
output = 10.0

[models."claude-opus"]
input = 5.0
cached_input = 0.5
cache_write = 6.25
output = 25.0
"#;

    #[test]
    fn a_price_file_must_name_its_source_and_date() {
        assert!(PriceTable::parse(FILE).is_ok());
        assert!(PriceTable::parse(&FILE.replace("https://openai.com/api/pricing", " ")).is_err());
        assert!(PriceTable::parse(&FILE.replace("2026-11-17", "last week")).is_err());
        assert!(PriceTable::parse("source = \"x\"\n[models]\n").is_err());
        assert!(PriceTable::parse(&FILE.replace("input = 1.25", "input = -1.0")).is_err());
    }

    #[test]
    fn codex_input_includes_cached_tokens_and_unpriced_models_stay_blank() {
        let table = PriceTable::parse(FILE).unwrap();
        let mut rows = vec![
            json!({"harness": "codex", "model": "gpt-5-codex", "merged": 2,
                   "input_tokens": 2_000_000, "cached_tokens": 1_000_000,
                   "output_tokens": 100_000, "cost_usd": null}),
            json!({"harness": "claude-code", "model": "claude-opus", "merged": 0,
                   "input_tokens": 1_000_000, "cached_tokens": 1_000_000,
                   "cache_write_tokens": 1_000_000, "output_tokens": 0,
                   "cost_usd": 3.0}),
            json!({"harness": "codex", "model": "unpriced", "merged": 1,
                   "input_tokens": 5, "output_tokens": 5}),
        ];
        assert_eq!(table.annotate(&mut rows), 2);
        let uncached_cached_output = 1.0 * 1.25 + 1.0 * 0.125 + 0.1 * 10.0;
        let codex = rows[0]["estimated_cost_usd"].as_f64().unwrap();
        assert!((codex - uncached_cached_output).abs() < 1e-9);
        let per_merged = rows[0]["estimated_cost_per_merged_pr"].as_f64().unwrap();
        assert!((per_merged - 1.1875).abs() < 1e-9);
        let claude = rows[1]["estimated_cost_usd"].as_f64().unwrap();
        assert!((claude - 11.75).abs() < 1e-9);
        assert!(rows[1].get("estimated_cost_per_merged_pr").is_none());
        assert_eq!(rows[1]["cost_usd"], 3.0, "the reported cost is untouched");
        assert!(rows[2].get("estimated_cost_usd").is_none());
    }
}
