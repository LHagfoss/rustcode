use super::{Capabilities, HarnessKind, Learned, ResolvedHarness, learned_for, npx};

pub(crate) fn capabilities(harness: &ResolvedHarness) -> Capabilities {
    if harness.kind == HarnessKind::Builtin {
        return Capabilities::builtin();
    }
    external_capabilities(harness, &learned_for(&harness.id))
}

fn external_capabilities(harness: &ResolvedHarness, learned: &Learned) -> Capabilities {
    let mut capabilities = Capabilities::external(harness.kind);
    if let Some(resume) = learned.resume {
        capabilities.resume = resume;
    }
    if let Some(images) = learned.images {
        capabilities.images = images;
    }
    if harness.kind == HarnessKind::Acp {
        let live = npx::uses_patched_pi_adapter(harness) || learned.steer == Some(true);
        capabilities.take_steers(live, capabilities.images);
    }
    if let Some(effort) = learned.effort {
        capabilities.effort = effort;
    }
    if learned
        .models
        .as_ref()
        .is_some_and(|models| models.iter().any(|model| !model.efforts.is_empty()))
    {
        capabilities.effort = true;
    }
    capabilities
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::harness::resolve_all;

    #[test]
    fn pinned_pi_steers_before_initialize_with_cold_or_stale_capabilities() {
        let mut pi = resolve_all(&[])
            .into_iter()
            .find(|harness| harness.id == "pi")
            .unwrap();
        for steer in [None, Some(false)] {
            let learned = Learned {
                steer,
                ..Learned::default()
            };
            let caps = external_capabilities(&pi, &learned);
            assert_eq!(caps.steer, "live");
            assert!(caps.steering.live);
            assert!(caps.steering.attachments);
        }

        pi.command = vec!["custom-pi".into()];
        let caps = external_capabilities(&pi, &Learned::default());
        assert_eq!(caps.steer, "none");
        assert!(!caps.steering.live);
    }
}
