//! First-class thread orchestration subcommands under `rc threads` / `rc thread`.
//!
//! Each verb forwards through [`rustcode::cli_bridge::Bridge`] so validation,
//! permission cards, retry keys, and receipts match the thread's MCP tools
//! without requiring JSON quoting in the shell or MCP schema tokens in context.

use std::io::Read;

use rustcode::cli_bridge::Bridge;
use serde_json::{Map, Value, json};

#[derive(clap::Subcommand, Debug)]
pub enum ThreadAgentCommands {
    /// Start a new thread or delegate from this thread's shell
    #[command(after_help = "Examples:
  rc thread spawn --prompt \"Audit the auth middleware\" --title \"Auth audit\"
  rc thread spawn --prompt \"Fix #42\" --harness codex --standalone --json
  printf 'Long prompt' | rc thread spawn --prompt - --worktree")]
    Spawn {
        /// Task prompt to run (`-` reads from stdin)
        #[arg(long)]
        prompt: String,
        /// Short title for the new thread
        #[arg(long)]
        title: Option<String>,
        /// Harness to run on (e.g. claude-code, codex, opencode, pi)
        #[arg(long)]
        harness: Option<String>,
        /// Model name on the selected harness
        #[arg(long)]
        model: Option<String>,
        /// Reasoning effort level
        #[arg(long)]
        effort: Option<String>,
        /// Named login account on the selected harness
        #[arg(long)]
        account: Option<String>,
        /// Delegate preset name
        #[arg(long)]
        preset: Option<String>,
        /// Permission mode: ask, edits, or full
        #[arg(long)]
        access: Option<String>,
        /// Run in a new Git worktree
        #[arg(long, conflicts_with = "no_worktree")]
        worktree: bool,
        /// Run directly in the current checkout instead of a new worktree
        #[arg(long = "no-worktree", conflicts_with = "worktree")]
        no_worktree: bool,
        /// Start a top-level thread instead of a delegate that reports back
        #[arg(long)]
        standalone: bool,
        /// Absolute path of another project folder
        #[arg(long)]
        project: Option<String>,
        /// Target paired machine id or name
        #[arg(long)]
        machine: Option<String>,
        /// Idempotency key so retries never spawn twice
        #[arg(long = "request-id")]
        request_id: Option<String>,
        /// Print `{"success", "content"}` as JSON
        #[arg(long)]
        json: bool,
    },
    /// Read the recent turns of a thread (defaults to this thread when id is omitted)
    Read {
        /// Thread id, `self`, or omit for the current thread
        id: Option<String>,
        /// Number of most recent turns to read
        #[arg(long = "last-turns")]
        last_turns: Option<u64>,
        /// Byte offset from a previous page's `next_offset`
        #[arg(long)]
        offset: Option<u64>,
        /// Target paired machine id or name
        #[arg(long)]
        machine: Option<String>,
        /// Print `{"success", "content"}` as JSON
        #[arg(long)]
        json: bool,
    },
    /// Send a message to another thread
    #[command(alias = "message")]
    Tell {
        /// Target thread id
        id: String,
        /// Message text (`-` reads from stdin)
        message: String,
        /// Steer a running turn mid-flight if supported, else queue
        #[arg(long)]
        steer: bool,
        /// Return a link id and wake this thread when the target replies
        #[arg(long = "wait-reply")]
        wait_reply: bool,
        /// Target paired machine id or name
        #[arg(long)]
        machine: Option<String>,
        /// Idempotency key so retries never deliver twice
        #[arg(long = "request-id")]
        request_id: Option<String>,
        /// Print `{"success", "content"}` as JSON
        #[arg(long)]
        json: bool,
    },
    /// Wait for one or more delegate link ids to finish
    Wait {
        /// Link ids returned by `rc thread spawn` or `rc thread tell --wait-reply`
        #[arg(required = true, value_name = "LINK_ID")]
        link_ids: Vec<String>,
        /// Wait until every listed link settles instead of returning on the first
        #[arg(long)]
        all: bool,
        /// Maximum seconds to wait (capped at 1500)
        #[arg(long)]
        timeout: Option<u64>,
        /// Target paired machine id or name
        #[arg(long)]
        machine: Option<String>,
        /// Print `{"success", "content"}` as JSON
        #[arg(long)]
        json: bool,
    },
    /// Report delegate status, branch, pull request, and checks
    Status {
        /// Specific delegate thread id; omit for every delegate of this thread
        id: Option<String>,
        /// Target paired machine id or name
        #[arg(long)]
        machine: Option<String>,
        /// Print `{"success", "content"}` as JSON
        #[arg(long)]
        json: bool,
    },
    /// Stop the active turn of another thread
    #[command(alias = "interrupt")]
    Stop {
        /// Target thread id
        id: String,
        /// Target paired machine id or name
        #[arg(long)]
        machine: Option<String>,
        /// Print `{"success", "content"}` as JSON
        #[arg(long)]
        json: bool,
    },
    /// Request native context compaction on this thread or another thread
    Compact {
        /// Target thread id; omit or pass `self` for the current thread
        id: Option<String>,
        /// Continue the task automatically after compaction completes
        #[arg(long)]
        resume: bool,
        /// Print `{"success", "content"}` as JSON
        #[arg(long)]
        json: bool,
    },
}

