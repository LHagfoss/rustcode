use super::cleanup::{
    CherryCommit, RenamedPull, cherry_commits, cleanup, cleanup_decision, merged_cleanup_due,
    protected_branch, same_tree, worktree_branch,
};
use super::git::{branch_exists, git_line};
use super::lifecycle::{
    branch_from_title, checkout_in_porcelain, delete_created_branch, remove_leftover_worktree,
};
use super::threads::{attach, requested};
use super::*;
use serde_json::Value;

#[test]
fn finds_the_worktree_on_a_branch() {
    let porcelain = "worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /wt/fix\nHEAD def\nbranch refs/heads/fix/engine-x\n\nworktree /wt/detached\nHEAD 123\ndetached\n";
    assert_eq!(
        checkout_in_porcelain(porcelain, "fix/engine-x"),
        Some(PathBuf::from("/wt/fix"))
    );
    assert_eq!(
        checkout_in_porcelain(porcelain, "main"),
        Some(PathBuf::from("/repo"))
    );
    assert_eq!(checkout_in_porcelain(porcelain, "fix/engine"), None);
}

/// A repository with one commit, in a fresh temporary directory.
pub(crate) fn repo() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join(format!(
        "repo-{}",
        std::process::id() as u64 * 1000 + rand_suffix()
    ));
    std::fs::create_dir_all(&repo).unwrap();
    let repo = std::fs::canonicalize(&repo).unwrap();
    for args in [
        vec!["init", "-q", "-b", "main"],
        vec!["config", "user.email", "test@example.com"],
        vec!["config", "user.name", "Test"],
        vec!["config", "commit.gpgsign", "false"],
    ] {
        git(&repo, &args).unwrap();
    }
    std::fs::write(repo.join("README.md"), "hello\n").unwrap();
    std::fs::write(repo.join(".gitignore"), "ignored.txt\n").unwrap();
    git(&repo, &["add", "-A"]).unwrap();
    git(&repo, &["commit", "-q", "-m", "init"]).unwrap();
    (dir, repo)
}

#[test]
fn only_a_worktree_at_its_merged_head_is_cleaned_up() {
    let snapshot = |state: &str, head: &str| crate::pull::watch::Snapshot {
        state: state.to_owned(),
        head: head.to_owned(),
        ..Default::default()
    };
    assert!(merged_cleanup_due(
        &snapshot("merged", "abc123"),
        "abc123\n"
    ));
    // Still open or closed unmerged: the work is not on the base.
    assert!(!merged_cleanup_due(&snapshot("open", "abc123"), "abc123"));
    assert!(!merged_cleanup_due(&snapshot("closed", "abc123"), "abc123"));
    // Another thread's pull request, or a commit made after the merge.
    assert!(!merged_cleanup_due(&snapshot("merged", "abc123"), "def456"));
    // A head that could not be read never matches.
    assert!(!merged_cleanup_due(&snapshot("merged", ""), ""));
}

#[test]
fn merged_cleanup_waits_for_settled_turns_and_checks_each_linked_head() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .thread_name(std::thread::current().name().unwrap())
        .enable_all()
        .build()
        .unwrap();
    let (dir, repo) = repo();
    let mut tree = create(&CreateRequest {
        repo,
        branch: Some("feat/final-turn".into()),
        ..Default::default()
    })
    .unwrap();
    tree.workflow = Some(Workflow::FullSend);
    let id = thread_in(&tree.path);
    attach(&id, &tree);
    let store = crate::pull::watch::WatchStore::new(dir.path());
    let merged = |number, head: &str| {
        let mut watch = store
            .start(&id, &tree.path, number, Default::default(), 100)
            .unwrap();
        watch.snapshot = Some(crate::pull::watch::Snapshot {
            state: "merged".into(),
            head: head.into(),
            ..Default::default()
        });
        watch
    };
    let own = merged(2, &git_line(&tree.path, &["rev-parse", "HEAD"]).unwrap());
    let mut tried = std::collections::HashSet::new();
    let turn = crate::threads::status::turn(&id);
    crate::threads::status::set(&id, "done").unwrap();
    runtime.block_on(clean_merged(std::slice::from_ref(&own), &mut tried));
    assert!(tree.path.exists());
    assert!(tried.is_empty());
    drop(turn);
    crate::threads::status::set(&id, "idle").unwrap();
    let other = thread_in(&tree.path);
    attach(&other, &tree);
    let waiting = crate::threads::status::waiting(&other);
    let watches = [merged(1, "other"), own];
    runtime.block_on(clean_merged(&watches, &mut tried));
    assert!(tree.path.exists());
    drop(waiting);
    runtime.block_on(clean_merged(&watches, &mut tried));
    assert!(tree.path.exists());
    crate::threads::status::set(&other, "done").unwrap();
    runtime.block_on(clean_merged(&watches, &mut tried));
    assert!(!tree.path.exists());
    assert!(crate::threads::status::is_settled(&id));
}

fn rand_suffix() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    NEXT.fetch_add(1, Ordering::Relaxed)
        + std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .subsec_nanos() as u64
}

fn cherry(subject: &str) -> CherryCommit {
    CherryCommit {
        sha: format!("{:040x}", subject.len()),
        subject: subject.to_owned(),
    }
}

fn tip_of(repo: &Path, branch: &str) -> String {
    git_line(repo, &["rev-parse", &format!("refs/heads/{branch}")]).unwrap()
}

#[test]
fn a_cleanup_refuses_dirty_or_unmerged_work_and_allows_a_squash_merge() {
    let unique = || vec![cherry("feat(mcp): add the tool")];
    // Nothing to lose: nothing unique, an identical tree, or a merged PR.
    assert!(cleanup_decision(false, Vec::new(), false, false).safe);
    assert!(cleanup_decision(false, unique(), true, false).safe);
    let squash = cleanup_decision(false, unique(), false, true);
    assert!(squash.safe, "{squash:?}");
    assert_eq!(squash.unique, unique());
    // Uncommitted work never goes, whatever the PR says.
    let dirty = cleanup_decision(true, unique(), true, true);
    assert!(!dirty.safe);
    assert_eq!(dirty.reason, "dirty");
    // Unique commits, no matching content and no merged PR: refused, and it says which.
    let unmerged = cleanup_decision(false, unique(), false, false);
    assert!(!unmerged.safe);
    assert_eq!(unmerged.reason, "unmerged");
    assert_eq!(unmerged.unique.len(), 1);
}

#[test]
fn a_cleanup_refuses_the_base_and_default_branches() {
    assert!(protected_branch("main", "main", None));
    assert!(protected_branch("main", "origin/main", Some("main")));
    assert!(protected_branch("trunk", "origin/main", Some("trunk")));
    assert!(!protected_branch("feat/login", "origin/main", Some("main")));
    assert!(!protected_branch("feat/main", "main", Some("main")));
}

#[test]
fn a_cleanup_refuses_what_it_cannot_read_and_says_unknown() {
    let (_dir, repo) = repo();
    // A git that cannot answer is an error, never "no unique work".
    let error = cherry_commits(&repo, "no-such-base", "main").unwrap_err();
    assert!(error.contains("git cherry failed"), "{error}");
    assert!(same_tree(&repo, "no-such-base", "main").is_err());
}

