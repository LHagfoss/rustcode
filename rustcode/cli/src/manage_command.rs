//! `rc settings|skill|harness …` and `rc mcp enable|disable|restart`:
//! managing RustCode from a terminal (#3821).
//! The work is in `rustcode::manage`, which the `manage_settings` tool uses
//! too; this parses, prints and exits.

use crate::cli::{
    AccountCommands, Commands, ConnectionCommands, HarnessCommands, McpCommands, OutsideCommands,
    SessionCommands, SettingsCommands, ToggleCommands, WorktreeCommands,
};
use rustcode::manage::capabilities::Op;
use serde_json::Value;
use std::path::{Path, PathBuf};

pub async fn settings(command: &SettingsCommands) -> Result<(), String> {
    match command {
        SettingsCommands::List { project, json } => {
            let project = folder(project.as_deref())?;
            let listed = rustcode::manage::cli_list(project.as_deref()).await?;
            if *json {
                return print_json(&listed);
            }
            let rows: Vec<Vec<String>> = listed["settings"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|row| {
                    vec![
                        row["key"].as_str().unwrap_or_default().to_owned(),
                        shown(&row["value"]),
                        row["source"].as_str().unwrap_or_default().to_owned(),
                        row["label"].as_str().unwrap_or_default().to_owned(),
                    ]
                })
                .collect();
            crate::run::print_rows(&["KEY", "VALUE", "FROM", "SETTING"], &rows);
            Ok(())
        }
        SettingsCommands::Get { key, project, json } => {
            let project = folder(project.as_deref())?;
            let row = rustcode::manage::cli_get(key, project.as_deref()).await?;
            if *json {
                return print_json(&row);
            }
            println!(
                "{}: {}",
                row["key"].as_str().unwrap_or(key),
                shown(&row["value"])
            );
            println!("  {}", row["label"].as_str().unwrap_or_default());
            println!(
                "  from {}, default {}, {}",
                row["source"].as_str().unwrap_or_default(),
                shown(&row["default"]),
                row["type"].as_str().unwrap_or_default()
            );
            if let Some(choices) = row["choices"].as_array() {
                let choices: Vec<&str> = choices.iter().filter_map(Value::as_str).collect();
                println!("  one of {}", choices.join(", "));
            }
            Ok(())
        }
        SettingsCommands::Set {
            key,
            value,
            project,
            json,
        } => {
            let project = folder(project.as_deref())?;
            let value = rustcode::manage::parse_value(key, value)?;
            let row = rustcode::manage::cli_write(key, Some(value), project.as_deref()).await?;
            print_written(&row, *json)
        }
        SettingsCommands::Reset { key, project, json } => {
            let project = folder(project.as_deref())?;
            let row = rustcode::manage::cli_write(key, None, project.as_deref()).await?;
            print_written(&row, *json)
        }
    }
}

/// A project folder as the settings name it: absolute, from where the
/// command runs.
fn folder(path: Option<&Path>) -> Result<Option<String>, String> {
    let Some(path) = path else {
        return Ok(None);
    };
    let absolute: PathBuf = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|error| format!("could not read the current folder: {error}"))?
            .join(path)
    };
    let resolved = std::fs::canonicalize(&absolute).unwrap_or(absolute);
    Ok(Some(resolved.to_string_lossy().into_owned()))
}

fn print_written(row: &Value, json: bool) -> Result<(), String> {
    if json {
        return print_json(row);
    }
    let key = row["key"].as_str().unwrap_or_default();
    let before = shown(&row["before"]);
    let now = shown(&row["value"]);
    if before == now {
        println!("{key}: {now} (unchanged)");
    } else {
        println!("{key}: {before} → {now}");
    }
    if row["via"] == "file" {
        println!("No RustCode server is running, so this wrote settings.json directly.");
    }
    Ok(())
}

fn print_json(value: &Value) -> Result<(), String> {
    println!(
        "{}",
        serde_json::to_string_pretty(value).map_err(|error| error.to_string())?
    );
    Ok(())
}

