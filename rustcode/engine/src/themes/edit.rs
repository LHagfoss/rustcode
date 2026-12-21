use super::{
    ColorSpec, DesktopTable, ROLES, TOKENS, Theme, ThemeEntry, ThemeSource, find, load_themes,
    palette, valid_name,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Seeds {
    pub bg: String,
    pub accent: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Edit {
    pub name: Option<String>,
    pub from: String,
    pub palette: Option<Seeds>,
    #[serde(default)]
    pub tokens: BTreeMap<String, String>,
}

impl Edit {
    pub(crate) fn apply(self, workspace: Option<&Path>) -> Result<ThemeEntry, String> {
        let themes = load_themes(workspace);
        let source =
            find(&themes, &self.from).ok_or_else(|| format!("no theme named '{}'", self.from))?;
        let mut file = if let Some(seeds) = self.palette {
            let mut table = toml::Table::new();
            table.insert("name".into(), toml::Value::String(source.name().to_owned()));
            table.insert(
                "palette".into(),
                toml::Value::try_from(seeds).map_err(|e| e.to_string())?,
            );
            palette::parse(table)?
        } else {
            source.file.clone()
        };
        let mut desktop = toml::Table::try_from(file.desktop.take().unwrap_or_default())
            .map_err(|e| e.to_string())?;
        for (key, value) in self.tokens {
            if !TOKENS.iter().chain(ROLES).any(|(token, _)| *token == key)
                || ColorSpec::Hex(value.clone()).rgb().is_none()
            {
                return Err(format!("invalid theme colour for {key}"));
            }
            desktop.insert(key, toml::Value::String(value));
        }
        file.desktop = Some(
            desktop
                .try_into::<DesktopTable>()
                .map_err(|e| e.to_string())?,
        );
        let Some(name) = self.name else {
            return Ok(Theme::new(file, ThemeSource::User, None).entry());
        };
        if !valid_name(&name) {
            return Err(
                "Use a lowercase theme name with letters, digits, dashes or underscores".into(),
            );
        }
        if find(&themes, &name).is_some() {
            return Err(format!("a theme named '{name}' already exists"));
        }
        file.name = name;
        file.description = Some(format!("Based on {}", source.name()));
        let content = toml::to_string_pretty(&file).map_err(|e| e.to_string())?;
        let path = super::write_new(&file.name, &content)?;
        Ok(Theme::new(file, ThemeSource::User, Some(path)).entry())
    }
}
