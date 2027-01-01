use anyhow::{Context, Result};
use rustcode::remote_relay::account::Account;
use serde_json::Value;
use std::time::Duration;

#[derive(Debug, clap::Subcommand)]
pub enum Command {
    Login {
        #[arg(long, conflicts_with = "poll")]
        start: bool,
        #[arg(long, requires = "user_code")]
        poll: bool,
        #[arg(long, requires = "poll")]
        user_code: Option<String>,
        #[arg(long)]
        json: bool,
    },
    Status {
        #[arg(long)]
        json: bool,
    },
    #[command(
        about = "Enable remote access and publish this machine's name, gateway ID and public key to Connect. Thread access still requires pairing"
    )]
    Publish {
        #[arg(long)]
        name: String,
        #[arg(long)]
        json: bool,
    },
    Unpublish {
        #[arg(long)]
        gateway_id: String,
        #[arg(long)]
        json: bool,
    },
    Logout {
        #[arg(long)]
        json: bool,
    },
}

pub async fn run(command: &Command) -> Result<()> {
    let root = rustcode::config::get_config_dir().context("No RustCode configuration directory")?;
    let account = Account::open(&root)?;
    let (value, json) = match command {
        Command::Login {
            start,
            poll,
            user_code,
            json,
        } => {
            if *poll {
                (
                    account
                        .poll(user_code.as_deref().context("Missing user code")?)
                        .await?,
                    json,
                )
            } else {
                let challenge = account.start().await?;
                if *start {
                    (challenge, json)
                } else {
                    let code = challenge["user_code"]
                        .as_str()
                        .context("Missing user code")?;
                    eprintln!("Open https://github.com/login/device and enter {code}");
                    let wait = async {
                        let mut interval = challenge["interval"].as_u64().unwrap_or(5);
                        loop {
                            tokio::time::sleep(Duration::from_secs(interval)).await;
                            let result = account.poll(code).await?;
                            if let Some(next) = result["interval"].as_u64() {
                                interval = next
                            } else {
                                break Ok::<_, anyhow::Error>(result);
                            }
                        }
                    };
                    (
                        tokio::time::timeout(
                            Duration::from_secs(challenge["expires_in"].as_u64().unwrap_or(900)),
                            wait,
                        )
                        .await
                        .context("Connect login expired")??,
                        json,
                    )
                }
            }
        }
        Command::Status { json } => (account.status().await?, json),
        Command::Publish { name, json } => (account.publish(name).await?, json),
        Command::Unpublish { gateway_id, json } => (account.unpublish(gateway_id).await?, json),
        Command::Logout { json } => (account.logout().await?, json),
    };
    if *json {
        println!("{value}");
    } else if let Some(code) = value["user_code"].as_str() {
        println!("Open https://github.com/login/device and enter {code}");
    } else if let Some(seconds) = value["interval"].as_u64() {
        println!("Waiting for approval. Poll again in {seconds}s.");
    } else if let Some(login) = value["login"].as_str() {
        println!("Signed in as {}", login.escape_default());
        if let Some(machines) = value["machines"].as_array() {
            for m in machines {
                println!(
                    "{}  {}  {}",
                    m["gateway_id"],
                    m["name"],
                    if m["online"] == Value::Bool(true) {
                        "online"
                    } else {
                        "offline"
                    }
                );
            }
        }
    } else {
        println!("Signed out.");
    }
    Ok(())
}