#[test]
fn a_cleanup_takes_the_worktree_it_was_asked_for_or_none() {
    let (_dir, repo) = repo();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the login form".into()),
        ..Default::default()
    })
    .unwrap();
    let refused = cleanup(
        &worktree.path,
        Some("feat/somewhere-else"),
        None,
        false,
        None,
    )
    .unwrap_err();
    assert_eq!(refused.reason, "branch_changed");
    assert!(worktree.path.exists());
    // The branch it is on is fine.
    cleanup(
        &worktree.path,
        Some(&worktree.branch),
        Some(&tip_of(&repo, &worktree.branch)),
        false,
        None,
    )
    .unwrap();
}

/// A pull request for the branch a worktree is on now, as the app reads it
/// with `gh` before cleanup.
fn renamed(branch: &str, head: &str, merged: bool) -> RenamedPull {
    RenamedPull {
        branch: branch.to_owned(),
        number: Some(42),
        head_sha: head.to_owned(),
        merged,
    }
}

#[test]
fn a_cleanup_accepts_a_renamed_branch_whose_pull_request_merged() {
    let (_dir, repo) = repo();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the login form".into()),
        ..Default::default()
    })
    .unwrap();
    // A delegate asked for a branch name renames the worktree's branch
    // (`git branch -m` or `checkout -b`), so the recorded one is stale. It
    // still exists here, at the commit the new branch started from.
    git(
        &worktree.path,
        &["checkout", "-q", "-b", "feat/asked-for-name"],
    )
    .unwrap();
    std::fs::write(worktree.path.join("login.txt"), "login\n").unwrap();
    git(&worktree.path, &["add", "-A"]).unwrap();
    git(&worktree.path, &["commit", "-q", "-m", "add login"]).unwrap();
    let head = tip_of(&repo, "feat/asked-for-name");
    let answer = cleanup(
        &worktree.path,
        Some(&worktree.branch),
        None,
        false,
        Some(&renamed("feat/asked-for-name", &head, true)),
    )
    .unwrap();
    assert_eq!(answer["removed"], true);
    assert_eq!(answer["branch"], json!("feat/asked-for-name"));
    assert_eq!(answer["branch_removed"], true);
    assert_eq!(answer["recorded_branch"], json!(worktree.branch));
    assert_eq!(answer["recorded_branch_removed"], true);
    assert!(!worktree.path.exists());
    // Neither branch is left behind.
    for branch in [worktree.branch.as_str(), "feat/asked-for-name"] {
        assert!(
            git(
                &repo,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    &format!("refs/heads/{branch}")
                ]
            )
            .is_err(),
            "{branch} is still there"
        );
    }
}

#[test]
fn a_cleanup_refuses_a_renamed_branch_that_is_not_provably_merged() {
    let (_dir, repo) = repo();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the login form".into()),
        ..Default::default()
    })
    .unwrap();
    git(
        &worktree.path,
        &["checkout", "-q", "-b", "feat/asked-for-name"],
    )
    .unwrap();
    std::fs::write(worktree.path.join("login.txt"), "login\n").unwrap();
    git(&worktree.path, &["add", "-A"]).unwrap();
    git(&worktree.path, &["commit", "-q", "-m", "add login"]).unwrap();
    let head = tip_of(&repo, "feat/asked-for-name");
    // Its pull request is still open.
    let refused = cleanup(
        &worktree.path,
        Some(&worktree.branch),
        None,
        false,
        Some(&renamed("feat/asked-for-name", &head, false)),
    )
    .unwrap_err();
    assert_eq!(refused.reason, "branch_changed");
    assert!(
        refused.message.contains("not merged"),
        "{}",
        refused.message
    );
    // No pull request was found for the branch it is on now.
    let refused = cleanup(&worktree.path, Some(&worktree.branch), None, false, None).unwrap_err();
    assert_eq!(refused.reason, "branch_changed");
    assert!(
        refused.message.contains("no pull request"),
        "{}",
        refused.message
    );
    // It merged, but a commit was made after its head.
    std::fs::write(worktree.path.join("after.txt"), "after\n").unwrap();
    git(&worktree.path, &["add", "-A"]).unwrap();
    git(&worktree.path, &["commit", "-q", "-m", "after the merge"]).unwrap();
    let refused = cleanup(
        &worktree.path,
        Some(&worktree.branch),
        None,
        false,
        Some(&renamed("feat/asked-for-name", &head, true)),
    )
    .unwrap_err();
    assert_eq!(refused.reason, "branch_changed");
    assert!(
        refused.message.contains("after the merge"),
        "{}",
        refused.message
    );
    // A dirty worktree never goes, even when its merged head is HEAD.
    std::fs::write(worktree.path.join("notes.txt"), "wip\n").unwrap();
    let tip = tip_of(&repo, "feat/asked-for-name");
    let refused = cleanup(
        &worktree.path,
        Some(&worktree.branch),
        None,
        false,
        Some(&renamed("feat/asked-for-name", &tip, true)),
    )
    .unwrap_err();
    assert_eq!(refused.reason, "branch_changed");
    assert!(
        refused.message.contains("uncommitted"),
        "{}",
        refused.message
    );
    // Nothing was removed: the worktree and both branches are still there.
    assert!(worktree.path.exists());
    for branch in [worktree.branch.as_str(), "feat/asked-for-name"] {
        assert!(
            git(
                &repo,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    &format!("refs/heads/{branch}")
                ]
            )
            .is_ok(),
            "{branch} was deleted"
        );
    }
}

#[test]
fn a_cleanup_needs_the_pull_request_head_not_an_empty_cherry_against_the_base() {
    let (_dir, repo) = repo();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the login form".into()),
        ..Default::default()
    })
    .unwrap();
    git(
        &worktree.path,
        &["checkout", "-q", "-b", "feat/asked-for-name"],
    )
    .unwrap();
    // The branch has nothing of its own against main, but the merged pull
    // request is another history entirely: an empty `git cherry main
    // <branch>` says nothing about it, so it is not proof.
    git(&repo, &["checkout", "-q", "--orphan", "elsewhere"]).unwrap();
    std::fs::write(repo.join("other.txt"), "other\n").unwrap();
    git(&repo, &["add", "-A"]).unwrap();
    git(&repo, &["commit", "-q", "-m", "an unrelated pull request"]).unwrap();
    let pr_head = tip_of(&repo, "elsewhere");
    git(&repo, &["checkout", "-q", "main"]).unwrap();
    let refused = cleanup(
        &worktree.path,
        Some(&worktree.branch),
        None,
        false,
        Some(&renamed("feat/asked-for-name", &pr_head, true)),
    )
    .unwrap_err();
    assert_eq!(refused.reason, "branch_changed");
    assert!(
        refused.message.contains("not provably"),
        "{}",
        refused.message
    );
    assert!(worktree.path.exists());
}

