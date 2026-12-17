//! `rc autopilots` (aliases: `loop`, `jobs`, `job`, `cron`): full CRUD and lifecycle
//! management for Autopilots in the background scheduler daemon.

use chrono::{DateTime, Utc};
use rustcode::daemon::{
    client::DaemonClient,
    create_job, format_response,
    lifecycle::DaemonLifecycle,
    model::{CronTrigger, JobAction, JobRecord, MisfirePolicy, RunVisibility, ScheduleSpec},
    protocol::{DaemonRequest, DaemonResponse},
};
use std::path::Path;

#[derive(clap::Subcommand, Debug)]
pub enum LoopCommands {
    /// Create a new autopilot
    #[command(alias = "create")]
    Add(Box<LoopAddArgs>),
    /// List autopilots
    #[command(alias = "ls")]
    List {
        /// Show only active loops
        #[arg(long, conflicts_with = "paused")]
        active: bool,
        /// Show only paused loops
        #[arg(long, conflicts_with = "active")]
        paused: bool,
        /// Filter by workspace path or folder name
        #[arg(long)]
        workspace: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Show details for one autopilot
    #[command(alias = "get")]
    Show {
        loop_id: String,
        #[arg(long)]
        json: bool,
    },
    /// Edit an existing autopilot (only supplied fields change)
    #[command(alias = "update")]
    Edit(Box<LoopEditArgs>),
    /// Pause an autopilot
    Pause {
        loop_id: String,
        #[arg(long)]
        json: bool,
    },
    /// Resume a paused autopilot
    Resume {
        loop_id: String,
        #[arg(long)]
        json: bool,
    },
    /// Run an autopilot now
    Run {
        loop_id: String,
        /// Optional input text passed to the run
        #[arg(long)]
        input: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Stop an active run of an autopilot
    Stop {
        loop_id: String,
        #[arg(long)]
        json: bool,
    },
    /// Show recent runs for an autopilot
    History {
        loop_id: String,
        #[arg(long, default_value_t = 20, value_parser = parse_history_limit)]
        limit: usize,
        #[arg(long)]
        json: bool,
    },
    /// Delete an autopilot and its run history
    #[command(alias = "rm")]
    Delete {
        loop_id: String,
        #[arg(long)]
        json: bool,
    },
}

#[derive(clap::Args, Debug)]
pub struct LoopAddArgs {
    /// Optional autopilot id (auto-generated from name when omitted)
    #[arg(long)]
    pub id: Option<String>,
    /// Display name for the autopilot
    #[arg(long)]
    pub name: String,
    /// Project directory (defaults to current working directory)
    #[arg(long)]
    pub workspace: Option<String>,
    /// Prompt the agent runs on each trigger
    #[arg(
        long,
        visible_alias = "runbook",
        group = "action_spec",
        required = true
    )]
    pub prompt: Option<String>,
    /// Persistent context for future runs. Pass an empty string to forget it.
    #[arg(long)]
    pub memory: Option<String>,
    /// Ask for runbook suggestions during normal runs
    #[arg(long)]
    pub suggest: Option<bool>,
    /// Fresh thread results: smart (archive quiet), all (keep open), history (archive except blocked)
    #[arg(long,value_parser=parse_results)]
    pub results: Option<RunVisibility>,
    /// Raw action JSON (legacy/advanced)
    #[arg(long, group = "action_spec")]
    pub action: Option<String>,
    /// Five-field cron expression. Repeat for up to eight schedules.
    #[arg(long, group = "schedule_spec", required = true)]
    pub cron: Vec<String>,
    /// Run daily at HH:MM (24-hour)
    #[arg(long, group = "schedule_spec")]
    pub daily: Option<String>,
    /// Run once at an RFC 3339 timestamp (e.g. "2026-12-10T09:00:00Z")
    #[arg(long, group = "schedule_spec")]
    pub once: Option<String>,
    /// Manual trigger only (run via `rc autopilots run` or webhook)
    #[arg(long, group = "schedule_spec")]
    pub manual: bool,
    /// Raw schedule JSON (legacy/advanced)
    #[arg(long, group = "schedule_spec")]
    pub schedule: Option<String>,
    /// IANA timezone for recurring schedules (defaults to local system timezone)
    #[arg(long)]
    pub timezone: Option<String>,
    /// Priority tier (1 = Essential, 2 = High, 3 = Normal, 4 = Niche)
    #[arg(long, value_parser = parse_priority)]
    pub priority: Option<u8>,
    /// Harness id (e.g. codex, claude-code, gemini)
    #[arg(long)]
    pub harness: Option<String>,
    /// Named harness account id
    #[arg(long)]
    pub account: Option<String>,
    /// Model id
    #[arg(long)]
    pub model: Option<String>,
    /// Reasoning effort level (e.g. low, medium, high)
    #[arg(long)]
    pub effort: Option<String>,
    /// Allow file edits, commits, and commands without prompts (default is read-only)
    #[arg(long)]
    pub full_access: bool,
    /// Pre-check shell script; the agent wakes only when it prints output
    #[arg(long)]
    pub script: Option<String>,
    /// Send every run to this existing thread id instead of starting a fresh thread
    #[arg(long)]
    pub thread: Option<String>,
    /// Hub member machine name to dispatch runs to
    #[arg(long)]
    pub machine: Option<String>,
    /// Create the autopilot in a paused state
    #[arg(long)]
    pub paused: bool,
    #[arg(long)]
    pub target_session: Option<String>,
    /// Retry policy JSON
    #[arg(long)]
    pub retry_policy: Option<String>,
    #[arg(long)]
    pub json: bool,
}

