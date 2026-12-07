//! `rc feedback`: lightweight local friction and improvement log for agents and users.

use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

const FEEDBACK_FILE: &str = "feedback.jsonl";
const VALID_CATEGORIES: &[&str] = &["bug", "ux", "cli", "performance", "other"];

#[derive(clap::Args, Debug)]
#[command(
    args_conflicts_with_subcommands = true,
    after_help = "Examples:
  rc feedback \"rc thread wait timed out without showing child activity\" --category cli
  rc feedback list --limit 10 --json"
)]
pub struct FeedbackArgs {
    #[command(subcommand)]
    pub command: Option<FeedbackCommands>,
    /// Friction report or improvement note (`-` reads stdin)
    pub message: Option<String>,
    /// Category: bug, ux, cli, performance, or other
    #[arg(long, default_value = "other")]
    pub category: String,
    /// Print the recorded entry as JSON
    #[arg(long)]
    pub json: bool,
}

#[derive(clap::Subcommand, Debug)]
pub enum FeedbackCommands {
    /// List recorded feedback entries, newest first
    List {
        /// Maximum entries to display
        #[arg(long, default_value_t = 20)]
        limit: usize,
        /// Print entries as a JSON array
        #[arg(long)]
        json: bool,
    },
}

/// Run `rc feedback` using the user's RustCode configuration directory.
pub fn run(args: &FeedbackArgs) -> i32 {
    let Some(config_dir) = rustcode::config::get_config_dir() else {
        eprintln!("rc feedback: configuration directory is unavailable.");
        return 1;
    };
    run_in(&config_dir, args)
}

fn run_in(config_dir: &Path, args: &FeedbackArgs) -> i32 {
    let path = feedback_path(config_dir);
    if let Some(FeedbackCommands::List {
        limit,
        json: as_json,
    }) = &args.command
    {
        return list_entries(&path, *limit, *as_json);
    }
    let Some(raw) = args.message.as_deref() else {
        eprintln!("rc feedback: provide a message or run `rc feedback list`.");
        return 1;
    };
    let category = args.category.trim().to_ascii_lowercase();
    if !VALID_CATEGORIES.contains(&category.as_str()) {
        eprintln!(
            "rc feedback: unknown category `{}`; expected one of: {}",
            args.category,
            VALID_CATEGORIES.join(", ")
        );
        return 1;
    }
    let message = match read_message(raw) {
        Ok(text) => text,
        Err(error) => {
            eprintln!("rc feedback: {error}");
            return 1;
        }
    };
    let entry = build_entry(&message, &category);
    if let Err(error) = append_entry(&path, &entry) {
        eprintln!("rc feedback: {error}");
        return 1;
    }
    if args.json {
        println!(
            "{}",
            serde_json::to_string_pretty(&entry).unwrap_or_else(|_| "{}".to_owned())
        );
    } else {
        println!("Recorded feedback ({category}) in {}", path.display());
    }
    0
}

fn feedback_path(config_dir: &Path) -> PathBuf {
    config_dir.join(FEEDBACK_FILE)
}

fn read_message(raw: &str) -> Result<String, String> {
    let text = if raw == "-" {
        let mut buf = String::new();
        std::io::stdin()
            .read_to_string(&mut buf)
            .map_err(|error| format!("cannot read feedback from stdin: {error}"))?;
        buf
    } else {
        raw.to_owned()
    };
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("feedback message cannot be empty".to_owned());
    }
    Ok(trimmed.to_owned())
}

fn build_entry(message: &str, category: &str) -> Value {
    let thread_id = std::env::var(rustcode::cli_bridge::THREAD_ENV)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let cwd = std::env::current_dir()
        .ok()
        .map(|path| path.display().to_string());
    json!({
        "at": chrono::Utc::now().to_rfc3339(),
        "category": category,
        "message": message,
        "thread_id": thread_id,
        "cwd": cwd,
        "version": env!("CARGO_PKG_VERSION"),
    })
}

fn append_entry(path: &Path, entry: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("could not create {}: {error}", parent.display()))?;
    }
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|error| format!("could not open {}: {error}", path.display()))?;
    let line = serde_json::to_string(entry).map_err(|error| error.to_string())?;
    writeln!(file, "{line}").map_err(|error| format!("could not write {}: {error}", path.display()))
}

fn read_entries(path: &Path) -> Result<Vec<Value>, String> {
    let content = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("could not read {}: {error}", path.display())),
    };
    let mut entries: Vec<Value> = content
        .lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .collect();
    entries.reverse();
    Ok(entries)
}

fn list_entries(path: &Path, limit: usize, as_json: bool) -> i32 {
    let mut entries = match read_entries(path) {
        Ok(entries) => entries,
        Err(error) => {
            eprintln!("rc feedback: {error}");
            return 1;
        }
    };
    entries.truncate(limit);
    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&entries).unwrap_or_else(|_| "[]".to_owned())
        );
        return 0;
    }
    if entries.is_empty() {
        println!("No feedback recorded yet.");
        return 0;
    }
    for entry in &entries {
        let at = entry["at"].as_str().unwrap_or("-");
        let category = entry["category"].as_str().unwrap_or("other");
        let message = entry["message"].as_str().unwrap_or_default();
        println!("{at}  [{category}]  {message}");
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cli::{Cli, Commands};
    use clap::Parser;

    #[test]
    fn parses_feedback_record_and_list_commands() {
        let record = Cli::try_parse_from([
            "rc",
            "feedback",
            "Missing --json on command",
            "--category",
            "cli",
            "--json",
        ])
        .unwrap();
        assert!(matches!(
            record.command,
            Some(Commands::Feedback(FeedbackArgs {
                command: None,
                message: Some(msg),
                category,
                json: true,
            })) if msg == "Missing --json on command" && category == "cli"
        ));

        let list =
            Cli::try_parse_from(["rc", "feedback", "list", "--limit", "5", "--json"]).unwrap();
        assert!(matches!(
            list.command,
            Some(Commands::Feedback(FeedbackArgs {
                command: Some(FeedbackCommands::List {
                    limit: 5,
                    json: true
                }),
                ..
            }))
        ));
    }

    #[test]
    fn appends_and_lists_feedback_entries_newest_first() {
        let dir = tempfile::tempdir().unwrap();
        let first = FeedbackArgs {
            command: None,
            message: Some("First note".to_owned()),
            category: "ux".to_owned(),
            json: false,
        };
        let second = FeedbackArgs {
            command: None,
            message: Some("Second note".to_owned()),
            category: "cli".to_owned(),
            json: false,
        };
        assert_eq!(run_in(dir.path(), &first), 0);
        assert_eq!(run_in(dir.path(), &second), 0);

        let entries = read_entries(&feedback_path(dir.path())).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["message"], "Second note");
        assert_eq!(entries[0]["category"], "cli");
        assert_eq!(entries[1]["message"], "First note");
        assert_eq!(entries[1]["category"], "ux");
    }

    #[test]
    fn rejects_invalid_category() {
        let dir = tempfile::tempdir().unwrap();
        let bad = FeedbackArgs {
            command: None,
            message: Some("Oops".to_owned()),
            category: "invalid".to_owned(),
            json: false,
        };
        assert_eq!(run_in(dir.path(), &bad), 1);
    }
}