#[test]
fn a_cleanup_refuses_a_pull_request_head_it_cannot_read() {
    let (_dir, repo) = repo();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the login form".into()),
        ..Default::default()
    })
    .unwrap();
    git(
        &worktree.path,
        &["checkout", "-q", "-b", "feat/asked-for-name"],
    )
    .unwrap();
    // gh reported a head this repository does not have: no proof, and a git
    // that cannot read it is `unknown` rather than "nothing unique".
    let refused = cleanup(
        &worktree.path,
        Some(&worktree.branch),
        None,
        false,
        Some(&renamed(
            "feat/asked-for-name",
            "0123456789abcdef0123456789abcdef01234567",
            true,
        )),
    )
    .unwrap_err();
    assert_eq!(refused.reason, "unknown");
    assert!(worktree.path.exists());
}

#[test]
fn a_cleanup_allows_a_squash_merge_only_for_commits_in_the_pr_head() {
    let (_dir, repo) = repo();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the login form".into()),
        ..Default::default()
    })
    .unwrap();
    std::fs::write(worktree.path.join("login.txt"), "login\n").unwrap();
    git(&worktree.path, &["add", "-A"]).unwrap();
    git(&worktree.path, &["commit", "-q", "-m", "add login"]).unwrap();
    let head = tip_of(&repo, &worktree.branch);
    // The PR merged at this head, and its commit is part of it: the squash
    // merge GitHub did is enough, even with a stale local main.
    let answer = cleanup(
        &worktree.path,
        Some(&worktree.branch),
        Some(&head),
        true,
        None,
    )
    .unwrap();
    assert_eq!(answer["removed"], true);
    assert_eq!(answer["branch_removed"], true);
    assert_eq!(answer["commit_count"], 1);
    assert!(!worktree.path.exists());
    assert!(
        git(
            &repo,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("refs/heads/{}", worktree.branch)
            ]
        )
        .is_err()
    );
}

#[test]
fn a_cleanup_refuses_a_commit_made_after_the_pull_request_merged() {
    let (_dir, repo) = repo();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the login form".into()),
        ..Default::default()
    })
    .unwrap();
    std::fs::write(worktree.path.join("login.txt"), "login\n").unwrap();
    git(&worktree.path, &["add", "-A"]).unwrap();
    git(&worktree.path, &["commit", "-q", "-m", "add login"]).unwrap();
    let head = tip_of(&repo, &worktree.branch);
    std::fs::write(worktree.path.join("after.txt"), "after\n").unwrap();
    git(&worktree.path, &["add", "-A"]).unwrap();
    git(&worktree.path, &["commit", "-q", "-m", "after the merge"]).unwrap();
    // The PR merged at `head`; the newer commit is not part of it.
    let refused = cleanup(
        &worktree.path,
        Some(&worktree.branch),
        Some(&head),
        true,
        None,
    )
    .unwrap_err();
    assert_eq!(refused.reason, "unmerged");
    assert!(
        refused.message.contains("after the merge"),
        "{}",
        refused.message
    );
    assert!(worktree.path.exists());
}

#[test]
fn a_cleanup_refuses_ignored_files_that_are_not_build_output() {
    let (_dir, repo) = repo();
    // Build output is ignored too, but cleanup may delete it.
    let gitignore = std::fs::read_to_string(repo.join(".gitignore")).unwrap();
    std::fs::write(
        repo.join(".gitignore"),
        format!("{gitignore}target/\nnode_modules/\ndist/\napps/desktop/src-tauri/gen/\n.expo/\n.claude/\n"),
    )
    .unwrap();
    git(&repo, &["add", "-A"]).unwrap();
    git(&repo, &["commit", "-q", "-m", "ignore target"]).unwrap();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the login form".into()),
        ..Default::default()
    })
    .unwrap();
    // A local secret is not build output and would be deleted silently.
    std::fs::write(worktree.path.join("ignored.txt"), "secret\n").unwrap();
    let refused = cleanup(&worktree.path, Some(&worktree.branch), None, false, None).unwrap_err();
    assert_eq!(refused.reason, "ignored_files");
    assert!(
        refused.message.contains("ignored.txt"),
        "{}",
        refused.message
    );
    assert!(worktree.path.exists());
    // Remove it and leave only build output: that may go.
    std::fs::remove_file(worktree.path.join("ignored.txt")).unwrap();
    for (dir, file) in [
        ("target/debug", "app"),
        ("apps/desktop/node_modules/left-pad", "index.js"),
        ("apps/desktop/dist/assets", "app.js"),
        ("apps/desktop/src-tauri/target/debug", "build"),
        ("apps/desktop/src-tauri/gen/schemas", "desktop-schema.json"),
        ("apps/mobile/.expo/web", "cache.json"),
        (".claude", "settings.local.json"),
    ] {
        std::fs::create_dir_all(worktree.path.join(dir)).unwrap();
        std::fs::write(worktree.path.join(dir).join(file), "built\n").unwrap();
    }
    let answer = cleanup(
        &worktree.path,
        Some(&worktree.branch),
        Some(&tip_of(&repo, &worktree.branch)),
        false,
        None,
    )
    .unwrap();
    assert_eq!(answer["removed"], true);
}

#[test]
fn a_cleanup_keeps_a_claude_folder_that_holds_more_than_its_settings() {
    let (_dir, repo) = repo();
    let gitignore = std::fs::read_to_string(repo.join(".gitignore")).unwrap();
    std::fs::write(repo.join(".gitignore"), format!("{gitignore}.claude/\n")).unwrap();
    git(&repo, &["add", "-A"]).unwrap();
    git(&repo, &["commit", "-q", "-m", "ignore claude"]).unwrap();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the login form".into()),
        ..Default::default()
    })
    .unwrap();
    std::fs::create_dir_all(worktree.path.join(".claude/skills")).unwrap();
    std::fs::write(worktree.path.join(".claude/settings.local.json"), "{}\n").unwrap();
    std::fs::write(worktree.path.join(".claude/skills/mine.md"), "mine\n").unwrap();
    let refused = cleanup(&worktree.path, Some(&worktree.branch), None, false, None).unwrap_err();
    assert_eq!(refused.reason, "ignored_files");
    assert!(worktree.path.exists());
}

#[test]
fn a_cleanup_of_a_gone_worktree_prunes_it_and_deletes_a_merged_branch() {
    let (_dir, repo) = repo();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the login form".into()),
        ..Default::default()
    })
    .unwrap();
    std::fs::remove_dir_all(&worktree.path).unwrap();
    let answer = cleanup(&worktree.path, Some(&worktree.branch), None, false, None).unwrap();
    assert_eq!(answer["removed"], true);
    assert_eq!(answer["already_gone"], true);
    assert_eq!(answer["branch_removed"], true);
    assert!(!branch_exists(&repo, &worktree.branch));
    assert_eq!(worktree_count(&repo), 1);
}

#[test]
fn a_cleanup_of_a_gone_worktree_keeps_a_branch_with_unmerged_work() {
    let (_dir, repo) = repo();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the login form".into()),
        ..Default::default()
    })
    .unwrap();
    std::fs::write(worktree.path.join("login.txt"), "login\n").unwrap();
    git(&worktree.path, &["add", "-A"]).unwrap();
    git(&worktree.path, &["commit", "-q", "-m", "add login"]).unwrap();
    std::fs::remove_dir_all(&worktree.path).unwrap();
    let refused = cleanup(&worktree.path, Some(&worktree.branch), None, false, None).unwrap_err();
    assert_eq!(refused.reason, "unmerged");
    assert!(refused.message.contains("add login"), "{}", refused.message);
    assert!(branch_exists(&repo, &worktree.branch));
    assert_eq!(worktree_count(&repo), 1);
}