#[derive(clap::Args, Debug)]
pub struct LoopEditArgs {
    pub loop_id: String,
    /// New display name
    #[arg(long)]
    pub name: Option<String>,
    /// New project directory
    #[arg(long)]
    pub workspace: Option<String>,
    /// Restore a previous runbook by number from show (1 is most recent)
    #[arg(long, conflicts_with = "prompt")]
    pub restore: Option<usize>,
    /// New runbook text
    #[arg(long, visible_alias = "runbook")]
    pub prompt: Option<String>,
    /// Persistent context for future runs. Pass an empty string to forget it.
    #[arg(long)]
    pub memory: Option<String>,
    /// Ask for runbook suggestions during normal runs
    #[arg(long)]
    pub suggest: Option<bool>,
    /// Fresh thread results: smart (archive quiet), all (keep open), history (archive except blocked)
    #[arg(long,value_parser=parse_results)]
    pub results: Option<RunVisibility>,
    /// Replace all recurring schedules. Repeat for each five-field cron expression.
    #[arg(long, group = "edit_schedule")]
    pub cron: Vec<String>,
    /// Run daily at HH:MM (24-hour)
    #[arg(long, group = "edit_schedule")]
    pub daily: Option<String>,
    /// Run once at an RFC 3339 timestamp
    #[arg(long, group = "edit_schedule")]
    pub once: Option<String>,
    /// Switch to manual trigger only
    #[arg(long, group = "edit_schedule")]
    pub manual: bool,
    /// Raw schedule JSON
    #[arg(long, group = "edit_schedule")]
    pub schedule: Option<String>,
    /// IANA timezone for recurring schedules
    #[arg(long)]
    pub timezone: Option<String>,
    /// Priority tier (1..=4)
    #[arg(long, value_parser = parse_priority)]
    pub priority: Option<u8>,
    /// Harness id
    #[arg(long)]
    pub harness: Option<String>,
    /// Named harness account id
    #[arg(long)]
    pub account: Option<String>,
    /// Model id
    #[arg(long)]
    pub model: Option<String>,
    /// Reasoning effort level
    #[arg(long)]
    pub effort: Option<String>,
    /// Restrict the autopilot to read-only access
    #[arg(long, conflicts_with = "full_access")]
    pub read_only: bool,
    /// Allow full access (edits, commits, commands)
    #[arg(long, conflicts_with = "read_only")]
    pub full_access: bool,
    /// Pre-check shell script
    #[arg(long, conflicts_with = "clear_script")]
    pub script: Option<String>,
    /// Remove any pre-check shell script
    #[arg(long, conflicts_with = "script")]
    pub clear_script: bool,
    /// Send every run to this existing thread id
    #[arg(long, conflicts_with = "clear_thread")]
    pub thread: Option<String>,
    /// Start a fresh thread on each run instead of reusing one
    #[arg(long, conflicts_with = "thread")]
    pub clear_thread: bool,
    /// Hub member machine name
    #[arg(long, conflicts_with = "clear_machine")]
    pub machine: Option<String>,
    /// Run on this computer instead of a hub member
    #[arg(long, conflicts_with = "machine")]
    pub clear_machine: bool,
    #[arg(long)]
    pub json: bool,
}

