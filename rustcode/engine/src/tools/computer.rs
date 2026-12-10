//! Desktop control for built-in turns, and the tools a built-in turn loads on
//! demand: the browser and `computer_*` tools stay out of the fixed `tools`
//! block and join the MCP menu instead, so the conversation's relevance, a
//! `list_mcp_tools` lookup or an earlier call admits them, and the fixed
//! block keeps its byte budget (ADR 0011, docs/computer-use.md).

use super::{Tool, ToolCapability, ToolSafety};
use serde_json::Value;

/// The server name these tools carry in the MCP menu and `list_mcp_tools`.
pub(crate) const MENU_SERVER: &str = "rustcode";

/// Whether `name` is a built-in a turn loads on demand instead of listing.
pub(crate) fn is_on_demand(name: &str) -> bool {
    crate::computer_use::is_tool(name)
        || crate::computer_use::desktop::is_tool(name)
        || crate::simulator::agent::is_tool(name)
}

/// The on-demand tools this computer offers now, as MCP menu entries
/// (advertised name, server, raw name, description, input schema).
pub(crate) fn menu_entries() -> Vec<(String, String, String, String, Value)> {
    let browser = crate::computer_use::Settings::load();
    let mut listed = if browser.active() {
        crate::computer_use::tools(&crate::computer_use::Settings {
            enabled: true,
            ..browser
        })
    } else {
        Vec::new()
    };
    listed.extend(crate::computer_use::desktop::tools(
        &crate::computer_use::desktop::DesktopSettings::load(),
    ));
    if crate::simulator::maybe_available() {
        listed.extend(crate::simulator::agent::all_tools());
    }
    listed
        .into_iter()
        .filter_map(|tool| {
            let name = tool["name"].as_str()?.to_owned();
            let description = tool["description"].as_str().unwrap_or_default().to_owned();
            let mut schema = tool["inputSchema"].clone();
            if let Some(properties) = schema["properties"].as_object_mut() {
                properties.remove("machine");
            }
            Some((
                name.clone(),
                MENU_SERVER.to_owned(),
                name,
                description,
                schema,
            ))
        })
        .collect()
}

fn desktop_schema(name: &str) -> Value {
    crate::computer_use::desktop::all_tools()
        .into_iter()
        .find(|tool| tool["name"] == name)
        .map(|tool| tool["inputSchema"].clone())
        .unwrap_or_else(|| serde_json::json!({"type": "object", "properties": {}}))
}

fn desktop_unavailable(_: &Value) -> Result<String, String> {
    Err("Desktop control runs through the thread's dispatcher".into())
}

const DESCRIPTION: &str = "Use this computer's apps through RustCode's desktop control; the first action on an app asks. See docs/computer-use.md.";
const READS: &[ToolCapability] = &[ToolCapability::UserInteraction];
const ACTS: &[ToolCapability] = &[
    ToolCapability::UserInteraction,
    ToolCapability::ExecuteCommands,
];

macro_rules! desktop_tool {
    ($constant:ident, $schema:ident, $name:literal, $capabilities:expr, $safety:expr) => {
        fn $schema() -> Value {
            desktop_schema($name)
        }
        pub const $constant: Tool = Tool {
            name: $name,
            description: DESCRIPTION,
            arguments: "{}",
            handler: desktop_unavailable,
            requires_confirmation: false,
            schema: $schema,
            capabilities: $capabilities,
            safety: $safety,
        };
    };
}

desktop_tool!(
    COMPUTER_WINDOWS,
    windows_schema,
    "computer_windows",
    READS,
    ToolSafety::ReadOnly
);
desktop_tool!(
    COMPUTER_SNAPSHOT,
    snapshot_schema,
    "computer_snapshot",
    READS,
    ToolSafety::ReadOnly
);
desktop_tool!(
    COMPUTER_WAIT,
    wait_schema,
    "computer_wait",
    READS,
    ToolSafety::ReadOnly
);
desktop_tool!(
    COMPUTER_SCREENSHOT,
    screenshot_schema,
    "computer_screenshot",
    READS,
    ToolSafety::ReadOnly
);
desktop_tool!(
    COMPUTER_CLICK,
    click_schema,
    "computer_click",
    ACTS,
    ToolSafety::Interactive
);
desktop_tool!(
    COMPUTER_TYPE,
    type_schema,
    "computer_type",
    ACTS,
    ToolSafety::Interactive
);
desktop_tool!(
    COMPUTER_KEY,
    key_schema,
    "computer_key",
    ACTS,
    ToolSafety::Interactive
);
desktop_tool!(
    COMPUTER_SCROLL,
    scroll_schema,
    "computer_scroll",
    ACTS,
    ToolSafety::Interactive
);
desktop_tool!(
    COMPUTER_DRAG,
    drag_schema,
    "computer_drag",
    ACTS,
    ToolSafety::Interactive
);
desktop_tool!(
    COMPUTER_DRAG_END,
    drag_end_schema,
    "computer_drag_end",
    ACTS,
    ToolSafety::Interactive
);
desktop_tool!(
    COMPUTER_BATCH,
    batch_schema,
    "computer_batch",
    ACTS,
    ToolSafety::Interactive
);
desktop_tool!(
    COMPUTER_OPEN,
    open_schema,
    "computer_open",
    ACTS,
    ToolSafety::Interactive
);

/// Run one `computer_*` call for a built-in turn: the same per-app approval
/// card, grants, cap and record an external harness gets, asked through the
/// thread's own clients.
pub(super) fn run_desktop(
    session_id: &str,
    name: &str,
    args: &Value,
    cancel: &tokio_util::sync::CancellationToken,
) -> Result<String, String> {
    if crate::computer_use::desktop::requested_machine(args).is_some() {
        return Err(
            "A built-in thread drives this computer only; another machine's desktop is reached from a thread there"
                .into(),
        );
    }
    let request = crate::orchestration::tool_socket::CallRequest {
        session_id: session_id.to_owned(),
        token: String::new(),
        tool: name.to_owned(),
        args: args.clone(),
        outside: false,
    };
    let asker = crate::workflow::checkpoint::asker(session_id);
    let answer = tokio::runtime::Handle::current().block_on(crate::computer_use::desktop::answer(
        &request, asker, cancel,
    ));
    if answer.success {
        Ok(answer.content)
    } else {
        Err(answer.content)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_desktop_tool_is_registered_and_loaded_on_demand() {
        for name in crate::computer_use::desktop::NAMES {
            let tool = super::super::TOOLS
                .iter()
                .find(|tool| tool.name == name)
                .unwrap_or_else(|| panic!("{name} is not in TOOLS"));
            assert!(is_on_demand(name));
            assert!(
                !tool.requires_confirmation,
                "{name} asks through its app card"
            );
            assert!(
                (tool.schema)()["properties"].is_object(),
                "{name} has no schema"
            );
        }
        assert!(is_on_demand("browser_open"));
        assert!(!is_on_demand("read_file"));
    }

    #[test]
    fn menu_entries_never_offer_another_machine() {
        for (name, server, raw, _, schema) in menu_entries() {
            assert_eq!(server, MENU_SERVER);
            assert_eq!(name, raw);
            assert!(schema["properties"].get("machine").is_none(), "{name}");
        }
    }

    #[test]
    fn acting_on_an_app_is_refused_in_plan_mode() {
        assert!(super::super::allowed_in_plan_mode("computer_screenshot"));
        assert!(!super::super::allowed_in_plan_mode("computer_click"));
        assert!(!super::super::allowed_in_plan_mode("computer_type"));
    }
}
