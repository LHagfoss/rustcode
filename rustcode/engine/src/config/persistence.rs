use super::*;

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            default: DefaultConfig::Table {
                big: "gemini-3.6-flash".to_string(),
                small: "gemini-3.6-flash".to_string(),
            },
            models: vec![
                ModelProfile {
                    name: "qwen3.6-dense".to_string(),
                    url: "http://100.90.28.23:11434/v1/chat/completions".to_string(),
                    model: "qwen3.6:27b-coding-mxfp8".to_string(),
                    context_window: Some(128000),
                    engine: Some("ollama".to_string()),
                    api_key: None,
                    env_key: None,
                    tool_protocol: None,
                    enable_thinking: None,
                    reasoning_effort: None,
                    max_tokens: None,
                    supports_vision: Some(false),
                    ..Default::default()
                },
                ModelProfile {
                    name: "gemini-3.6-flash".to_string(),
                    url: "http://localhost:3000/v1/chat/completions".to_string(),
                    model: "gemini-3.6-flash".to_string(),
                    context_window: Some(128000),
                    engine: Some("openai".to_string()),
                    api_key: None,
                    env_key: None,
                    tool_protocol: None,
                    enable_thinking: None,
                    reasoning_effort: None,
                    max_tokens: None,
                    supports_vision: Some(true),
                    ..Default::default()
                },
                ModelProfile {
                    name: "gemma4:e2b-it-qat".to_string(),
                    url: "http://127.0.0.1:11434/v1/chat/completions".to_string(),
                    model: "gemma4:e2b-it-qat".to_string(),
                    context_window: Some(128000),
                    engine: Some("ollama".to_string()),
                    api_key: None,
                    env_key: None,
                    tool_protocol: None,
                    enable_thinking: None,
                    reasoning_effort: None,
                    max_tokens: None,
                    supports_vision: Some(true),
                    ..Default::default()
                },
                ModelProfile {
                    name: "tinkerer".to_string(),
                    url: "https://tinker.thinkingmachines.dev/services/tinker-prod/oai/api/v1/chat/completions".to_string(),
                    model: "thinkingmachines/Inkling".to_string(),
                    context_window: Some(128000),
                    engine: Some("tinker".to_string()),
                    api_key: None,
                    env_key: Some("TINKER_API_KEY".to_string()),
                    tool_protocol: None,
                    enable_thinking: None,
                    reasoning_effort: None,
                    max_tokens: None,
                    supports_vision: Some(false),
                    ..Default::default()
                },
                ModelProfile {
                    name: "opencode-muse-spark-1.3".to_string(),
                    url: "https://opencode.ai/zen/v1/responses".to_string(),
                    model: "muse-spark-1.3".to_string(),
                    context_window: Some(262_144),
                    engine: Some("openai".to_string()),
                    env_key: Some("OPENCODE_API_KEY".to_string()),
                    api_protocol: Some(ApiProtocol::Responses),
                    tool_protocol: Some(ToolProtocol::ApiNative),
                    supports_vision: Some(false),
                    ..Default::default()
                },
            ],
            providers: default_provider_definitions(),
            tool_protocol: ToolProtocol::default(),
            max_tool_rounds: DEFAULT_MAX_TOOL_ROUNDS,
            max_total_tool_rounds: DEFAULT_MAX_TOTAL_TOOL_ROUNDS,
            subagent_concurrency_limit: DEFAULT_SUBAGENT_CONCURRENCY_LIMIT,
            delegation_enabled: true,
            loop_guard: LoopGuardConfig::default(),
            computer_use: Default::default(),
            remote: RemoteConfig::default(),
            outside: OutsideConfig::default(),
            server: ServerConfig::default(),
            vision_model: Some("gemini-3.6-flash".to_string()),
            last_active_session_id: None,
            mcp_servers: vec![McpServerConfig {
                name: "socraticode".to_string(),
                command: "npx".to_string(),
                args: vec!["-y".to_string(), "socraticode@latest".to_string()],
                env: std::collections::HashMap::new(),
                url: None,
                headers: std::collections::HashMap::new(),
                client_id: None,
                enabled: true,
                always_include: false,
                timeout_secs: None,
            }],
            approved_command_prefixes: Vec::new(),
            denied_command_prefixes: Vec::new(),
            timed_command_approvals: Vec::new(),
            sandbox_mode: SandboxMode::default(),
            discord_rpc_enabled: true,
            fullscreen: false,
            preserve_transcript_scrollback: false,
            reduced_motion: false,
            scroll_lines: None,
            auto_recap: true,
            // Engine tests run turns against mock providers that answer a set
            // number of requests; a title request would take one of them.
            generate_session_titles: !cfg!(test),
            prompt_improver: false,
            yolo: false,
            legacy_laya: None,
            agent_mode: AgentMode::default(),
            verbosity: rustcode_core::Verbosity::default(),
            debug_verbose_network_logging: false,
            capture_provider_payloads: false,
            capture_harness_rpc_payloads: false,
            telemetry_retention: default_telemetry_retention(),
            theme: default_theme(),
            extra_skill_dirs: Vec::new(),
            disabled_skills: Vec::new(),
            harness_defaults: crate::harness::config::HarnessDefaults::default(),
            harnesses: Vec::new(),
            harness_accounts: Vec::new(),
            start_time: None,
            is_valid: true,
            session_model: SessionModelScope::default(),
        }
    }
}