fn shown(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => "-".to_owned(),
        other => other.to_string(),
    }
}

/// The capability change or list a command asks for, and whether it wants JSON.
pub fn capability_op(command: &Commands) -> Option<(Op, bool)> {
    match command {
        Commands::Plugins {
            action,
            name,
            tool,
            arguments,
        } => Some((
            Op::Plugin(serde_json::json!({
                "action":if action=="install"{"enable"}else{action.as_str()},
                "name":name,"tool":tool,"arguments":arguments
            })),
            true,
        )),
        Commands::Skill { command } => Some(match command {
            ToggleCommands::List { json } => (Op::List("skill".into()), *json),
            ToggleCommands::Enable { name } => (toggle("skill", name, true), false),
            ToggleCommands::Disable { name } => (toggle("skill", name, false), false),
        }),
        Commands::Harness { command } => Some(match command {
            HarnessCommands::List { json } => (Op::List("harness".into()), *json),
            HarnessCommands::Default {
                harness,
                model,
                effort,
            } => (
                Op::Default {
                    harness: harness.clone(),
                    model: model.clone(),
                    effort: effort.clone(),
                },
                false,
            ),
        }),
        _ => None,
    }
}

/// `rc mcp enable|disable|restart`; the other `mcp` commands edit the
/// config themselves.
pub fn mcp_op(command: &McpCommands) -> Option<Op> {
    match command {
        McpCommands::Enable { name } => Some(toggle("mcp", name, true)),
        McpCommands::Disable { name } => Some(toggle("mcp", name, false)),
        McpCommands::Restart { name } => Some(Op::Restart(name.clone())),
        _ => None,
    }
}

fn toggle(kind: &str, name: &str, enabled: bool) -> Op {
    Op::Toggle {
        kind: kind.to_owned(),
        name: name.to_owned(),
        enabled,
    }
}

pub async fn capability(op: Op, json: bool) -> Result<(), String> {
    if let Op::Plugin(params) = &op
        && params["action"] == "call"
        && let Ok(bridge) = rustcode::cli_bridge::Bridge::from_env()
    {
        let mut args = params.clone();
        args["kind"] = serde_json::json!("plugin");
        let answer = bridge
            .call(rustcode::manage::MANAGE_CAPABILITIES, args)
            .await;
        if !answer.success {
            return Err(answer.content);
        }
        println!("{}", answer.content);
        return Ok(());
    }
    let (answer, via) = rustcode::manage::capabilities::cli(&op).await?;
    if json {
        return print_json(&answer);
    }
    match &op {
        Op::Plugin(_) => return print_json(&answer),
        Op::List(kind) => print_list(kind, &answer),
        Op::Toggle {
            kind,
            name,
            enabled,
        } => {
            let what = if kind == "mcp" { "MCP server" } else { "Skill" };
            println!("{what} {name} is {}.", if *enabled { "on" } else { "off" });
        }
        Op::Restart(name) => println!("Restarted MCP server {name}."),
        Op::CreateSkill { name, .. } => println!(
            "Created skill {name} at {}.",
            answer["path"].as_str().unwrap_or("the user skills folder")
        ),
        Op::Default { .. } => {
            let default = &answer["default"];
            println!(
                "New threads start on {}{}.",
                default["harness"].as_str().unwrap_or("?"),
                default["model"]
                    .as_str()
                    .map(|model| format!(" with {model}"))
                    .unwrap_or_default()
            );
        }
        Op::Theme(name) => println!("Theme is {name}."),
    }
    if via == rustcode::manage::Via::File && op.is_write() {
        println!("No RustCode server is running, so this changed the config file directly.");
    }
    Ok(())
}

