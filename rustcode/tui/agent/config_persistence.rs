use super::*;

pub fn save_global_config(config: &AppConfig) -> Result<(), String> {
    let dir = get_config_dir().ok_or("cannot locate the terminal config directory")?;
    save_config_to_result(&dir, config)
}

pub fn save_entire_config(config: &AppConfig) {
    if !config.is_valid {
        return;
    }
    if let Err(error) = save_entire_config_result(config) {
        eprintln!("[rustcode] WARNING: {error}");
    }
}

/// Save the complete configuration and report failures to interactive callers.
pub(super) fn save_entire_config_result(config: &AppConfig) -> Result<(), String> {
    save_entire_config_for_workspace_result(config, None)
}

pub(super) fn save_entire_config_for_workspace_result(
    config: &AppConfig,
    workspace: Option<&Path>,
) -> Result<(), String> {
    if !config.is_valid {
        return Err("configuration is invalid".to_owned());
    }
    let dir =
        get_config_dir().ok_or_else(|| "could not determine the config directory".to_owned())?;
    let mut persisted = config.clone();
    let workspace = workspace
        .map(Path::to_path_buf)
        .or_else(|| std::env::current_dir().ok());
    if let Some(workspace) = workspace {
        let (_, _, global) = load_config_from(&dir);
        for path in project_config_paths(&workspace) {
            if let Ok(file) = read_toml_config(&path) {
                preserve_project_overrides(&mut persisted, &global, &file);
            }
        }
    }
    save_config_to_result(&dir, &persisted)?;
    if let Some(session_id) = persisted.last_active_session_id.as_deref() {
        session::record_session_settings(session_id, &persisted);
    }
    Ok(())
}

/// Persist Discord Rich Presence in the nearest project file that owns an
/// override, or in the user config when the setting is global.
pub fn save_discord_rpc_enabled(
    config: &AppConfig,
    workspace: Option<&Path>,
) -> Result<(), String> {
    if !config.is_valid {
        return Err("configuration is invalid".to_owned());
    }
    if let Some(workspace) = workspace {
        for path in project_config_paths(workspace).into_iter().rev() {
            let file = read_toml_config(&path)?;
            if file.discord_rpc_enabled.is_some() {
                let contents = fs::read_to_string(&path)
                    .map_err(|error| format!("Failed to read {}: {error}", path.display()))?;
                let mut value: toml::Value = toml::from_str(&contents)
                    .map_err(|error| format!("Failed to parse {}: {error}", path.display()))?;
                let Some(table) = value.as_table_mut() else {
                    return Err(format!("{} must contain a TOML table", path.display()));
                };
                table.insert(
                    "discord_rpc_enabled".to_owned(),
                    toml::Value::Boolean(config.discord_rpc_enabled),
                );
                let updated = toml::to_string_pretty(&value)
                    .map_err(|error| format!("failed to serialize {}: {error}", path.display()))?;
                write_config_file(&path, &updated)
                    .map_err(|error| format!("failed to write {}: {error}", path.display()))?;
                return Ok(());
            }
        }
    }
    save_entire_config_for_workspace_result(config, workspace)
}

