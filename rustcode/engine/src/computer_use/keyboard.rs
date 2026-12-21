use super::{Cdp, snapshot};
use serde_json::{Value, json};

const KEYS: &[(&str, i32)] = &[
    ("Enter", 13),
    ("Tab", 9),
    ("Shift+Tab", 9),
    ("Escape", 27),
    ("Space", 32),
    ("ArrowLeft", 37),
    ("ArrowUp", 38),
    ("ArrowRight", 39),
    ("ArrowDown", 40),
    ("Home", 36),
    ("End", 35),
    ("Backspace", 8),
    ("Delete", 46),
];

pub(super) fn names() -> Vec<&'static str> {
    KEYS.iter().map(|&(name, _)| name).collect()
}

fn events(name: &str) -> Result<[Value; 2], String> {
    let &(_, vk) = KEYS
        .iter()
        .find(|&&(key, _)| key == name)
        .ok_or("Unsupported browser key")?;
    let code = name.strip_prefix("Shift+").unwrap_or(name);
    let key = if code == "Space" { " " } else { code };
    let mut up = json!({"type":"keyUp","key":key,"code":code,"windowsVirtualKeyCode":vk});
    if name == "Shift+Tab" {
        up["modifiers"] = json!(8);
    }
    let mut down = up.clone();
    down["type"] = json!("rawKeyDown");
    if matches!(code, "Enter" | "Space") {
        down["type"] = json!("keyDown");
        down["text"] = json!(if code == "Enter" { "\r" } else { " " });
    }
    Ok([down, up])
}

pub(super) fn validate(args: &Value) -> Result<(), String> {
    if let Some(key) = args.get("key") {
        events(key.as_str().ok_or("Expected a key name")?)?;
    } else if args.get("text").is_none() {
        return Err("Supply text or a key".into());
    }
    if args.get("text").is_some_and(|text| !text.is_string()) {
        return Err("Expected string text".into());
    }
    if targeted(args) {
        snapshot::Target::from_args(args)?;
    }
    Ok(())
}

fn targeted(args: &Value) -> bool {
    ["ref", "selector", "text"]
        .iter()
        .any(|key| args.get(*key).is_some())
}

impl Cdp {
    async fn focused(&mut self, node: i64) -> Result<bool, String> {
        let context = self.isolated_context().await?;
        let resolved = self
            .command(
                "DOM.resolveNode",
                json!({"backendNodeId":node,"executionContextId":context}),
            )
            .await?;
        let object = resolved["object"]["objectId"]
            .as_str()
            .ok_or("Missing focus target")?;
        let check = self.command("Runtime.callFunctionOn", json!({
            "objectId":object,"functionDeclaration":"function(){return this.isConnected && this.getRootNode().activeElement === this}",
            "returnByValue":true
        })).await;
        let _ = self
            .command("Runtime.releaseObject", json!({"objectId":object}))
            .await;
        Ok(check?["result"]["value"] == true)
    }

    pub(super) async fn type_or_press(&mut self, args: &Value) -> Result<Value, String> {
        let key = args["key"].as_str();
        let mut target_node = None;
        if targeted(args) {
            let target = snapshot::Target::from_args(args)?;
            let node = self.target_node(&target).await?;
            self.on_node(&target, node, "DOM.scrollIntoViewIfNeeded", json!({}))
                .await?;
            self.on_node(&target, node, "DOM.focus", json!({})).await?;
            target_node = Some(node);
            if let Some(text) = args["text"].as_str() {
                if !self.focused(node).await? {
                    return Ok(
                        json!({"ok":false,"reason":"Target did not take focus. No input sent."}),
                    );
                }
                self.command("Input.insertText", json!({"text":text}))
                    .await?;
            }
        }
        if let Some(name) = key {
            if let Some(node) = target_node
                && !self.focused(node).await.unwrap_or(false)
            {
                return Ok(
                    json!({"ok":false,"text_sent":args["text"].is_string(),"reason":"Focus not confirmed. Key skipped. Read before retrying."}),
                );
            }
            for event in events(name)? {
                self.command("Input.dispatchKeyEvent", event).await?;
            }
        }
        Ok(json!({"ok":true}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_needs_a_target_and_keys_are_bounded() {
        for args in [
            json!({}),
            json!({"text":"x"}),
            json!({"key":"Enter","ref":""}),
            json!({"key":"Bogus"}),
            json!({"key":"Tab","text":false}),
        ] {
            assert!(validate(&args).is_err());
        }
        assert!(validate(&json!({"ref":"e1","text":"x","key":"Enter"})).is_ok());
        for key in names() {
            validate(&json!({"key":key})).unwrap();
            let [down, up] = events(key).unwrap();
            assert_eq!(up["type"], "keyUp");
            assert_eq!(down["key"], up["key"]);
            assert!(up.get("text").is_none());
        }
        assert_eq!(events("Enter").unwrap()[0]["text"], "\r");
        assert_eq!(events("Shift+Tab").unwrap()[0]["modifiers"], 8);
    }
}