pub fn get_config_dir() -> Option<PathBuf> {
    if let Ok(override_dir) = std::env::var("RUSTCODE_CONFIG_DIR")
        && !override_dir.trim().is_empty()
    {
        let dir = PathBuf::from(override_dir);
        let _ = fs::create_dir_all(&dir);
        return Some(dir);
    }
    default_config_dir()
}

/// The configuration directory without `RUSTCODE_CONFIG_DIR`: the user's own.
/// A process started with the variable set to this directory (a gateway the
/// server or the app started) still works for the user's default server.
pub fn default_config_dir() -> Option<PathBuf> {
    #[cfg(test)]
    {
        let dir = test_config_dir();
        let _ = fs::create_dir_all(&dir);
        return Some(dir);
    }
    #[cfg(not(test))]
    {
        #[cfg(windows)]
        let config_root = std::env::var_os("APPDATA")
            .or_else(|| std::env::var_os("LOCALAPPDATA"))
            .map(PathBuf::from)?;

        #[cfg(not(windows))]
        let config_root = std::env::var_os("XDG_CONFIG_HOME")
            .filter(|path| !path.is_empty())
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))?;

        let dir = config_root.join("rustcode");

        if !dir.exists() {
            let legacy = config_root.join("fmr");
            if legacy.exists() && fs::rename(&legacy, &dir).is_ok() {
                let old_history = dir.join("fmr_history.json");
                if old_history.exists() {
                    let _ = fs::rename(&old_history, dir.join(HISTORY_FILE));
                }
            }
        }

        return Some(dir);
    }
}

#[cfg(test)]
fn test_config_dir() -> PathBuf {
    let thread = std::thread::current();
    let identity = thread
        .name()
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{:?}", thread.id()));
    let suffix: String = identity
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() {
                character
            } else {
                '_'
            }
        })
        .take(80)
        .collect();
    std::env::temp_dir().join(format!(
        "rustcode_test_config_{}_{}",
        std::process::id(),
        suffix
    ))
}

fn default_endpoint(config: &AppConfig) -> (String, String) {
    config
        .models
        .first()
        .map(|profile| (profile.url.clone(), profile.model.clone()))
        .unwrap_or_default()
}