fn parse_results(raw: &str) -> Result<RunVisibility, String> {
    match raw {
        "smart" => Ok(RunVisibility::Smart),
        "all" => Ok(RunVisibility::All),
        "history" => Ok(RunVisibility::History),
        _ => Err("expected smart, all or history".to_owned()),
    }
}

fn parse_history_limit(value: &str) -> Result<usize, String> {
    let parsed = value
        .parse::<usize>()
        .map_err(|_| "limit must be an integer".to_owned())?;
    if !(1..=50).contains(&parsed) {
        return Err("limit must be between 1 and 50".to_owned());
    }
    Ok(parsed)
}

fn parse_priority(value: &str) -> Result<u8, String> {
    let parsed = value
        .parse::<u8>()
        .map_err(|_| "priority must be an integer between 1 and 4".to_owned())?;
    if !(1..=4).contains(&parsed) {
        return Err("priority must be between 1 and 4".to_owned());
    }
    Ok(parsed)
}

fn default_timezone() -> String {
    iana_time_zone::get_timezone().unwrap_or_else(|_| "UTC".to_owned())
}

fn resolve_workspace(workspace: Option<&str>) -> Result<String, String> {
    match workspace {
        Some(path) if !path.trim().is_empty() => Ok(path.trim().to_owned()),
        _ => std::env::current_dir()
            .map(|dir| dir.to_string_lossy().into_owned())
            .map_err(|error| format!("could not determine current directory: {error}")),
    }
}

fn generate_loop_id(name: &str) -> String {
    let slug: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect::<String>()
        .split('-')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let prefix = if slug.is_empty() {
        "loop".to_owned()
    } else {
        slug.chars().take(24).collect()
    };
    let nanos = Utc::now().timestamp_nanos_opt().unwrap_or_default() as u64;
    format!("{prefix}-{:06x}", nanos & 0x00ff_ffff)
}

fn parse_daily_hhmm(value: &str) -> Result<(u8, u8), String> {
    let (h, m) = value
        .trim()
        .split_once(':')
        .ok_or_else(|| format!("daily time '{value}' must be HH:MM (24-hour)"))?;
    let hour = h
        .parse::<u8>()
        .map_err(|_| format!("invalid hour in '{value}'"))?;
    let minute = m
        .parse::<u8>()
        .map_err(|_| format!("invalid minute in '{value}'"))?;
    if hour > 23 || minute > 59 {
        return Err(format!("daily time '{value}' is out of range"));
    }
    Ok((hour, minute))
}

fn build_schedule(
    cron: &[String],
    daily: Option<&str>,
    once: Option<&str>,
    manual: bool,
    schedule_json: Option<&str>,
    timezone: Option<&str>,
) -> Result<ScheduleSpec, String> {
    if let Some(raw) = schedule_json {
        let spec: ScheduleSpec =
            serde_json::from_str(raw).map_err(|error| format!("invalid schedule: {error}"))?;
        spec.validate().map_err(|error| error.to_string())?;
        return Ok(spec);
    }
    if manual {
        return Ok(ScheduleSpec::Manual);
    }
    if let Some(at_raw) = once {
        let at = DateTime::parse_from_rfc3339(at_raw.trim())
            .map_err(|error| format!("invalid --once timestamp '{at_raw}': {error}"))?
            .with_timezone(&Utc);
        return Ok(ScheduleSpec::Once { at });
    }
    let tz = timezone
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(default_timezone);
    if let Some((expr, others)) = cron.split_first() {
        let spec = ScheduleSpec::Cron {
            expression: expr.trim().to_owned(),
            additional: others
                .iter()
                .map(|e| CronTrigger {
                    expression: e.trim().to_owned(),
                    paused: false,
                })
                .collect(),
            timezone: tz,
            misfire_policy: MisfirePolicy::RunOnce,
        };
        spec.validate().map_err(|error| error.to_string())?;
        return Ok(spec);
    }
    if let Some(hhmm) = daily {
        let (hour, minute) = parse_daily_hhmm(hhmm)?;
        let spec = ScheduleSpec::Daily {
            hour,
            minute,
            timezone: tz,
            misfire_policy: MisfirePolicy::RunOnce,
        };
        spec.validate().map_err(|error| error.to_string())?;
        return Ok(spec);
    }
    Err("specify one of --cron, --daily, --once, --manual, or --schedule".to_owned())
}

