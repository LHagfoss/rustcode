use crate::daemon::private_files::{
    lock_private_file, publish_private_json, random_instance_id, read_private_json,
};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;

const LIMIT: u64 = 800 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Row {
    stamp: String,
    rank: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    repository: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    folder: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    loose: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    ids: Option<Vec<String>>,
}

type Rows = BTreeMap<String, Row>;

#[derive(Debug, Clone, Deserialize, Serialize, agent_client_protocol::JsonRpcRequest)]
#[request(method = "_rustcode/folders/sync", response = serde_json::Value)]
pub(crate) struct SyncRequest {
    revision: Option<String>,
    appearance: Option<super::appearance::Appearance>,
    #[serde(default)]
    rows: Rows,
    #[serde(default)]
    groups: Rows,
}

#[derive(Default, Deserialize, Serialize)]
struct Layout {
    revision: String,
    rows: Rows,
    #[serde(default)]
    groups: Rows,
}

fn load(config: &Path) -> Result<Layout> {
    let path = config.join("sidebar/folders.json");
    if !path.try_exists()? {
        return Ok(Layout::default());
    }
    read_private_json(&path, LIMIT)
}

fn valid_key(key: &str) -> bool {
    key.starts_with("folder-")
        && key.len() <= 100
        && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn valid(key: &str, row: &Row) -> bool {
    let stamp = row.stamp.as_bytes();
    if stamp.len() != 50
        || !stamp[..14].iter().all(u8::is_ascii_digit)
        || !stamp[14..]
            .iter()
            .all(|b| b.is_ascii_hexdigit() || *b == b'-')
        || row.rank.unsigned_abs() > 9_007_199_254_740_991
    {
        return false;
    }
    if let Some(ids) = &row.ids {
        return matches!(
            key,
            "order:threads" | "order:pinned" | "order:settled" | "order:snoozed" | "order:working"
        ) && row.folder.is_none()
            && row.label.is_none()
            && row.repository.is_none()
            && ids.iter().all(|id| id.len() <= 384 && id.contains('/'));
    }
    if valid_key(key) {
        return row.folder.is_none()
            && !row.loose
            && row
                .label
                .as_ref()
                .is_none_or(|s| !s.trim().is_empty() && s.chars().count() <= 80)
            && row
                .repository
                .as_ref()
                .is_none_or(|s| s.len() <= 1024 && !s.contains(['/', '\\']));
    }
    row.label.is_none()
        && row.repository.is_none()
        && key.split_once('/').is_some_and(|(host, id)| {
            !host.is_empty()
                && host.len() <= 128
                && !id.is_empty()
                && id.len() <= 256
                && !id.contains('/')
        })
        && row
            .folder
            .as_deref()
            .is_none_or(|name| name == "unassigned" || valid_key(name))
}

fn exchange(config: &Path, request: SyncRequest) -> Result<Value> {
    if let Some(appearance) = request.appearance {
        appearance.apply(config)?;
    }
    let dir = config.join("sidebar");
    let _guard = if request.rows.is_empty() && request.groups.is_empty() {
        None
    } else {
        Some(lock_private_file(&dir, "folders.lock", "sidebar")?)
    };
    let mut layout = load(config)?;
    let mut changed = false;
    for (kept, sent) in [
        (&mut layout.rows, request.rows),
        (&mut layout.groups, request.groups),
    ] {
        for (key, row) in sent {
            ensure!(valid(&key, &row), "invalid sidebar folder entry");
            if kept.get(&key).is_none_or(|old| row.stamp > old.stamp) {
                kept.insert(key, row);
                changed = true;
            }
        }
    }
    if changed {
        layout.revision = random_instance_id()?;
        ensure!(
            serde_json::to_vec(&layout)?.len() as u64 <= LIMIT,
            "sidebar folders exceed the sync limit"
        );
        publish_private_json(&dir.join("folders.json"), &layout)?;
    }
    if request.revision.as_ref() == Some(&layout.revision) {
        return Ok(json!({"revision": layout.revision}));
    }
    Ok(serde_json::to_value(layout)?)
}

pub(crate) fn sync(
    params: Result<SyncRequest, agent_client_protocol::Error>,
) -> Result<Value, agent_client_protocol::Error> {
    let request = params?;
    let config =
        crate::fleet::config_dir().ok_or_else(agent_client_protocol::Error::internal_error)?;
    exchange(&config, request)
        .map_err(|error| agent_client_protocol::Error::internal_error().data(error.to_string()))
}

pub(crate) struct Sidebar {
    host: String,
    rows: Rows,
    groups: Rows,
}

impl Sidebar {
    pub(crate) fn read(config: &Path) -> Self {
        let Layout { rows, groups, .. } = load(config).unwrap_or_default();
        let host = if rows.is_empty() && groups.is_empty() {
            String::new()
        } else {
            crate::fleet::own_id(config)
        };
        Self { host, rows, groups }
    }

    pub(crate) fn folders(&self) -> impl Iterator<Item = (&str, &str, i64)> {
        self.rows.iter().filter_map(|(key, row)| {
            let label = row.label.as_deref()?;
            valid_key(key).then_some((key.as_str(), label, row.rank))
        })
    }

    pub(crate) fn membership(&self, id: &str) -> Option<(&str, &str, i64, i64)> {
        self.placement(&self.rows, id)
    }

    pub(crate) fn group(&self, id: &str) -> Option<(&str, &str, i64, i64)> {
        self.placement(&self.groups, id)
            .filter(|row| row.0 != "unassigned")
    }

    fn placement<'a>(&self, rows: &'a Rows, id: &str) -> Option<(&'a str, &'a str, i64, i64)> {
        let member = rows.get(&format!("{}/{id}", self.host))?;
        let key = member.folder.as_deref()?;
        if key == "unassigned" {
            return member
                .loose
                .then_some((key, "Threads", i64::from(i32::MAX), member.rank));
        }
        let folder = rows.get(key)?;
        Some((key, folder.label.as_deref()?, folder.rank, member.rank))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phone_receives_only_the_local_membership_and_no_directory() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("machines")).unwrap();
        std::fs::write(dir.path().join("machines/host-id"), r#"{"id":"here"}"#).unwrap();
        let stamp = "0000000000000100000000-0000-4000-8000-000000000001";
        let request = serde_json::from_value(json!({"groups":{
            "folder-a":{"stamp":stamp, "rank":1, "label":"Task"},
            "here/work":{"stamp":stamp, "rank":4, "folder":"folder-a"}
        }, "rows":{
            "folder-a":{"stamp":stamp, "rank":-10, "label":"Launch"},
            "folder-b":{"stamp":stamp, "rank":30, "label":"Empty"},
            "folder-c":{"stamp":stamp, "rank":40},
            "here/work":{"stamp":stamp, "rank":2, "folder":"folder-a"},
            "away/work":{"stamp":stamp, "rank":1, "folder":"unassigned","loose":true}
        }}))
        .unwrap();
        let reply = exchange(dir.path(), request).unwrap();
        assert_eq!(reply["rows"]["folder-a"]["label"], "Launch");
        assert_eq!(reply["groups"]["folder-a"]["label"], "Task");
        let local = Sidebar::read(dir.path());
        assert_eq!(local.group("work"), Some(("folder-a", "Task", 1, 4)));
        assert_eq!(
            local.membership("work"),
            Some(("folder-a", "Launch", -10, 2))
        );
        assert_eq!(
            local.folders().collect::<Vec<_>>(),
            [("folder-a", "Launch", -10), ("folder-b", "Empty", 30)]
        );
        assert!(local.membership("other").is_none());
        assert!(
            serde_json::from_value::<SyncRequest>(json!({"rows":{
                "folder-a":{"stamp":stamp, "rank":-10, "label":"Launch", "defaultCwd":"/private"}
            }}))
            .is_err()
        );
    }

    #[test]
    fn offline_replay_cannot_revive_a_deleted_folder_or_replace_unrelated_edits() {
        let dir = tempfile::tempdir().unwrap();
        let send = |rows| {
            exchange(
                dir.path(),
                serde_json::from_value(json!({"rows":rows})).unwrap(),
            )
            .unwrap()
        };
        let first = json!({"folder-x":{"stamp":"0000000000000100000000-0000-4000-8000-000000000001","rank":0,"label":"A"}});
        send(first.clone());
        let next = send(json!({
            "folder-x":{"stamp":"0000000000000200000000-0000-4000-8000-000000000001","rank":0},
            "folder-y":{"stamp":"0000000000000200000000-0000-4000-8000-000000000001","rank":1,"label":"B"}
        }));
        assert_eq!(send(first), next);
        assert!(next["rows"]["folder-x"]["label"].is_null());
        assert_eq!(next["rows"]["folder-y"]["label"], "B");
        let probe = SyncRequest {
            appearance: None,
            revision: Some(next["revision"].as_str().unwrap().into()),
            rows: Rows::new(),
            groups: Rows::new(),
        };
        assert!(exchange(dir.path(), probe).unwrap().get("rows").is_none());
    }
}
