use crate::daemon::private_files::{lock_private_file, publish_private_json, read_private_json};
use anyhow::{Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

const LIMIT: u64 = 4 * 1024 * 1024;

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Appearance {
    pub machine: Option<String>,
    #[serde(default)]
    pub icons: BTreeMap<String, String>,
}

fn valid_icon(icon: &str) -> bool {
    if let Some(data) = icon.strip_prefix("data:image/png;base64,") {
        return data.len() <= 32 * 1024
            && STANDARD.decode(data).is_ok_and(|bytes| {
                bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
                    && bytes.len() >= 24
                    && bytes[16..24]
                        .chunks_exact(4)
                        .all(|n| (1..=64).contains(&u32::from_be_bytes([n[0], n[1], n[2], n[3]])))
            });
    }
    icon.split_once(':').is_some_and(|(symbol, color)| {
        !symbol.is_empty()
            && symbol.len() <= 24
            && symbol.bytes().all(|c| c.is_ascii_alphabetic())
            && matches!(
                color,
                "Gray" | "Red" | "Amber" | "Green" | "Blue" | "Violet" | "Pink"
            )
    })
}

impl Appearance {
    pub fn read(config: &Path) -> Result<Self> {
        let path = config.join("sidebar/appearance.json");
        if !path.try_exists()? {
            return Ok(Self::default());
        }
        read_private_json(&path, LIMIT)
    }

    pub fn apply(self, config: &Path) -> Result<()> {
        let dir = config.join("sidebar");
        let _guard = lock_private_file(&dir, "appearance.lock", "sidebar")?;
        let mut stored = Self::read(config)?;
        let before = stored.clone();
        if let Some(machine) = self.machine {
            ensure!(
                machine.len() <= 24 && machine.bytes().all(|c| c.is_ascii_alphabetic()),
                "invalid machine icon"
            );
            stored.machine = Some(machine);
        }
        for (path, icon) in self.icons {
            ensure!(
                !path.is_empty() && path.len() <= 4096,
                "invalid project key"
            );
            if icon.is_empty() {
                stored.icons.remove(&path);
            } else {
                ensure!(valid_icon(&icon), "invalid project icon");
                stored.icons.insert(path, icon);
            }
        }
        if stored != before {
            ensure!(
                serde_json::to_vec(&stored)?.len() as u64 <= LIMIT,
                "project icons exceed the sync limit"
            );
            publish_private_json(&dir.join("appearance.json"), &stored)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn icons_are_scoped_bounded_and_resettable() {
        let dir = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let set = |icon: &str| {
            Appearance {
                machine: Some("server".into()),
                icons: BTreeMap::from([("/repo".into(), icon.into())]),
            }
            .apply(dir.path())
        };
        set("Code:Blue").unwrap();
        assert!(set("https://example.com/image").is_err());
        assert!(set("data:image/png;base64,AAAA").is_err());
        assert_eq!(
            Appearance::read(dir.path()).unwrap().icons["/repo"],
            "Code:Blue"
        );
        assert!(Appearance::read(other.path()).unwrap().icons.is_empty());
        set("").unwrap();
        assert!(Appearance::read(dir.path()).unwrap().icons.is_empty());
    }
}