fn non_empty(value: &Option<String>) -> Option<String> {
    value
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

pub fn build_new_job(args: &LoopAddArgs) -> Result<JobRecord, String> {
    let workspace = resolve_workspace(args.workspace.as_deref())?;
    let id = args
        .id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| generate_loop_id(&args.name));
    let schedule = build_schedule(
        &args.cron,
        args.daily.as_deref(),
        args.once.as_deref(),
        args.manual,
        args.schedule.as_deref(),
        args.timezone.as_deref(),
    )?;
    let schedule_json =
        serde_json::to_string(&schedule).map_err(|error| format!("schedule: {error}"))?;
    let action_json = match (&args.action, &args.prompt) {
        (Some(raw), _) => raw.clone(),
        (None, Some(prompt)) => {
            let trimmed = prompt.trim();
            if trimmed.is_empty() {
                return Err("prompt must not be empty".to_owned());
            }
            let action = JobAction::Loop {
                prompt: trimmed.to_owned(),
                workspace: workspace.clone(),
                harness: non_empty(&args.harness),
                account: non_empty(&args.account),
                model: non_empty(&args.model),
                effort: non_empty(&args.effort),
                read_only: !args.full_access,
                thread_id: non_empty(&args.thread),
                script: non_empty(&args.script),
                director: false,
                webhook: None,
                webhook_events: Vec::new(),
                machine: non_empty(&args.machine),
            };
            serde_json::to_string(&action).map_err(|error| format!("action: {error}"))?
        }
        (None, None) => return Err("specify either --prompt or --action".to_owned()),
    };
    let mut job = create_job(
        &id,
        args.name.trim(),
        &workspace,
        &schedule_json,
        &action_json,
        args.target_session.as_deref(),
        args.retry_policy.as_deref(),
    )
    .map_err(|error| error.to_string())?;
    job.priority = args.priority;
    job.paused = args.paused;
    job.pinned_memory = args.memory.clone();
    job.suggest_improvements = args.suggest;
    job.results = args.results;
    job.validate().map_err(|error| error.to_string())?;
    Ok(job)
}