pub(super) fn save_config_to_result(dir: &Path, config: &AppConfig) -> Result<(), String> {
    if !config.is_valid {
        return Err("configuration is invalid".to_owned());
    }
    fs::create_dir_all(dir).map_err(|error| {
        format!(
            "failed to create config directory {}: {error}",
            dir.display()
        )
    })?;

    let file = TomlConfig {
        version: Some(CONFIG_FORMAT_VERSION),
        default: Some(config.default.clone().into()),
        models: Some(config.models.clone()),
        providers: Some(config.providers.clone()),
        vision_model: config.vision_model.clone(),
        tool_protocol: Some(config.tool_protocol),
        max_tool_rounds: Some(config.max_tool_rounds),
        max_total_tool_rounds: Some(config.max_total_tool_rounds),
        subagent_concurrency_limit: Some(config.subagent_concurrency_limit),
        delegation_enabled: Some(config.delegation_enabled),
        loop_guard: Some(config.loop_guard),
        last_active_session_id: config.last_active_session_id.clone(),
        mcp_servers: Some(config.mcp_servers.clone()),
        approved_command_prefixes: Some(config.approved_command_prefixes.clone()),
        denied_command_prefixes: Some(config.denied_command_prefixes.clone()),
        sandbox_mode: Some(config.sandbox_mode),
        audio: Some(config.audio.clone()),
        discord_rpc_enabled: Some(config.discord_rpc_enabled),
        fullscreen: Some(config.fullscreen),
        preserve_transcript_scrollback: Some(config.preserve_transcript_scrollback),
        reduced_motion: Some(config.reduced_motion),
        auto_recap: Some(config.auto_recap),
        prompt_improver: Some(config.prompt_improver),
        legacy_laya: config.legacy_laya.clone(),
        agent_mode: Some(config.agent_mode),
        verbosity: Some(config.verbosity.clone()),
        debug_verbose_network_logging: Some(config.debug_verbose_network_logging),
        theme: Some(config.theme.clone()),
        extra_skill_dirs: Some(config.extra_skill_dirs.clone()),
        start_time: config.start_time,
    };

    let path = dir.join(CONFIG_TOML_FILE);
    let contents = toml::to_string_pretty(&file)
        .map_err(|error| format!("failed to serialize {}: {error}", path.display()))?;
    write_config_file(&path, &contents)
        .map_err(|error| format!("failed to write {}: {error}", path.display()))
}

#[cfg(test)]
pub(super) fn save_config_to(dir: &Path, config: &AppConfig) {
    if let Err(error) = save_config_to_result(dir, config) {
        eprintln!("[rustcode] WARNING: {error}");
    }
}

pub(super) fn read_toml_config(path: &Path) -> Result<TomlConfig, String> {
    let contents = fs::read_to_string(path)
        .map_err(|error| format!("Failed to read {}: {error}", path.display()))?;
    let document = toml::from_str::<toml::Value>(&contents)
        .map_err(|error| format!("Failed to parse {}: {error}", path.display()))?;
    let file = document
        .try_into::<TomlConfig>()
        .map_err(|error| format!("Failed to parse {}: {error}", path.display()))?;
    if let Some(version) = file.version
        && version > CONFIG_FORMAT_VERSION
    {
        return Err(format!(
            "{} uses unsupported config format version {} (this version supports up to {})",
            path.display(),
            version,
            CONFIG_FORMAT_VERSION
        ));
    }
    Ok(file)
}

pub(super) fn apply_toml_config(config: &mut AppConfig, file: TomlConfig) {
    if let Some(default) = file.default {
        apply_default_override(config, default);
    }
    if let Some(models) = file.models {
        config.models = models;
    }
    if let Some(providers) = file.providers {
        for provider in providers {
            if let Some(existing) = config
                .providers
                .iter_mut()
                .find(|entry| entry.id.eq_ignore_ascii_case(&provider.id))
            {
                *existing = provider;
            } else {
                config.providers.push(provider);
            }
        }
    }
    if let Some(vision_model) = file.vision_model {
        config.vision_model = Some(vision_model);
    }
    if let Some(tool_protocol) = file.tool_protocol {
        config.tool_protocol = tool_protocol;
    }
    if let Some(max_tool_rounds) = file.max_tool_rounds {
        config.max_tool_rounds = max_tool_rounds;
    }
    if let Some(max_total_tool_rounds) = file.max_total_tool_rounds {
        config.max_total_tool_rounds = max_total_tool_rounds;
    }
    if let Some(limit) = file.subagent_concurrency_limit {
        config.subagent_concurrency_limit = limit;
    }
    if let Some(enabled) = file.delegation_enabled {
        config.delegation_enabled = enabled;
    }
    if let Some(loop_guard) = file.loop_guard {
        config.loop_guard = loop_guard;
    }
    if let Some(session_id) = file.last_active_session_id {
        config.last_active_session_id = Some(session_id);
    }
    if let Some(mcp_servers) = file.mcp_servers {
        config.mcp_servers = mcp_servers;
    }
    if let Some(prefixes) = file.approved_command_prefixes {
        config.approved_command_prefixes = prefixes;
    }
    if let Some(prefixes) = file.denied_command_prefixes {
        config.denied_command_prefixes = prefixes;
    }
    if let Some(sandbox_mode) = file.sandbox_mode {
        config.sandbox_mode = sandbox_mode;
    }
    if let Some(audio) = file.audio {
        config.audio = audio;
    }
    if let Some(enabled) = file.discord_rpc_enabled {
        config.discord_rpc_enabled = enabled;
    }
    if let Some(fullscreen) = file.fullscreen {
        config.fullscreen = fullscreen;
    }
    if let Some(preserve_transcript_scrollback) = file.preserve_transcript_scrollback {
        config.preserve_transcript_scrollback = preserve_transcript_scrollback;
    }
    if let Some(reduced_motion) = file.reduced_motion {
        config.reduced_motion = reduced_motion;
    }
    if let Some(auto_recap) = file.auto_recap {
        config.auto_recap = auto_recap;
    }
    if let Some(prompt_improver) = file.prompt_improver {
        config.prompt_improver = prompt_improver;
    }
    if file.legacy_laya.is_some() {
        config.legacy_laya = file.legacy_laya;
    }
    if let Some(agent_mode) = file.agent_mode {
        config.agent_mode = agent_mode;
    }
    if let Some(verbosity) = file.verbosity {
        config.verbosity = verbosity;
    }
    if let Some(enabled) = file.debug_verbose_network_logging {
        config.debug_verbose_network_logging = enabled;
    }
    if let Some(theme) = file.theme {
        config.theme = theme;
    }
    if let Some(dirs) = file.extra_skill_dirs {
        config.extra_skill_dirs = dirs;
    }
    if file.start_time.is_some() {
        config.start_time = file.start_time;
    }
}