#[test]
fn a_list_keeps_a_worktree_whose_state_cannot_be_read() {
    let (_dir, repo) = repo();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the login form".into()),
        ..Default::default()
    })
    .unwrap();
    // A prunable checkout: git still knows the worktree, but its state
    // cannot be read. It is listed with null state rather than failing
    // the whole list; removal is where it refuses.
    std::fs::remove_dir_all(&worktree.path).unwrap();
    let rows = list(&repo).unwrap();
    let row = rows
        .iter()
        .find(|row| row["branch"] == worktree.branch.as_str())
        .unwrap_or_else(|| panic!("{} is still listed: {rows:?}", worktree.branch));
    assert_eq!(row["dirty"], Value::Null);
    assert_eq!(row["ahead"], Value::Null);
    assert_eq!(row["behind"], Value::Null);
}

#[test]
fn a_cleanup_tells_a_detached_head_from_a_git_error() {
    let (_dir, repo) = repo();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the login form".into()),
        ..Default::default()
    })
    .unwrap();
    git(&worktree.path, &["checkout", "--detach", "-q"]).unwrap();
    let refused = cleanup(&worktree.path, Some(&worktree.branch), None, false, None).unwrap_err();
    assert_eq!(refused.reason, "detached");
    // A folder git cannot read is an unknown state, not a detached HEAD.
    let other = tempfile::tempdir().unwrap();
    assert_eq!(worktree_branch(other.path()).unwrap_err().reason, "unknown");
}

#[test]
fn a_cleanup_refuses_unmerged_commits_and_a_dirty_worktree() {
    let (_dir, repo) = repo();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the logout form".into()),
        ..Default::default()
    })
    .unwrap();
    std::fs::write(worktree.path.join("logout.txt"), "logout\n").unwrap();
    git(&worktree.path, &["add", "-A"]).unwrap();
    git(&worktree.path, &["commit", "-q", "-m", "add logout"]).unwrap();
    let refused = cleanup(&worktree.path, Some(&worktree.branch), None, false, None).unwrap_err();
    assert_eq!(refused.reason, "unmerged");
    assert!(
        refused.message.contains("add logout"),
        "{}",
        refused.message
    );
    // A dirty worktree is refused even when the PR merged.
    std::fs::write(worktree.path.join("notes.txt"), "wip\n").unwrap();
    let refused = cleanup(
        &worktree.path,
        Some(&worktree.branch),
        Some(&tip_of(&repo, &worktree.branch)),
        true,
        None,
    )
    .unwrap_err();
    assert_eq!(refused.reason, "dirty");
    // Nothing was removed: the worktree and its branch are still there.
    assert!(worktree.path.exists());
    assert!(
        git(
            &repo,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("refs/heads/{}", worktree.branch)
            ]
        )
        .is_ok()
    );
}

#[test]
fn branch_names_come_from_the_title() {
    assert_eq!(branch_from_title("Add the login form"), "feat/login-form");
    assert_eq!(branch_from_title("Fix crash on save!"), "fix/crash-save");
    assert_eq!(branch_from_title("Docs for the API"), "docs/api");
    assert_eq!(branch_from_title("login form"), "feat/login-form");
    assert_eq!(branch_from_title(""), "feat/thread");
    assert_eq!(branch_from_title("Ärger über 💥"), "feat/rger-ber");
    assert!(branch_from_title(&"word ".repeat(40)).len() <= 45);
}

/// A repository's main checkout and every worktree of it are one project: a
/// thread in a worktree has to reach the repository's other threads (#3150).
#[test]
fn a_worktree_and_its_main_checkout_are_one_repository() {
    let (_dir, repo) = repo();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the login form".into()),
        ..Default::default()
    })
    .unwrap();
    assert_eq!(repo_of(&repo), Some(repo.clone()));
    assert_eq!(repo_of(&worktree.path), Some(repo.clone()));
    // A folder inside either is the same repository, and git resolves it again
    // for a nested directory.
    std::fs::create_dir_all(worktree.path.join("src")).unwrap();
    assert_eq!(repo_of(&worktree.path.join("src")), Some(repo.clone()));
    // Two worktrees of one repository meet here too.
    let sibling = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Fix the logout form".into()),
        ..Default::default()
    })
    .unwrap();
    assert_eq!(repo_of(&sibling.path), Some(repo.clone()));
    // A folder that is not a repository, or is gone, has none: the caller
    // falls back to comparing the paths.
    assert_eq!(repo_of(_dir.path()), None);
    assert_eq!(repo_of(&_dir.path().join("absent")), None);
}

#[test]
fn a_folder_that_becomes_a_repository_is_asked_again() {
    // A miss is not cached for good: the folder may become a repository.
    let dir = tempfile::tempdir().unwrap();
    let path = std::fs::canonicalize(dir.path()).unwrap();
    assert_eq!(repo_of(&path), None);
    git(&path, &["init", "-q", "-b", "main"]).unwrap();
    assert_eq!(repo_of(&path), Some(path.clone()));
}

#[test]
fn a_new_thread_records_its_repository_so_listing_needs_no_git() {
    let (_dir, repo) = repo();
    let id = crate::sessions::create_detached_session();
    assert!(!id.is_empty(), "a test config dir holds sessions");
    crate::sessions::save_session_workspace(
        &id,
        &rustcode_session::SessionWorkspace {
            cwd: repo.clone(),
            ..Default::default()
        },
    )
    .unwrap();
    let answer = finish_new(
        agent_client_protocol::schema::v1::NewSessionResponse::new(id.clone()),
        None,
    );
    assert_eq!(crate::sessions::load_session_repo(&id), Some(repo.clone()));
    let meta = answer.meta.expect("thread meta");
    assert_eq!(meta["rustcode"]["repo"], json!(repo));
    // The record answers on its own, when the repository is gone and git
    // has nothing left to ask.
    std::fs::remove_dir_all(&repo).unwrap();
    assert_eq!(
        recorded_repo(&id, crate::sessions::load_session_metadata(&id).as_ref()),
        Some(repo)
    );
}

#[test]
fn attaching_a_worktree_records_its_repository_on_the_thread() {
    let (_dir, repo) = repo();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the login form".into()),
        ..Default::default()
    })
    .unwrap();
    let id = crate::sessions::create_detached_session();
    assert!(!id.is_empty(), "a test config dir holds sessions");
    attach(&id, &worktree);
    assert_eq!(crate::sessions::load_session_repo(&id), Some(repo));
}

