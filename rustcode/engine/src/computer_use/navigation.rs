use super::{Cdp, current_settings};
use serde_json::{Value, json};

pub(super) fn adjacent<'a>(history: &'a Value, action: &str) -> Option<&'a Value> {
    let current = usize::try_from(history["currentIndex"].as_u64()?).ok()?;
    let entries = history["entries"].as_array()?;
    entries.get(current)?;
    entries.get(match action {
        "back" => current.checked_sub(1)?,
        "forward" => current.checked_add(1)?,
        _ => return None,
    })
}

impl Cdp {
    pub(super) async fn navigate(&mut self, action: &str, frame: &Value) -> Result<Value, String> {
        if action == "reload" {
            self.refs.clear();
            self.loaded = false;
            self.command("Page.reload", json!({})).await?;
        } else {
            let history = self.command("Page.getNavigationHistory", json!({})).await?;
            let Some(entry) = adjacent(&history, action) else {
                return Ok(json!({"ok":false,"reason":"No history entry in that direction"}));
            };
            if !current_settings().reaches(entry["url"].as_str().unwrap_or("")) {
                return Ok(
                    json!({"ok":false,"reason":"History destination outside allowed sites"}),
                );
            }
            let id = entry["id"].as_i64().ok_or("Missing history entry id")?;
            self.refs.clear();
            self.loaded = false;
            self.history_frame = frame["id"].as_str().map(str::to_owned);
            self.command("Page.navigateToHistoryEntry", json!({"entryId":id}))
                .await?;
        }
        let loaded = self.wait_for_load().await;
        self.history_frame = None;
        Ok(json!({"ok":true,"loaded":loaded?}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_only_selects_a_valid_neighbor() {
        let mut history = json!({"currentIndex":1,"entries":[{"id":9},{"id":4},{"id":12}]});
        assert_eq!(adjacent(&history, "back").unwrap()["id"], 9);
        assert_eq!(adjacent(&history, "forward").unwrap()["id"], 12);
        assert!(adjacent(&history, "reload").is_none());
        for (index, action) in [(0, "back"), (2, "forward"), (3, "back"), (-1, "forward")] {
            history["currentIndex"] = json!(index);
            assert!(adjacent(&history, action).is_none());
        }
    }
}
