use super::{DaemonError, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MisfirePolicy {
    SkipMissed,
    RunOnce,
}

impl Default for MisfirePolicy {
    fn default() -> Self {
        Self::SkipMissed
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RetryPolicy {
    pub max_attempts: u32,
    pub initial_backoff_seconds: u64,
    pub max_backoff_seconds: u64,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            max_attempts: 3,
            initial_backoff_seconds: 30,
            max_backoff_seconds: 900,
        }
    }
}

fn read_only_default() -> bool {
    true
}

/// Failed runs in a row that pause a Loop.
pub const LOOP_FAILURE_LIMIT: usize = 3;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum JobAction {
    McpCall {
        server: String,
        tool: String,
        #[serde(default)]
        arguments: Value,
        workspace: String,
        /// Durable execution context. Legacy jobs must be hydrated before execution.
        #[serde(default)]
        server_config: Option<crate::config::McpServerConfig>,
    },
    Prompt {
        prompt: String,
        workspace: String,
        model_profile: Option<String>,
        session_id: Option<String>,
        #[serde(default)]
        settings: Option<crate::sessions::SessionSettingsSnapshot>,
    },
    ShellCommand {
        command: String,
        working_directory: String,
        #[serde(default)]
        environment_allowlist: Vec<String>,
        timeout_seconds: u64,
        #[serde(default)]
        authorized: bool,
    },
    /// A Loop (`docs/daemon.md` › Loops): each run starts a fresh thread on
    /// any harness through the app's engine, in the project's own folder.
    Loop {
        prompt: String,
        workspace: String,
        #[serde(default)]
        harness: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        account: Option<String>,
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        effort: Option<String>,
        /// Edits, commands and anything else that would ask are declined.
        #[serde(default = "read_only_default")]
        read_only: bool,
        /// Send every run to this thread instead of starting a fresh one.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thread_id: Option<String>,
        /// Script mode (issue 3937): a shell script run first in the
        /// workspace; the agent turn starts only when it prints something.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        script: Option<String>,
        /// A Director (`crate::director`): each run first asks the running
        /// app for a stopped thread of the project, and starts no agent turn
        /// when there is none.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        director: bool,
        /// Webhook trigger (issue 3937): the SHA-256 of the secret in the
        /// Loop's webhook URL, in hex. Only the hash is kept, so listing jobs
        /// never shows a secret that starts a run.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        webhook: Option<String>,
        /// The webhook events this Loop takes (#4386): an event
        /// (`check_suite`) or an event and its action
        /// (`pull_request.review_requested`). Empty takes every delivery.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        webhook_events: Vec<String>,
        /// Hub Loops (#3957): run each turn on this member of the hub, by
        /// its name or host id, instead of on this computer. `workspace` is
        /// then a folder on that machine.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        machine: Option<String>,
    },
    /// A workflow (ADR 0009): each run starts a fresh coordinator thread in
    /// `workspace` and runs `.rustcode/workflows/<name>.js` there with `args`;
    /// the job run ends when the workflow run does.
    Workflow {
        name: String,
        workspace: String,
        #[serde(default)]
        args: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        harness: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        account: Option<String>,
        /// The hash of the job's webhook secret, as a Loop keeps it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        webhook: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        webhook_events: Vec<String>,
    },
    Poll {
        action: Box<JobAction>,
        interval_seconds: u64,
        max_runs: u32,
        deadline_seconds: u64,
        #[serde(default)]
        stop_on_change: bool,
    },
}

impl JobAction {
    /// The hash of a Loop's or workflow job's webhook secret and the events
    /// it takes; `None` for an action without a webhook.
    pub fn webhook(&self) -> Option<(&str, &[String])> {
        match self {
            JobAction::Loop {
                webhook: Some(hash),
                webhook_events,
                ..
            }
            | JobAction::Workflow {
                webhook: Some(hash),
                webhook_events,
                ..
            } => Some((hash, webhook_events)),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CronTrigger {
    pub expression: String,
    #[serde(default)]
    pub paused: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScheduleSpec {
    Cron {
        expression: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        additional: Vec<CronTrigger>,
        timezone: String,
        #[serde(default)]
        misfire_policy: MisfirePolicy,
    },
    Daily {
        hour: u8,
        minute: u8,
        timezone: String,
        #[serde(default)]
        misfire_policy: MisfirePolicy,
    },
    Monthly {
        day: u8,
        hour: u8,
        minute: u8,
        timezone: String,
        #[serde(default)]
        misfire_policy: MisfirePolicy,
    },
    Once {
        at: DateTime<Utc>,
    },
    /// Never due on its own: runs only when started (Run now, or a Loop's
    /// webhook).
    Manual,
}

impl ScheduleSpec {
    pub fn cron(
        expression: impl Into<String>,
        timezone: impl Into<String>,
        misfire_policy: MisfirePolicy,
    ) -> Result<Self> {
        let schedule = Self::Cron {
            additional: Vec::new(),
            expression: expression.into(),
            timezone: timezone.into(),
            misfire_policy,
        };
        schedule.validate()?;
        Ok(schedule)
    }

    pub fn daily(
        hour: u8,
        minute: u8,
        timezone: impl Into<String>,
        misfire_policy: MisfirePolicy,
    ) -> Result<Self> {
        let schedule = Self::Daily {
            hour,
            minute,
            timezone: timezone.into(),
            misfire_policy,
        };
        schedule.validate()?;
        Ok(schedule)
    }

    pub fn monthly(
        day: u8,
        hour: u8,
        minute: u8,
        timezone: impl Into<String>,
        misfire_policy: MisfirePolicy,
    ) -> Result<Self> {
        let schedule = Self::Monthly {
            day,
            hour,
            minute,
            timezone: timezone.into(),
            misfire_policy,
        };
        schedule.validate()?;
        Ok(schedule)
    }

    pub fn validate(&self) -> Result<()> {
        super::schedule::validate(self)
    }

    pub fn next_after(&self, after: DateTime<Utc>) -> Result<DateTime<Utc>> {
        super::schedule::next_after(self, after)
    }

    pub fn misfire_policy(&self) -> MisfirePolicy {
        match self {
            Self::Cron { misfire_policy, .. }
            | Self::Daily { misfire_policy, .. }
            | Self::Monthly { misfire_policy, .. } => *misfire_policy,
            Self::Once { .. } | Self::Manual => MisfirePolicy::RunOnce,
        }
    }
}

fn is_zero_u8(value: &u8) -> bool {
    *value == 0
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunVisibility {
    #[default]
    Smart,
    All,
    History,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JobRecord {
    pub id: String,
    pub name: String,
    pub paused: bool,
    pub schedule: ScheduleSpec,
    pub action: JobAction,
    pub workspace: String,
    pub target_session: Option<String>,
    pub retry_policy: RetryPolicy,
    pub next_due_at: DateTime<Utc>,
    pub schedule_revision: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// What started the next run from outside (a Loop's webhook body), moved
    /// onto that run when it is claimed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_input: Option<String>,
    /// Priority tier (1..=4, default 3) shown on the Loops page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<u8>,
    /// When a failure-paused loop will automatically try again (1h, 6h, then daily).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_retry_at: Option<DateTime<Utc>>,
    /// Number of consecutive failure-pause auto-retries scheduled since the last success or manual resume.
    #[serde(default, skip_serializing_if = "is_zero_u8")]
    pub auto_retry_count: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_memory: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggest_improvements: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub results: Option<RunVisibility>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub runbook_history: Vec<String>,
}

impl JobRecord {
    pub fn validate(&self) -> Result<()> {
        if self.id.trim().is_empty() || self.name.trim().is_empty() {
            return Err(DaemonError::InvalidInput(
                "job id and name must not be empty".into(),
            ));
        }
        if self.results.is_some()
            && !matches!(
                &self.action,
                JobAction::Loop {
                    thread_id: None,
                    machine: None,
                    ..
                }
            )
        {
            return Err(DaemonError::InvalidInput("result visibility requires an agent task that starts a fresh thread on the scheduler machine".into()));
        }
        if self.pinned_memory.as_ref().is_some_and(|s| s.len() > 8192) {
            return Err(DaemonError::InvalidInput(
                "memory must fit in 8192 bytes".into(),
            ));
        }
        self.schedule.validate()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobRunState {
    Claimed,
    Running,
    Succeeded,
    Failed,
    Cancelled,
    Ambiguous,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JobRunRecord {
    pub id: String,
    pub job_id: String,
    pub schedule_revision: i64,
    /// Stable across lease recovery; pass to executors supporting idempotency.
    pub idempotency_key: String,
    pub scheduled_at: DateTime<Utc>,
    pub state: JobRunState,
    pub attempt: u32,
    pub lease_owner: Option<String>,
    pub lease_fence: i64,
    pub lease_expires_at: Option<DateTime<Utc>>,
    pub started_at: Option<DateTime<Utc>>,
    pub finished_at: Option<DateTime<Utc>>,
    pub result_summary: Option<String>,
    pub error_class: Option<String>,
    pub output: Option<String>,
    /// What started this run from outside (a Loop's webhook body).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunSettlement {
    /// `Running` marks the action boundary; all other accepted states are terminal.
    pub state: JobRunState,
    /// Transition timestamp, also used as `started_at` for the Running transition.
    pub finished_at: DateTime<Utc>,
    pub result_summary: Option<String>,
    pub error_class: Option<String>,
    pub output: Option<String>,
}
