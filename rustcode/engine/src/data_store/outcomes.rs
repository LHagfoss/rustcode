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

const PULL_REQUEST_OUTCOMES_SINCE_SQL: &str = "
WITH filtered_outcomes AS (
    SELECT * FROM thread_outcomes
    WHERE COALESCE(merged_at, closed_at, updated_at, first_seen_at) >= ?1
), spend AS (
    SELECT thread_id, COALESCE(harness, 'unknown') AS harness,
           COALESCE(model, '') AS model,
           SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
           SUM(cached_tokens) AS cached_tokens,
           SUM(cache_write_tokens) AS cache_write_tokens,
           SUM(cost_usd) AS cost_usd, COUNT(*) AS turns,
           SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) AS turns_without_cost
    FROM turns
    WHERE thread_id IN (SELECT thread_id FROM filtered_outcomes)
    GROUP BY 1, 2, 3
), pulls AS (
    SELECT s.harness, s.model, o.repo, o.pr_number,
           MAX(o.state = 'merged') AS merged, MAX(o.state = 'closed') AS closed,
           MAX(o.state = 'open') AS open, MAX(o.ci_failures) AS ci_failures,
           MAX(o.fix_rounds) AS fix_rounds, MAX(o.reverted) AS reverted
    FROM spend s JOIN filtered_outcomes o ON o.thread_id = s.thread_id
    GROUP BY 1, 2, 3, 4
), outcome AS (
    SELECT harness, model, COUNT(*) AS pull_requests, SUM(merged) AS merged,
           SUM(closed) - SUM(merged AND closed) AS closed_unmerged,
           SUM(open AND NOT merged AND NOT closed) AS still_open,
           SUM(reverted) AS reverted,
           AVG(ci_failures) AS avg_ci_failures, AVG(fix_rounds) AS avg_fix_rounds,
           COUNT(ci_failures) AS counted_pull_requests
    FROM pulls GROUP BY 1, 2
), cost AS (
    SELECT harness, model, COUNT(DISTINCT thread_id) AS threads,
           SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
           SUM(cached_tokens) AS cached_tokens,
           SUM(cache_write_tokens) AS cache_write_tokens,
           SUM(cost_usd) AS cost_usd, SUM(turns) AS turns,
           SUM(turns_without_cost) AS turns_without_cost
    FROM spend GROUP BY 1, 2
)
SELECT c.harness, c.model, c.threads, o.pull_requests, o.merged, o.closed_unmerged,
       o.still_open,
       CASE WHEN o.merged + o.closed_unmerged > 0
            THEN CAST(o.merged AS REAL) / (o.merged + o.closed_unmerged) END
           AS merge_share,
       o.avg_ci_failures, o.avg_fix_rounds, o.counted_pull_requests, o.reverted,
       c.input_tokens, c.output_tokens, c.cached_tokens, c.cache_write_tokens,
       c.cost_usd, c.turns, c.turns_without_cost,
       CASE WHEN o.merged > 0 THEN c.cost_usd / o.merged END AS cost_per_merged_pr,
       CASE WHEN o.merged > 0 THEN c.input_tokens / o.merged END
           AS input_tokens_per_merged_pr,
       CASE WHEN o.merged > 0 THEN c.output_tokens / o.merged END
           AS output_tokens_per_merged_pr,
       CASE WHEN o.merged > 0 AND (c.input_tokens IS NOT NULL OR c.output_tokens IS NOT NULL)
            THEN (COALESCE(c.input_tokens, 0) + COALESCE(c.output_tokens, 0)
                  + CASE WHEN c.harness = 'codex' THEN 0
                         ELSE COALESCE(c.cached_tokens, 0)
                              + COALESCE(c.cache_write_tokens, 0) END)
                 / o.merged END AS tokens_per_merged_pr
FROM cost c JOIN outcome o ON o.harness = c.harness AND o.model = c.model
ORDER BY o.merged DESC, o.pull_requests DESC, c.harness, c.model";

/// Like [`pull_request_outcomes`], optionally restricted to pull requests whose
/// recorded outcome timestamp is on or after `since` (`YYYY-MM-DD`).
pub fn pull_request_outcomes_since(since: Option<&str>) -> Result<QueryResult, String> {
    let Some(since) = since else {
        return pull_request_outcomes();
    };
    let path = data_path().ok_or_else(|| "no config directory".to_owned())?;
    pull_request_outcomes_since_at(&path, Some(since))
}