pub fn apply_edit(mut job: JobRecord, args: &LoopEditArgs) -> Result<JobRecord, String> {
    job.pinned_memory = args.memory.clone();
    job.suggest_improvements = args.suggest;
    job.results = args.results;
    if let Some(number) = args.restore {
        let JobAction::Loop { prompt, .. } = &mut job.action else {
            return Err("only agent tasks have runbooks".into());
        };
        *prompt = number
            .checked_sub(1)
            .and_then(|i| job.runbook_history.get(i))
            .ok_or_else(|| "unknown runbook version".to_owned())?
            .clone();
    }
    let has_schedule_change = !args.cron.is_empty()
        || args.daily.is_some()
        || args.once.is_some()
        || args.manual
        || args.schedule.is_some();
    if let Some(name) = non_empty(&args.name) {
        job.name = name;
    }
    if let Some(workspace) = non_empty(&args.workspace) {
        job.workspace = workspace.clone();
        if let JobAction::Loop {
            workspace: action_ws,
            ..
        } = &mut job.action
        {
            *action_ws = workspace;
        }
    }
    if let Some(priority) = args.priority {
        job.priority = Some(priority);
    }
    if has_schedule_change {
        let existing_tz = match &job.schedule {
            ScheduleSpec::Cron { timezone, .. }
            | ScheduleSpec::Daily { timezone, .. }
            | ScheduleSpec::Monthly { timezone, .. } => Some(timezone.as_str()),
            _ => None,
        };
        let tz = args.timezone.as_deref().or(existing_tz);
        job.schedule = build_schedule(
            &args.cron,
            args.daily.as_deref(),
            args.once.as_deref(),
            args.manual,
            args.schedule.as_deref(),
            tz,
        )?;
        let now = Utc::now();
        job.next_due_at = match job.schedule {
            ScheduleSpec::Once { at } => at,
            _ => job
                .schedule
                .next_after(now)
                .map_err(|error| error.to_string())?,
        };
    } else if let Some(tz) = non_empty(&args.timezone) {
        match &mut job.schedule {
            ScheduleSpec::Cron { timezone, .. }
            | ScheduleSpec::Daily { timezone, .. }
            | ScheduleSpec::Monthly { timezone, .. } => {
                *timezone = tz;
                job.schedule.validate().map_err(|error| error.to_string())?;
                job.next_due_at = job
                    .schedule
                    .next_after(Utc::now())
                    .map_err(|error| error.to_string())?;
            }
            _ => return Err("--timezone only applies to recurring schedules".to_owned()),
        }
    }

    let touches_loop_action = args.prompt.is_some()
        || args.harness.is_some()
        || args.account.is_some()
        || args.model.is_some()
        || args.effort.is_some()
        || args.read_only
        || args.full_access
        || args.script.is_some()
        || args.clear_script
        || args.thread.is_some()
        || args.clear_thread
        || args.machine.is_some()
        || args.clear_machine;

    if touches_loop_action {
        let JobAction::Loop {
            prompt,
            harness,
            account,
            model,
            effort,
            read_only,
            thread_id,
            script,
            machine,
            ..
        } = &mut job.action
        else {
            return Err(format!("job '{}' is not an autopilot", job.id));
        };
        if let Some(next_prompt) = &args.prompt {
            let trimmed = next_prompt.trim();
            if trimmed.is_empty() {
                return Err("prompt must not be empty".to_owned());
            }
            *prompt = trimmed.to_owned();
        }
        if let Some(value) = non_empty(&args.harness) {
            *harness = Some(value);
        }
        if let Some(value) = non_empty(&args.account) {
            *account = Some(value);
        }
        if let Some(value) = non_empty(&args.model) {
            *model = Some(value);
        }
        if let Some(value) = non_empty(&args.effort) {
            *effort = Some(value);
        }
        if args.read_only {
            *read_only = true;
        } else if args.full_access {
            *read_only = false;
        }
        if args.clear_script {
            *script = None;
        } else if let Some(value) = non_empty(&args.script) {
            *script = Some(value);
        }
        if args.clear_thread {
            *thread_id = None;
        } else if let Some(value) = non_empty(&args.thread) {
            *thread_id = Some(value);
        }
        if args.clear_machine {
            *machine = None;
        } else if let Some(value) = non_empty(&args.machine) {
            *machine = Some(value);
        }
    }

    job.updated_at = Utc::now();
    job.validate().map_err(|error| error.to_string())?;
    Ok(job)
}

fn schedule_summary(schedule: &ScheduleSpec) -> String {
    match schedule {
        ScheduleSpec::Cron {
            expression,
            timezone,
            additional,
            ..
        } => {
            let mut rows = vec![format!("`{expression}`")];
            for extra in additional {
                let state = if extra.paused { " (paused)" } else { "" };
                rows.push(format!("`{}`{state}", extra.expression));
            }
            format!("cron {} ({timezone})", rows.join(", "))
        }
        ScheduleSpec::Daily {
            hour,
            minute,
            timezone,
            ..
        } => format!("daily {hour:02}:{minute:02} ({timezone})"),
        ScheduleSpec::Monthly {
            day,
            hour,
            minute,
            timezone,
            ..
        } => format!("monthly day {day} {hour:02}:{minute:02} ({timezone})"),
        ScheduleSpec::Once { at } => format!("once {}", at.to_rfc3339()),
        ScheduleSpec::Manual => "manual".to_owned(),
    }
}

