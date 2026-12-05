//! The `simulator_*` tools for built-in turns, loaded on demand through the
//! MCP menu like the desktop tools (`docs/simulators.md`). A built-in turn
//! drives this computer's devices; another machine's are reached from an
//! external harness, whose calls the app forwards.

use super::{Tool, ToolCapability, ToolSafety};
use serde_json::Value;

fn unavailable(_: &Value) -> Result<String, String> {
    Err("Simulator tools run through the thread's dispatcher".into())
}

const DESCRIPTION: &str =
    "Use this computer's iOS Simulators and Android emulators. See docs/simulators.md.";
const READS: &[ToolCapability] = &[ToolCapability::UserInteraction];
const ACTS: &[ToolCapability] = &[
    ToolCapability::UserInteraction,
    ToolCapability::ExecuteCommands,
];

macro_rules! simulator_tool {
    ($constant:ident, $schema:ident, $name:expr, $capabilities:expr, $safety:expr) => {
        fn $schema() -> Value {
            crate::simulator::agent::schema($name)
        }
        pub const $constant: Tool = Tool {
            name: $name,
            description: DESCRIPTION,
            arguments: "{}",
            handler: unavailable,
            requires_confirmation: false,
            schema: $schema,
            capabilities: $capabilities,
            safety: $safety,
        };
    };
}

simulator_tool!(
    SIMULATOR_DEVICES,
    devices_schema,
    crate::simulator::agent::DEVICES,
    READS,
    ToolSafety::ReadOnly
);
simulator_tool!(
    SIMULATOR_SCREENSHOT,
    screenshot_schema,
    crate::simulator::agent::SCREENSHOT,
    READS,
    ToolSafety::ReadOnly
);
simulator_tool!(
    SIMULATOR_DESCRIBE,
    describe_schema,
    crate::simulator::agent::DESCRIBE,
    READS,
    ToolSafety::ReadOnly
);
simulator_tool!(
    SIMULATOR_CONTROL,
    control_schema,
    crate::simulator::agent::CONTROL,
    ACTS,
    ToolSafety::Interactive
);

/// Run one `simulator_*` call for a built-in turn on this computer.
pub(super) fn run(
    name: &str,
    args: &Value,
    cancel: &tokio_util::sync::CancellationToken,
) -> Result<String, String> {
    if crate::computer_use::desktop::requested_machine(args)
        .is_some_and(|machine| !crate::computer_use::desktop::targets_this_machine(machine))
    {
        return Err(
            "A built-in thread uses this computer's simulators only; another machine's are reached from a thread there or from an external harness"
                .into(),
        );
    }
    tokio::runtime::Handle::current().block_on(async {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(format!("{name} was cancelled")),
            outcome = crate::simulator::agent::run(name, args) => outcome.map(|value| value.to_string()),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_simulator_tool_is_registered_and_loaded_on_demand() {
        for name in crate::simulator::agent::NAMES {
            let tool = super::super::TOOLS
                .iter()
                .find(|tool| tool.name == name)
                .unwrap_or_else(|| panic!("{name} is not in TOOLS"));
            assert!(super::super::computer::is_on_demand(name));
            assert!(
                (tool.schema)()["properties"]["device"].is_object() || name == "simulator_devices",
                "{name} has no device"
            );
        }
    }
}
