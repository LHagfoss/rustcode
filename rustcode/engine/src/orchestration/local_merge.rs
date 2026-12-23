//! Engine-owned merges for hosted threads. Approval (the card, or the caller's
//! Full access) precedes the background job; the job outlives the tool call and
//! delivers one outcome as a follow-up turn.
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

fn error(code: &str, message: impl Into<String>) -> Value {
    json!({"error": {"code": code, "message": message.into()}})
}

/// The checkout, branch and pull request to merge. The thread's folder comes
/// first; when the caller names a pull request that folder's branch does not
/// have (the checkout stays on `main` while the work happens in a worktree),
/// the worktree of the same repository that has that pull request's branch
/// checked out. With no number and no pull request on the folder's branch,
/// the one pull request the thread links stands in for `number`.
async fn merge_target(
    path: std::path::PathBuf,
    number: Option<u64>,
    linked: Option<u64>,
) -> Result<
    (
        std::path::PathBuf,
        String,
        crate::pull::requests::DelegatePull,
    ),
    Value,
> {
    let probe = path.clone();
    let branch = tokio::task::spawn_blocking(move || crate::pull::requests::current_branch(&probe))
        .await
        .ok()
        .flatten();
    let own = match &branch {
        Some(branch) => crate::pull::requests::for_branch(&path, branch)
            .await
            .map_err(|why| error(why.code, why.message))?,
        None => None,
    };
    if let (Some(branch), Some(pull)) = (&branch, own)
        && number.is_none_or(|number| number == pull.number)
    {
        return Ok((path, branch.clone(), pull));
    }
    let Some(number) = number.or(linked) else {
        return Err(match branch {
            Some(_) => error(
                "not_found",
                "no pull request matches this thread's branch; pass `number`, the pull request to merge",
            ),
            None => error("not_found", "cannot read this thread's current branch"),
        });
    };
    let pull = crate::pull::requests::by_number(&path, number)
        .await
        .map_err(|why| error(why.code, why.message))?
        .ok_or_else(|| {
            error(
                "not_allowed",
                format!("pull request #{number} is not from a branch of this repository"),
            )
        })?;
    let (repo, head) = (path.clone(), pull.branch.clone());
    let checkout = tokio::task::spawn_blocking(move || {
        crate::worktrees::checkout_of_branch(&repo, &head)
    })
    .await
    .ok()
    .flatten()
    .ok_or_else(|| {
        error(
            "not_allowed",
            format!(
                "pull request #{number}'s branch {} is not checked out in this thread's folder or any worktree of its repository",
                pull.branch
            ),
        )
    })?;
    Ok((checkout, pull.branch.clone(), pull))
}

/// The pull request `session_id` links, when it links exactly one that is
/// still watched: a thread that opened its pull request from a worktree while
/// its own folder stays on `main`.
async fn linked_pull(session_id: &str) -> Option<u64> {
    let session_id = session_id.to_owned();
    tokio::task::spawn_blocking(move || {
        let store = crate::pull::watch::WatchStore::default_store()?;
        let watched: Vec<u64> = store
            .links(&session_id)
            .into_iter()
            .filter(crate::pull::watch::Watch::is_watching)
            .map(|watch| watch.number)
            .collect();
        match watched.as_slice() {
            [number] => Some(*number),
            _ => None,
        }
    })
    .await
    .ok()
    .flatten()
}

pub(super) async fn answer(
    caller: &str,
    args: &Value,
    asker: Option<super::ask_user::Asker>,
    cancel: &CancellationToken,
) -> Value {
    if let Err(why) = super::validate(super::MERGE_WHEN_GREEN, args) {
        return error("invalid", why);
    }
    if let Err(refusal) = super::local::local_machine(args) {
        return refusal;
    }
    let target = args
        .get("session_id")
        .and_then(Value::as_str)
        .unwrap_or(caller);
    if crate::worktrees::protected(caller) || crate::worktrees::protected(target) {
        return error("not_allowed", "Full Stop leaves merging to the user");
    }
    let Some(meta) = crate::sessions::session_meta_by_id(target) else {
        return error("not_found", "no thread has that id");
    };
    if !super::local::may_reach(caller, target, &meta) {
        return error("not_allowed", super::local::reach_refused());
    }
    let path = meta
        .workspace_cwd
        .clone()
        .unwrap_or_else(|| super::local::project_of(target, &meta).into());
    let number = args.get("number").and_then(Value::as_u64);
    let linked = match number {
        Some(_) => None,
        None => linked_pull(target).await,
    };
    let (path, branch, pull) = match merge_target(path, number, linked).await {
        Ok(target) => target,
        Err(refusal) => return refusal,
    };
    if !super::local_threads::caller_approves(caller, target) {
        let Some(asker) = asker else {
            return error(
                "unavailable",
                "no permission channel is available to approve this merge; nothing was changed",
            );
        };
        let title = format!(
            "Squash-merge pull request #{} in {}",
            pull.number,
            path.display()
        );
        if !crate::manage::approved(&asker, caller, &title, args, cancel).await {
            return error("not_allowed", "merge was not approved; nothing was changed");
        }
    }
    let number = pull.number;
    let wait = std::time::Duration::from_millis(
        args.get("timeout_ms")
            .and_then(Value::as_u64)
            .unwrap_or(super::DEFAULT_MERGE_WAIT_MS)
            .clamp(1000, super::MAX_MERGE_WAIT_MS),
    );
    // Delegate calls retain their existing synchronous result contract. Only the
    // caller's numbered PR is handed off as a background merge.
    if args.get("number").is_none() {
        return match crate::pull::requests::merge_branch_when_green(
            &path,
            Some(number),
            Some(branch),
            wait,
            cancel,
        )
        .await
        {
            Ok(outcome) => {
                json!({"session_id": target, "number": outcome.number, "state": outcome.state, "merged": outcome.merged, "detail": outcome.message, "failing": outcome.failing, "url": outcome.url})
            }
            Err(why) => error(why.code, why.message),
        };
    }
    let caller = caller.to_owned();
    tokio::spawn(async move {
        let result = crate::pull::requests::merge_branch_when_green(
            &path,
            Some(number),
            Some(branch),
            wait,
            &CancellationToken::new(),
        )
        .await;
        let result = match result {
            Ok(outcome) => {
                json!({"number": outcome.number, "state": outcome.state, "merged": outcome.merged, "detail": outcome.message, "failing": outcome.failing, "url": outcome.url})
            }
            Err(why) => error(why.code, why.message),
        };
        super::local_threads::merge_notice(&caller, number, result).await;
    });
    json!({"number": number, "state": "watching", "detail": "Merge approved and handed to RustCode. End the turn; the result will wake this thread."})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn invalid_merge_is_refused_before_approval_or_git() {
        let result = answer(
            "missing",
            &json!({"number": 0}),
            None,
            &CancellationToken::new(),
        )
        .await;
        assert_eq!(result["error"]["code"], "invalid");
    }

    #[tokio::test]
    async fn missing_thread_does_not_start_a_merge() {
        let result = answer(
            "missing",
            &json!({"number": 3930}),
            None,
            &CancellationToken::new(),
        )
        .await;
        assert_eq!(result["error"]["code"], "not_found");
    }
}