/// Dispatch a thread orchestration verb through the current thread's bridge.
pub async fn run(command: &ThreadAgentCommands) -> i32 {
    let bridge = match Bridge::from_env() {
        Ok(bridge) => bridge,
        Err(error) => {
            eprintln!("{error}");
            return 1;
        }
    };
    let (tool, args, json_output) = match build_call(command, bridge.thread_id()) {
        Ok(built) => built,
        Err(error) => {
            eprintln!("error: {error}");
            return 1;
        }
    };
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

fn read_text(raw: &str, label: &str) -> Result<String, String> {
    if raw == "-" {
        let mut text = String::new();
        std::io::stdin()
            .read_to_string(&mut text)
            .map_err(|error| format!("cannot read {label} from stdin: {error}"))?;
        if text.trim().is_empty() {
            return Err(format!("{label} from stdin is empty"));
        }
        Ok(text)
    } else {
        Ok(raw.to_owned())
    }
}

fn build_call(
    command: &ThreadAgentCommands,
    self_thread_id: &str,
) -> Result<(&'static str, Value, bool), String> {
    match command {
        ThreadAgentCommands::Spawn {
            prompt,
            title,
            harness,
            model,
            effort,
            account,
            preset,
            access,
            worktree,
            no_worktree,
            standalone,
            project,
            machine,
            request_id,
            json: json_output,
        } => {
            let prompt = read_text(prompt, "prompt")?;
            let mut map = Map::new();
            map.insert("prompt".to_owned(), Value::String(prompt));
            insert_opt(&mut map, "title", title);
            insert_opt(&mut map, "harness", harness);
            insert_opt(&mut map, "model", model);
            insert_opt(&mut map, "effort", effort);
            insert_opt(&mut map, "account", account);
            insert_opt(&mut map, "preset", preset);
            insert_opt(&mut map, "access", access);
            if *worktree {
                map.insert("worktree".to_owned(), Value::Bool(true));
            } else if *no_worktree {
                map.insert("worktree".to_owned(), Value::Bool(false));
            }
            if *standalone {
                map.insert("standalone".to_owned(), Value::Bool(true));
            }
            insert_opt(&mut map, "project", project);
            insert_opt(&mut map, "machine", machine);
            insert_opt(&mut map, "client_request_id", request_id);
            Ok(("start_thread", Value::Object(map), *json_output))
        }
        ThreadAgentCommands::Read {
            id,
            last_turns,
            offset,
            machine,
            json: json_output,
        } => {
            let thread_id = resolve_self(id.as_deref(), self_thread_id);
            let mut map = Map::new();
            map.insert("thread_id".to_owned(), Value::String(thread_id));
            if let Some(turns) = last_turns {
                map.insert("last_turns".to_owned(), json!(turns));
            }
            if let Some(offset) = offset {
                map.insert("offset".to_owned(), json!(offset));
            }
            insert_opt(&mut map, "machine", machine);
            Ok(("read_thread", Value::Object(map), *json_output))
        }
        ThreadAgentCommands::Tell {
            id,
            message,
            steer,
            wait_reply,
            machine,
            request_id,
            json: json_output,
        } => {
            let message = read_text(message, "message")?;
            let mut map = Map::new();
            map.insert("thread_id".to_owned(), Value::String(id.clone()));
            map.insert("message".to_owned(), Value::String(message));
            if *steer {
                map.insert("steer".to_owned(), Value::Bool(true));
            }
            if *wait_reply {
                map.insert("return_to".to_owned(), Value::String("me".to_owned()));
            }
            insert_opt(&mut map, "machine", machine);
            insert_opt(&mut map, "client_request_id", request_id);
            Ok(("message_thread", Value::Object(map), *json_output))
        }
        ThreadAgentCommands::Wait {
            link_ids,
            all,
            timeout,
            machine,
            json: json_output,
        } => {
            let mut map = Map::new();
            map.insert("link_ids".to_owned(), json!(link_ids));
            if *all {
                map.insert("all".to_owned(), Value::Bool(true));
            }
            if let Some(secs) = timeout {
                map.insert("timeout_ms".to_owned(), json!(secs.saturating_mul(1000)));
            }
            insert_opt(&mut map, "machine", machine);
            Ok(("wait_thread", Value::Object(map), *json_output))
        }
        ThreadAgentCommands::Status {
            id,
            machine,
            json: json_output,
        } => {
            let mut map = Map::new();
            insert_opt(&mut map, "thread_id", id);
            insert_opt(&mut map, "machine", machine);
            Ok(("thread_status", Value::Object(map), *json_output))
        }
        ThreadAgentCommands::Stop {
            id,
            machine,
            json: json_output,
        } => {
            let mut map = Map::new();
            map.insert("thread_id".to_owned(), Value::String(id.clone()));
            insert_opt(&mut map, "machine", machine);
            Ok(("interrupt_thread", Value::Object(map), *json_output))
        }
        ThreadAgentCommands::Compact {
            id,
            resume,
            json: json_output,
        } => {
            let mut map = Map::new();
            if let Some(target) = id.as_deref()
                && !matches!(target, "self" | "@self")
            {
                map.insert("thread_id".to_owned(), Value::String(target.to_owned()));
            }
            if *resume {
                map.insert("resume".to_owned(), Value::Bool(true));
            }
            Ok(("compact_thread", Value::Object(map), *json_output))
        }
    }
}

fn resolve_self(id: Option<&str>, self_thread_id: &str) -> String {
    match id {
        None | Some("self") | Some("@self") => self_thread_id.to_owned(),
        Some(other) => other.to_owned(),
    }
}

fn insert_opt(map: &mut Map<String, Value>, key: &str, value: &Option<String>) {
    if let Some(value) = value {
        map.insert(key.to_owned(), Value::String(value.clone()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cli::{Cli, Commands, SessionCommands};
    use clap::Parser;

    fn parse_agent(args: &[&str]) -> ThreadAgentCommands {
        match Cli::try_parse_from(args).unwrap().command {
            Some(Commands::Sessions {
                command: Some(SessionCommands::Agent(cmd)),
            }) => cmd,
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn builds_spawn_arguments_with_flags_and_request_id() {
        let cmd = parse_agent(&[
            "rc",
            "thread",
            "spawn",
            "--prompt",
            "Check CI",
            "--title",
            "CI check",
            "--harness",
            "codex",
            "--standalone",
            "--worktree",
            "--request-id",
            "req-1",
            "--json",
        ]);
        let (tool, args, json_output) = build_call(&cmd, "self-1").unwrap();
        assert_eq!(tool, "start_thread");
        assert!(json_output);
        assert_eq!(args["prompt"], "Check CI");
        assert_eq!(args["title"], "CI check");
        assert_eq!(args["harness"], "codex");
        assert_eq!(args["standalone"], true);
        assert_eq!(args["worktree"], true);
        assert_eq!(args["client_request_id"], "req-1");
    }

    #[test]
    fn read_and_compact_default_to_current_thread() {
        let read_cmd = parse_agent(&["rc", "thread", "read", "--last-turns", "4"]);
        let (tool, args, _) = build_call(&read_cmd, "self-42").unwrap();
        assert_eq!(tool, "read_thread");
        assert_eq!(args["thread_id"], "self-42");
        assert_eq!(args["last_turns"], 4);

        let compact_cmd = parse_agent(&["rc", "thread", "compact", "--resume"]);
        let (tool, args, _) = build_call(&compact_cmd, "self-42").unwrap();
        assert_eq!(tool, "compact_thread");
        assert!(args.get("thread_id").is_none());
        assert_eq!(args["resume"], true);
    }

    #[test]
    fn tell_wait_status_and_stop_map_to_expected_tools() {
        let tell = parse_agent(&[
            "rc",
            "thread",
            "tell",
            "t-2",
            "Continue",
            "--steer",
            "--wait-reply",
            "--request-id",
            "msg-1",
        ]);
        let (tool, args, _) = build_call(&tell, "self-1").unwrap();
        assert_eq!(tool, "message_thread");
        assert_eq!(args["thread_id"], "t-2");
        assert_eq!(args["message"], "Continue");
        assert_eq!(args["steer"], true);
        assert_eq!(args["return_to"], "me");
        assert_eq!(args["client_request_id"], "msg-1");

        let wait = parse_agent(&[
            "rc",
            "thread",
            "wait",
            "l-1",
            "l-2",
            "--all",
            "--timeout",
            "60",
        ]);
        let (tool, args, _) = build_call(&wait, "self-1").unwrap();
        assert_eq!(tool, "wait_thread");
        assert_eq!(args["link_ids"], json!(["l-1", "l-2"]));
        assert_eq!(args["all"], true);
        assert_eq!(args["timeout_ms"], 60_000);

        let status = parse_agent(&["rc", "thread", "status"]);
        let (tool, args, _) = build_call(&status, "self-1").unwrap();
        assert_eq!(tool, "thread_status");
        assert_eq!(args, json!({}));

        let stop = parse_agent(&["rc", "thread", "stop", "t-2"]);
        let (tool, args, _) = build_call(&stop, "self-1").unwrap();
        assert_eq!(tool, "interrupt_thread");
        assert_eq!(args["thread_id"], "t-2");
    }
}