/// Print each credential warning to stderr and the debug log once per
/// process, so a profile that stores the same secret in `api_key` and
/// `env_key` is visible rather than silent. Returns the lines actually
/// emitted; the secret is never part of any of them.
pub fn warn_credential_misconfigurations(config: &AppConfig) -> Vec<String> {
    use std::collections::HashSet;
    use std::sync::{LazyLock, Mutex};

    static EMITTED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);
    let mut emitted = Vec::new();
    for warning in config.credential_warnings() {
        let first_time = EMITTED
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(warning.clone());
        if !first_time {
            continue;
        }
        let line = format!("[rustcode] WARNING: {warning}");
        eprintln!("{line}");
        crate::dbg_log!("[config] {warning}");
        emitted.push(line);
    }
    emitted
}

pub fn load_config() -> (String, String, AppConfig) {
    match get_config_dir() {
        Some(dir) => load_config_from(&dir),
        None => {
            let config = AppConfig::default();
            let (url, model) = default_endpoint(&config);
            (url, model, config)
        }
    }
}

/// Load global configuration and overlay project configuration files from
/// repository ancestors. Later (closer) project files take precedence over
/// earlier ones, and all project files take precedence over the global file.
pub fn load_config_for_workspace(workspace: &Path) -> (String, String, AppConfig) {
    let (_, _, config) = load_config();
    overlay_project_config(config, workspace)
}

pub(super) fn overlay_project_config(
    mut config: AppConfig,
    workspace: &Path,
) -> (String, String, AppConfig) {
    for path in project_config_paths(workspace) {
        match read_toml_config(&path) {
            Ok(file) => apply_project_toml_config(&mut config, file),
            Err(error) => eprintln!("[rustcode] WARNING: {error}"),
        }
    }
    warn_credential_misconfigurations(&config);
    let (url, model) = resolve_model_endpoint(&config, config.default.big());
    (url, model, config)
}

/// Every file [`load_config_for_workspace`] reads, existing or not: the user
/// config, then the project files in precedence order.
pub(crate) fn config_files_for_workspace(workspace: &Path) -> Vec<PathBuf> {
    get_config_dir()
        .map(|dir| dir.join(CONFIG_TOML_FILE))
        .into_iter()
        .chain(project_config_paths(workspace))
        .collect()
}

pub(super) fn project_config_paths(workspace: &Path) -> Vec<PathBuf> {
    let workspace = fs::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
    let mut ancestors: Vec<PathBuf> = workspace.ancestors().map(Path::to_path_buf).collect();
    ancestors.reverse();
    ancestors
        .into_iter()
        .map(|ancestor| ancestor.join(PROJECT_CONFIG_DIR).join(PROJECT_CONFIG_FILE))
        .filter(|path| path.is_file())
        .collect()
}

/// The endpoint of the profile `name`, else of the first configured profile.
/// An empty `models` list has no endpoint: the compiled profiles are never a
/// fallback, because they name a host this install does not own (see
/// [`AppConfig::model_configuration_error`]).
pub fn resolve_model_endpoint(config: &AppConfig, name: &str) -> (String, String) {
    config
        .models
        .iter()
        .find(|m| m.name == name)
        .or_else(|| config.models.first())
        .map(|p| (p.url.clone(), p.model.clone()))
        .unwrap_or_default()
}

/// Ordered provider fallback chain for a primary profile name: the primary
/// first, then the configured `default.small` profile, then remaining
/// profiles in config order. Capped at 3 so retries stay bounded.
#[cfg(test)]
pub fn fallback_chain<'a>(config: &'a AppConfig, primary: &str) -> Vec<&'a ModelProfile> {
    let mut chain: Vec<&ModelProfile> = Vec::new();
    if let Some(profile) = config.models.iter().find(|m| m.name == primary) {
        chain.push(profile);
    }
    let small = config.default.small();
    if small != primary
        && let Some(profile) = config.models.iter().find(|m| m.name == small)
        && !chain.iter().any(|p| p.name == profile.name)
    {
        chain.push(profile);
    }
    for profile in &config.models {
        if chain.len() >= 3 {
            break;
        }
        if !chain.iter().any(|p| p.name == profile.name) {
            chain.push(profile);
        }
    }
    chain
}

