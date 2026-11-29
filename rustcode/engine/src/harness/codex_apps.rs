//! The user's own RustCode ChatGPT connector, turned off in the Codex threads
//! RustCode runs.
//!
//! A ChatGPT account that added RustCode as a connector
//! (`docs/mcp-outside-agents.md`) gets it in every Codex thread as
//! `codex_apps.rustcode.*`, next to the `rustcode` server the thread's
//! orchestrator gives it. The connector reaches RustCode as an outside agent
//! with no thread of its own, so "settle this thread" or "merge my pull
//! request" fails there ("session_id is required", "an outside agent merges
//! the pull request of a thread") while the same call on `rustcode` works.
//! Codex reports which connector is which in its apps cache
//! (`<CODEX_HOME>/cache/codex_apps_tools/*.json`); a thread with an
//! orchestrator is started with `apps.<id>.enabled = false` for each one named
//! RustCode.

use std::collections::BTreeSet;
use std::path::Path;

use serde_json::Value;

const CONNECTOR_NAME: &str = "RustCode";

/// The ids of the RustCode connectors in Codex's apps cache under `home`.
pub(super) fn rustcode_connectors(home: Option<&Path>) -> BTreeSet<String> {
    let Some(home) = home
        .map(Path::to_path_buf)
        .or_else(super::mcp::default_home)
    else {
        return BTreeSet::new();
    };
    let Ok(entries) = std::fs::read_dir(home.join("cache").join("codex_apps_tools")) else {
        return BTreeSet::new();
    };
    entries
        .flatten()
        .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "json"))
        .filter_map(|entry| std::fs::read_to_string(entry.path()).ok())
        .flat_map(|text| connectors_in(&text))
        .collect()
}

/// The connector ids named RustCode in one cache file's `tools`.
fn connectors_in(text: &str) -> Vec<String> {
    let Ok(cache) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    cache
        .get("tools")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|tool| {
            tool.get("connector_name")
                .and_then(Value::as_str)
                .is_some_and(|name| name.trim().eq_ignore_ascii_case(CONNECTOR_NAME))
        })
        .filter_map(|tool| tool.get("connector_id").and_then(Value::as_str))
        .filter(|id| !id.is_empty() && !id.contains(['.', '"', '\n']))
        .map(str::to_owned)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_rustcode_connector_and_nothing_else() {
        let root = tempfile::tempdir().unwrap();
        let cache = root.path().join("cache").join("codex_apps_tools");
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(
            cache.join("a.json"),
            r#"{"schema_version":4,"tools":[
                {"tool_name":"_whoami","tool_namespace":"codex_apps__rustcode","connector_id":"asdk_app_1","connector_name":"RustCode"},
                {"tool_name":"_update_session","connector_id":"asdk_app_1","connector_name":"RustCode"},
                {"tool_name":"fetch_pr","connector_id":"connector_github","connector_name":"GitHub"},
                {"tool_name":"odd","connector_id":"bad.id","connector_name":"rustcode"}
            ]}"#,
        )
        .unwrap();
        std::fs::write(cache.join("b.json"), "not json").unwrap();
        std::fs::write(cache.join("notes.txt"), r#"{"tools":[]}"#).unwrap();
        let found = rustcode_connectors(Some(root.path()));
        assert_eq!(found.into_iter().collect::<Vec<_>>(), vec!["asdk_app_1"]);
    }

    #[test]
    fn a_home_without_a_cache_has_none() {
        let root = tempfile::tempdir().unwrap();
        assert!(rustcode_connectors(Some(root.path())).is_empty());
    }
}