/// [`pull_request_outcomes_since`] against one store file, for tests.
pub fn pull_request_outcomes_since_at(
    path: &Path,
    since: Option<&str>,
) -> Result<QueryResult, String> {
    let Some(since) = since else {
        return query_path(path, PULL_REQUEST_OUTCOMES_SQL, 1000);
    };
    let day = parse_since(since)?;
    if !path.is_file() {
        return Err(format!(
            "no data store yet at {}; open the app once or run a turn so it is created",
            path.display()
        ));
    }
    let connection = open_readonly(path)?;
    let mut statement = connection
        .prepare(PULL_REQUEST_OUTCOMES_SINCE_SQL)
        .map_err(|error| format!("SQL: {error}"))?;
    let columns: Vec<String> = statement
        .column_names()
        .into_iter()
        .map(str::to_owned)
        .collect();
    let mut result = QueryResult {
        columns: columns.clone(),
        rows: Vec::new(),
        truncated: false,
    };
    let mut rows = statement.query(params![day]).map_err(query_error)?;
    while let Some(row) = rows.next().map_err(query_error)? {
        if result.rows.len() >= MAX_ROWS {
            result.truncated = true;
            break;
        }
        let mut object = serde_json::Map::with_capacity(columns.len());
        for (index, name) in columns.iter().enumerate() {
            let value = row.get_ref(index).map_err(query_error)?;
            object.insert(name.clone(), value_json(value));
        }
        result.rows.push(Value::Object(object));
    }
    Ok(result)
}

#[cfg(test)]
mod outcome_since_tests {
    use super::*;

    #[test]
    fn pull_request_outcomes_since_filters_by_day() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.sqlite");
        let connection = open(&path).unwrap();
        connection
            .execute(
                "INSERT INTO threads (id, harness, project, created_at, updated_at)
                 VALUES ('t-old', 'claude-code', '/p', '2026-11-01T10:00:00Z', '2026-11-01T10:00:00Z'),
                        ('t-new', 'codex', '/p', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z')",
                [],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO turns (thread_id, harness, model, started_at, status, input_tokens, output_tokens, cost_usd)
                 VALUES ('t-old', 'claude-code', 'opus', '2026-11-01T10:00:00Z', 'ok', 1000, 200, 1.5),
                        ('t-new', 'codex', 'gpt-6', '2026-12-01T10:00:00Z', 'ok', 500, 100, 0.5)",
                [],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO thread_outcomes (thread_id, repo, pr_number, state, first_seen_at, updated_at, merged_at)
                 VALUES ('t-old', 'o/r', 1, 'merged', '2026-11-01T10:00:00Z', '2026-11-01T10:10:00Z', '2026-11-01T10:10:00Z'),
                        ('t-new', 'o/r', 2, 'merged', '2026-12-01T10:00:00Z', '2026-12-01T10:10:00Z', '2026-12-01T10:10:00Z')",
                [],
            )
            .unwrap();
        drop(connection);

        let all = pull_request_outcomes_since_at(&path, None).unwrap();
        assert_eq!(all.rows.len(), 2);

        let recent = pull_request_outcomes_since_at(&path, Some("2026-11-15")).unwrap();
        assert_eq!(recent.rows.len(), 1);
        assert_eq!(recent.rows[0]["harness"], "codex");
        assert_eq!(recent.rows[0]["merged"], 1);
        assert!(pull_request_outcomes_since_at(&path, Some("not-a-day")).is_err());
    }

    #[test]
    fn thread_delivery_keeps_ambiguous_work_out_of_model_comparisons() {
        let dir = tempfile::tempdir().unwrap();
        let db = open(&dir.path().join(DATA_FILE)).unwrap();
        db.execute_batch(
        "INSERT INTO turns (thread_id, started_at, harness, model, effort, status, cost_usd, error_kind)
         VALUES ('solo','1','codex','m','high','completed',0,NULL),
                ('mixed','1','codex','m','low','failed',2,'rate_limited'),
                ('mixed','2','codex','m','high','completed',NULL,NULL),
                ('many','1','codex','m','low','completed',1,NULL),
                ('shared','1','codex','m','low','completed',1,NULL);
         INSERT INTO thread_outcomes (thread_id,repo,pr_number,state,first_seen_at,updated_at)
         VALUES ('solo','a/b',1,'merged','1','2'), ('mixed','a/b',2,'merged','1','2'),
                ('many','a/b',3,'merged','1','2'), ('many','a/b',4,'merged','1','2'),
                ('shared','A/B',4,'merged','1','2');",
    ).unwrap();
        let counts: (i64, i64, i64, i64, i64) = db
            .query_row(
                "SELECT COUNT(*), COUNT(pr_number), SUM(turns), SUM(recorded_rate_limits),
                COUNT(reported_cost_usd) FROM thread_delivery",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(counts, (4, 2, 5, 1, 3));
        let only: String = db
            .query_row(
                "SELECT group_concat(thread_id) FROM thread_delivery
         WHERE state = 'merged' AND effort IS NOT NULL AND reported_cost_usd = 0",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(only, "solo");
        let mixed: bool = db
            .query_row(
                "SELECT effort IS NULL AND reported_cost_usd IS NULL AND turns_without_cost = 1
         FROM thread_delivery WHERE thread_id = 'mixed'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(mixed);
    }
}