#[test]
fn create_list_and_deduplicate() {
    let (_dir, repo) = repo();
    let first = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the login form".into()),
        ..Default::default()
    })
    .unwrap();
    assert_eq!(first.branch, "feat/login-form");
    assert!(first.path.join("README.md").is_file());
    assert!(
        first
            .path
            .starts_with(std::fs::canonicalize(root().unwrap()).unwrap())
    );
    assert_eq!(first.base_ref.as_deref(), Some("main"));
    let second = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the login form".into()),
        ..Default::default()
    })
    .unwrap();
    assert_eq!(second.branch, "feat/login-form-2");
    assert_ne!(first.path, second.path);

    attach("worktree-test-session", &first);
    assert_eq!(of_session("worktree-test-session"), Some(first.clone()));
    std::fs::write(first.path.join("new.txt"), "x").unwrap();
    let rows = list(&repo).unwrap();
    assert_eq!(rows.len(), 2);
    let row = rows
        .iter()
        .find(|row| row["branch"] == "feat/login-form")
        .unwrap();
    assert_eq!(row["dirty"], true);
    assert_eq!(row["session_ids"], json!(["worktree-test-session"]));
    // Listing from inside a worktree finds the same repository.
    assert_eq!(list(&first.path).unwrap().len(), 2);
}

/// How many worktrees git has registered for `repo`: the main checkout
/// counts as one.
fn worktree_count(repo: &Path) -> usize {
    git(repo, &["worktree", "list", "--porcelain"])
        .unwrap()
        .split("\n\n")
        .filter(|block| !block.trim().is_empty())
        .count()
}

/// Make the checkout step of `git worktree add` fail in `repo`: git
/// registers the worktree and checks it out, then the hook exits 1. A real
/// setup failure (a hook, a checkout that cannot finish) leaves the same
/// pieces behind: the new branch, the registration and the directory.
#[cfg(unix)]
fn fail_checkout(repo: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let hook = repo.join(".git/hooks/post-checkout");
    std::fs::write(&hook, "#!/bin/sh\nexit 1\n").unwrap();
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
}

#[cfg(unix)]
#[test]
fn a_failed_add_removes_the_branch_and_worktree_it_made() {
    let (_dir, repo) = repo();
    fail_checkout(&repo);
    let error = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the login form".into()),
        ..Default::default()
    })
    .unwrap_err();
    // git's own failure text, not the cleanup's.
    assert!(
        error.message.starts_with("git worktree add failed: "),
        "{}",
        error.message
    );
    assert!(
        error.message.contains("Preparing worktree"),
        "{}",
        error.message
    );
    // Both the branch and the worktree its failed checkout held are gone.
    assert!(!branch_exists(&repo, "feat/login-form"));
    assert_eq!(worktree_count(&repo), 1);
    let parent = root().unwrap().join(repo_name(&repo));
    let leftovers: Vec<String> = std::fs::read_dir(&parent)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert!(leftovers.is_empty(), "{leftovers:?}");

    // The failed attempt freed the name, so the retry is not `-2`.
    std::fs::remove_file(repo.join(".git/hooks/post-checkout")).unwrap();
    let retried = create(&CreateRequest {
        repo: repo.clone(),
        title: Some("Add the login form".into()),
        ..Default::default()
    })
    .unwrap();
    assert_eq!(retried.branch, "feat/login-form");
    assert!(retried.path.join("README.md").is_file());
}

#[cfg(unix)]
#[test]
fn a_branch_that_existed_before_survives_a_failed_add() {
    let (_dir, repo) = repo();
    git(&repo, &["branch", "feat/taken"]).unwrap();
    let tip = git_line(&repo, &["rev-parse", "feat/taken"]).unwrap();
    fail_checkout(&repo);
    let error = create(&CreateRequest {
        repo: repo.clone(),
        branch: Some("feat/taken".into()),
        ..Default::default()
    })
    .unwrap_err();
    assert!(error.message.starts_with("git worktree add failed: "));
    assert!(branch_exists(&repo, "feat/taken"));
    assert_eq!(git_line(&repo, &["rev-parse", "feat/taken"]).unwrap(), tip);
    assert_eq!(worktree_count(&repo), 1);
}

#[cfg(unix)]
#[test]
fn a_branch_with_a_commit_survives_a_failed_add() {
    let (_dir, repo) = repo();
    git(&repo, &["switch", "-q", "-c", "feat/keep"]).unwrap();
    std::fs::write(repo.join("keep.txt"), "keep\n").unwrap();
    git(&repo, &["add", "-A"]).unwrap();
    git(&repo, &["commit", "-q", "-m", "keep"]).unwrap();
    git(&repo, &["switch", "-q", "main"]).unwrap();
    let tip = git_line(&repo, &["rev-parse", "feat/keep"]).unwrap();
    assert_ne!(tip, git_line(&repo, &["rev-parse", "main"]).unwrap());
    fail_checkout(&repo);
    create(&CreateRequest {
        repo: repo.clone(),
        branch: Some("feat/keep".into()),
        ..Default::default()
    })
    .unwrap_err();
    assert!(branch_exists(&repo, "feat/keep"));
    assert_eq!(git_line(&repo, &["rev-parse", "feat/keep"]).unwrap(), tip);
    assert_eq!(worktree_count(&repo), 1);
}

#[test]
fn cleanup_leaves_another_branch_worktree_at_the_path() {
    let (dir, repo) = repo();
    let path = dir.path().join("shared-path");
    git(&repo, &["branch", "feat/other"]).unwrap();
    git(
        &repo,
        &["worktree", "add", path.to_str().unwrap(), "feat/other"],
    )
    .unwrap();
    // A colliding slug is not enough: the worktree has to be on our
    // branch to be ours.
    remove_leftover_worktree(&repo, &path, "feat/mine").unwrap();
    assert!(path.exists());
    assert_eq!(worktree_count(&repo), 2);
    remove_leftover_worktree(&repo, &path, "feat/other").unwrap();
    assert!(!path.exists());
    assert_eq!(worktree_count(&repo), 1);
    assert!(branch_exists(&repo, "feat/other"));
}

#[test]
fn cleanup_never_deletes_a_branch_that_moved() {
    let (_dir, repo) = repo();
    let base = git_line(&repo, &["rev-parse", "HEAD"]).unwrap();
    git(&repo, &["switch", "-q", "-c", "feat/moved"]).unwrap();
    std::fs::write(repo.join("moved.txt"), "m\n").unwrap();
    git(&repo, &["add", "-A"]).unwrap();
    git(&repo, &["commit", "-q", "-m", "moved"]).unwrap();
    git(&repo, &["switch", "-q", "main"]).unwrap();
    let moved = git_line(&repo, &["rev-parse", "feat/moved"]).unwrap();
    assert!(delete_created_branch(&repo, "feat/moved", &base).is_err());
    assert_eq!(
        git_line(&repo, &["rev-parse", "feat/moved"]).unwrap(),
        moved
    );
    // A branch that is not there is nothing to undo.
    assert!(delete_created_branch(&repo, "feat/absent", &base).is_ok());
}

