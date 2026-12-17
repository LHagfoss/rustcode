use super::{SessionUsage, TokenTotals, TurnRow, cost_observation};
use serde_json::Value;

/// The cumulative totals in a harness `usage` value, when it reports them.
///
/// RustCode's harnesses put session totals in `_meta.rustcode` (see
/// `acp/usage.rs`); the standard `usage_update` fields only describe the
/// context window, so a harness that sends no `_meta` yields `None` rather
/// than a made-up number.
pub fn totals(usage: &Value) -> Option<TokenTotals> {
    let meta = usage.get("_meta")?.get("rustcode")?;
    let count = |key: &str| meta.get(key).and_then(Value::as_i64);
    let totals = TokenTotals {
        input: count("inputTokens"),
        output: count("outputTokens"),
        cached: count("cachedTokens"),
        cache_write: count("cacheWriteTokens"),
    };
    (!totals.is_empty()).then_some(totals)
}

#[derive(Clone, Debug, Default)]
pub struct TokenReadings {
    pub(super) prompt_total: Option<i64>,
    pub(super) session_total: Option<i64>,
    pub(super) session_reasoning: Option<i64>,
    prompt_reasoning: Option<i64>,
}

impl TokenReadings {
    pub(crate) fn from_usage(usage: Option<&Value>) -> Self {
        let count = |key: &str| {
            usage?
                .get("_meta")?
                .get("rustcode")?
                .get(key)?
                .as_i64()
                .filter(|n| *n >= 0)
        };
        Self {
            prompt_total: count("promptTotalTokens"),
            prompt_reasoning: count("promptThoughtTokens"),
            session_total: count("sessionTotalTokens"),
            session_reasoning: count("sessionReasoningTokens"),
        }
    }
}

impl TurnRow {
    pub(super) fn with_growth(&self, spent: SessionUsage) -> Self {
        Self {
            input_tokens: spent.tokens.input,
            output_tokens: spent.tokens.output,
            cached_tokens: spent.tokens.cached,
            cache_write_tokens: spent.tokens.cache_write,
            cost_usd: spent.cost_usd,
            cost_usd_source: Some(cost_observation::usd_source(self.cost_observation.as_ref())),
            reasoning_tokens: self
                .token_readings
                .prompt_reasoning
                .or(self.reasoning_tokens),
            ..self.clone()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::data_store::{open, write_cumulative_turn};
    use serde_json::json;

    #[test]
    fn session_readings_never_become_turn_counts() {
        let dir = tempfile::tempdir().unwrap();
        let db = open(&dir.path().join("usage.db")).unwrap();
        for (i, meta) in [
            json!({"sessionTotalTokens":123,"sessionReasoningTokens":45}),
            json!({"sessionTotalTokens":123,"sessionReasoningTokens":45}),
            json!({"promptTotalTokens":67,"promptThoughtTokens":0}),
            json!({"promptTotalTokens":-1}),
        ]
        .into_iter()
        .enumerate()
        {
            let turn = TurnRow {
                thread_id: "t".into(),
                started_at: format!("2026-01-01T00:00:0{i}.000Z"),
                status: "completed".into(),
                token_readings: TokenReadings::from_usage(Some(
                    &json!({"_meta":{"rustcode":meta}}),
                )),
                ..Default::default()
            };
            write_cumulative_turn(&db, &turn, SessionUsage::default(), Some("series")).unwrap();
        }
        let mut stmt=db.prepare("SELECT reported_total_tokens,reasoning_tokens,session_total_tokens,session_reasoning_tokens FROM turns ORDER BY id").unwrap();
        let rows = stmt
            .query_map([], |r| {
                Ok([r.get::<_, Option<i64>>(0)?, r.get(1)?, r.get(2)?, r.get(3)?])
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            rows,
            [
                [None, None, Some(123), Some(45)],
                [None, None, Some(123), Some(45)],
                [Some(67), Some(0), None, None],
                [None; 4]
            ]
        );
    }
}
