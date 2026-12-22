//! Who decided what a delegate runs on. A delegate spends the user's usage, so
//! an agent may not pick its harness, model or account: the user names one, or
//! a saved preset does (`presets.rs`), and the preset marked `default` answers
//! a call that names nothing. Anything else is refused with what to ask.

use serde_json::{Map, Value};

use super::presets::{self, Preset};

/// The argument that says the user chose. It never reaches the app.
pub const ARG: &str = "chosen_by_user";

/// `args` ready to expand: [`ARG`] taken out and the default preset named
/// where the call left the choice open. `None` when nothing changes.
pub fn settle(saved: &[Preset], name: &str, args: &Value) -> Result<Option<Value>, String> {
    if name != super::START_SESSION && name != super::FAN_OUT {
        return Ok(None);
    }
    let mut out = args.clone();
    let Some(object) = out.as_object_mut() else {
        return Ok(None);
    };
    let chosen = match object.remove(ARG) {
        None | Some(Value::Null) => false,
        Some(Value::Bool(chosen)) => chosen,
        Some(_) => return Err(format!("{ARG} must be true or false")),
    };
    let standalone = super::requests_standalone(name, args);
    if standalone && name == super::START_SESSION {
        if !(from_preset(object) || chosen && given(object, "model")) {
            return Err(refusal(saved));
        }
    } else if !chosen {
        let decided = if name == super::START_SESSION {
            choose(saved, object)
        } else {
            match object.get("harnesses") {
                Some(Value::Array(entries)) => {
                    entries.iter().filter_map(Value::as_object).all(from_preset)
                }
                _ => true,
            }
        };
        if !decided {
            return Err(refusal(saved));
        }
    }
    Ok((out != *args).then_some(out))
}

fn choose(saved: &[Preset], object: &mut Map<String, Value>) -> bool {
    if from_preset(object) {
        return true;
    }
    if given(object, presets::ARG) || names_an_agent(object) {
        return false;
    }
    let Some(default) = saved.iter().find(|preset| preset.default) else {
        return false;
    };
    object.insert(
        presets::ARG.to_owned(),
        Value::String(default.name.trim().to_owned()),
    );
    true
}

/// Whether a preset alone decides: one is named and nothing overrides what it
/// runs on.
fn from_preset(object: &Map<String, Value>) -> bool {
    given(object, presets::ARG) && !names_an_agent(object)
}

fn names_an_agent(object: &Map<String, Value>) -> bool {
    ["harness", "model", "account"]
        .iter()
        .any(|key| given(object, key))
}

fn given(object: &Map<String, Value>, key: &str) -> bool {
    match object.get(key) {
        None | Some(Value::Null) => false,
        Some(Value::String(text)) => !text.trim().is_empty(),
        Some(_) => true,
    }
}

fn refusal(saved: &[Preset]) -> String {
    let offer = if saved.is_empty() {
        "offer two to four models from list_harnesses".to_owned()
    } else {
        let names: Vec<String> = saved
            .iter()
            .map(|preset| {
                let name = preset.name.trim();
                if preset.default {
                    format!("{name} (default)")
                } else {
                    name.to_owned()
                }
            })
            .collect();
        format!("offer their saved presets: {}", names.join(", "))
    };
    format!(
        "the user has not said which harness and model this thread should run on. Ask them with your question tool ({offer}), wait for the answer, then call again with {ARG}: true, or with preset alone. This includes replacing a delegate that failed"
    )
}

#[cfg(test)]
mod tests {
    use super::super::{FAN_OUT, MESSAGE_SESSION, START_SESSION};
    use super::*;
    use serde_json::json;

    fn saved() -> Vec<Preset> {
        vec![
            Preset {
                name: "Sol".to_owned(),
                harness: Some("codex".to_owned()),
                ..Preset::default()
            },
            Preset {
                name: "Opus".to_owned(),
                default: true,
                ..Preset::default()
            },
        ]
    }

    #[test]
    fn a_model_the_agent_picked_is_refused_with_what_to_ask() {
        let args = json!({ "prompt": "x", "harness": "claude-code", "model": "opus" });
        let asked = settle(&saved(), START_SESSION, &args).unwrap_err();
        assert!(asked.contains("Sol, Opus (default)"), "{asked}");
        let none = settle(&[], START_SESSION, &json!({ "prompt": "x" })).unwrap_err();
        assert!(none.contains("list_harnesses"), "{none}");
        let overridden = json!({ "prompt": "x", "preset": "Sol", "model": "other" });
        assert!(settle(&saved(), START_SESSION, &overridden).is_err());
        let fan = json!({ "prompt": "x", "harnesses": [{ "preset": "Sol" }, { "harness": "pi" }] });
        assert!(settle(&saved(), FAN_OUT, &fan).is_err());
    }

    #[test]
    fn the_users_choice_goes_through_without_the_argument() {
        let args = json!({ "prompt": "x", "model": "opus", "chosen_by_user": true });
        assert_eq!(
            settle(&[], START_SESSION, &args),
            Ok(Some(json!({ "prompt": "x", "model": "opus" })))
        );
        assert!(settle(&[], START_SESSION, &json!({ "chosen_by_user": "yes" })).is_err());
    }

    #[test]
    fn a_preset_decides_and_the_default_one_fills_an_open_call() {
        let named = json!({ "prompt": "x", "preset": "Sol" });
        assert_eq!(settle(&saved(), START_SESSION, &named), Ok(None));
        let fan =
            json!({ "prompt": "x", "harnesses": [{ "preset": "Sol" }, { "preset": "Opus" }] });
        assert_eq!(settle(&saved(), FAN_OUT, &fan), Ok(None));
        assert_eq!(
            settle(&saved(), START_SESSION, &json!({ "prompt": "x" })),
            Ok(Some(json!({ "prompt": "x", "preset": "Opus" })))
        );
    }

    #[test]
    fn standalone_requires_a_user_model_or_named_preset() {
        let own = json!({ "prompt": "x", "model": "opus", "standalone": true });
        assert!(settle(&[], START_SESSION, &own).is_err());
        let mut args = json!({ "prompt": "x", "standalone": true });
        assert!(settle(&saved(), START_SESSION, &args).is_err());
        args["preset"] = json!("Sol");
        assert_eq!(settle(&saved(), START_SESSION, &args), Ok(None));
        let mut chosen = own.clone();
        chosen[ARG] = json!(true);
        assert_eq!(settle(&[], START_SESSION, &chosen), Ok(Some(own)));
    }

    #[test]
    fn unrelated_tools_are_left_alone() {
        let message = json!({ "message": "x" });
        assert_eq!(settle(&[], MESSAGE_SESSION, &message), Ok(None));
    }
}