pub(super) fn apply_default_override(config: &mut AppConfig, default: DefaultOverride) {
    match default {
        DefaultOverride::Simple(name) => config.default = DefaultConfig::Simple(name),
        DefaultOverride::Table { big, small } => {
            let current_big = config.default.big().to_string();
            let current_small = config.default.small().to_string();
            config.default = DefaultConfig::Table {
                big: big.unwrap_or(current_big),
                small: small.unwrap_or(current_small),
            };
        }
        DefaultOverride::Array(values) => config.default = DefaultConfig::Array(values),
    }
}

pub(super) fn apply_project_toml_config(config: &mut AppConfig, mut file: TomlConfig) {
    file.last_active_session_id = None;
    file.start_time = None;
    file.approved_command_prefixes = None;
    file.denied_command_prefixes = None;
    file.sandbox_mode = None;
    file.loop_guard = None;
    file.delegation_enabled = None;
    file.legacy_laya = None;
    file.extra_skill_dirs = None;
    file.providers = None;
    if let Some(models) = file.models.as_mut() {
        for model in models {
            let trusted = config.models.iter().find(|saved| {
                saved.name == model.name
                    && saved.url == model.url
                    && saved.endpoint_url() == model.endpoint_url()
            });
            model.thinking_router = None;
            model.credential = trusted.and_then(|saved| saved.credential.clone());
            model.env_key = trusted.and_then(|saved| saved.env_key.clone());
            model.api_key = trusted.and_then(|saved| saved.api_key.clone());
        }
    }
    apply_toml_config(config, file);
}

