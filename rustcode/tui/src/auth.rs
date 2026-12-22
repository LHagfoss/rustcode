use anyhow::{Result, ensure};
use terminal_agent::config::{self, AppConfig, ModelProfile};
use terminal_agent::provider_auth;
use url::{Host, Url};

#[derive(Debug, clap::Subcommand)]
pub enum Command {
    /// Connect a ChatGPT subscription and import the account's models
    Login {
        /// Reconnect an existing account by the ID from auth status
        #[arg(conflicts_with = "new")]
        account: Option<String>,
        /// Print a sign-in link without launching a browser
        #[arg(long)]
        headless: bool,
        /// Connect another account instead of refreshing the current one
        #[arg(long)]
        new: bool,
    },
    /// List accounts and model profiles, with the default marked *
    Status,
    /// Fetch the latest model catalog for a ChatGPT account
    Refresh { account: Option<String> },
    /// Sign out of one ChatGPT account or explicitly sign out of all
    Logout {
        #[arg(required_unless_present = "all", conflicts_with = "all")]
        account: Option<String>,
        #[arg(long)]
        all: bool,
    },
    /// Save an OpenAI-compatible profile and make it the default
    Add {
        name: String,
        /// API base URL or full chat/completions or responses endpoint
        #[arg(long)]
        url: String,
        #[arg(long)]
        model: String,
        /// Name of the environment variable containing the key
        #[arg(long)]
        env_key: Option<String>,
    },
    /// Change the default model profile
    Use { name: String },
    /// Forget a profile without revoking account access
    Remove { name: String },
}

fn endpoint(input: &str) -> Result<String> {
    let mut url = Url::parse(input)?;
    let local = match url.host() {
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        Some(Host::Domain("localhost")) => true,
        _ => false,
    };
    ensure!(
        url.scheme() == "https" || (local && url.scheme() == "http"),
        "use HTTPS or a loopback HTTP server"
    );
    ensure!(
        url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "use a plain endpoint without credentials, query or fragment"
    );
    let path = url.path().trim_end_matches('/');
    let path = if path.is_empty() {
        "/v1/chat/completions".to_owned()
    } else if path.ends_with("/responses") || path.ends_with("/chat/completions") {
        path.to_owned()
    } else {
        format!("{path}/chat/completions")
    };
    url.set_path(&path);
    Ok(url.into())
}

fn add_profile(
    config: &mut AppConfig,
    name: &str,
    url: &str,
    model: &str,
    env_key: Option<&str>,
) -> Result<()> {
    ensure!(
        !name.is_empty()
            && name
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
            && !name.starts_with('-'),
        "use letters, digits, dot, underscore or dash in the profile name"
    );
    ensure!(
        !config.models.iter().any(|p| p.name == name),
        "profile already exists"
    );
    ensure!(
        !model.trim().is_empty() && !model.contains(char::is_control),
        "invalid model ID"
    );
    if let Some(key) = env_key {
        ensure!(
            !key.is_empty()
                && !key.as_bytes()[0].is_ascii_digit()
                && key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_'),
            "pass an environment variable name to --env-key"
        );
    }
    config.models.push(ModelProfile {
        name: name.into(),
        model: model.trim().into(),
        url: endpoint(url)?,
        env_key: env_key.map(str::to_owned),
        engine: Some("openai".into()),
        ..Default::default()
    });
    config.default.set_big(name.into());
    Ok(())
}

fn account_command(action: &str, account: Option<&str>) -> Result<String> {
    let mut input = format!("{action} openai");
    if let Some(id) = account {
        ensure!(
            !id.is_empty() && !id.contains(char::is_whitespace),
            "invalid account ID"
        );
        input.push(' ');
        input.push_str(id);
    }
    Ok(input)
}

fn global() -> Result<AppConfig> {
    let dir = config::get_config_dir().ok_or_else(|| anyhow::anyhow!("no config directory"))?;
    let (_, _, config) = config::load_config_from(&dir);
    ensure!(
        config.is_valid,
        "repair the config in {} before changing accounts",
        dir.display()
    );
    Ok(config)
}