#[test]
fn cleanup_deletes_a_base_head_does_not_contain() {
    let (_dir, repo) = repo();
    // A commit on a branch `main` does not contain: `git branch -d`
    // refuses it, and the forced delete has to be safe by the base check.
    git(&repo, &["switch", "-q", "-c", "side"]).unwrap();
    std::fs::write(repo.join("side.txt"), "s\n").unwrap();
    git(&repo, &["add", "-A"]).unwrap();
    git(&repo, &["commit", "-q", "-m", "side"]).unwrap();
    let base = git_line(&repo, &["rev-parse", "HEAD"]).unwrap();
    git(&repo, &["switch", "-q", "main"]).unwrap();
    git(&repo, &["branch", "feat/side", &base]).unwrap();
    assert!(git(&repo, &["branch", "-d", "feat/side"]).is_err());
    delete_created_branch(&repo, "feat/side", &base).unwrap();
    assert!(!branch_exists(&repo, "feat/side"));
    assert!(branch_exists(&repo, "side"));
}

#[test]
fn remove_is_guarded() {
    let (_dir, repo) = repo();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        branch: Some("feat/guarded".into()),
        ..Default::default()
    })
    .unwrap();
    std::fs::write(worktree.path.join("wip.txt"), "x").unwrap();
    assert_eq!(remove(&worktree.path, false).unwrap_err().reason, "dirty");
    git(&worktree.path, &["add", "-A"]).unwrap();
    git(&worktree.path, &["commit", "-q", "-m", "wip"]).unwrap();
    assert_eq!(
        remove(&worktree.path, false).unwrap_err().reason,
        "unpushed"
    );
    // Forced: gone, and the unmerged branch is kept.
    assert_eq!(
        remove(&worktree.path, true).unwrap()["branch_removed"],
        false
    );
    assert!(!worktree.path.exists());
    assert!(branch_exists(&repo, "feat/guarded"));

    // A clean worktree with nothing new goes, and so does its branch.
    let clean = create(&CreateRequest {
        repo: repo.clone(),
        branch: Some("feat/clean".into()),
        ..Default::default()
    })
    .unwrap();
    assert_eq!(remove(&clean.path, false).unwrap()["branch_removed"], true);
    assert!(!branch_exists(&repo, "feat/clean"));
    // Never something RustCode did not make.
    assert_eq!(remove(&repo, true).unwrap_err().reason, "not_managed");
}

/// A history for `id`, so it is a thread the store knows, as every real
/// one is before it can run in a worktree.
fn seed_thread(id: &str) {
    let store = rustcode_session::SessionStore::new(crate::config::get_config_dir().unwrap());
    store.save_session_history(
        id,
        &vec![
            rustcode_core::ChatMessage::new("user", "Run in a worktree"),
            rustcode_core::ChatMessage::new("assistant", "Done"),
        ],
    );
    rustcode_session::flush_history();
}

#[test]
fn moving_a_thread_to_a_folder_forgets_its_old_worktree() {
    let (_dir, repo) = repo();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        branch: Some("feat/moved-folder".into()),
        ..Default::default()
    })
    .unwrap();
    let session_id = crate::sessions::create_detached_session();
    seed_thread(&session_id);
    crate::sessions::save_session_workspace(
        &session_id,
        &rustcode_session::SessionWorkspace {
            cwd: worktree.path.clone(),
            additional_directories: Vec::new(),
            task_workspace_id: None,
        },
    )
    .unwrap();
    attach(&session_id, &worktree);

    crate::acp::session_move::move_session(&session_id, repo.clone()).unwrap();

    assert_eq!(
        crate::sessions::load_session_workspace(&session_id)
            .unwrap()
            .cwd,
        repo
    );
    assert_eq!(list_meta(&session_id), None);
}

#[test]
fn removing_a_worktree_moves_its_threads_to_the_repository() {
    let (_dir, repo) = repo();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        branch: Some("feat/moved-threads".into()),
        ..Default::default()
    })
    .unwrap();
    let session_id = crate::sessions::create_detached_session();
    seed_thread(&session_id);
    crate::sessions::save_session_workspace(
        &session_id,
        &rustcode_session::SessionWorkspace {
            cwd: worktree.path.clone(),
            additional_directories: Vec::new(),
            task_workspace_id: None,
        },
    )
    .unwrap();
    attach(&session_id, &worktree);

    assert_eq!(remove(&worktree.path, false).unwrap()["removed"], true);

    // The thread moved to the repository and no longer names the worktree.
    let moved = crate::sessions::load_session_workspace(&session_id).unwrap();
    assert_eq!(moved.cwd, repo);
    assert_eq!(of_session(&session_id), None);
    let dir = crate::sessions::get_active_session_dir(&session_id).unwrap();
    assert!(!dir.join(THREAD_FILE).exists());
}

#[test]
fn a_thread_whose_worktree_is_gone_falls_back_to_its_repository() {
    let (dir, repo) = repo();
    let worktree = create(&CreateRequest {
        repo: repo.clone(),
        branch: Some("feat/broken-thread".into()),
        ..Default::default()
    })
    .unwrap();
    let session_id = crate::sessions::create_detached_session();
    seed_thread(&session_id);
    crate::sessions::save_session_workspace(
        &session_id,
        &rustcode_session::SessionWorkspace {
            cwd: worktree.path.clone(),
            additional_directories: Vec::new(),
            task_workspace_id: None,
        },
    )
    .unwrap();
    attach(&session_id, &worktree);
    // A worktree removed before this release: the folder is gone, the
    // thread still points at it.
    std::fs::remove_dir_all(&worktree.path).unwrap();

    // Only the worktree's own folder falls back, not any missing folder.
    assert!(recover_missing_worktree(&session_id, &dir.path().join("elsewhere")).is_none());
    assert_eq!(
        recover_missing_worktree(&session_id, &repo),
        Some(repo.clone())
    );
    assert_eq!(
        crate::sessions::load_session_workspace(&session_id)
            .unwrap()
            .cwd,
        repo
    );
    assert_eq!(of_session(&session_id), None);
    // A folder that is still there is opened as it is.
    assert!(recover_missing_worktree(&session_id, &repo).is_none());
}

#[test]
fn session_new_starts_in_a_worktree_and_answers_it() {
    use agent_client_protocol::schema::v1::{NewSessionRequest, NewSessionResponse};
    let (_dir, repo) = repo();
    let request = NewSessionRequest::new(repo.clone()).meta(serde_json::Map::from_iter([(
        "rustcode".to_owned(),
        json!({ "worktree": { "repo": repo, "title": "Fix the flaky test" } }),
    )]));
    let (request, worktree) = prepare_new(request).unwrap();
    let worktree = worktree.unwrap();
    assert_eq!(request.cwd, worktree.path);
    assert_eq!(worktree.branch, "fix/flaky-test");
    let session_id = crate::sessions::create_detached_session();
    let _ = crate::sessions::save_session_workspace(
        &session_id,
        &rustcode_session::SessionWorkspace {
            cwd: worktree.path.clone(),
            additional_directories: Vec::new(),
            task_workspace_id: None,
        },
    );
    let response = finish_new(NewSessionResponse::new(session_id.clone()), Some(&worktree));
    let meta = response.meta.unwrap();
    assert_eq!(meta["rustcode"]["worktree"]["branch"], "fix/flaky-test");
    assert_eq!(meta["rustcode"]["status"], "idle");
    assert_eq!(meta["rustcode"]["checkpoints"], true);
    assert_eq!(
        list_meta(&session_id).unwrap()["path"],
        json!(worktree.path)
    );
    // A plain session/new is left alone.
    let (_, none) = prepare_new(NewSessionRequest::new(repo)).unwrap();
    assert!(none.is_none());
}

