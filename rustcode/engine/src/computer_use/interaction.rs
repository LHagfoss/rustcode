use super::{
    Cdp,
    panel::{ViewportPreset, ViewportSpec},
};
use serde_json::{Value, json};

pub(super) fn properties() -> Value {
    let size = json!({"type":"integer","minimum":320,"maximum":2560});
    let coord = json!({"type":"integer","minimum":0,"maximum":2559});
    json!({
        "action":{"type":"string","enum":["back","forward","reload","new","list","switch","close","resize","hover","scroll","drag"]},
        "tab":{"type":"integer","minimum":1},
        "width":size, "height":size,
        "preset":{"type":"string","enum":["desktop","tablet","mobile"]},
        "x":coord,"y":coord,"toX":coord,"toY":coord,
        "deltaY":{"type":"integer","minimum":-10000,"maximum":10000}
    })
}

pub(super) fn size(args: &Value) -> Result<ViewportSpec, String> {
    let dimension = |key: &str| {
        args[key]
            .as_u64()
            .filter(|n| (320..=2560).contains(n))
            .map(|n| n as u32)
            .ok_or_else(|| format!("{key} must be 320 to 2560 CSS pixels"))
    };
    let preset: ViewportPreset = match args.get("preset") {
        None => ViewportPreset::Desktop,
        Some(p) => serde_json::from_value(p.clone()).map_err(|_| "Invalid viewport preset")?,
    };
    Ok(preset.spec(Some(dimension("width")?), Some(dimension("height")?)))
}

pub(super) fn pointer(args: &Value) -> bool {
    matches!(args["action"].as_str(), Some("hover" | "drag" | "scroll"))
}

pub(super) fn validate(args: &Value) -> Result<(), String> {
    let resize = args["action"] == "resize";
    if resize {
        size(args)?;
    } else if ["width", "height", "preset"]
        .iter()
        .any(|k| args.get(*k).is_some())
    {
        return Err("Dimensions and preset require resize".into());
    }
    for (name, needed) in [
        ("x", pointer(args)),
        ("y", pointer(args)),
        ("toX", args["action"] == "drag"),
        ("toY", args["action"] == "drag"),
        ("deltaY", args["action"] == "scroll"),
    ] {
        if needed {
            let range = if name == "deltaY" {
                -10000..=10000
            } else {
                0..=2559
            };
            if !args[name].as_i64().is_some_and(|n| range.contains(&n)) {
                return Err(format!("Expected {name} in {range:?}"));
            }
        } else if args.get(name).is_some() {
            return Err(format!("Unexpected {name}"));
        }
    }
    Ok(())
}

impl Cdp {
    pub(super) async fn pointer_action(&mut self, args: &Value) -> Result<Value, String> {
        let x = args["x"].as_f64().ok_or("Missing x")?;
        let y = args["y"].as_f64().ok_or("Missing y")?;
        let end_x = args["toX"].as_f64().unwrap_or(x);
        let end_y = args["toY"].as_f64().unwrap_or(y);
        if x.max(end_x) >= f64::from(self.viewport.width)
            || y.max(end_y) >= f64::from(self.viewport.height)
        {
            return Ok(json!({"ok":false,"reason":"Outside viewport"}));
        }
        let method = "Input.dispatchMouseEvent";
        self.command(method, json!({"type":"mouseMoved","x":x,"y":y}))
            .await?;
        if args["action"] == "scroll" {
            self.command(
                method,
                json!({"type":"mouseWheel","x":x,"y":y,"deltaX":0,"deltaY":args["deltaY"]}),
            )
            .await?;
        } else if args["action"] == "drag" {
            self.command(method,json!({"type":"mousePressed","x":x,"y":y,"button":"left","buttons":1,"clickCount":1})).await?;
            for i in 1..=12 {
                let t = f64::from(i) / 12.0;
                self.command(method,json!({"type":"mouseMoved","x":x+(end_x-x)*t,"y":y+(end_y-y)*t,"button":"left","buttons":1})).await?;
            }
            self.command(method,json!({"type":"mouseReleased","x":end_x,"y":end_y,"button":"left","buttons":0,"clickCount":1})).await?;
        }
        self.refs.clear();
        Ok(json!({"ok":true}))
    }

    pub(super) async fn find_text(&mut self, args: &Value) -> Result<Value, String> {
        let query = args["query"]
            .as_str()
            .filter(|s| !s.is_empty() && s.chars().count() <= 512)
            .ok_or("Enter up to 512 characters")?;
        let context = self.isolated_context().await?;
        let result = self.command("Runtime.callFunctionOn",json!({
            "executionContextId":context,
            "functionDeclaration":"function(q, back) { return window.find(q, false, back, true); }",
            "arguments":[{"value":query},{"value":args["backwards"]==true}],
            "returnByValue":true
        })).await?;
        let found = result["result"]["value"]
            .as_bool()
            .ok_or("Cannot search this page")?;
        Ok(json!({"found":found}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::computer_use::tabs::validate;

    #[test]
    fn headless_controls_require_matching_bounded_arguments() {
        let phone = json!({"action":"resize","preset":"mobile","width":844,"height":390});
        assert!(validate(&phone).is_ok());
        assert_eq!(
            size(&phone).unwrap(),
            ViewportPreset::Mobile.spec(Some(844), Some(390))
        );
        for bad in [
            json!({"action":"resize","width":319,"height":800}),
            json!({"action":"resize","width":400,"height":800,"tab":1}),
            json!({"action":"back","width":400}),
            json!({"action":"drag","x":10,"y":10}),
            json!({"action":"hover","x":0,"y":-1}),
            json!({"action":"scroll","x":0,"y":10,"deltaY":10001}),
        ] {
            assert!(validate(&bad).is_err());
        }
        assert!(validate(&json!({"action":"drag","x":0,"y":1,"toX":2,"toY":3})).is_ok());
        assert!(validate(&json!({"action":"scroll","x":0,"y":10,"deltaY":-500})).is_ok());
    }
}
