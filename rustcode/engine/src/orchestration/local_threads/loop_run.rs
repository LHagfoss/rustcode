//! What one Loop run starts and how it ended.

use super::VerdictKind;

/// What one run of a Loop (`docs/daemon.md` › Loops) starts: a fresh
/// top-level thread in the project's own folder, or a turn on the one thread
/// the loop sends every run to.
#[derive(Debug, Clone)]
pub(crate) struct LoopThread {
    pub id: String,
    pub name: String,
    pub prompt: String,
    pub workspace: String,
    pub harness: Option<String>,
    pub account: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub read_only: bool,
    /// The thread every run goes to; `None` starts a fresh one per run.
    pub thread_id: Option<String>,
    /// The Loop notes of its past runs, newest first. A fresh-thread run's
    /// prompt carries them and asks for its own.
    pub memory: Vec<String>,
    pub results: crate::daemon::model::RunVisibility,
}

/// How a Loop's run ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LoopRunEnd {
    /// The turn ended on its own. `quiet`: it found nothing for the user.
    /// Visibility controls archiving. `verdict`: the non-quiet opening line
    /// shown on the Loops page and Review tab.
    Finished {
        thread_id: String,
        quiet: bool,
        verdict: Option<String>,
        outcome: Option<VerdictKind>,
        /// The run's "Loop note:" line, which later runs are given.
        note: Option<String>,
        suggestion: Option<String>,
    },
    /// The thread could not start, or its turn did not end well.
    Failed {
        thread_id: Option<String>,
        error: String,
    },
    /// The harness's login was signed out; `error` names the login, its
    /// folder and how to sign in. The job pauses until the user has.
    SignedOut {
        thread_id: Option<String>,
        error: String,
    },
    /// Nothing ran because the job's thread was busy or held by another process.
    Skipped(String),
    /// The daemon stopped the run.
    Cancelled { thread_id: Option<String> },
}