/// A worktree of `repo` with a seeded thread that runs in it.
fn worktree_thread(repo: &Path, branch: &str) -> (String, Worktree) {
    let worktree = create(&CreateRequest {
        repo: repo.to_path_buf(),
        branch: Some(branch.into()),
        ..Default::default()
    })
    .unwrap();
    let session_id = thread_in(&worktree.path);
    attach(&session_id, &worktree);
    (session_id, worktree)
}

/// A seeded thread that runs in `cwd`, as one started there is.
fn thread_in(cwd: &Path) -> String {
    let session_id = crate::sessions::create_detached_session();
    seed_thread(&session_id);
    crate::sessions::save_session_workspace(
        &session_id,
        &rustcode_session::SessionWorkspace {
            cwd: cwd.to_path_buf(),
            ..Default::default()
        },
    )
    .unwrap();
    session_id
}

#[test]
fn a_handoff_to_the_checkout_moves_the_branch_there_and_keeps_every_commit() {
    let (_dir, repo) = repo();
    let (session_id, worktree) = worktree_thread(&repo, "feat/handoff");
    std::fs::write(worktree.path.join("login.txt"), "login\n").unwrap();
    git(&worktree.path, &["add", "-A"]).unwrap();
    git(&worktree.path, &["commit", "-q", "-m", "add login"]).unwrap();
    let tip = tip_of(&repo, "feat/handoff");

    let answer = handoff(&session_id, Handoff::Checkout, None, None).unwrap();
    assert_eq!(answer["to"], json!("checkout"));
    assert_eq!(answer["switched"], true);
    assert_eq!(answer["branch"], json!("feat/handoff"));
    // The worktree is gone; the branch and its commit are not.
    assert!(!worktree.path.exists());
    assert_eq!(tip_of(&repo, "feat/handoff"), tip);
    assert_eq!(
        git_line(&repo, &["symbolic-ref", "--quiet", "--short", "HEAD"]).unwrap(),
        "feat/handoff"
    );
    // The thread opens in the checkout, on the branch it handed over, and
    // the checkout really has the work.
    assert_eq!(
        crate::sessions::load_session_workspace(&session_id)
            .unwrap()
            .cwd,
        repo
    );
    assert_eq!(of_session(&session_id), None);
    assert!(repo.join("login.txt").is_file());
    // A thread that runs in the checkout has nothing to hand over that way.
    let refused = handoff(&session_id, Handoff::Checkout, None, None).unwrap_err();
    assert_eq!(refused.reason, "no_worktree");
}

#[test]
fn a_handoff_refuses_user_work_instead_of_hiding_it() {
    let (_dir, repo) = repo();
    let (session_id, worktree) = worktree_thread(&repo, "feat/handoff");
    // Uncommitted work in the worktree: removing it would drop it.
    std::fs::write(worktree.path.join("wip.txt"), "wip\n").unwrap();
    let refused = handoff(&session_id, Handoff::Checkout, None, None).unwrap_err();
    assert_eq!(refused.reason, "dirty");
    assert!(worktree.path.is_dir(), "nothing moved");
    std::fs::remove_file(worktree.path.join("wip.txt")).unwrap();
    // Uncommitted work in the checkout: the switch would put it out of sight.
    std::fs::write(repo.join("mine.txt"), "mine\n").unwrap();
    let refused = handoff(&session_id, Handoff::Checkout, None, None).unwrap_err();
    assert_eq!(refused.reason, "dirty_checkout");
    assert!(worktree.path.is_dir());
    std::fs::remove_file(repo.join("mine.txt")).unwrap();
    // A checkout branch with commits no remote has.
    git(
        &repo,
        &[
            "remote",
            "add",
            "origin",
            "https://example.invalid/repo.git",
        ],
    )
    .unwrap();
    git(
        &repo,
        &["commit", "-q", "--allow-empty", "-m", "local only"],
    )
    .unwrap();
    let refused = handoff(&session_id, Handoff::Checkout, None, None).unwrap_err();
    assert_eq!(refused.reason, "unpushed_checkout");
    assert!(
        refused.message.contains("no remote has"),
        "{}",
        refused.message
    );
    assert!(worktree.path.is_dir());
    // Nothing left to hide: the switch is safe again.
    git(&repo, &["remote", "remove", "origin"]).unwrap();
    let answer = handoff(&session_id, Handoff::Checkout, None, None).unwrap();
    assert_eq!(answer["switched"], true);
}

#[test]
fn a_handoff_refuses_ignored_files_it_would_delete() {
    let (_dir, repo) = repo();
    let (session_id, worktree) = worktree_thread(&repo, "feat/handoff");
    std::fs::write(repo.join(".git/info/exclude"), "secret.txt\n").unwrap();
    std::fs::write(worktree.path.join("secret.txt"), "token\n").unwrap();
    let refused = handoff(&session_id, Handoff::Checkout, None, None).unwrap_err();
    assert_eq!(refused.reason, "ignored_files");
    assert!(
        refused.message.contains("secret.txt"),
        "{}",
        refused.message
    );
    assert!(worktree.path.join("secret.txt").is_file());
    // Build output is not the user's work: it does not block the handoff.
    std::fs::create_dir_all(worktree.path.join("target")).unwrap();
    std::fs::write(worktree.path.join(".gitignore"), "target/\n").unwrap();
    git(&worktree.path, &["add", ".gitignore"]).unwrap();
    git(&worktree.path, &["commit", "-q", "-m", "ignore target"]).unwrap();
    std::fs::remove_file(worktree.path.join("secret.txt")).unwrap();
    std::fs::remove_file(repo.join(".git/info/exclude")).unwrap();
    let answer = handoff(&session_id, Handoff::Checkout, None, None).unwrap();
    assert_eq!(answer["switched"], true);
}

#[test]
fn a_worktrees_state_names_its_branch_distance_files_and_last_commit() {
    let (_dir, repo) = repo();
    let (_, worktree) = worktree_thread(&repo, "feat/state");
    std::fs::write(worktree.path.join("a.txt"), "a\n").unwrap();
    git(&worktree.path, &["add", "-A"]).unwrap();
    git(&worktree.path, &["commit", "-q", "-m", "add a"]).unwrap();
    std::fs::write(worktree.path.join("b.txt"), "b\n").unwrap();
    // No upstream and no origin branch: the recorded base is what it counts against.
    let row = state(&worktree.path);
    assert_eq!(row["exists"], true);
    assert_eq!(row["branch"], json!("feat/state"));
    assert_eq!(row["ahead"], json!(1));
    assert_eq!(row["behind"], json!(0));
    assert_eq!(row["dirty"], json!(1));
    assert_eq!(row["last_commit_subject"], json!("add a"));
    assert!(
        row["last_commit"]
            .as_str()
            .is_some_and(|at| at.contains('T')),
        "{row:?}"
    );
    // With an `origin/<branch>` to track, that is what it is compared to.
    let base = tip_of(&repo, "main");
    git(
        &repo,
        &["update-ref", "refs/remotes/origin/feat/state", &base],
    )
    .unwrap();
    let row = state(&worktree.path);
    assert_eq!(row["against"], json!("origin/feat/state"));
    assert_eq!(row["ahead"], json!(1));
    // Several at once, and a path that is gone is a row, not a failure.
    let gone = repo.join("no-such-worktree");
    let rows = states(&[worktree.path.clone(), gone]);
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[1]["exists"], false);
    assert_eq!(rows[0]["path"], json!(worktree.path));
}

