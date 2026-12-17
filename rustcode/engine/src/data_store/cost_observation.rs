use serde_json::Value;

#[derive(Clone, Debug)]
pub struct CostObservation {
    pub amount: f64,
    pub currency: String,
}

impl CostObservation {
    pub fn from_usage(usage: &Value) -> Option<Self> {
        let cost = usage.get("cost")?;
        let currency = cost.get("currency")?.as_str()?.trim();
        let code = currency.len() == 3 && currency.bytes().all(|b| b.is_ascii_alphabetic());
        if !code && !currency.eq_ignore_ascii_case("credits") {
            return None;
        }
        let amount = cost.get("amount")?.as_f64().filter(|n| n.is_finite())?;
        Some(Self {
            amount,
            currency: currency.to_ascii_uppercase(),
        })
    }

    pub fn usd(&self) -> Option<f64> {
        (self.currency == "USD").then_some(self.amount)
    }
}

pub(super) fn usd_source(observation: Option<&CostObservation>) -> &'static str {
    if observation.and_then(CostObservation::usd).is_some() {
        "usage_update"
    } else {
        "harness_log"
    }
}

pub fn cost_usd(usage: &Value) -> Option<f64> {
    CostObservation::from_usage(usage)?.usd()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::data_store::{DATA_FILE, SessionUsage, TurnRow, open, write_cumulative_turn};
    use serde_json::json;

    #[test]
    fn native_readings_do_not_enter_dollar_totals() {
        let dir = tempfile::tempdir().unwrap();
        let db = open(&dir.path().join(DATA_FILE)).unwrap();
        for (i, (currency, amount)) in [("usd", 2.0), ("USD", 3.0), ("eur", 7.0), ("credits", 0.0)]
            .into_iter()
            .enumerate()
        {
            let observation =
                CostObservation::from_usage(&json!({"cost":{"amount":amount,"currency":currency}}))
                    .unwrap();
            let usage = SessionUsage {
                cost_usd: observation.usd(),
                ..Default::default()
            };
            let row = TurnRow {
                thread_id: "t".into(),
                started_at: format!("2026-01-01T10:00:0{i}Z"),
                harness: Some("example".into()),
                status: "completed".into(),
                cost_observation: Some(observation),
                ..Default::default()
            };
            write_cumulative_turn(&db, &row, usage, Some("series")).unwrap();
        }
        let mut statement = db
            .prepare(
                "SELECT observed_cost_currency, observed_cost_amount, cost_usd, cost_usd_source
             FROM turns ORDER BY started_at",
            )
            .unwrap();
        let rows = statement
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, f64>(1)?,
                    r.get::<_, Option<f64>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![
                ("USD".into(), 2.0, Some(2.0), Some("usage_update".into())),
                ("USD".into(), 3.0, Some(1.0), Some("usage_update".into())),
                ("EUR".into(), 7.0, None, None),
                ("CREDITS".into(), 0.0, None, None)
            ]
        );
        assert_eq!(usd_source(None), "harness_log");
        for currency in ["", "USD/account", "123"] {
            assert!(
                CostObservation::from_usage(&json!({"cost":{"amount":1,"currency":currency}}))
                    .is_none()
            );
        }
    }
}