pub fn format_loop_list(
    jobs: &[JobRecord],
    paused_filter: Option<bool>,
    workspace_filter: Option<&str>,
    json: bool,
) -> Result<String, String> {
    let filtered: Vec<&JobRecord> = jobs
        .iter()
        .filter(|job| paused_filter.is_none_or(|paused| job.paused == paused))
        .filter(|job| {
            workspace_filter.is_none_or(|filter| {
                let needle = filter.trim().to_ascii_lowercase();
                job.workspace.to_ascii_lowercase().contains(&needle)
            })
        })
        .collect();
    if json {
        return serde_json::to_string(&DaemonResponse::Jobs {
            jobs: filtered.into_iter().cloned().collect(),
        })
        .map_err(|error| format!("serialization failed: {error}"));
    }
    if filtered.is_empty() {
        return Ok("No autopilots.".to_owned());
    }
    let rows: Vec<String> = filtered
        .into_iter()
        .map(|job| {
            let priority = format!("P{}", job.priority.unwrap_or(3));
            let state = if job.paused { "paused" } else { "active" };
            let next = if matches!(job.schedule, ScheduleSpec::Manual) {
                "manual".to_owned()
            } else {
                job.next_due_at.to_rfc3339()
            };
            let folder = Path::new(&job.workspace)
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or(&job.workspace);
            format!(
                "{}\t{priority}\t{state}\t{next}\t{folder}\t{}",
                job.id, job.name
            )
        })
        .collect();
    Ok(rows.join("\n"))
}

pub fn format_loop_details(job: &JobRecord, json: bool) -> Result<String, String> {
    if json {
        return serde_json::to_string(&DaemonResponse::Job { job: job.clone() })
            .map_err(|error| format!("serialization failed: {error}"));
    }
    let mut lines = vec![
        format!("ID: {}", job.id),
        format!("Name: {}", job.name),
        format!("Status: {}", if job.paused { "paused" } else { "active" }),
        format!("Priority: P{}", job.priority.unwrap_or(3)),
        format!("Schedule: {}", schedule_summary(&job.schedule)),
    ];
    if !matches!(job.schedule, ScheduleSpec::Manual) {
        lines.push(format!("Next due: {}", job.next_due_at.to_rfc3339()));
    }
    lines.push(format!("Workspace: {}", job.workspace));
    if let JobAction::Loop {
        prompt,
        harness,
        account,
        model,
        effort,
        read_only,
        thread_id,
        script,
        webhook,
        machine,
        ..
    } = &job.action
    {
        let agent: Vec<&str> = [
            harness.as_deref(),
            account.as_deref(),
            model.as_deref(),
            effort.as_deref(),
        ]
        .into_iter()
        .flatten()
        .collect();
        lines.push(format!(
            "Agent: {}",
            if agent.is_empty() {
                "default".to_owned()
            } else {
                agent.join(" · ")
            }
        ));
        lines.push(format!(
            "Access: {}",
            if *read_only {
                "read-only"
            } else {
                "full access"
            }
        ));
        if let Some(machine) = machine {
            lines.push(format!("Machine: {machine}"));
        }
        if let Some(thread_id) = thread_id {
            lines.push(format!("Thread: {thread_id}"));
        }
        if let Some(script) = script {
            lines.push(format!("Pre-check script: {script}"));
        }
        if webhook.is_some() {
            lines.push("Webhook: enabled".to_owned());
        }
        if thread_id.is_none() && machine.is_none() {
            lines.push(format!(
                "Results: {}",
                match job.results.unwrap_or_default() {
                    RunVisibility::Smart => "smart",
                    RunVisibility::All => "all",
                    RunVisibility::History => "history",
                }
            ));
        }
        lines.push(format!("Runbook:\n{prompt}"));
        if let Some(memory) = &job.pinned_memory {
            lines.push(format!("Memory:\n{memory}"));
        }
        lines.push(format!(
            "Suggestions: {}",
            job.suggest_improvements.unwrap_or(false)
        ));
        for (i, previous) in job.runbook_history.iter().enumerate() {
            lines.push(format!("Previous runbook {}:\n{previous}", i + 1));
        }
    }
    Ok(lines.join("\n"))
}