#[test]
fn a_handoff_to_a_worktree_moves_a_checkout_thread_out_without_touching_it() {
    let (_dir, repo) = repo();
    let session_id = thread_in(&repo);
    let head = tip_of(&repo, "main");
    let answer = handoff(
        &session_id,
        Handoff::Worktree,
        Some("Add the login form"),
        None,
    )
    .unwrap();
    assert_eq!(answer["to"], json!("worktree"));
    assert_eq!(answer["moved"], true);
    assert_eq!(answer["branch"], json!("feat/login-form"));
    let worktree = of_session(&session_id).expect("the thread runs in a worktree");
    assert_eq!(
        crate::sessions::load_session_workspace(&session_id)
            .unwrap()
            .cwd,
        worktree.path
    );
    // The checkout is where it was: same branch, same commit.
    assert_eq!(
        git_line(&repo, &["symbolic-ref", "--quiet", "--short", "HEAD"]).unwrap(),
        "main"
    );
    assert_eq!(tip_of(&repo, "main"), head);
    // The new worktree starts from what the checkout had committed.
    assert_eq!(tip_of(&repo, "feat/login-form"), head);
    // A second handoff has nothing to move: it is in a worktree already.
    let refused = handoff(&session_id, Handoff::Worktree, None, None).unwrap_err();
    assert_eq!(refused.reason, "has_worktree");
}

#[test]
fn a_handoff_to_a_worktree_refuses_a_dirty_checkout() {
    let (_dir, repo) = repo();
    let session_id = thread_in(&repo);
    std::fs::write(repo.join("mine.txt"), "mine\n").unwrap();
    let refused = handoff(&session_id, Handoff::Worktree, Some("T"), None).unwrap_err();
    assert_eq!(refused.reason, "dirty_checkout");
    assert!(of_session(&session_id).is_none());
    // Nothing was made: no worktree of this repository is left behind.
    assert!(list(&repo).unwrap().is_empty());
}

#[test]
fn session_new_meta_and_merge() {
    let meta = serde_json::Map::from_iter([(
        "rustcode".to_owned(),
        json!({ "worktree": { "repo": "/r", "title": "T" }, "harness": "codex" }),
    )]);
    let asked = requested(Some(&meta)).unwrap();
    assert_eq!(asked.repo, PathBuf::from("/r"));
    assert_eq!(asked.title.as_deref(), Some("T"));
    assert!(requested(None).is_none());
    let merged = merge_rustcode_meta(Some(meta), "status", json!("idle"));
    assert_eq!(merged["rustcode"]["harness"], "codex");
    assert_eq!(merged["rustcode"]["status"], "idle");
}

#[test]
fn prune_worktrees_drops_orphan_records_and_keeps_live_ones() {
    let (_dir, repo) = repo();
    let (keep_id, keep) = worktree_thread(&repo, "feat/keep-prune");
    let (gone_id, gone) = worktree_thread(&repo, "feat/gone-prune");
    let keep_record = record_path(&keep.path).unwrap();
    let gone_record = record_path(&gone.path).unwrap();
    let unrelated = gone_record.parent().unwrap().join(".unrelated.json");
    std::fs::write(&unrelated, r#"{"not":"a worktree record"}"#).unwrap();

    std::fs::remove_dir_all(&gone.path).unwrap();
    assert!(gone_record.is_file());

    let said = crate::manage::threads::prune_worktrees(&repo).unwrap();
    let gone_name = gone_record.file_name().unwrap().to_string_lossy();
    assert!(
        said.contains(gone_name.as_ref()),
        "expected pruned record name in output: {said}"
    );
    assert!(!gone_record.exists());
    assert!(keep.path.is_dir());
    assert!(keep_record.is_file());
    assert!(unrelated.is_file());
    assert!(of_session(&gone_id).is_none());
    assert_eq!(
        crate::sessions::load_session_workspace(&gone_id)
            .unwrap()
            .cwd,
        repo
    );
    assert!(of_session(&keep_id).is_some());

    let _ = std::fs::remove_file(&unrelated);
    let _ = remove(&keep.path, true);
}

#[test]
fn full_stop_survives_reload_and_protects_a_merged_worktree() {
    use agent_client_protocol::schema::v1::NewSessionRequest;
    let (dir, repo) = repo();
    let request = NewSessionRequest::new(repo.clone()).meta(serde_json::Map::from_iter([(
        "rustcode".to_owned(),
        json!({"worktree":{"repo":repo,"workflow":"full-stop","title":"Fix keyboard navigation"}}),
    )]));
    let (_, tree) = prepare_new(request).unwrap();
    let tree = tree.unwrap();
    let id = thread_in(&tree.path);
    attach(&id, &tree);
    assert!(protected(&id));
    assert_eq!(list_meta(&id).unwrap()["workflow"], "full-stop");
    assert_eq!(list(&repo).unwrap()[0]["retention"], "Full Stop");
    let store = crate::pull::watch::WatchStore::new(dir.path());
    let mut watch = store
        .start(&id, &tree.path, 1, Default::default(), 100)
        .unwrap();
    watch.snapshot = Some(crate::pull::watch::Snapshot {
        state: "merged".into(),
        head: tree.base.clone(),
        ..Default::default()
    });
    crate::threads::status::on_pull_watch(&watch);
    assert!(!crate::threads::status::is_settled(&id));
    assert_eq!(
        cleanup(&tree.path, Some(&tree.branch), Some(&tree.base), true, None)
            .unwrap_err()
            .reason,
        "protected"
    );
    assert!(tree.path.exists());
    assert!(branch_exists(&repo, &tree.branch));
}

#[test]
fn worktrees_show_overlap_across_commits_edits_and_untracked_files() {
    let (_dir, repo) = repo();
    let (_, a) = worktree_thread(&repo, "fix/keyboard");
    let (_, b) = worktree_thread(&repo, "fix/composer");
    for tree in [&a, &b] {
        std::fs::write(tree.path.join("README.md"), "updated").unwrap();
        std::fs::write(tree.path.join("new file"), "added").unwrap();
        std::fs::write(tree.path.join("ignored.txt"), "secret").unwrap();
    }
    git(&a.path, &["add", "-A"]).unwrap();
    git(&a.path, &["commit", "-qm", "changes"]).unwrap();
    std::fs::write(b.path.join("only here"), "private").unwrap();
    let rows = list(&repo).unwrap();
    assert_eq!(rows.len(), 2);
    for row in rows {
        assert_eq!(row["overlap"], json!(["README.md", "new file"]));
    }
    let lease = lease::editing(&a.path).unwrap().unwrap();
    assert_eq!(remove(&a.path, true).unwrap_err().reason, "active");
    assert!(lease::exclusive(&b.path).is_ok());
    drop(lease);
}
