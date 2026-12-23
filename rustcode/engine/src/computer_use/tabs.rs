use super::{Cdp, panel};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const LIMIT: usize = 8;

struct Page {
    target: String,
    session: String,
}

#[derive(Default)]
pub(super) struct Tabs {
    pages: BTreeMap<u64, Page>,
    active: u64,
    next: u64,
}

impl Tabs {
    pub(super) fn session(&self) -> Option<&str> {
        self.pages.get(&self.active).map(|p| p.session.as_str())
    }

    pub(super) fn ids(&self) -> Vec<u64> {
        self.pages.keys().copied().collect()
    }

    pub(super) fn active(&self) -> u64 {
        self.active
    }

    fn result(&self) -> Value {
        json!({"ok":true,"active":self.active,"tabs":self.ids()})
    }
}

pub(super) fn validate(args: &Value) -> Result<(), String> {
    super::interaction::validate(args)?;
    let valid = match args["action"].as_str() {
        Some("switch" | "close") => args["tab"].as_u64().is_some_and(|id| id > 0),
        Some(
            "list" | "new" | "back" | "forward" | "reload" | "resize" | "hover" | "scroll" | "drag",
        ) => args.get("tab").is_none(),
        _ => false,
    };
    valid.then_some(()).ok_or_else(|| {
        "Choose a navigation action. Only switch and close require a positive tab id.".into()
    })
}

impl Cdp {
    pub(super) async fn attach_page(&mut self, target: String) -> Result<(), String> {
        let response = self
            .command(
                "Target.attachToTarget",
                json!({"targetId":target,"flatten":true}),
            )
            .await?;
        let session = response["sessionId"]
            .as_str()
            .ok_or("Missing page session")?
            .to_owned();
        self.tabs.next += 1;
        self.tabs.active = self.tabs.next;
        self.tabs
            .pages
            .insert(self.tabs.active, Page { target, session });
        self.command("Fetch.enable", json!({"patterns":[{"urlPattern":"*"}]}))
            .await?;
        self.command(
            "Network.enable",
            json!({"maxTotalBufferSize":0,"maxResourceBufferSize":0}),
        )
        .await?;
        self.command(
            "Network.setBlockedURLs",
            json!({"urls":["file:*","ftp:*","data:*"]}),
        )
        .await?;
        self.command("Page.setDownloadBehavior", json!({"behavior":"deny"}))
            .await?;
        self.command("Page.enable", json!({})).await?;
        Ok(())
    }

    pub(super) async fn tab_action(&mut self, args: &Value) -> Result<Value, String> {
        let action = args["action"].as_str().ok_or("Missing action")?;
        let id = args["tab"].as_u64().unwrap_or_default();
        match action {
            "list" => return Ok(self.tabs.result()),
            "new" if self.tabs.pages.len() >= LIMIT => {
                return Ok(json!({"ok":false,"reason":"Close a tab first (limit 8)"}));
            }
            "switch" | "close" if !self.tabs.pages.contains_key(&id) => {
                return Ok(json!({"ok":false,"reason":"Unknown tab. List tabs again."}));
            }
            "switch" if self.tabs.active == id => return Ok(self.tabs.result()),
            "close" if self.tabs.pages.len() == 1 => {
                return Ok(json!({"ok":false,"reason":"Keep one tab open"}));
            }
            "close" if id != self.tabs.active => {
                self.close_tab(id).await?;
                return Ok(self.tabs.result());
            }
            "switch" | "new" | "close" => {}
            _ => return Err("Invalid tab action".into()),
        }
        let stream = self.screencast_active;
        if stream {
            self.command("Page.stopScreencast", json!({})).await?;
            self.screencast_active = false;
        }
        if self.inspect_mode {
            panel::set_inspect_mode(self, false).await?;
        }
        if action == "new" {
            let created = self
                .command("Target.createTarget", json!({"url":"about:blank"}))
                .await?;
            self.attach_page(
                created["targetId"]
                    .as_str()
                    .ok_or("Missing target id")?
                    .to_owned(),
            )
            .await?;
        } else {
            self.tabs.active = if action == "close" {
                *self
                    .tabs
                    .pages
                    .keys()
                    .find(|&&n| n != id)
                    .ok_or("No remaining tab")?
            } else {
                id
            };
        }
        self.refs.clear();
        self.loaded = false;
        self.last_frame_sent = None;
        *self.latest_frame.lock().unwrap_or_else(|e| e.into_inner()) = None;
        self.command("Page.bringToFront", json!({})).await?;
        if action == "close" {
            self.close_tab(id).await?;
        }
        panel::apply_viewport(self, self.viewport).await?;
        if stream {
            panel::start_screencast(self).await?;
        }
        Ok(self.tabs.result())
    }

    async fn close_tab(&mut self, id: u64) -> Result<(), String> {
        let target = self
            .tabs
            .pages
            .get(&id)
            .ok_or("Unknown tab")?
            .target
            .clone();
        let reply = self
            .command("Target.closeTarget", json!({"targetId":target}))
            .await?;
        if reply["success"] != true {
            return Err("Could not close tab".into());
        }
        self.tabs.pages.remove(&id);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_switch_and_close_take_a_tab_id() {
        for action in ["switch", "close"] {
            assert!(validate(&json!({"action":action,"tab":1})).is_ok());
            for id in [Value::Null, json!(0), json!(-1), json!("1")] {
                assert!(validate(&json!({"action":action,"tab":id})).is_err());
            }
        }
        for action in ["list", "new", "back", "forward", "reload"] {
            assert!(validate(&json!({"action":action})).is_ok());
            assert!(validate(&json!({"action":action,"tab":1})).is_err());
        }
    }

    #[test]
    fn listing_exposes_only_thread_local_ids() {
        let mut tabs = Tabs::default();
        for id in [1, 3] {
            tabs.pages.insert(
                id,
                Page {
                    target: "private".into(),
                    session: format!("session-{id}"),
                },
            );
        }
        tabs.active = 3;
        assert_eq!(tabs.session(), Some("session-3"));
        assert_eq!(tabs.result(), json!({"ok":true,"active":3,"tabs":[1,3]}));
    }
}
