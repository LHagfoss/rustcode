//! `rc pr`: pull request listing, linking, status, and merge-when-green from a
//! thread's shell through [`rustcode::cli_bridge::Bridge`].

use rustcode::cli_bridge::Bridge;
use serde_json::{Map, Value, json};

#[derive(clap::Subcommand, Debug)]
pub enum PrCommands {
    /// List pull requests for this project on GitHub
    List {
        /// Filter by PR state: open, closed, merged, or all
        #[arg(long)]
        state: Option<String>,
        /// Target paired machine id or name
        #[arg(long)]
        machine: Option<String>,
        /// Print `{"success", "content"}` as JSON
        #[arg(long)]
        json: bool,
    },
    /// Link a pull request to this thread so check/review/merge events wake it
    Link {
        /// Pull request number
        number: u64,
        /// Repository as `owner/name` (defaults to this thread's folder)
        #[arg(long)]
        repo: Option<String>,
        /// Print `{"success", "content"}` as JSON
        #[arg(long)]
        json: bool,
    },
    /// Stop watching a linked pull request on this thread
    Unlink {
        /// Pull request number
        number: u64,
        /// Repository as `owner/name` (defaults to this thread's folder)
        #[arg(long)]
        repo: Option<String>,
        /// Print `{"success", "content"}` as JSON
        #[arg(long)]
        json: bool,
    },
    /// Report the latest status of pull requests linked to this thread
    Status {
        /// Print `{"success", "content"}` as JSON
        #[arg(long)]
        json: bool,
    },
    /// Squash-merge a pull request and delete its branch once CI checks pass
    #[command(name = "merge-when-green", alias = "merge")]
    MergeWhenGreen {
        /// Pull request number in this thread's repository
        #[arg(required_unless_present = "thread", conflicts_with = "thread")]
        number: Option<u64>,
        /// Delegate thread id whose pull request should merge
        #[arg(long, conflicts_with = "number")]
        thread: Option<String>,
        /// Maximum seconds to wait for checks (default/max 1500)
        #[arg(long)]
        timeout: Option<u64>,
        /// Print `{"success", "content"}` as JSON
        #[arg(long)]
        json: bool,
    },
}

/// Dispatch one `rc pr` subcommand through the current thread's bridge.
pub async fn run(command: &PrCommands) -> i32 {
    let bridge = match Bridge::from_env() {
        Ok(bridge) => bridge,
        Err(error) => {
            eprintln!("{error}");
            return 1;
        }
    };
    let (tool, args, json_output) = build_call(command);
    let answer = bridge.call(tool, args).await;
    if json_output {
        println!(
            "{}",
            json!({ "success": answer.success, "content": answer.content })
        );
    } else if answer.success {
        println!("{}", answer.content);
    } else {
        eprintln!(
            "{}{}",
            answer.content,
            crate::agent_command::sandbox_hint(&answer.content)
        );
    }
    i32::from(!answer.success)
}

fn build_call(command: &PrCommands) -> (&'static str, Value, bool) {
    match command {
        PrCommands::List {
            state,
            machine,
            json: json_output,
        } => {
            let mut map = Map::new();
            if let Some(state) = state {
                map.insert("state".to_owned(), Value::String(state.clone()));
            }
            if let Some(machine) = machine {
                map.insert("machine".to_owned(), Value::String(machine.clone()));
            }
            ("list_pull_requests", Value::Object(map), *json_output)
        }
        PrCommands::Link {
            number,
            repo,
            json: json_output,
        } => {
            let mut map = Map::new();
            map.insert("action".to_owned(), Value::String("link".to_owned()));
            map.insert("number".to_owned(), json!(number));
            if let Some(repo) = repo {
                map.insert("repo".to_owned(), Value::String(repo.clone()));
            }
            ("manage_pull_links", Value::Object(map), *json_output)
        }
        PrCommands::Unlink {
            number,
            repo,
            json: json_output,
        } => {
            let mut map = Map::new();
            map.insert("action".to_owned(), Value::String("unlink".to_owned()));
            map.insert("number".to_owned(), json!(number));
            if let Some(repo) = repo {
                map.insert("repo".to_owned(), Value::String(repo.clone()));
            }
            ("manage_pull_links", Value::Object(map), *json_output)
        }
        PrCommands::Status { json: json_output } => (
            "manage_pull_links",
            json!({ "action": "status" }),
            *json_output,
        ),
        PrCommands::MergeWhenGreen {
            number,
            thread,
            timeout,
            json: json_output,
        } => {
            let mut map = Map::new();
            if let Some(number) = number {
                map.insert("number".to_owned(), json!(number));
            }
            if let Some(thread_id) = thread {
                map.insert("thread_id".to_owned(), Value::String(thread_id.clone()));
            }
            if let Some(secs) = timeout {
                let ms = secs.saturating_mul(1000).clamp(1_000, 1_500_000);
                map.insert("timeout_ms".to_owned(), json!(ms));
            }
            ("merge_when_green", Value::Object(map), *json_output)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_command::AgentCommands;
    use crate::cli::{Cli, Commands};
    use clap::Parser;

    fn parse_pr(args: &[&str]) -> PrCommands {
        match Cli::try_parse_from(args).unwrap().command {
            Some(Commands::Agent(AgentCommands::Pr { command })) => command,
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn builds_pr_list_link_unlink_status_and_merge_calls() {
        let list = parse_pr(&["rc", "pr", "list", "--state", "merged", "--json"]);
        let (tool, args, json_output) = build_call(&list);
        assert_eq!(tool, "list_pull_requests");
        assert!(json_output);
        assert_eq!(args["state"], "merged");

        let link = parse_pr(&["rc", "pr", "link", "42", "--repo", "org/repo"]);
        let (tool, args, _) = build_call(&link);
        assert_eq!(tool, "manage_pull_links");
        assert_eq!(
            args,
            json!({ "action": "link", "number": 42, "repo": "org/repo" })
        );

        let unlink = parse_pr(&["rc", "pr", "unlink", "42"]);
        let (tool, args, _) = build_call(&unlink);
        assert_eq!(tool, "manage_pull_links");
        assert_eq!(args, json!({ "action": "unlink", "number": 42 }));

        let status = parse_pr(&["rc", "pr", "status"]);
        let (tool, args, _) = build_call(&status);
        assert_eq!(tool, "manage_pull_links");
        assert_eq!(args, json!({ "action": "status" }));

        let merge_num = parse_pr(&["rc", "pr", "merge-when-green", "99", "--timeout", "300"]);
        let (tool, args, _) = build_call(&merge_num);
        assert_eq!(tool, "merge_when_green");
        assert_eq!(args, json!({ "number": 99, "timeout_ms": 300_000 }));

        let merge_thread = parse_pr(&["rc", "pr", "merge", "--thread", "t-7"]);
        let (tool, args, _) = build_call(&merge_thread);
        assert_eq!(tool, "merge_when_green");
        assert_eq!(args, json!({ "thread_id": "t-7" }));

        assert!(Cli::try_parse_from(["rc", "pr", "merge-when-green"]).is_err());
        assert!(Cli::try_parse_from(["rc", "pr", "merge", "99", "--thread", "t-7"]).is_err());
    }
}
