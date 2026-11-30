use super::*;

/// What a thread's work ended as: its branch and the commit it stood on, kept
/// when its worktree is removed so the code can be found in git afterwards.
pub fn record_thread_outcome(thread_id: &str, branch: &str, final_commit: &str) {
    if thread_id.trim().is_empty() || rustcode_session::is_scratch_session_id(thread_id) {
        return;
    }
    let Some(path) = data_path() else { return };
    if let Err(error) = record_thread_outcome_at(&path, thread_id, branch, final_commit) {
        crate::dbg_log!("data store: outcome of {thread_id} not recorded: {error}");
    }
}

pub fn record_thread_outcome_at(
    path: &Path,
    thread_id: &str,
    branch: &str,
    final_commit: &str,
) -> Result<(), String> {
    let connection = open(path)?;
    ensure_thread(&connection, thread_id)?;
    connection
        .execute(
            "UPDATE threads SET branch = COALESCE(NULLIF(?2, ''), branch),
                    final_commit = COALESCE(NULLIF(?3, ''), final_commit)
             WHERE id = ?1",
            params![thread_id, branch, final_commit],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// The pull request a thread's branch is in, as the watch last read it.
/// `state` is `open`, `closed` or `merged`; a merged pull request's head is
/// the thread's final commit.
pub fn record_thread_pull_request_at(
    path: &Path,
    thread_id: &str,
    url: &str,
    state: &str,
    head: &str,
) -> Result<(), String> {
    let connection = open(path)?;
    ensure_thread(&connection, thread_id)?;
    update_thread_pull_request(&connection, thread_id, url, state, head)
}

fn update_thread_pull_request(
    connection: &Connection,
    thread_id: &str,
    url: &str,
    state: &str,
    head: &str,
) -> Result<(), String> {
    let merged_head = if state == "merged" { head } else { "" };
    connection
        .execute(
            "UPDATE threads SET pull_request = ?2, pull_request_state = ?3,
                    final_commit = COALESCE(NULLIF(?4, ''), final_commit)
             WHERE id = ?1",
            params![thread_id, url, state, merged_head],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// What one read of a thread's linked pull request showed (#3907): enough to
/// count its failed CI runs and fix rounds and to see it merge, close or be
/// reverted. Nothing here is a guess; a field GitHub did not answer is empty.
#[derive(Debug, Clone, Default)]
pub struct PullRequestOutcome {
    pub url: String,
    pub number: u64,
    pub title: String,
    /// `open`, `closed` or `merged`.
    pub state: String,
    /// The head commit the checks ran on.
    pub head: String,
    /// Whether a check on `head` failed.
    pub checks_failed: bool,
    pub merged_at: Option<String>,
    pub closed_at: Option<String>,
    /// The pull request this one reverts, from a `Reverts owner/name#N` body.
    pub reverts_number: Option<u64>,
    /// The title this one reverts, from a `Revert "<title>"` title.
    pub reverts_title: Option<String>,
}

/// Record a linked pull request on its thread: the `threads` columns and its
/// `thread_outcomes` row.
pub fn record_pull_request(thread_id: &str, outcome: &PullRequestOutcome) {
    if thread_id.trim().is_empty()
        || outcome.url.trim().is_empty()
        || rustcode_session::is_scratch_session_id(thread_id)
    {
        return;
    }
    let Some(path) = data_path() else { return };
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    if let Err(error) = record_pull_request_at(&path, thread_id, outcome, &now) {
        crate::dbg_log!("data store: pull request outcome of {thread_id} not recorded: {error}");
    }
}

/// `owner/name` of a pull request URL such as
/// `https://github.com/owner/name/pull/12`.
pub fn pull_request_repository(url: &str) -> Option<String> {
    let path = url.split_once("://").map_or(url, |(_, rest)| rest);
    let parts: Vec<&str> = path.split('/').collect();
    let pull = parts.iter().position(|part| *part == "pull")?;
    (pull >= 2 && !parts[pull - 2].is_empty() && !parts[pull - 1].is_empty())
        .then(|| format!("{}/{}", parts[pull - 2], parts[pull - 1]))
}

/// [`record_pull_request`] against one store file, at `now`. A new head after
/// the first one seen is a fix round; a head whose checks failed is one CI
/// failure, however many reads see it.
pub fn record_pull_request_at(
    path: &Path,
    thread_id: &str,
    outcome: &PullRequestOutcome,
    now: &str,
) -> Result<(), String> {
    let connection = open(path)?;
    ensure_thread(&connection, thread_id)?;
    update_thread_pull_request(
        &connection,
        thread_id,
        &outcome.url,
        &outcome.state,
        &outcome.head,
    )?;
    let Some(repo) = pull_request_repository(&outcome.url) else {
        return Ok(());
    };
    if outcome.number == 0 {
        return Ok(());
    }
    let number = outcome.number as i64;
    type Previous = (Option<String>, Option<String>, Option<i64>, Option<i64>);
    let previous: Option<Previous> = connection
        .query_row(
            queries::THREAD_OUTCOME_LOOKUP_SQL,
            params![thread_id, repo, number],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let head = outcome.head.trim();
    let failed_now = outcome.checks_failed && !head.is_empty();
    let (ci_failures, fix_rounds, failed_head) = match previous {
        None => (
            Some(i64::from(failed_now)),
            Some(0),
            failed_now.then(|| head.to_owned()),
        ),
        Some((old_head, old_failed, ci_failures, fix_rounds)) => {
            let pushed = !head.is_empty()
                && old_head
                    .as_deref()
                    .is_some_and(|old| !old.is_empty() && old != head);
            let new_failure = failed_now && old_failed.as_deref() != Some(head);
            (
                ci_failures.map(|count| count + i64::from(new_failure)),
                fix_rounds.map(|count| count + i64::from(pushed)),
                if new_failure {
                    Some(head.to_owned())
                } else {
                    old_failed
                },
            )
        }
    };
    let merged_at = outcome
        .merged_at
        .clone()
        .filter(|at| !at.is_empty())
        .or_else(|| (outcome.state == "merged").then(|| now.to_owned()));
    let closed_at = outcome
        .closed_at
        .clone()
        .filter(|at| !at.is_empty())
        .or_else(|| (outcome.state != "open").then(|| now.to_owned()));
    connection
        .execute(
            "INSERT INTO thread_outcomes (thread_id, repo, pr_number, url, title, state,
                    first_seen_at, updated_at, merged_at, closed_at, closed_unmerged,
                    ci_failures, fix_rounds, head, failed_head)
             VALUES (?1, ?2, ?3, ?4, NULLIF(?5, ''), ?6, ?7, ?7, ?8, ?9, ?10, ?11, ?12,
                     NULLIF(?13, ''), ?14)
             ON CONFLICT(thread_id, repo, pr_number) DO UPDATE SET
                url = excluded.url,
                title = COALESCE(excluded.title, title),
                state = excluded.state,
                updated_at = excluded.updated_at,
                merged_at = COALESCE(merged_at, excluded.merged_at),
                closed_at = COALESCE(closed_at, excluded.closed_at),
                closed_unmerged = excluded.closed_unmerged,
                ci_failures = excluded.ci_failures,
                fix_rounds = excluded.fix_rounds,
                head = COALESCE(excluded.head, head),
                failed_head = excluded.failed_head",
            params![
                thread_id,
                repo,
                number,
                outcome.url,
                outcome.title,
                outcome.state,
                now,
                merged_at,
                closed_at,
                outcome.state == "closed",
                ci_failures,
                fix_rounds,
                head,
                failed_head,
            ],
        )
        .map_err(|error| error.to_string())?;
    // A merged revert marks what it reverted, in the same repository, for
    // every thread that recorded that pull request.
    if outcome.state == "merged" {
        let title = outcome
            .reverts_title
            .as_deref()
            .map(str::trim)
            .filter(|title| !title.is_empty());
        if outcome.reverts_number.is_some() || title.is_some() {
            connection
                .execute(
                    queries::THREAD_OUTCOME_MARK_REVERTED_SQL,
                    params![
                        repo,
                        number,
                        outcome.reverts_number.map(|n| n as i64),
                        title
                    ],
                )
                .map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

/// When a thread was settled, or cleared when it is put back to active.
/// Settling is a status: nothing the thread recorded is removed.
pub fn record_thread_settled(thread_id: &str, settled: bool) {
    if thread_id.trim().is_empty() || rustcode_session::is_scratch_session_id(thread_id) {
        return;
    }
    let Some(path) = data_path() else { return };
    if let Err(error) = record_thread_settled_at(&path, thread_id, settled) {
        crate::dbg_log!("data store: settling {thread_id} not recorded: {error}");
    }
}

pub fn record_thread_settled_at(path: &Path, thread_id: &str, settled: bool) -> Result<(), String> {
    let connection = open(path)?;
    ensure_thread(&connection, thread_id)?;
    let at =
        settled.then(|| chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
    connection
        .execute(
            "UPDATE threads SET settled_at = ?2 WHERE id = ?1",
            params![thread_id, at],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// One approval a user was asked for and what they decided. Names the tool and
/// the decision; never the command, path or arguments it was about.
#[derive(Debug, Clone, Default)]
pub struct ApprovalRow {
    pub thread_id: String,
    /// `builtin`, `subagent` or `harness`.
    pub source: String,
    pub tool_name: Option<String>,
    pub requested_at: String,
    pub decided_at: Option<String>,
    pub wait_ms: Option<i64>,
    /// `allow_once`, `allow_hour`, `allow_always`, `reject` or `cancelled`.
    pub decision: String,
}

pub fn record_approval(row: &ApprovalRow) {
    if row.thread_id.trim().is_empty() || rustcode_session::is_scratch_session_id(&row.thread_id) {
        return;
    }
    let Some(path) = data_path() else { return };
    if let Err(error) = record_approval_at(&path, row) {
        crate::dbg_log!(
            "data store: approval of {} not recorded: {error}",
            row.thread_id
        );
    }
}

pub fn record_approval_at(path: &Path, row: &ApprovalRow) -> Result<(), String> {
    let connection = open(path)?;
    connection
        .execute(
            "INSERT INTO approvals (thread_id, source, tool_name, requested_at, decided_at,
                    wait_ms, decision)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                row.thread_id,
                row.source,
                row.tool_name,
                row.requested_at,
                row.decided_at,
                row.wait_ms,
                row.decision
            ],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
}
