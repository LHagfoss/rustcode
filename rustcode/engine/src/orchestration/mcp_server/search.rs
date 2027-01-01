use super::{CALL_TOOL, CallAnswer, DIRECT_TOOLS, Offered, SEARCH_RESULTS, all_tools};
use serde_json::{Value, json};
use std::cmp::Reverse;

pub(super) fn search_tools(version: u8, offered: Offered, query: &str) -> CallAnswer {
    let every = all_tools(
        version,
        Offered {
            deferred: false,
            ..offered
        },
    );
    let query_lower = query.to_lowercase();
    let terms: Vec<_> = query_lower
        .split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '_')
        .filter(|term| term.len() > 1)
        .map(|term| {
            if term == "computer_use" {
                "computer"
            } else {
                term
            }
        })
        .collect();
    let exact = terms
        .iter()
        .all(|term| every.iter().any(|entry| entry["name"] == *term));
    let mut found = Vec::new();
    for entry in every {
        let Some(name) = entry["name"].as_str() else {
            continue;
        };
        if DIRECT_TOOLS.contains(&name) {
            continue;
        }
        if let Some(position) = terms.iter().position(|term| *term == name) {
            found.push((position, Reverse(0), entry));
            continue;
        }
        if exact {
            continue;
        }
        let description = entry["description"].as_str().unwrap_or("").to_lowercase();
        let score = terms
            .iter()
            .map(|term| {
                if name.contains(*term) {
                    5
                } else {
                    u32::from(description.contains(*term))
                }
            })
            .sum::<u32>();
        if score > 0 {
            found.push((usize::MAX, Reverse(score), entry));
        }
    }
    found.sort_by_key(|(position, score, _)| (*position, *score));
    if found.is_empty() {
        if exact && !terms.is_empty() {
            return CallAnswer::failure("These tools are already listed. Call them directly.");
        }
        return CallAnswer::failure(format!(
            "No RustCode tool matches \"{query}\". Search with other words or a tool name."
        ));
    }
    let mut tools = Vec::new();
    let mut omitted = Vec::new();
    for (_, _, entry) in found {
        if tools.len() < SEARCH_RESULTS {
            tools.push(json!({
                "name": entry["name"],
                "description": entry["description"],
                "inputSchema": entry["inputSchema"],
            }));
        } else {
            omitted.push(entry["name"].clone());
        }
    }
    let mut answer = json!({ "tools": tools, "next": format!("Run one with {CALL_TOOL} {{\"name\", \"arguments\"}}.") });
    if !omitted.is_empty() {
        answer["omitted"] = Value::Array(omitted);
    }
    CallAnswer {
        success: true,
        content: answer.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::orchestration::VERSION;

    fn search(query: &str) -> Value {
        let result = search_tools(
            VERSION,
            Offered {
                deferred: true,
                core_only: true,
                ..Offered::default()
            },
            query,
        );
        assert!(result.success, "{}", result.content);
        serde_json::from_str(&result.content).unwrap()
    }

    #[test]
    fn exact_names_skip_description_matches_and_direct_tools() {
        let result = search("computer_snapshot");
        assert_eq!(result["tools"].as_array().unwrap().len(), 1);
        assert_eq!(result["tools"][0]["name"], "computer_snapshot");
        assert!(result.get("omitted").is_none());
        let result = search("computer_click, UPDATE_THREAD computer_snapshot computer_click");
        let tools = result["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[0]["name"], "computer_click");
        assert_eq!(tools[1]["name"], "computer_snapshot");
    }

    #[test]
    fn search_names_the_remaining_tools_without_sending_their_schemas() {
        let result = search(
            "computer_windows computer_snapshot computer_wait computer_click computer_type computer_batch",
        );
        assert_eq!(result["tools"].as_array().unwrap().len(), SEARCH_RESULTS);
        assert_eq!(result["omitted"], json!(["computer_batch"]));
        let broad = search("computer_use");
        assert_eq!(broad, search("computer"));
        assert!(
            broad["omitted"]
                .as_array()
                .unwrap()
                .contains(&json!("computer_batch"))
        );
        let mixed = search("computer_batch computer");
        assert_eq!(mixed["tools"][0]["name"], "computer_batch");
        assert_eq!(mixed["tools"].as_array().unwrap().len(), SEARCH_RESULTS);
    }
}