async fn ask_daemon(
    client: &DaemonClient,
    request: DaemonRequest,
) -> Result<DaemonResponse, Box<dyn std::error::Error>> {
    client.request(request).await.map_err(|error| {
        format!("daemon unavailable: {error} (start it with `rc daemon start`)").into()
    })
}

pub async fn run(
    command: &LoopCommands,
    lifecycle: &DaemonLifecycle,
) -> Result<(), Box<dyn std::error::Error>> {
    let client = DaemonClient::new(lifecycle.socket_path());
    match command {
        LoopCommands::Add(args) => {
            let job = build_new_job(args)?;
            let paused = job.paused;
            let id = job.id.clone();
            let response = ask_daemon(&client, DaemonRequest::Create { job }).await?;
            if paused {
                let _ = ask_daemon(
                    &client,
                    DaemonRequest::SetPaused {
                        job_id: id,
                        paused: true,
                    },
                )
                .await?;
            }
            println!("{}", format_response("add", &response, args.json)?);
        }
        LoopCommands::List {
            active,
            paused,
            workspace,
            json,
        } => {
            let response = ask_daemon(&client, DaemonRequest::List).await?;
            match response {
                DaemonResponse::Jobs { jobs } => {
                    let paused_filter = if *active {
                        Some(false)
                    } else if *paused {
                        Some(true)
                    } else {
                        None
                    };
                    println!(
                        "{}",
                        format_loop_list(&jobs, paused_filter, workspace.as_deref(), *json)?
                    );
                }
                other => {
                    println!("{}", format_response("list", &other, *json)?);
                }
            }
        }
        LoopCommands::Show { loop_id, json } => {
            let response = ask_daemon(
                &client,
                DaemonRequest::Get {
                    job_id: loop_id.clone(),
                },
            )
            .await?;
            match response {
                DaemonResponse::Job { job } => {
                    println!("{}", format_loop_details(&job, *json)?);
                }
                other => {
                    println!("{}", format_response("show", &other, *json)?);
                }
            }
        }
        LoopCommands::Edit(args) => {
            let existing = match ask_daemon(
                &client,
                DaemonRequest::Get {
                    job_id: args.loop_id.clone(),
                },
            )
            .await?
            {
                DaemonResponse::Job { job } => job,
                DaemonResponse::Error { code, message } => {
                    return Err(format!("{code}: {message}").into());
                }
                other => return Err(format!("unexpected daemon response: {other:?}").into()),
            };
            let updated = apply_edit(existing, args)?;
            let response = ask_daemon(&client, DaemonRequest::Update { job: updated }).await?;
            match response {
                DaemonResponse::Job { job } => {
                    if args.json {
                        println!("{}", format_loop_details(&job, true)?);
                    } else {
                        println!("Loop '{}' ({}) updated.", job.id, job.name);
                    }
                }
                other => {
                    println!("{}", format_response("edit", &other, args.json)?);
                }
            }
        }
        LoopCommands::Pause { loop_id, json } => {
            let response = ask_daemon(
                &client,
                DaemonRequest::SetPaused {
                    job_id: loop_id.clone(),
                    paused: true,
                },
            )
            .await?;
            println!("{}", format_response("pause", &response, *json)?);
        }
        LoopCommands::Resume { loop_id, json } => {
            let response = ask_daemon(
                &client,
                DaemonRequest::SetPaused {
                    job_id: loop_id.clone(),
                    paused: false,
                },
            )
            .await?;
            println!("{}", format_response("resume", &response, *json)?);
        }
        LoopCommands::Run {
            loop_id,
            input,
            json,
        } => {
            let response = ask_daemon(
                &client,
                DaemonRequest::RunNow {
                    job_id: loop_id.clone(),
                    input: input.clone(),
                },
            )
            .await?;
            println!("{}", format_response("run", &response, *json)?);
        }
        LoopCommands::Stop { loop_id, json } => {
            let response = ask_daemon(
                &client,
                DaemonRequest::Cancel {
                    job_id: loop_id.clone(),
                },
            )
            .await?;
            println!("{}", format_response("stop", &response, *json)?);
        }
        LoopCommands::History {
            loop_id,
            limit,
            json,
        } => {
            let response = ask_daemon(
                &client,
                DaemonRequest::History {
                    job_id: loop_id.clone(),
                    limit: *limit,
                },
            )
            .await?;
            println!("{}", format_response("history", &response, *json)?);
        }
        LoopCommands::Delete { loop_id, json } => {
            let response = ask_daemon(
                &client,
                DaemonRequest::Delete {
                    job_id: loop_id.clone(),
                },
            )
            .await?;
            println!("{}", format_response("delete", &response, *json)?);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_add() -> LoopAddArgs {
        LoopAddArgs {
            id: None,
            name: "CI watch".to_owned(),
            workspace: Some("/work/rustcode".to_owned()),
            memory: None,
            suggest: None,
            results: None,
            prompt: Some("Check CI on main".to_owned()),
            action: None,
            cron: vec!["0 */4 * * *".to_owned()],
            daily: None,
            once: None,
            manual: false,
            schedule: None,
            timezone: Some("UTC".to_owned()),
            priority: Some(1),
            harness: Some("codex".to_owned()),
            account: None,
            model: None,
            effort: Some("medium".to_owned()),
            full_access: false,
            script: Some("gh run list --status failure".to_owned()),
            thread: None,
            machine: None,
            paused: false,
            target_session: None,
            retry_policy: None,
            json: false,
        }
    }

    #[test]
    fn builds_ergonomic_loop_with_generated_id() {
        let job = build_new_job(&sample_add()).unwrap();
        assert!(job.id.starts_with("ci-watch-"));
        assert_eq!(job.name, "CI watch");
        assert_eq!(job.priority, Some(1));
        assert!(matches!(
            job.action,
            JobAction::Loop {
                read_only: true,
                script: Some(_),
                ..
            }
        ));
    }

    #[test]
    fn edit_preserves_untouched_fields_and_updates_schedule() {
        let mut job = build_new_job(&sample_add()).unwrap();
        if let JobAction::Loop { webhook, .. } = &mut job.action {
            *webhook = Some("secret-hash".to_owned());
        }
        let edited = apply_edit(
            job,
            &LoopEditArgs {
                loop_id: "ci-watch".to_owned(),
                name: Some("CI watch v2".to_owned()),
                workspace: None,
                restore: None,
                memory: None,
                suggest: None,
                results: None,
                prompt: None,
                cron: vec![],
                daily: Some("08:30".to_owned()),
                once: None,
                manual: false,
                schedule: None,
                timezone: None,
                priority: Some(2),
                harness: None,
                account: None,
                model: None,
                effort: None,
                read_only: false,
                full_access: true,
                script: None,
                clear_script: false,
                thread: None,
                clear_thread: false,
                machine: None,
                clear_machine: false,
                json: false,
            },
        )
        .unwrap();
        assert_eq!(edited.name, "CI watch v2");
        assert_eq!(edited.priority, Some(2));
        assert!(matches!(
            edited.schedule,
            ScheduleSpec::Daily {
                hour: 8,
                minute: 30,
                ..
            }
        ));
        match edited.action {
            JobAction::Loop {
                prompt,
                read_only,
                script,
                webhook,
                ..
            } => {
                assert_eq!(prompt, "Check CI on main");
                assert!(!read_only);
                assert_eq!(script.as_deref(), Some("gh run list --status failure"));
                assert_eq!(webhook.as_deref(), Some("secret-hash"));
            }
            other => panic!("expected loop action, got {other:?}"),
        }
    }

    #[test]
    fn formats_details_and_filters_list() {
        let active = build_new_job(&sample_add()).unwrap();
        let mut paused = build_new_job(&sample_add()).unwrap();
        paused.id = "paused-1".to_owned();
        paused.name = "Paused loop".to_owned();
        paused.paused = true;
        paused.workspace = "/work/site".to_owned();

        let details = format_loop_details(&active, false).unwrap();
        assert!(details.contains("Name: CI watch"));
        assert!(details.contains("Priority: P1"));
        assert!(details.contains("Access: read-only"));

        let only_paused =
            format_loop_list(&[active, paused], Some(true), Some("site"), false).unwrap();
        assert!(only_paused.contains("paused-1"));
        assert!(!only_paused.contains("CI watch"));
    }
}
