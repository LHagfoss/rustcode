//! What a `thread_usage` or `query_data` answer reached. The data store is
//! one machine's: the turns RustCode ran there. An answer names that machine,
//! lists the other paired machines that keep stores of their own and says how
//! to read them, so an empty answer is not taken for "there is no such usage".

use serde_json::{Map, Value, json};

/// What no data store holds, said on every answer.
pub(super) const NOT_RECORDED: &str = "Only turns RustCode ran are recorded: a harness used outside RustCode (pi, Claude Code or Codex run directly in a terminal) is not in any store.";

/// One paired machine as `machines.json` saves it; the rest is ignored.
#[derive(Debug, Default, serde::Deserialize)]
struct Saved {
    #[serde(default)]
    host_id: String,
    #[serde(default)]
    name: String,
}

#[derive(Debug, Default, serde::Deserialize)]
struct Registry {
    #[serde(default)]
    machines: Vec<Saved>,
}

/// The other machines paired on disk, as `(id, name)`.
fn paired_machines() -> Vec<(String, String)> {
    let registry = crate::config::get_config_dir()
        .and_then(|dir| std::fs::read_to_string(dir.join("machines.json")).ok())
        .and_then(|text| serde_json::from_str::<Registry>(&text).ok())
        .unwrap_or_default();
    registry
        .machines
        .into_iter()
        .filter(|saved| !saved.host_id.trim().is_empty())
        .map(|saved| {
            let name = if saved.name.trim().is_empty() {
                saved.host_id.clone()
            } else {
                saved.name
            };
            (saved.host_id, name)
        })
        .collect()
}

/// How to read another machine's store with `tool`.
fn how_to_reach(tool: &str) -> &'static str {
    if tool == super::QUERY_DATA {
        "pass its id or name as `machine` where supported; its owner must grant data queries"
    } else {
        "pass one's id or name as `machine`"
    }
}

/// The fields an answer from `local` (this machine) carries, given the other
/// paired machines.
pub(super) fn fields(tool: &str, local: &str, others: &[(String, String)]) -> Map<String, Value> {
    let mut fields = Map::new();
    fields.insert("machine".to_owned(), json!(local));
    fields.insert(
        "machine_id".to_owned(),
        json!(super::local::LOCAL_MACHINE_ID),
    );
    fields.insert("not_recorded".to_owned(), json!(NOT_RECORDED));
    if others.is_empty() {
        return fields;
    }
    let names: Vec<&str> = others.iter().map(|(_, name)| name.as_str()).collect();
    fields.insert(
        "other_machines".to_owned(),
        Value::Array(
            others
                .iter()
                .map(|(id, name)| json!({"id": id, "name": name}))
                .collect(),
        ),
    );
    fields.insert(
        "machines_note".to_owned(),
        json!(format!(
            "This is {local}'s data store only. Paired machines keep their own ({}); to read theirs, {}.",
            names.join(", "),
            how_to_reach(tool),
        )),
    );
    fields
}

/// Add what `answer` reached, for an answer read on this machine.
pub(super) fn mark_local(tool: &str, answer: &mut Value) {
    if let Some(object) = answer.as_object_mut() {
        object.extend(fields(
            tool,
            &super::local::local_name(),
            &paired_machines(),
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_lone_machine_is_named_and_says_what_is_never_recorded() {
        let alone = fields(super::super::THREAD_USAGE, "LagosVPS", &[]);
        assert_eq!(alone["machine"], "LagosVPS");
        assert_eq!(alone["machine_id"], "local");
        assert!(alone["not_recorded"].as_str().unwrap().contains("pi"));
        assert!(!alone.contains_key("other_machines"));
        assert!(!alone.contains_key("machines_note"));
    }

    #[test]
    fn other_paired_machines_are_listed_with_how_to_read_them() {
        let others = vec![("abc123".to_owned(), "Main Mac".to_owned())];
        let usage = fields(super::super::THREAD_USAGE, "LagosVPS", &others);
        assert_eq!(
            usage["other_machines"],
            json!([{"id": "abc123", "name": "Main Mac"}])
        );
        let note = usage["machines_note"].as_str().unwrap();
        assert!(note.contains("LagosVPS's data store only"), "{note}");
        assert!(note.contains("Main Mac"), "{note}");
        assert!(note.contains("`machine`"), "{note}");
        let sql = fields(super::super::QUERY_DATA, "LagosVPS", &others);
        let note = sql["machines_note"].as_str().unwrap();
        assert!(note.contains("`machine`"), "{note}");
        assert!(note.contains("grant data queries"), "{note}");
    }
}