pub(super) fn preserve_project_overrides(
    persisted: &mut AppConfig,
    global: &AppConfig,
    file: &TomlConfig,
) {
    if file.default.is_some() {
        persisted.default = global.default.clone();
    }
    if file.models.is_some() {
        persisted.models = global.models.clone();
    }
    if file.providers.is_some() {
        persisted.providers = global.providers.clone();
    }
    if file.vision_model.is_some() {
        persisted.vision_model = global.vision_model.clone();
    }
    if file.tool_protocol.is_some() {
        persisted.tool_protocol = global.tool_protocol;
    }
    if file.max_tool_rounds.is_some() {
        persisted.max_tool_rounds = global.max_tool_rounds;
    }
    if file.max_total_tool_rounds.is_some() {
        persisted.max_total_tool_rounds = global.max_total_tool_rounds;
    }
    if file.subagent_concurrency_limit.is_some() {
        persisted.subagent_concurrency_limit = global.subagent_concurrency_limit;
    }
    if file.delegation_enabled.is_some() {
        persisted.delegation_enabled = global.delegation_enabled;
    }
    if file.mcp_servers.is_some() {
        persisted.mcp_servers = global.mcp_servers.clone();
    }
    if file.audio.is_some() {
        persisted.audio = global.audio.clone();
    }
    if file.discord_rpc_enabled.is_some() {
        persisted.discord_rpc_enabled = global.discord_rpc_enabled;
    }
    if file.agent_mode.is_some() {
        persisted.agent_mode = global.agent_mode;
    }
    if file.sandbox_mode.is_some() {
        persisted.sandbox_mode = global.sandbox_mode;
    }
    if file.verbosity.is_some() {
        persisted.verbosity = global.verbosity.clone();
    }
    if file.debug_verbose_network_logging.is_some() {
        persisted.debug_verbose_network_logging = global.debug_verbose_network_logging;
    }
    if file.theme.is_some() {
        persisted.theme = global.theme.clone();
    }
    if file.extra_skill_dirs.is_some() {
        persisted.extra_skill_dirs = global.extra_skill_dirs.clone();
    }
}

/// Create a small project override from global model selection. Deliberately
/// do not copy model profiles, API keys, MCP servers, session state, or other
/// machine-specific state into a project file.
pub fn init_project_config(workspace: &Path) -> Result<PathBuf, String> {
    let workspace = fs::canonicalize(workspace).map_err(|error| {
        format!(
            "could not resolve workspace {}: {error}",
            workspace.display()
        )
    })?;
    let project_dir = workspace.join(PROJECT_CONFIG_DIR);
    let path = project_dir.join(PROJECT_CONFIG_FILE);
    if path.exists() {
        return Err(format!("project config already exists: {}", path.display()));
    }

    let (_, _, global) = load_config();
    let file = TomlConfig {
        version: Some(CONFIG_FORMAT_VERSION),
        default: Some(global.default.into()),
        models: None,
        providers: None,
        vision_model: None,
        tool_protocol: None,
        max_tool_rounds: None,
        max_total_tool_rounds: None,
        subagent_concurrency_limit: None,
        delegation_enabled: None,
        loop_guard: None,
        last_active_session_id: None,
        mcp_servers: None,
        approved_command_prefixes: None,
        denied_command_prefixes: None,
        sandbox_mode: None,
        audio: None,
        discord_rpc_enabled: None,
        fullscreen: None,
        preserve_transcript_scrollback: None,
        reduced_motion: None,
        auto_recap: None,
        prompt_improver: None,
        legacy_laya: None,
        agent_mode: None,
        verbosity: None,
        debug_verbose_network_logging: None,
        theme: None,
        extra_skill_dirs: None,
        start_time: None,
    };
    let contents = toml::to_string_pretty(&file)
        .map_err(|error| format!("could not serialize project config: {error}"))?;

    fs::create_dir_all(&project_dir)
        .map_err(|error| format!("could not create {}: {error}", project_dir.display()))?;
    write_config_file(&path, &contents)
        .map_err(|error| format!("could not write {}: {error}", path.display()))?;
    ensure_project_gitignore(&workspace)?;
    Ok(path)
}

pub(super) fn ensure_project_gitignore(workspace: &Path) -> Result<(), String> {
    let path = workspace.join(".gitignore");
    let current = fs::read_to_string(&path).unwrap_or_default();
    if current
        .lines()
        .any(|line| line.trim() == PROJECT_GITIGNORE_ENTRY)
    {
        return Ok(());
    }

    let mut updated = current;
    if !updated.is_empty() && !updated.ends_with('\n') {
        updated.push('\n');
    }
    updated.push_str(PROJECT_GITIGNORE_ENTRY);
    updated.push('\n');
    fs::write(&path, updated)
        .map_err(|error| format!("could not update {}: {error}", path.display()))
}

pub(super) fn write_config_file(path: &Path, contents: &str) -> std::io::Result<()> {
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("config.toml");
    let temporary = path.with_file_name(format!(".{file_name}.tmp-{}", std::process::id()));
    fs::write(&temporary, contents)?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&temporary, fs::Permissions::from_mode(0o600))?;
    }

    let result = replace_file(&temporary, path);
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}