pub async fn run(command: &Command) -> Result<()> {
    let mut config = global()?;
    let input = match command {
        Command::Login {
            headless,
            new,
            account,
        } => {
            if let Some(id) = account {
                ensure!(
                    provider_auth::has_saved_account("openai", id),
                    "unknown account ID, see rustcode auth status"
                );
            }
            let mut input = account_command("login", account.as_deref())?;
            if *new {
                input.push_str(" new");
            }
            if *headless {
                input.push_str(" --headless");
            }
            input
        }
        Command::Status => {
            for p in &config.models {
                let mark = if p.name == config.default.big() {
                    '*'
                } else {
                    ' '
                };
                println!("{mark} {}  {}", p.name, p.model);
            }
            "accounts".into()
        }
        Command::Logout { account, .. } => account_command("logout", account.as_deref())?,
        Command::Refresh { account } => account_command("refresh", account.as_deref())?,
        Command::Add {
            name,
            url,
            model,
            env_key,
        } => {
            add_profile(&mut config, name, url, model, env_key.as_deref())?;
            return persist(&config);
        }
        Command::Use { name } => {
            ensure!(
                config.models.iter().any(|p| p.name == *name),
                "unknown model profile"
            );
            config.default.set_big(name.clone());
            return persist(&config);
        }
        Command::Remove { name } => {
            ensure!(
                config.default.big() != name
                    && config.default.small() != name
                    && config.vision_model.as_ref() != Some(name),
                "select another default, small or vision profile before removing this one"
            );
            let index = config
                .models
                .iter()
                .position(|p| p.name == *name)
                .ok_or_else(|| anyhow::anyhow!("unknown model profile"))?;
            config.models.remove(index);
            return persist(&config);
        }
    };
    let (progress, mut messages) = tokio::sync::mpsc::channel::<String>(8);
    let printer = tokio::spawn(async move {
        while let Some(message) = messages.recv().await {
            eprintln!("{message}");
        }
    });
    let result = provider_auth::execute_command_with_progress(
        &input,
        &config,
        &tokio_util::sync::CancellationToken::new(),
        Some(progress),
    )
    .await;
    printer.await?;
    let result = result?;
    if result.profile.is_some() || !result.profiles.is_empty() {
        let mut current = global()?;
        if provider_auth::apply_auth_result(&mut current, &result).is_some() {
            persist(&current)?;
        }
    }
    println!("{}", result.message);
    Ok(())
}

fn persist(config: &AppConfig) -> Result<()> {
    config::save_global_config(config).map_err(anyhow::Error::msg)?;
    println!("Default profile  {}", config.default.big());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_base_urls_and_keep_explicit_dialects() {
        for (input, expected) in [
            ("http://[::1]:8000", "http://[::1]:8000/v1/chat/completions"),
            (
                "http://localhost:9000/v1/",
                "http://localhost:9000/v1/chat/completions",
            ),
            (
                "https://api.example/v1/responses/",
                "https://api.example/v1/responses",
            ),
            (
                "https://api.example/v1/chat/completions",
                "https://api.example/v1/chat/completions",
            ),
        ] {
            assert_eq!(endpoint(input).unwrap(), expected);
        }
        for bad in [
            "http://api.example",
            "https://user:pass@api.example",
            "https://api.example/?key=s",
            "file:///tmp",
        ] {
            assert!(endpoint(bad).is_err());
        }
    }

    #[test]
    fn adding_is_non_destructive_and_references_only_an_environment_name() {
        let mut config = AppConfig::default();
        let mut add = |key| {
            add_profile(
                &mut config,
                "work",
                "https://api.example/v1",
                "test",
                Some(key),
            )
        };
        assert!(add("sk-not-a-variable").is_err());
        add("WORK_KEY").unwrap();
        assert!(add("OTHER_KEY").is_err());
        let profile = config.models.last().unwrap();
        assert_eq!(config.default.big(), "work");
        assert_eq!(profile.env_key.as_deref(), Some("WORK_KEY"));
        assert_eq!(profile.api_key, None);
        assert!(account_command("logout", Some("  ")).is_err());
    }
}
