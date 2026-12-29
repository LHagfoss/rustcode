use super::HarnessMirror;
use crate::harness::acp_child::select_values;
use crate::remote::{RemoteModelOption, RemoteSessionSettings};
use agent_client_protocol::schema::v1::{SessionConfigKind, SessionConfigOption};

pub(crate) fn settings(options: &[SessionConfigOption]) -> Option<RemoteSessionSettings> {
    let get = |key: &str| options.iter().find(|o| o.id.0.as_ref() == key);
    let (selected_model, models) = select_values(get("model")?);
    if selected_model.is_empty() {
        return None;
    }
    let (reasoning_effort, levels) = get("effort").map(select_values).unwrap_or_default();
    let mut choices = vec![RemoteModelOption {
        id: selected_model.clone(),
        model: selected_model.clone(),
        reasoning_efforts: levels.into_iter().map(|(id, _)| id).collect(),
    }];
    for (id, _) in models {
        if id != selected_model {
            choices.push(RemoteModelOption {
                id: id.clone(),
                model: id,
                reasoning_efforts: vec![],
            });
        }
    }
    let mut result = RemoteSessionSettings {
        models: choices,
        selected_model,
        reasoning_effort,
        can_change: true,
    };
    if crate::remote::projection::encoded_len(&result) > 32768 {
        result.models.truncate(1);
    }
    crate::remote::projection::bound_settings(result, 32768)
}

pub(crate) fn fast(options: &[SessionConfigOption]) -> Option<bool> {
    options.iter().find_map(|option| match &option.kind {
        SessionConfigKind::Boolean(value) if option.id.0.as_ref() == "fast" => {
            Some(value.current_value)
        }
        _ => None,
    })
}

impl HarnessMirror {
    pub(crate) fn accepts_settings(&self) -> bool {
        let state = self.lock();
        !self.is_closed()
            && self.busy.load(std::sync::atomic::Ordering::Acquire) == 0
            && state.turn.is_none()
            && state.queue.is_empty()
    }

    pub(crate) fn set_options(&self, options: &[SessionConfigOption]) {
        let settings = settings(options);
        let mut state = self.lock();
        state.settings = settings;
        state.fast = if self.harness == "codex" {
            fast(options)
        } else {
            None
        };
        state.touch();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol::schema::v1::SessionConfigSelectOption;
    #[test]
    fn current_model_keeps_all_levels_and_fast_state() {
        let levels = [
            "low",
            "medium",
            "high",
            "xhigh",
            "max",
            "ultra",
            "persistent",
        ];
        let options = [
            SessionConfigOption::select(
                "model",
                "Model",
                "astra",
                vec![SessionConfigSelectOption::new("astra", "Astra")],
            ),
            SessionConfigOption::select(
                "effort",
                "Effort",
                "medium",
                levels
                    .iter()
                    .map(|s| SessionConfigSelectOption::new(*s, *s))
                    .collect::<Vec<_>>(),
            ),
            SessionConfigOption::boolean("fast", "Fast mode", false),
        ];
        let result = settings(&options).unwrap();
        assert_eq!(result.reasoning_effort, "medium");
        assert_eq!(result.models[0].reasoning_efforts, levels);
        assert_eq!(fast(&options), Some(false));
        assert_eq!(fast(&options[..2]), None);
    }
}