fn print_list(kind: &str, answer: &Value) {
    let on = |value: &Value| {
        if value.as_bool() == Some(true) {
            "on"
        } else {
            "off"
        }
    };
    match kind {
        "skill" => {
            let rows: Vec<Vec<String>> = answer["skills"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|skill| {
                    vec![
                        shown(&skill["name"]),
                        on(&skill["enabled"]).to_owned(),
                        shown(&skill["source"]),
                        shown(&skill["description"]),
                    ]
                })
                .collect();
            crate::run::print_rows(&["SKILL", "STATE", "FROM", "DESCRIPTION"], &rows);
        }
        _ => {
            let default = answer["default"]["harness"].clone();
            let rows: Vec<Vec<String>> = answer["harnesses"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|row| {
                    let accounts: Vec<String> = row["accounts"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .map(shown)
                        .collect();
                    vec![
                        format!(
                            "{}{}",
                            shown(&row["id"]),
                            if row["id"] == default { " *" } else { "" }
                        ),
                        shown(&row["name"]),
                        if row["installed"].as_bool() == Some(true) {
                            "installed".to_owned()
                        } else {
                            "missing".to_owned()
                        },
                        shown(&row["auth"]),
                        accounts.join(", "),
                    ]
                })
                .collect();
            crate::run::print_rows(&["HARNESS", "NAME", "INSTALLED", "AUTH", "ACCOUNTS"], &rows);
            println!("* new threads start here");
        }
    }
}

/// `rc threads move|configure|rename|pin|unpin`.
pub async fn thread(command: &SessionCommands) -> Result<(), String> {
    let saved = rustcode::sessions::session_ids();
    let resolve = |raw: &str| crate::run::resolve_thread_id(raw, &saved);
    match command {
        SessionCommands::Move {
            id,
            harness,
            account,
            model,
        } => {
            let id = resolve(id)?;
            rustcode::manage::threads::move_thread(
                &id,
                harness,
                account.as_deref(),
                model.as_deref(),
            )
            .await?;
            println!(
                "{id} continues on {harness}{}{}.",
                account
                    .as_deref()
                    .map(|account| format!(" ({account})"))
                    .unwrap_or_default(),
                model
                    .as_deref()
                    .map(|model| format!(" with {model}"))
                    .unwrap_or_default()
            );
        }
        SessionCommands::Configure {
            id,
            model,
            effort,
            json,
        } => {
            let id = resolve(id)?;
            let answer = rustcode::manage::threads::configure_thread(
                &id,
                model.as_deref(),
                effort.as_deref(),
            )
            .await?;
            if *json {
                return print_json(&answer);
            }
            let field = |key: &str| answer[key].as_str().unwrap_or("default").to_owned();
            println!(
                "{id} runs on {} with model {}, effort {} ({} access).",
                field("harness"),
                field("model"),
                field("effort"),
                field("access"),
            );
        }
        SessionCommands::Rename { id, title } => {
            let id = resolve(id)?;
            let title = title.trim();
            if title.is_empty() {
                return Err("the title is empty".to_owned());
            }
            rustcode::sessions::save_session_title(&id, title);
            println!("renamed {id} {title}");
        }
        SessionCommands::Pin { ids, self_thread } | SessionCommands::Unpin { ids, self_thread } => {
            let pinned = matches!(command, SessionCommands::Pin { .. });
            let mut targets = ids.clone();
            if *self_thread {
                targets.push("self".to_owned());
            }
            for raw in &targets {
                let id = resolve(raw)?;
                rustcode::manage::threads::set_pinned(&id, pinned)?;
                println!("{} {id}", if pinned { "pinned" } else { "unpinned" });
            }
        }
        _ => unreachable!("the other thread commands run in run.rs"),
    }
    Ok(())
}

pub fn worktree(command: &WorktreeCommands) -> Result<(), String> {
    let here = || std::env::current_dir().map_err(|error| error.to_string());
    match command {
        WorktreeCommands::List { repo, json } => {
            let repo = match repo {
                Some(repo) => repo.clone(),
                None => here()?.into(),
            };
            let listed = rustcode::manage::threads::worktrees(&repo)?;
            if *json {
                return print_json(&listed);
            }
            let rows: Vec<Vec<String>> = listed["worktrees"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|row| {
                    let threads: Vec<String> = row["session_ids"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .map(shown)
                        .collect();
                    let state = match (row["dirty"].as_bool(), row["ahead"].as_u64()) {
                        (Some(true), _) => "uncommitted".to_owned(),
                        (_, Some(ahead)) if ahead > 0 => format!("{ahead} ahead"),
                        (Some(false), _) => "clean".to_owned(),
                        _ => "unknown".to_owned(),
                    };
                    vec![
                        shown(&row["branch"]),
                        state,
                        shown(&row["retention"]),
                        row["overlap"]
                            .as_array()
                            .map(|paths| paths.len().to_string())
                            .unwrap_or_else(|| "-".into()),
                        shown(&row["path"]),
                        threads.join(", "),
                    ]
                })
                .collect();
            if rows.is_empty() {
                println!("No RustCode worktrees for {}.", repo.display());
            } else {
                crate::run::print_rows(
                    &["BRANCH", "STATE", "RETENTION", "OVERLAP", "PATH", "THREADS"],
                    &rows,
                );
            }
            Ok(())
        }
        WorktreeCommands::Status { path } => {
            print_json(&rustcode::manage::threads::worktree_state(path))
        }
        WorktreeCommands::Remove { path, force, yes } => {
            if *force
                && !*yes
                && !confirm(&format!(
                    "Remove {} with any uncommitted or unpushed work in it? [y/N] ",
                    path.display()
                ))
            {
                return Err("not removed; pass --yes to confirm --force".to_owned());
            }
            rustcode::manage::threads::remove_worktree(path, *force)?;
            println!("Removed {}.", path.display());
            Ok(())
        }
        WorktreeCommands::Prune { repo } => {
            let repo = match repo {
                Some(repo) => repo.clone(),
                None => here()?.into(),
            };
            let said = rustcode::manage::threads::prune_worktrees(&repo)?;
            println!(
                "{}",
                if said.is_empty() {
                    "Nothing to prune."
                } else {
                    &said
                }
            );
            Ok(())
        }
    }
}

/// Ask on a terminal; no terminal is a no.
fn confirm(question: &str) -> bool {
    use std::io::{IsTerminal, Write};
    if !std::io::stdin().is_terminal() {
        return false;
    }
    print!("{question}");
    let _ = std::io::stdout().flush();
    let mut answer = String::new();
    std::io::stdin().read_line(&mut answer).is_ok()
        && matches!(answer.trim().to_lowercase().as_str(), "y" | "yes")
}

/// `rc account|connections|outside …`, or `None` for another command.
pub async fn credentials(command: &Commands) -> Option<Result<(), String>> {
    use rustcode::manage::accounts;
    Some(match command {
        Commands::Account { command } => match command {
            AccountCommands::List { json } => accounts::list_accounts()
                .await
                .and_then(|answer| print_accounts(&answer, *json)),
            AccountCommands::Check { json } => accounts::check_accounts()
                .await
                .and_then(|answer| print_accounts(&answer, *json)),
            AccountCommands::Add {
                harness,
                id,
                name,
                config_dir,
            } => accounts::add_account(
                harness,
                id,
                name.as_deref().unwrap_or(id),
                config_dir.as_deref(),
            )
            .await
            .map(|_| println!("Added {harness} account {id}. Sign in to it from the app or the harness's own login.")),
            AccountCommands::Remove { harness, id, yes } => {
                if !*yes && !confirm(&format!("Forget the {harness} account {id}? Its folder and login stay. [y/N] ")) {
                    Err("not removed; pass --yes to confirm".to_owned())
                } else {
                    accounts::remove_account(harness, id)
                        .await
                        .map(|_| println!("Removed {harness} account {id}; its folder was kept."))
                }
            }
        },
        Commands::Connections { command } => match command {
            ConnectionCommands::List { json } => {
                accounts::list_connections().await.and_then(|answer| {
                    if *json {
                        return print_json(&answer);
                    }
                    let mut rows: Vec<Vec<String>> = Vec::new();
                    for account in answer["github"].as_array().into_iter().flatten() {
                        rows.push(vec![
                            "github".to_owned(),
                            shown(&account["login"]),
                            shown(&account["host"]),
                            if account["valid"].as_bool() == Some(false) {
                                "needs sign-in".to_owned()
                            } else {
                                "signed in".to_owned()
                            },
                        ]);
                    }
                    for account in answer["models"].as_array().into_iter().flatten() {
                        rows.push(vec![
                            shown(&account["provider"]),
                            shown(&account["account"]),
                            shown(&account["method"]),
                            if account["needs_sign_in"].as_bool() == Some(true) {
                                "needs sign-in".to_owned()
                            } else {
                                "signed in".to_owned()
                            },
                        ]);
                    }
                    crate::run::print_rows(&["PROVIDER", "ACCOUNT", "HOW", "STATE"], &rows);
                    Ok(())
                })
            }
            ConnectionCommands::Logout {
                provider,
                account,
                host,
                yes,
            } => {
                if !*yes && !confirm(&format!("Sign {account} out of {provider}? [y/N] ")) {
                    Err("not signed out; pass --yes to confirm".to_owned())
                } else if provider == "github" {
                    accounts::logout_github(host, account)
                        .await
                        .map(|_| println!("Signed {account} out of GitHub on {host}."))
                } else {
                    accounts::logout_model(provider, account)
                        .await
                        .map(|_| println!("Signed {account} out of {provider}."))
                }
            }
        },
        Commands::Outside { command } => match command {
            OutsideCommands::Share { id, to, .. } => crate::outside_share::run(id, to).await,
            OutsideCommands::List { json } => accounts::list_outside().await.and_then(|answer| {
                if *json {
                    return print_json(&answer);
                }
                let rows: Vec<Vec<String>> = answer["grants"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|grant| {
                        vec![
                            shown(&grant["id"]),
                            shown(&grant["name"]),
                            shown(&grant["scope"]),
                            if grant["ask"].as_bool() == Some(true) { "asks" } else { "-" }.to_owned(),
                            shown(&grant["lastTool"]),
                        ]
                    })
                    .collect();
                crate::run::print_rows(&["ID", "NAME", "ACCESS", "ASK", "LAST CALL"], &rows);
                Ok(())
            }),
            OutsideCommands::Create {
                name,
                platform,
                access,
                ask,
                yes,
            } => {
                let level = access.as_deref().unwrap_or("read_only");
                if level != "read_only"
                    && !*yes
                    && !confirm(&format!("Give “{name}” {level} access to RustCode? [y/N] "))
                {
                    Err("not connected; pass --yes to confirm".to_owned())
                } else {
                    accounts::create_outside(name, platform, access.as_deref(), *ask)
                        .await
                        .map(|answer| {
                            println!("Connected “{name}” with {level} access.");
                            println!("Its token is shown this once; put it in the app's config:\n");
                            println!("{}", shown(&answer["snippet"]));
                        })
                }
            }
            OutsideCommands::Update { id, access, ask } => {
                if access.is_none() && ask.is_none() {
                    Err("give --access, --ask, or both".to_owned())
                } else {
                    accounts::update_outside(id, access.as_deref(), *ask)
                        .await
                        .map(|_| println!("Updated {id}."))
                }
            }
            OutsideCommands::Code { access, ask } => {
                rustcode::outside_sign_in_code(access.as_deref(), *ask).map(|answer| {
                    println!("Sign-in code: {}", answer.code);
                    println!(
                        "It approves one sign-in with at most {} access and works once, for {} minutes.",
                        answer.scope, answer.minutes
                    );
                    match answer.public_url {
                        Some(Ok(url)) => println!(
                            "Enter it on the sign-in page your app opens at {url}. Its MCP URL is {url}/mcp."
                        ),
                        Some(Err(error)) => println!("Warning: {error}"),
                        None => println!(
                            "Warning: no [outside] public_url is set in config.toml, so no sign-in page asks for this code (docs/mcp-outside-agents.md › Hosted agents)."
                        ),
                    }
                })
            }
            OutsideCommands::Owner { command } => owner(command),
            OutsideCommands::Revoke { id, yes } => {
                if !*yes && !confirm(&format!("Revoke {id}? Its token stops working at once. [y/N] ")) {
                    Err("not revoked; pass --yes to confirm".to_owned())
                } else {
                    accounts::revoke_outside(id)
                        .await
                        .map(|_| println!("Revoked {id}."))
                }
            }
        },
        _ => return None,
    })
}

fn print_accounts(answer: &Value, json: bool) -> Result<(), String> {
    if json {
        return print_json(answer);
    }
    let rows: Vec<Vec<String>> = answer["accounts"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|account| {
            vec![
                shown(&account["harness"]),
                shown(&account["id"]),
                shown(&account["name"]),
                shown(&account["auth"]),
                shown(&account["config_dir"]),
            ]
        })
        .collect();
    if rows.is_empty() {
        println!("No named accounts. Add one with `rc account add <harness> <id>`.");
    } else {
        crate::run::print_rows(&["HARNESS", "ID", "NAME", "SIGN-IN", "FOLDER"], &rows);
    }
    Ok(())
}

/// `rc outside owner`: the owner's passkeys for the sign-in page.
fn owner(command: &crate::cli::OwnerCommands) -> Result<(), String> {
    use crate::cli::OwnerCommands;
    use rustcode::owner_passkeys;
    match command {
        OwnerCommands::AddPasskey { name } => {
            let link = owner_passkeys::add_link(name)?;
            println!("Open this link on the device that keeps the passkey:");
            println!("{link}");
            println!(
                "It works once, for {} minutes. Anyone with it can add a passkey that approves sign-ins, so do not share it.",
                owner_passkeys::ENROLLMENT_SECS / 60
            );
            Ok(())
        }
        OwnerCommands::Passkeys { json } => {
            let passkeys = owner_passkeys::list();
            if *json {
                let rows: Vec<_> = passkeys.iter().map(owner_passkeys::Passkey::view).collect();
                println!(
                    "{}",
                    serde_json::to_string_pretty(&rows).map_err(|error| error.to_string())?
                );
            } else if passkeys.is_empty() {
                println!("No passkeys. Add one with `rc outside owner add-passkey`.");
            } else {
                for passkey in &passkeys {
                    println!(
                        "{}  {}  {}  added {}{}",
                        &passkey.id[..passkey.id.len().min(12)],
                        passkey.name,
                        passkey.rp_id,
                        passkey.created_at.get(..10).unwrap_or(&passkey.created_at),
                        passkey
                            .last_used_at
                            .as_deref()
                            .and_then(|used| used.get(..10))
                            .map(|used| format!(", last used {used}"))
                            .unwrap_or_default()
                    );
                }
            }
            Ok(())
        }
        OwnerCommands::RemovePasskey { passkey } => {
            let removed = owner_passkeys::remove(passkey)?;
            println!("Removed the passkey {}.", removed.name);
            Ok(())
        }
        OwnerCommands::Sessions { json } => {
            use rustcode::owner_web_sessions;
            let sessions = owner_web_sessions::list();
            if *json {
                let rows: Vec<_> = sessions
                    .iter()
                    .map(owner_web_sessions::WebSession::view)
                    .collect();
                println!(
                    "{}",
                    serde_json::to_string_pretty(&rows).map_err(|error| error.to_string())?
                );
            } else if sessions.is_empty() {
                println!("No browser is signed in to the web app.");
            } else {
                for session in &sessions {
                    println!(
                        "{}  {}  signed in {}{}",
                        session.id,
                        session.name,
                        session.created_at.get(..10).unwrap_or(&session.created_at),
                        session
                            .last_used_at
                            .as_deref()
                            .and_then(|used| used.get(..10))
                            .map(|used| format!(", last used {used}"))
                            .unwrap_or_default()
                    );
                }
            }
            Ok(())
        }
        OwnerCommands::SignOut { session } => {
            let removed = rustcode::owner_web_sessions::remove(session)?;
            for session in &removed {
                println!("Signed out {} ({}).", session.name, session.id);
            }
            Ok(())
        }
    }
}