pub fn load_config_from(dir: &Path) -> (String, String, AppConfig) {
    let defaults = AppConfig::default();
    let mut config = defaults.clone();
    let mut is_valid = true;

    let toml_path = dir.join(CONFIG_TOML_FILE);
    if toml_path.exists() {
        match read_toml_config(&toml_path) {
            Ok(file) => apply_toml_config(&mut config, file),
            Err(error) => {
                eprintln!("[rustcode] WARNING: {error}. Using built-in defaults.");
                is_valid = false;
            }
        }
    } else {
        // Compatibility path for pre-0.30 installations. A successful load
        // is migrated to config.toml on the next normal save.
        let models_path = dir.join(MODELS_FILE);
        if models_path.exists() {
            match fs::read_to_string(&models_path)
                .ok()
                .and_then(|content| serde_json::from_str::<ModelsConfig>(&content).ok())
            {
                Some(models) => {
                    config.default = models.default;
                    config.models = models.models;
                    config.vision_model = models.vision_model.or(config.vision_model);
                }
                None => {
                    eprintln!(
                        "[rustcode] WARNING: Failed to parse {}. Using built-in model defaults.",
                        models_path.display()
                    );
                    is_valid = false;
                }
            }
        }

        let runtime_path = dir.join(CONFIG_FILE);
        if runtime_path.exists() {
            match fs::read_to_string(&runtime_path)
                .ok()
                .and_then(|content| serde_json::from_str::<RuntimeConfig>(&content).ok())
            {
                Some(runtime) => {
                    config.tool_protocol = runtime.tool_protocol;
                    config.max_tool_rounds = runtime.max_tool_rounds;
                    config.max_total_tool_rounds = runtime.max_total_tool_rounds;
                    config.subagent_concurrency_limit = runtime.subagent_concurrency_limit;
                    config.delegation_enabled = runtime.delegation_enabled;
                    config.last_active_session_id = runtime.last_active_session_id;
                    config.mcp_servers = runtime.mcp_servers;
                    config.approved_command_prefixes = runtime.approved_command_prefixes;
                    config.denied_command_prefixes = runtime.denied_command_prefixes;
                    config.timed_command_approvals = runtime.timed_command_approvals;
                    config.sandbox_mode = runtime.sandbox_mode;
                    config.agent_mode = runtime.agent_mode;
                    config.verbosity = runtime.verbosity;
                    config.debug_verbose_network_logging = runtime.debug_verbose_network_logging;
                    config.capture_provider_payloads = runtime.capture_provider_payloads;
                    config.capture_harness_rpc_payloads = runtime.capture_harness_rpc_payloads;
                    config.theme = runtime.theme;
                    config.start_time = runtime.start_time;
                    config.discord_rpc_enabled = runtime.discord_rpc_enabled;
                    config.fullscreen = runtime.fullscreen;
                    config.preserve_transcript_scrollback = runtime.preserve_transcript_scrollback;
                    config.reduced_motion = runtime.reduced_motion;
                }
                None => {
                    eprintln!(
                        "[rustcode] WARNING: Failed to parse {}. Using built-in runtime defaults.",
                        runtime_path.display()
                    );
                    is_valid = false;
                }
            }
        }
    }

    config.is_valid = is_valid;

    // backfill windows for profiles saved before the context_window field
    let defaults = AppConfig::default();
    for profile in &mut config.models {
        if profile.context_window.is_none()
            && let Some(d) = defaults.models.iter().find(|m| m.name == profile.name)
        {
            profile.context_window = d.context_window;
        }
    }

    // A profile whose `env_key` is a pasted secret rather than a variable name
    // is a misconfiguration worth surfacing at load time, not a silent no-op.
    warn_credential_misconfigurations(&config);

    let (url, model) = resolve_model_endpoint(&config, config.default.big());

    (url, model, config)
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
pub(crate) fn save_entire_config_result(config: &AppConfig) -> Result<(), String> {
    save_entire_config_for_workspace_result(config, None)
}

fn save_entire_config_for_workspace_result(
    config: &AppConfig,
    workspace: Option<&Path>,
) -> Result<(), String> {
    if !config.is_valid {
        return Err(load_issues::invalid_config_error(
            get_config_dir().as_deref(),
        ));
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
    if persisted.session_model != SessionModelScope::default() {
        let mut written = persisted.clone();
        if dir.join(CONFIG_TOML_FILE).exists() {
            let (_, _, file) = load_config_from(&dir);
            if file.is_valid {
                written.keep_file_model_defaults(&file);
            }
        }
        save_config_to_result(&dir, &written)?;
    } else {
        save_config_to_result(&dir, &persisted)?;
    }
    if let Some(session_id) = persisted.last_active_session_id.as_deref() {
        crate::sessions::record_session_settings(session_id, &persisted);
    }
    Ok(())
}

/// Make `theme` the active theme in the user config, as `/theme` does.
pub fn save_theme(theme: &str) -> Result<(), String> {
    let dir =
        get_config_dir().ok_or_else(|| "could not determine the config directory".to_owned())?;
    let (_, _, mut config) = load_config_from(&dir);
    if !config.is_valid {
        return Err(load_issues::invalid_config_error(
            get_config_dir().as_deref(),
        ));
    }
    config.theme = theme.to_owned();
    save_config_to_result(&dir, &config)
}

/// Persist Discord Rich Presence in the nearest project file that owns an
/// override, or in the user config when the setting is global.
pub fn save_discord_rpc_enabled(
    config: &AppConfig,
    workspace: Option<&Path>,
) -> Result<(), String> {
    if !config.is_valid {
        return Err(load_issues::invalid_config_error(
            get_config_dir().as_deref(),
        ));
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
        return Err(load_issues::invalid_config_error(Some(dir)));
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
        computer_use: Some(config.computer_use.clone()),
        remote: (config.remote != RemoteConfig::default()).then(|| config.remote.clone()),
        outside: (config.outside != OutsideConfig::default()).then(|| config.outside.clone()),
        server: (config.server != ServerConfig::default()).then_some(config.server),
        last_active_session_id: config.last_active_session_id.clone(),
        mcp_servers: Some(config.mcp_servers.clone()),
        approved_command_prefixes: Some(config.approved_command_prefixes.clone()),
        denied_command_prefixes: Some(config.denied_command_prefixes.clone()),
        timed_command_approvals: (!config.timed_command_approvals.is_empty())
            .then(|| config.timed_command_approvals.clone()),
        sandbox_mode: Some(config.sandbox_mode),
        discord_rpc_enabled: Some(config.discord_rpc_enabled),
        fullscreen: Some(config.fullscreen),
        preserve_transcript_scrollback: Some(config.preserve_transcript_scrollback),
        reduced_motion: Some(config.reduced_motion),
        scroll_lines: config.scroll_lines,
        auto_recap: Some(config.auto_recap),
        generate_session_titles: (!config.generate_session_titles).then_some(false),
        prompt_improver: Some(config.prompt_improver),
        yolo: config.yolo.then_some(true),
        legacy_laya: config.legacy_laya.clone(),
        agent_mode: Some(config.agent_mode),
        verbosity: Some(config.verbosity.clone()),
        debug_verbose_network_logging: Some(config.debug_verbose_network_logging),
        capture_provider_payloads: Some(config.capture_provider_payloads),
        capture_harness_rpc_payloads: Some(config.capture_harness_rpc_payloads),
        telemetry_retention: Some(config.telemetry_retention.clone()),
        theme: Some(config.theme.clone()),
        extra_skill_dirs: Some(config.extra_skill_dirs.clone()),
        disabled_skills: (!config.disabled_skills.is_empty())
            .then(|| config.disabled_skills.clone()),
        start_time: config.start_time,
        harness_defaults: (config.harness_defaults
            != crate::harness::config::HarnessDefaults::default())
        .then(|| config.harness_defaults.clone()),
        harnesses: (!config.harnesses.is_empty()).then(|| config.harnesses.clone()),
        harness_accounts: (!config.harness_accounts.is_empty())
            .then(|| config.harness_accounts.clone()),
    };

    let path = dir.join(CONFIG_TOML_FILE);
    let contents = toml::to_string_pretty(&file)
        .map_err(|error| format!("failed to serialize {}: {error}", path.display()))?;
    write_config_file(&path, &contents)
        .map_err(|error| format!("failed to write {}: {error}", path.display()))
}

/// Load the user config in `dir`, apply `edit`, and save it. Refuses an
/// unreadable file rather than overwriting it with defaults.
pub(crate) fn edit_user_config_in<T>(
    dir: &Path,
    edit: impl FnOnce(&mut AppConfig) -> Result<T, String>,
) -> Result<T, String> {
    let (_, _, mut config) = load_config_from(dir);
    if !config.is_valid {
        return Err(format!(
            "the config in {} could not be read; fix it first",
            dir.display()
        ));
    }
    let value = edit(&mut config)?;
    save_config_to_result(dir, &config)?;
    Ok(value)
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
    // The removed `[laya]` table is retained as a raw value so rewrites
    // preserve it, but `apply_toml_config` deliberately ignores it.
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
    if let Some(computer_use) = file.computer_use {
        config.computer_use = computer_use;
    }
    if let Some(loop_guard) = file.loop_guard {
        config.loop_guard = loop_guard;
    }
    if let Some(remote) = file.remote {
        config.remote = remote;
    }
    if let Some(outside) = file.outside {
        config.outside = outside;
    }
    if let Some(server) = file.server {
        config.server = server;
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
    if let Some(approvals) = file.timed_command_approvals {
        config.timed_command_approvals = approvals;
    }
    if let Some(sandbox_mode) = file.sandbox_mode {
        config.sandbox_mode = sandbox_mode;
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
    if let Some(scroll_lines) = file.scroll_lines {
        config.scroll_lines = Some(scroll_lines);
    }
    if let Some(auto_recap) = file.auto_recap {
        config.auto_recap = auto_recap;
    }
    if let Some(generate_session_titles) = file.generate_session_titles {
        config.generate_session_titles = generate_session_titles;
    }
    if let Some(prompt_improver) = file.prompt_improver {
        config.prompt_improver = prompt_improver;
    }
    if let Some(yolo) = file.yolo {
        config.yolo = yolo;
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
    if let Some(enabled) = file.capture_provider_payloads {
        config.capture_provider_payloads = enabled;
    }
    if let Some(enabled) = file.capture_harness_rpc_payloads {
        config.capture_harness_rpc_payloads = enabled;
    }
    if let Some(retention) = file.telemetry_retention {
        config.telemetry_retention = retention;
    }
    if let Some(theme) = file.theme {
        config.theme = theme;
    }
    if let Some(dirs) = file.extra_skill_dirs {
        config.extra_skill_dirs = dirs;
    }
    if let Some(names) = file.disabled_skills {
        config.disabled_skills = names;
    }
    if let Some(defaults) = file.harness_defaults {
        config.harness_defaults = defaults;
    }
    if let Some(harnesses) = file.harnesses {
        config.harnesses = harnesses;
    }
    if let Some(accounts) = file.harness_accounts {
        config.harness_accounts = accounts;
    }
    if file.start_time.is_some() {
        config.start_time = file.start_time;
    }
}

fn apply_default_override(config: &mut AppConfig, default: DefaultOverride) {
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
    // Session state belongs to the user config, never to a project checkout.
    file.last_active_session_id = None;
    file.start_time = None;
    // Command approvals are user trust decisions and must not be granted by a
    // checked-out project configuration.
    file.approved_command_prefixes = None;
    file.denied_command_prefixes = None;
    file.timed_command_approvals = None;
    // A checked-out project must not widen the user's OS command permissions.
    file.sandbox_mode = None;
    // Auto-approval is a user trust decision for the same reason.
    file.yolo = None;
    // Loop-guard budgets are user safety decisions, mirroring command
    // permissions: a project file must not disable recovery guards.
    file.loop_guard = None;
    file.computer_use = None;
    // Which interface exposes the user's sessions is the user's decision.
    file.remote = None;
    // So is whether this machine answers outside agents on the internet.
    file.outside = None;
    // Whether this machine installs updates by itself is the user's decision.
    file.server = None;
    // Delegation is an explicit user-level capability; checked-out project
    // config must not enable it when the user has disabled it.
    file.delegation_enabled = None;
    // Legacy user data should remain attached to the global config, never a
    // checked-out project file.
    file.legacy_laya = None;
    // Skill roots widen what a prompt can see; only the user config may add
    // them, mirroring how project files cannot widen command permissions.
    file.extra_skill_dirs = None;
    // Capturing request and protocol payloads is a privacy choice about the
    // user's own data, so a checked-out project cannot turn it on.
    file.capture_provider_payloads = None;
    file.capture_harness_rpc_payloads = None;
    // Retention is about the user's whole history, not one checkout.
    file.telemetry_retention = None;
    // Skill toggles are user-scoped (#2165): one explicit place to look.
    file.disabled_skills = None;
    // A harness entry names a command to run; only the user may choose one.
    file.harness_defaults = None;
    file.harnesses = None;
    // A harness account names where a thread signs in; only the user may choose one.
    file.harness_accounts = None;
    // Provider definitions and OS credential bindings are user-owned. Keep
    // project model profiles selectable, but never let the checkout create or
    // redirect a binding to a machine's credential-store entry.
    file.providers = None;
    let user_credentials: std::collections::HashMap<String, Option<CredentialRef>> = config
        .models
        .iter()
        .map(|model| (model.name.clone(), model.credential.clone()))
        .collect();
    // Additional endpoints receiving conversation context must be user-configured.
    if let Some(models) = file.models.as_mut() {
        for model in models {
            model.thinking_router = None;
            model.credential = user_credentials.get(&model.name).cloned().flatten();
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
    if file.capture_provider_payloads.is_some() {
        persisted.capture_provider_payloads = global.capture_provider_payloads;
    }
    if file.capture_harness_rpc_payloads.is_some() {
        persisted.capture_harness_rpc_payloads = global.capture_harness_rpc_payloads;
    }
    if file.telemetry_retention.is_some() {
        persisted.telemetry_retention = global.telemetry_retention.clone();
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
        computer_use: None,
        remote: None,
        outside: None,
        server: None,
        last_active_session_id: None,
        mcp_servers: None,
        approved_command_prefixes: None,
        denied_command_prefixes: None,
        timed_command_approvals: None,
        sandbox_mode: None,
        discord_rpc_enabled: None,
        fullscreen: None,
        preserve_transcript_scrollback: None,
        reduced_motion: None,
        scroll_lines: None,
        auto_recap: None,
        generate_session_titles: None,
        prompt_improver: None,
        yolo: None,
        legacy_laya: None,
        agent_mode: None,
        verbosity: None,
        debug_verbose_network_logging: None,
        capture_provider_payloads: None,
        capture_harness_rpc_payloads: None,
        telemetry_retention: None,
        theme: None,
        extra_skill_dirs: None,
        disabled_skills: None,
        start_time: None,
        harness_defaults: None,
        harnesses: None,
        harness_accounts: None,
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

fn ensure_project_gitignore(workspace: &Path) -> Result<(), String> {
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

fn write_config_file(path: &Path, contents: &str) -> std::io::Result<()> {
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
