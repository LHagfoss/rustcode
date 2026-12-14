use super::*;
use crate::store::session_date_parts;
use crate::title::title_from_prompt;
use rustcode_core::ChatMessage;
use std::collections::HashMap;

pub(super) fn message(role: &str, content: &str) -> ChatMessage {
    ChatMessage::new(role, content)
}

fn git(directory: &Path, args: &[&str]) {
    let status = rustcode_command::hidden_command("git")
        .args(args)
        .current_dir(directory)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .expect("run git");
    assert!(status.success(), "git {args:?}");
}

/// The worktree comes from the thread's repository, not from wherever
/// the engine process was started, and a failure says why.
#[test]
fn subagent_worktree_is_made_from_the_given_repository() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path().join("store"));
    let repo = root.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    std::fs::write(repo.join("file.txt"), "content").unwrap();
    git(&repo, &["add", "file.txt"]);
    git(
        &repo,
        &[
            "-c",
            "user.name=test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-q",
            "-m",
            "initial",
        ],
    );
    assert!(SessionStore::is_git_work_tree(&repo));

    let worktree = store.create_subagent_workspace("123", 1, &repo).unwrap();
    assert!(worktree.join("file.txt").is_file());

    let plain = root.path().join("plain");
    std::fs::create_dir_all(&plain).unwrap();
    assert!(!SessionStore::is_git_work_tree(&plain));
    let error = store
        .create_subagent_workspace("123", 2, &plain)
        .unwrap_err();
    assert!(error.contains(&plain.display().to_string()), "{error}");
    assert!(error.contains("not a git repository"), "{error}");
}

#[test]
fn persisted_history_round_trips_with_session_paths() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let history = vec![
        message("user", "inspect files"),
        message("assistant", "done"),
    ];
    store.save_session_history("123", &history);
    flush_history();
    let path = store.session_dir("123").join(HISTORY_FILE);
    assert_eq!(store.load_session_file(&path), history);
    assert_eq!(
        SessionStore::session_id_from_path(&path).as_deref(),
        Some("123")
    );
}

#[test]
fn session_workspace_round_trips_without_touching_global_state() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let workspace = SessionWorkspace {
        cwd: PathBuf::from("/workspace/project"),
        additional_directories: vec![PathBuf::from("/workspace/shared")],
        task_workspace_id: Some("task-1".to_string()),
    };
    store.save_session_workspace("123", &workspace).unwrap();
    assert_eq!(store.load_session_workspace("123"), Some(workspace));
    assert!(
        store
            .save_session_workspace("../escape", &SessionWorkspace::default())
            .is_err()
    );
    assert!(store.load_session_workspace("../escape").is_none());
}

#[test]
fn legacy_sessions_without_workspace_remain_discoverable_and_bad_workspace_is_ignored() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let id = "legacy-session";
    let history = vec![
        message("user", "prior request"),
        message("assistant", "prior answer"),
    ];
    store.save_session_history(id, &history);
    flush_history();
    assert!(store.session_meta_by_id(id).is_some());
    assert!(store.load_session_workspace(id).is_none());

    let path = store.session_dir(id).join(SESSION_WORKSPACE_FILE);
    std::fs::write(path, "{not json").unwrap();
    assert!(store.load_session_workspace(id).is_none());
}

#[test]
fn malformed_session_history_is_not_resumable() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let history_path = store.ensure_session("malformed-session").join(HISTORY_FILE);
    std::fs::write(&history_path, "{not history json").unwrap();
    assert!(store.session_meta_by_id("malformed-session").is_none());
    assert!(store.load_session_file(&history_path).is_empty());
}

#[test]
fn workspace_matching_covers_equal_parent_and_child() {
    let work = tempfile::tempdir().expect("work root");
    let project = work.path().join("project");
    let nested = project.join("nested");
    std::fs::create_dir_all(&nested).unwrap();
    let other = work.path().join("other");
    std::fs::create_dir_all(&other).unwrap();
    assert!(workspaces_match(&project, &project));
    assert!(workspaces_match(&nested, &project));
    assert!(workspaces_match(&project, &nested));
    assert!(!workspaces_match(&project, &other));
    assert!(!workspaces_match(&other, &project));
}

/// The verbatim prefix is a Win32 detail, not part of the folder: a project
/// stored and reported in two spellings was listed twice (#3425).
#[test]
fn strip_verbatim_drops_only_the_extended_length_prefix() {
    let cases: [(&str, &str); 8] = [
        (r"\\?\C:\Users\me\code\app", r"C:\Users\me\code\app"),
        (r"\\?\C:\", r"C:\"),
        (r"\\?\UNC\server\share\code", r"\\server\share\code"),
        (r"\\?\unc\server\share\code", r"\\server\share\code"),
        (r"C:\Users\me\code\app", r"C:\Users\me\code\app"),
        (r"\\server\share\code", r"\\server\share\code"),
        ("/Users/me/code/app", "/Users/me/code/app"),
        ("", ""),
    ];
    for (from, want) in cases {
        assert_eq!(strip_verbatim(Path::new(from)), Path::new(want), "{from}");
    }
    // The prefix on its own, or followed by an empty share, names no folder:
    // a path with nothing after it stays as it is rather than becoming `/`.
    // A volume or device path has no spelling without the prefix, so it stays too.
    for kept in [
        r"\\?\",
        r"\\?\UNC\",
        r"\\?\unc\",
        r"\\?\Volume{0b0c3a4e-1d2f-4a5b-9c8d-7e6f5a4b3c2d}\code",
        r"\\?\GLOBALROOT\Device\HarddiskVolume2\code",
    ] {
        assert_eq!(strip_verbatim(Path::new(kept)), Path::new(kept), "{kept}");
    }
}

/// Canonicalization keeps the prefix on Windows, so workspace matching dropped
/// it: two spellings of one folder are one workspace.
#[test]
fn best_effort_canonicalization_drops_the_verbatim_prefix() {
    let root = tempfile::tempdir().expect("temp root");
    let canonical = std::fs::canonicalize(root.path()).expect("canonical");
    assert_eq!(
        canonicalize_best_effort(root.path()),
        strip_verbatim(&canonical),
        "one spelling per folder, whatever canonicalize returned"
    );
}

#[test]
fn scoped_session_list_filters_by_workspace_and_keeps_legacy() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let work = tempfile::tempdir().expect("work root");
    let project = work.path().join("project");
    let nested = project.join("nested");
    std::fs::create_dir_all(&nested).unwrap();
    let other = work.path().join("other");
    std::fs::create_dir_all(&other).unwrap();
    let history = vec![message("user", "prompt"), message("assistant", "reply")];
    for (id, cwd) in [
        ("201", project.as_path()),
        ("202", other.as_path()),
        ("203", nested.as_path()),
    ] {
        store.save_session_history(id, &history);
        store
            .save_session_workspace(
                id,
                &SessionWorkspace {
                    cwd: cwd.to_path_buf(),
                    additional_directories: Vec::new(),
                    task_workspace_id: None,
                },
            )
            .unwrap();
    }
    // Legacy session with no workspace record stays visible.
    store.save_session_history("204", &history);
    flush_history();

    let (scoped, _) =
        store.list_sessions_in_scope(50, &SessionScope::WorkspaceTree(project.clone()));
    let mut ids = scoped
        .iter()
        .map(|meta| SessionStore::session_id_from_path(&meta.path).unwrap())
        .collect::<Vec<_>>();
    ids.sort();
    assert_eq!(ids, vec!["201", "203", "204"]);
    // Embedded cwd avoids extra reads in the picker predicate.
    for meta in &scoped {
        let id = SessionStore::session_id_from_path(&meta.path).unwrap();
        if id == "204" {
            assert!(meta.workspace_cwd.is_none());
        } else {
            assert!(meta.workspace_cwd.is_some());
        }
    }
    let (all, _) = store.list_sessions_in_scope(50, &SessionScope::All);
    assert_eq!(all.len(), 4);
    let latest = store
        .latest_resumable_session_meta_in_scope(&SessionScope::WorkspaceTree(other.clone()))
        .unwrap();
    // Legacy "204" is newest overall and stays visible in every scope,
    // so it wins over the workspace match; the key check is that
    // project-only sessions are excluded (covered by the list above
    // and the explicit-id bypass).
    assert_eq!(
        SessionStore::session_id_from_path(&latest.path).as_deref(),
        Some("204")
    );
}

#[test]
fn exact_scope_matches_one_project_and_drops_legacy_and_deleted_records() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let work = tempfile::tempdir().expect("work root");
    let project = work.path().join("project");
    let nested = project.join("nested");
    let removed = work.path().join("removed");
    std::fs::create_dir_all(&nested).unwrap();
    std::fs::create_dir_all(&removed).unwrap();
    let history = vec![message("user", "prompt"), message("assistant", "reply")];
    for (id, cwd) in [
        ("301", project.as_path()),
        ("302", nested.as_path()),
        ("303", removed.as_path()),
    ] {
        store.save_session_history(id, &history);
        store
            .save_session_workspace(
                id,
                &SessionWorkspace {
                    cwd: cwd.to_path_buf(),
                    additional_directories: Vec::new(),
                    task_workspace_id: None,
                },
            )
            .unwrap();
    }
    store.save_session_history("304", &history);
    std::fs::remove_dir(&removed).unwrap();
    flush_history();

    // ACP `session/list`: one project, no nesting, no legacy rows, and a
    // project directory that has since been deleted drops out.
    let (exact, _) =
        store.list_sessions_in_scope(50, &SessionScope::WorkspaceExact(project.clone()));
    let ids = |metas: &[SessionMeta]| {
        let mut ids = metas
            .iter()
            .map(|meta| SessionStore::session_id_from_path(&meta.path).unwrap())
            .collect::<Vec<_>>();
        ids.sort();
        ids
    };
    assert_eq!(ids(&exact), ["301"]);
    // The picker rule is the parent/child one, so it keeps the nested
    // session and the legacy row.
    let (tree, _) = store.list_sessions_in_scope(50, &SessionScope::WorkspaceTree(project.clone()));
    assert_eq!(ids(&tree), ["301", "302", "304"]);
    // And `--all` keeps every session the store still holds, including the
    // one whose project directory was removed: the escape hatch shows the
    // workspace per row so the user can see what is stale.
    let (all, _) = store.list_sessions_in_scope(50, &SessionScope::All);
    assert_eq!(ids(&all), ["301", "302", "303", "304"]);
}

#[test]
fn scoped_list_reports_truncation_past_the_page() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let work = tempfile::tempdir().expect("work root");
    let project = work.path().join("project");
    let other = work.path().join("other");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&other).unwrap();
    let history = vec![message("user", "prompt"), message("assistant", "reply")];
    for index in 0..6 {
        let id = format!("4{index:02}");
        store.save_session_history(&id, &history);
        let cwd = if index < 4 { &project } else { &other };
        store
            .save_session_workspace(
                &id,
                &SessionWorkspace {
                    cwd: cwd.to_path_buf(),
                    additional_directories: Vec::new(),
                    task_workspace_id: None,
                },
            )
            .unwrap();
    }
    flush_history();

    let (page, truncated) =
        store.list_sessions_in_scope(2, &SessionScope::WorkspaceTree(project.clone()));
    assert_eq!(page.len(), 2);
    assert!(truncated, "four matching sessions overflow a two row page");
    let (exact_page, exact_truncated) =
        store.list_sessions_in_scope(4, &SessionScope::WorkspaceTree(project.clone()));
    assert_eq!(exact_page.len(), 4);
    assert!(!exact_truncated);
}

#[cfg(unix)]
#[test]
fn session_reads_reject_history_symlinks_outside_the_store_before_opening() {
    use std::os::unix::fs::symlink;

    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let sessions = root.path().join(THREADS_DIR);
    std::fs::create_dir_all(&sessions).unwrap();
    let outside = root.path().join("outside.json");
    std::fs::write(
        &outside,
        serde_json::to_vec(&vec![
            message("user", "outside"),
            message("assistant", "secret"),
        ])
        .unwrap(),
    )
    .unwrap();
    let linked_history = sessions.join("linked.json");
    symlink(&outside, &linked_history).unwrap();

    assert!(store.load_session_meta(&linked_history).is_none());
    assert!(store.load_session_file(&linked_history).is_empty());
    assert!(store.read_session_history("linked").is_err());
}

#[test]
fn session_pages_are_bounded_filtered_and_reject_stale_cursors() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let history = vec![message("user", "prompt"), message("assistant", "reply")];
    for (id, cwd) in [
        ("101", "/work/a"),
        ("102", "/work/b"),
        ("103", "/work/a"),
        ("104", "/work/a"),
    ] {
        store.save_session_history(id, &history);
        store
            .save_session_workspace(
                id,
                &SessionWorkspace {
                    cwd: PathBuf::from(cwd),
                    additional_directories: Vec::new(),
                    task_workspace_id: None,
                },
            )
            .unwrap();
    }
    flush_history();
    let project = PathBuf::from("/work/a");
    // The workspace rule is the store's, not the caller's: one scope
    // argument instead of a predicate that re-reads each workspace record.
    let (first, cursor) = store
        .list_sessions_page(
            None,
            2,
            &SessionScope::WorkspaceTree(project.clone()),
            |_| true,
        )
        .unwrap();
    assert_eq!(first.len(), 2);
    let cursor = cursor.expect("another filtered page");
    let (second, next) = store
        .list_sessions_page(
            Some(&cursor),
            2,
            &SessionScope::WorkspaceTree(project.clone()),
            |_| true,
        )
        .unwrap();
    assert_eq!(second.len(), 1);
    assert!(next.is_none());
    assert!(
        store
            .list_sessions_page(
                Some("missing"),
                2,
                &SessionScope::WorkspaceTree(project.clone()),
                |_| true
            )
            .is_err()
    );
    assert!(
        store
            .list_sessions_page(
                Some("../bad"),
                2,
                &SessionScope::WorkspaceTree(project.clone()),
                |_| true
            )
            .is_err()
    );
}

#[test]
fn session_page_cursor_survives_history_mtime_changes() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let history = vec![message("user", "prompt"), message("assistant", "reply")];
    for id in ["stable-a", "stable-b", "stable-c", "stable-d"] {
        store.save_session_history(id, &history);
    }
    flush_history();

    let (first, cursor) = store
        .list_sessions_page(None, 2, &SessionScope::All, |_| true)
        .unwrap();
    let ids = |metas: &[SessionMeta]| {
        metas
            .iter()
            .map(|meta| SessionStore::session_id_from_path(&meta.path).unwrap())
            .collect::<Vec<_>>()
    };
    assert_eq!(ids(&first), ["stable-d", "stable-c"]);

    // Legacy IDs have no timestamp in the ID, so their old ordering fell
    // back to file mtime. Editing an unreturned history used to move it
    // ahead of the cursor and make it disappear from later pages.
    store.save_session_history(
        "stable-a",
        &vec![
            message("user", "newer prompt"),
            message("assistant", "reply"),
        ],
    );
    flush_history();

    let (second, next) = store
        .list_sessions_page(cursor.as_deref(), 2, &SessionScope::All, |_| true)
        .unwrap();
    assert_eq!(ids(&second), ["stable-b", "stable-a"]);
    assert!(next.is_none());
}

#[test]
fn metadata_and_title_keep_legacy_rules() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let history = vec![
        message("user", "a real prompt"),
        message("assistant", "answer"),
    ];
    store.save_session_history("abc", &history);
    flush_history();
    let path = store.session_dir("abc").join(HISTORY_FILE);
    assert_eq!(
        store.load_session_meta(&path).unwrap().title,
        "a real prompt"
    );
    store.save_session_title("abc", "Custom title");
    assert_eq!(
        store.load_session_meta(&path).unwrap().title,
        "Custom title"
    );
}

#[test]
fn compacted_history_keeps_the_original_prompt_as_its_title() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    // What compaction leaves when the first prompt fell inside the
    // summarized range: a summary, the pinned task, and a later turn.
    let compacted = vec![
        message("system", "[Session History Summary]\nearlier work"),
        message(
            "system",
            &format!("{ORIGINAL_TASK_MARKER}\nFix the login redirect\nwith details"),
        ),
        message("user", "now also add a test"),
        message("assistant", "done"),
    ];
    assert!(SessionStore::session_has_content(&compacted));
    assert_eq!(
        SessionStore::session_title(&compacted),
        "Fix the login redirect"
    );
    store.save_session_history("compacted", &compacted);
    flush_history();
    assert!(store.session_id_has_content("compacted"));
    let path = store.session_dir("compacted").join(HISTORY_FILE);
    assert_eq!(
        store.load_session_meta(&path).unwrap().title,
        "Fix the login redirect"
    );

    // No user message left at all: the session still lists, under the
    // original prompt.
    let only_marker = vec![
        message("system", "[Session History Summary]\nearlier work"),
        message("system", &format!("{ORIGINAL_TASK_MARKER}\nShip it")),
        message("assistant", "shipped"),
    ];
    assert!(SessionStore::session_is_resumable(&only_marker));
    store.save_session_history("only-marker", &only_marker);
    flush_history();
    let path = store.session_dir("only-marker").join(HISTORY_FILE);
    assert_eq!(store.load_session_meta(&path).unwrap().title, "Ship it");

    // A title the user saved stays put whatever the history holds.
    store.save_session_title("only-marker", "My name");
    store.save_session_title_if_absent("only-marker", &only_marker);
    assert_eq!(store.load_session_meta(&path).unwrap().title, "My name");

    // An empty pinned task names nothing.
    let empty = vec![message("system", ORIGINAL_TASK_MARKER)];
    assert!(!SessionStore::session_has_content(&empty));
}

#[test]
fn fallback_title_is_saved_once_and_explicit_titles_win() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let history = vec![message("user", "Implement reliable session titles")];

    store.save_session_title_if_absent("fallback", &history);
    assert_eq!(
        store.load_session_title("fallback").as_deref(),
        Some("Implement reliable session...")
    );

    store.save_session_title("fallback", "Explicit title");
    store.save_session_title_if_absent("fallback", &[message("user", "Different prompt")]);
    assert_eq!(
        store.load_session_title("fallback").as_deref(),
        Some("Explicit title")
    );
    assert_eq!(
        SessionStore::session_title(&[message(
            "user",
            "This is a scheduled run of the job “Check ParalX Chats”. Nobody is watching it run.\n\nCheck chats"
        )]),
        "Check ParalX Chats"
    );
}

#[test]
fn fallback_titles_use_heading_text_and_keep_issue_numbers() {
    assert_eq!(
        title_from_prompt("# Check ParalX Problems\nDetails"),
        "Check ParalX Problems"
    );
    assert_eq!(title_from_prompt("## Overview ##"), "Overview");
    assert_eq!(title_from_prompt("###\n#123 Follow up"), "#123 Follow up");
}

#[test]
fn pasted_titles_are_unwrapped_before_first_line_and_truncation() {
    let body = "\n## Build a Chess MCP Server in Rust\n\nImplement the server.";
    let wrapped = format!("<!--PASTE:{}:{body}-->", body.chars().count());
    let history = vec![message("user", &wrapped), message("assistant", "done")];
    assert_eq!(
        SessionStore::session_title(&history),
        "Build a Chess MCP Server in Rust"
    );
    assert_eq!(
        history[0].content, wrapped,
        "input folding must remain intact"
    );

    let root = tempfile::tempdir().unwrap();
    let store = SessionStore::new(root.path());
    store.save_session_history("paste", &history);
    flush_history();
    let path = store.session_dir("paste").join(HISTORY_FILE);
    assert_eq!(
        store.load_session_meta(&path).unwrap().title,
        "Build a Chess MCP Server in Rust"
    );

    let long = "棋".repeat(60);
    let history = vec![message("user", &format!("<!--PASTE:60:{long}-->"))];
    assert_eq!(
        SessionStore::session_title(&history),
        format!("{}...", "棋".repeat(29))
    );
}

#[test]
fn persisted_truncated_paste_titles_are_readable() {
    let root = tempfile::tempdir().unwrap();
    let store = SessionStore::new(root.path());
    store.save_session_title("old", "<!--PASTE:1937:Build a Chess MCP...");
    assert_eq!(
        store.load_session_title("old").as_deref(),
        Some("Build a Chess MCP...")
    );
    assert_eq!(
        unwrap_title_paste_markers("Review <!--PASTE:4:this--> please"),
        "Review this please"
    );
    assert_eq!(unwrap_title_paste_markers("<!--PASTE:1937"), "Pasted text");
}

#[test]
fn resumed_history_rebuilds_from_the_persisted_compaction_anchor() {
    use rustcode_core::{CompactionBoundary, CompactionEntry, ToolCallRef};

    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let retained_call =
        ChatMessage::new("assistant", "inspect recent module").with_tool_calls(vec![ToolCallRef {
            id: "call-recent".to_string(),
            name: "view_file".to_string(),
            arguments: "{\"path\":\"src/recent.rs\"}".to_string(),
        }]);
    let summary = ChatMessage::new("system", "[Session History Summary]\nprior facts")
        .with_compaction_boundary(CompactionBoundary {
            version: 1,
            summary: "prior facts".to_string(),
            first_retained_entry: Some(CompactionEntry::from_message(&retained_call)),
            history_archive: None,
        });
    let retained_result = ChatMessage::new("tool", "view_file: recent contents")
        .answering(Some("call-recent".to_string()));
    let history = vec![
        message("user", "old summarized request"),
        summary,
        message("assistant", "stale entry from an interrupted write"),
        retained_call.clone(),
        retained_result.clone(),
    ];

    store.save_session_history("resume", &history);
    flush_history();

    let resumed = store.load_session_history_direct("resume");
    assert_eq!(resumed.len(), 3);
    assert_eq!(resumed[1], retained_call);
    assert_eq!(resumed[2], retained_result);
    assert!(
        resumed
            .iter()
            .all(|entry| !entry.content.contains("old summarized")
                && !entry.content.contains("stale entry"))
    );
}

#[test]
fn image_cache_uses_session_scoped_json_file() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let cache = HashMap::from([(String::from("hash"), String::from("result"))]);
    store.save_session_image_cache("abc", &cache);
    assert_eq!(store.load_session_image_cache("abc"), cache);
}

#[test]
fn segment_checkpoint_round_trips_and_clears() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let checkpoint = serde_json::json!({
        "schema_version": 1,
        "session_id": "abc",
        "continuation_pending": true,
        "tool_rounds": 40,
    });
    assert!(
        store
            .load_segment_checkpoint::<serde_json::Value>("abc")
            .is_none()
    );
    store.save_segment_checkpoint("abc", &checkpoint);
    assert_eq!(
        store.load_segment_checkpoint::<serde_json::Value>("abc"),
        Some(checkpoint)
    );
    store.clear_segment_checkpoint("abc");
    assert!(
        store
            .load_segment_checkpoint::<serde_json::Value>("abc")
            .is_none()
    );
}

fn saved_history() -> Vec<ChatMessage> {
    vec![
        message("user", "legacy prompt"),
        message("assistant", "answer"),
    ]
}

fn write_history(path: &Path) {
    let history = serde_json::to_string(&saved_history()).expect("serialize history");
    std::fs::create_dir_all(path.parent().expect("history parent")).expect("parent");
    std::fs::write(path, history).expect("history");
}

#[test]
fn scratch_request_ids_create_no_folder_and_old_ones_are_pruned() {
    assert!(is_scratch_session_id("session-title-1793186210375136000"));
    assert!(is_scratch_session_id(
        "compaction-summary-1793183363393325000"
    ));
    assert!(is_scratch_session_id("recap-1791014520757450000"));
    for id in [
        "session-title-",
        "recap-",
        "recap-test",
        "session-title-test-rename-42",
        "compaction-summary-x1",
        "018d6b28-0000-7000-8000-000000000002",
    ] {
        assert!(!is_scratch_session_id(id), "{id}");
    }

    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let scratch = "session-title-1793186210375136000";
    let directory = store.ensure_session(scratch);
    assert!(!directory.exists());
    store.save_session_title(scratch, "never stored");
    assert!(!directory.exists());

    // Folders leaked by older builds are removed; a real session, a
    // scratch-named folder holding a transcript, and unrelated folders
    // stay.
    let day = root.path().join(THREADS_DIR).join("2026/10/28");
    let leaked = [
        day.join("session-title-1793186210375136000"),
        day.join("compaction-summary-1793183363393325000"),
        day.join("recap-1791014520757450000"),
    ];
    for path in &leaked {
        std::fs::create_dir_all(path.join("logs")).unwrap();
        std::fs::write(path.join(SESSION_METADATA_FILE), b"{}").unwrap();
    }
    let with_history = day.join("compaction-summary-1793183363393325001");
    std::fs::create_dir_all(&with_history).unwrap();
    std::fs::write(with_history.join(HISTORY_FILE), b"[]").unwrap();
    let unrelated = day.join("session-title-notes");
    std::fs::create_dir_all(&unrelated).unwrap();
    let real = store.ensure_session("018d6b28-0000-7000-8000-000000000002");

    assert_eq!(store.prune_scratch_session_dirs(), 3);
    assert!(leaked.iter().all(|path| !path.exists()));
    assert!(with_history.exists());
    assert!(unrelated.exists());
    assert!(real.exists());
}

#[test]
fn yolo_is_recorded_in_session_metadata() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let id = "018d6b28-0000-7000-8000-000000000002";

    store.ensure_session(id);
    assert_eq!(store.load_session_yolo(id), None);
    store.save_session_yolo(id, true).expect("record yolo");
    assert_eq!(store.load_session_yolo(id), Some(true));
    store.save_session_yolo(id, false).expect("record yolo off");
    assert_eq!(store.load_session_yolo(id), Some(false));
    let metadata = store.load_session_metadata(id).expect("metadata");
    assert_eq!(metadata.id, id);
    assert_eq!(metadata.schema_version, SESSION_METADATA_SCHEMA_VERSION);

    // A session directory without metadata gains it on the first save.
    let fresh = "018d6b28-0000-7000-8000-000000000003";
    store.save_session_yolo(fresh, true).expect("record yolo");
    assert_eq!(store.load_session_yolo(fresh), Some(true));
    assert!(store.save_session_yolo("../escape", true).is_err());
}

#[test]
fn a_title_the_user_chose_is_recorded_and_old_metadata_reads_as_automatic() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let id = "018d6b28-0000-7000-8000-000000000005";

    // Metadata written before the field existed reads as an automatic title.
    let dir = store.ensure_session(id);
    std::fs::write(
        dir.join(SESSION_METADATA_FILE),
        format!(
            r#"{{"schema_version":{SESSION_METADATA_SCHEMA_VERSION},"id":"{id}","created_at_ms":1,"yolo":true}}"#
        ),
    )
    .unwrap();
    assert!(!store.session_user_titled(id));

    store.mark_session_user_titled(id).expect("mark");
    assert!(store.session_user_titled(id));
    // The rest of the record is kept, and the flag survives another write.
    store.save_session_yolo(id, false).expect("record yolo");
    assert!(store.session_user_titled(id));
    assert_eq!(store.load_session_yolo(id), Some(false));
    // An automatic title writes no field at all.
    let fresh = "018d6b28-0000-7000-8000-000000000006";
    store.save_session_yolo(fresh, true).expect("record yolo");
    let raw =
        std::fs::read_to_string(store.session_dir(fresh).join(SESSION_METADATA_FILE)).unwrap();
    assert!(!raw.contains("user_titled"), "{raw}");
}

#[test]
fn model_and_effort_are_recorded_beside_yolo() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let id = "018d6b28-0000-7000-8000-000000000004";

    assert_eq!(store.load_session_model(id), None);
    let model = SessionModel {
        profile: "deep".into(),
        reasoning_effort: Some("high".into()),
        fast: true,
    };
    store
        .save_session_model(id, model.clone())
        .expect("record model");
    store.save_session_yolo(id, true).expect("record yolo");
    assert_eq!(store.load_session_model(id), Some(model));
    assert_eq!(store.load_session_yolo(id), Some(true));
    assert!(
        store
            .save_session_model(
                "../escape",
                SessionModel {
                    profile: "x".into(),
                    reasoning_effort: None,
                    fast: false,
                }
            )
            .is_err()
    );
}

#[test]
fn the_starting_thread_is_recorded_in_session_metadata() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let id = "018d6b28-0000-7000-8000-000000000006";

    assert_eq!(store.load_session_parent(id), None);
    let parent = SessionParent {
        id: Some("018d6b28-0000-7000-8000-000000000007".into()),
        title: Some("Research the sidebar".into()),
        relationship: Some(SessionRelationship::Fork),
    };
    store
        .save_session_parent(id, parent.clone())
        .expect("record parent");
    store.save_session_yolo(id, true).expect("record yolo");
    assert_eq!(store.load_session_parent(id), Some(parent));
    // The rest of the metadata survives the write.
    assert_eq!(store.load_session_yolo(id), Some(true));
    // A title-only record is what the one-time pass leaves for an old thread.
    let unknown = SessionParent {
        id: None,
        title: Some("my orchestrator app".into()),
        relationship: None,
    };
    store
        .save_session_parent(id, unknown.clone())
        .expect("record parent");
    assert_eq!(store.load_session_parent(id), Some(unknown.clone()));
    // A record from before the relationship existed is a delegate.
    assert_eq!(unknown.relationship(), SessionRelationship::Delegate);
}

#[test]
fn a_relationship_round_trips_and_an_unknown_one_is_kept() {
    for relationship in [
        SessionRelationship::Delegate,
        SessionRelationship::Fork,
        SessionRelationship::SideChat,
    ] {
        let parent = SessionParent {
            id: Some("p".into()),
            title: None,
            relationship: Some(relationship),
        };
        let text = serde_json::to_string(&parent).unwrap();
        assert!(text.contains(relationship.as_str()), "{text}");
        assert_eq!(
            serde_json::from_str::<SessionParent>(&text).unwrap(),
            parent
        );
        assert_eq!(
            SessionRelationship::parse(relationship.as_str()),
            Some(relationship)
        );
    }
    // An old record has no relationship key at all.
    let old: SessionParent = serde_json::from_str(r#"{"id":"p"}"#).unwrap();
    assert_eq!(old.relationship, None);
    // A later release's name does not make the whole thread's metadata unreadable.
    let later: SessionParent =
        serde_json::from_str(r#"{"id":"p","relationship":"mirror"}"#).unwrap();
    assert_eq!(later.relationship(), SessionRelationship::Other);
    assert_eq!(SessionRelationship::parse("mirror"), None);
}

#[test]
fn last_compaction_is_recorded_beside_the_model() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let id = "018d6b28-0000-7000-8000-000000000005";

    assert_eq!(store.load_session_compaction(id), None);
    let compaction = SessionCompaction {
        count: 2,
        trigger: "manual".into(),
        mode: "ai_summary".into(),
        before_tokens: 161_495,
        after_tokens: 4_210,
        messages_considered: 116,
        at_ms: 1_800_000_000_000,
    };
    store.save_session_yolo(id, true).expect("record yolo");
    store
        .save_session_compaction(id, compaction.clone())
        .expect("record compaction");
    assert_eq!(store.load_session_compaction(id), Some(compaction));
    assert_eq!(store.load_session_yolo(id), Some(true));
}

#[test]
fn external_parent_without_an_assistant_reply_stays_discoverable() {
    let root = tempfile::tempdir().unwrap();
    let store = SessionStore::new(root.path());
    let id = next_session_id();
    let directory = store.ensure_session(&id);
    std::fs::write(
        directory.join("harness.json"),
        r#"{"harness":"claude-code"}"#,
    )
    .unwrap();
    store.save_session_history(&id, &vec![ChatMessage::new("user", "Continue")]);
    flush_history();
    let child = next_session_id();
    let parent = SessionParent {
        id: Some(id.clone()),
        title: None,
        relationship: Some(SessionRelationship::Delegate),
    };
    store.save_session_parent(&child, parent.clone()).unwrap();
    store.save_session_history(
        &child,
        &vec![
            ChatMessage::new("user", "Delegate task"),
            ChatMessage::new("assistant", "Working"),
        ],
    );
    flush_history();
    let reopened = SessionStore::new(root.path());
    let listed = reopened.list_sessions_in_scope(10, &SessionScope::All).0;
    assert!(
        listed
            .iter()
            .any(|meta| SessionStore::session_id_from_path(&meta.path).as_deref() == Some(&id))
    );
    assert_eq!(reopened.load_session_parent(&child), Some(parent));
}

#[test]
fn canonical_layout_is_date_partitioned_and_metadata_is_versioned() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let id = "018d6b28-0000-7000-8000-000000000001";

    let expected_date = session_date_parts(id).expect("UUIDv7 timestamp");
    let directory = store.ensure_session(id);
    assert_eq!(
        directory,
        root.path()
            .join(THREADS_DIR)
            .join(format!("{:04}", expected_date.0))
            .join(format!("{:02}", expected_date.1))
            .join(format!("{:02}", expected_date.2))
            .join(id)
    );
    let metadata: SessionMetadata = serde_json::from_str(
        &std::fs::read_to_string(directory.join(SESSION_METADATA_FILE)).expect("metadata"),
    )
    .expect("valid metadata");
    assert_eq!(
        SessionStore::session_id_from_path(&directory.join(HISTORY_FILE)).as_deref(),
        Some(id)
    );
    assert_eq!(metadata.schema_version, SESSION_METADATA_SCHEMA_VERSION);
    assert_eq!(metadata.id, id);
}

#[test]
fn legacy_directories_and_flat_files_are_discovered_and_sorted() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let sessions = root.path().join(THREADS_DIR);
    write_history(&sessions.join("1704067200000").join(HISTORY_FILE));
    write_history(&sessions.join("1704153600000.json"));

    let paths = store.sorted_session_paths();
    assert_eq!(paths.len(), 2);
    assert_eq!(
        SessionStore::session_id_from_path(&paths[0]).as_deref(),
        Some("1704153600000")
    );
    assert_eq!(
        SessionStore::session_id_from_path(&paths[1]).as_deref(),
        Some("1704067200000")
    );
    assert_eq!(
        store
            .session_meta_by_id("1704067200000")
            .expect("legacy directory")
            .message_count,
        2
    );
    assert_eq!(
        store
            .session_meta_by_id("1704153600000")
            .expect("legacy flat file")
            .message_count,
        2
    );
}

/// Before the startup migration renames `sessions/` to `threads/`, the
/// store keeps reading the old folder; once `threads/` exists it wins.
#[test]
fn the_store_reads_the_legacy_sessions_folder_until_threads_exists() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    assert_eq!(store.threads_dir(), root.path().join(THREADS_DIR));

    std::fs::create_dir_all(root.path().join(LEGACY_SESSIONS_DIR)).expect("legacy");
    assert_eq!(store.threads_dir(), root.path().join(LEGACY_SESSIONS_DIR));
    let id = "1704067200000";
    write_history(&store.canonical_session_dir(id).join(HISTORY_FILE));
    assert!(root.path().join(LEGACY_SESSIONS_DIR).join("2024").exists());
    assert!(!store.load_session_history_direct(id).is_empty());

    std::fs::rename(
        root.path().join(LEGACY_SESSIONS_DIR),
        root.path().join(THREADS_DIR),
    )
    .expect("rename");
    assert_eq!(store.threads_dir(), root.path().join(THREADS_DIR));
    assert!(!store.load_session_history_direct(id).is_empty());
    assert_eq!(
        SessionStore::session_id_from_path(&store.canonical_session_dir(id).join(HISTORY_FILE))
            .as_deref(),
        Some(id)
    );
}

#[test]
fn migration_supports_dry_run_is_idempotent_and_preserves_tree() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let legacy = root.path().join(THREADS_DIR).join("1704067200000");
    write_history(&legacy.join(HISTORY_FILE));
    std::fs::create_dir_all(legacy.join("sandbox")).expect("sandbox");
    std::fs::create_dir_all(legacy.join("artifacts")).expect("artifacts");
    std::fs::create_dir_all(legacy.join("subagents").join("agent-1")).expect("subagent");
    std::fs::write(legacy.join("artifacts").join("result.txt"), "artifact").expect("artifact");
    let flat = root.path().join(THREADS_DIR).join("1704153600000.json");
    write_history(&flat);

    let dry_run = store.migrate_legacy_sessions(true);
    assert_eq!(dry_run.found, 2);
    assert_eq!(dry_run.migrated, 2);
    assert!(!store.canonical_session_dir("1704067200000").exists());
    assert!(legacy.exists());
    assert!(flat.exists());

    let applied = store.migrate_legacy_sessions(false);
    assert_eq!(applied.migrated, 2);
    assert!(
        store
            .canonical_session_dir("1704067200000")
            .join("artifacts/result.txt")
            .exists()
    );
    assert!(
        store
            .canonical_session_dir("1704067200000")
            .join(SESSION_METADATA_FILE)
            .exists()
    );
    assert!(!legacy.exists());
    assert!(!flat.exists());

    let repeated = store.migrate_legacy_sessions(false);
    assert_eq!(repeated.found, 0);
    assert_eq!(repeated.migrated, 0);
}

#[test]
fn migration_does_not_overwrite_a_destination_collision() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let id = "1704067200000";
    let legacy = root.path().join(THREADS_DIR).join(id);
    write_history(&legacy.join(HISTORY_FILE));
    let destination = store.canonical_session_dir(id);
    write_history(&destination.join(HISTORY_FILE));
    std::fs::write(destination.join("sentinel.txt"), "keep").expect("sentinel");

    let report = store.migrate_legacy_sessions(false);
    assert_eq!(report.found, 1);
    assert_eq!(report.skipped, 1);
    assert!(legacy.exists());
    assert_eq!(
        std::fs::read_to_string(destination.join("sentinel.txt")).expect("sentinel"),
        "keep"
    );
}

#[test]
fn migration_preserves_artifact_only_legacy_sessions() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let legacy = root.path().join(THREADS_DIR).join("1704240000000");
    std::fs::create_dir_all(legacy.join("sandbox")).expect("sandbox");
    std::fs::create_dir_all(legacy.join("artifacts")).expect("artifacts");
    std::fs::write(legacy.join("sandbox/state.txt"), "preserve").expect("sandbox file");

    let report = store.migrate_legacy_sessions(false);
    assert_eq!(report.found, 1);
    assert_eq!(report.migrated, 1);
    assert!(!legacy.exists());
    let destination = store.canonical_session_dir("1704240000000");
    assert_eq!(
        std::fs::read_to_string(destination.join("sandbox/state.txt")).expect("migrated file"),
        "preserve"
    );
    assert!(destination.join(SESSION_METADATA_FILE).exists());
    assert!(destination.join("logs").is_dir());
}

#[test]
fn legacy_workspace_paths_remain_under_the_legacy_directory() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let id = "1704067200000";
    let legacy = root.path().join(THREADS_DIR).join(id);
    write_history(&legacy.join(HISTORY_FILE));

    assert_eq!(store.get_active_session_dir(id), legacy);
    assert_eq!(
        store.get_active_session_sandbox_dir(id),
        legacy.join("sandbox")
    );
    assert_eq!(
        store.get_active_session_artifacts_dir(id),
        legacy.join("artifacts")
    );
    assert_eq!(
        store
            .get_active_session_dir(id)
            .join("subagents")
            .join("agent-7"),
        legacy.join("subagents/agent-7")
    );
}

#[test]
fn checked_restore_reads_one_transcript_without_listing_and_rejects_bad_data() {
    use crate::history_io::read_metrics;
    let root = tempfile::tempdir().unwrap();
    let store = SessionStore::new(root.path());
    let id = "checked-restore";
    let path = store.ensure_session(id).join("history.json");
    assert!(store.read_session_history(id).unwrap().is_empty());
    assert!(store.read_session_history("../escape").is_err());
    let history = [message("user", "interrupted")];
    std::fs::write(&path, serde_json::to_vec(&history).unwrap()).unwrap();
    read_metrics::reset();
    assert_eq!(
        store.read_session_history(id).unwrap()[0].content,
        "interrupted"
    );
    let profile = read_metrics::snapshot();
    assert_eq!((profile.transcript_reads, profile.directory_scans), (1, 0));
    std::fs::write(&path, "broken").unwrap();
    assert_eq!(
        store.read_session_history(id).unwrap_err().kind(),
        std::io::ErrorKind::InvalidData
    );
}

#[test]
fn load_session_at_reads_transcript_once_without_directory_scans() {
    use crate::history_io::read_metrics;
    let root = tempfile::tempdir().unwrap();
    let store = SessionStore::new(root.path());
    let id = "single-read-session";
    let path = store.ensure_session(id).join("history.json");
    let history = [
        message("user", "find the latency hotspot"),
        message("assistant", "listed_threads was reading every transcript"),
    ];
    std::fs::write(&path, serde_json::to_vec(&history).unwrap()).unwrap();
    store.save_session_title(id, "Latency hotspot");

    read_metrics::reset();
    let meta_before = store.session_meta_by_id(id).unwrap();
    let history_before = store.load_session_file(&meta_before.path);
    let before_profile = read_metrics::snapshot();
    assert_eq!(before_profile.transcript_reads, 2);
    assert!(before_profile.directory_scans > 0);

    read_metrics::reset();
    let (meta_after, history_after) = store.load_session_at(&path).unwrap();
    let after_profile = read_metrics::snapshot();
    assert_eq!(
        (
            after_profile.transcript_reads,
            after_profile.directory_scans
        ),
        (1, 0)
    );
    assert_eq!(meta_after.title, meta_before.title);
    assert_eq!(meta_after.when, meta_before.when);
    assert_eq!(meta_after.message_count, meta_before.message_count);
    assert_eq!(meta_after.path, meta_before.path);
    assert_eq!(meta_after.workspace_cwd, meta_before.workspace_cwd);
    assert_eq!(history_after.len(), history_before.len());
    assert_eq!(history_after[0].content, history_before[0].content);
    assert_eq!(history_after[1].content, history_before[1].content);

    let incomplete_id = "incomplete-session";
    let incomplete_path = store.ensure_session(incomplete_id).join("history.json");
    std::fs::write(
        &incomplete_path,
        serde_json::to_vec(&[message("user", "only user")]).unwrap(),
    )
    .unwrap();
    assert!(store.load_session_at(&incomplete_path).is_none());
}

#[test]
fn session_history_paths_lists_sessions_without_reading_transcripts() {
    use crate::history_io::read_metrics;
    let root = tempfile::tempdir().unwrap();
    let store = SessionStore::new(root.path());
    for index in 0..16 {
        let id = format!("index-session-{index:02}");
        let path = store.ensure_session(&id).join("history.json");
        let history = [
            message("user", &format!("question {index}")),
            message("assistant", &format!("answer {index}")),
        ];
        std::fs::write(&path, serde_json::to_vec(&history).unwrap()).unwrap();
    }

    read_metrics::reset();
    let listed_before = store.list_sessions();
    let before = read_metrics::snapshot();
    assert_eq!(listed_before.len(), 16);
    assert_eq!(before.transcript_reads, 16);
    assert!(before.transcript_bytes > 0);

    read_metrics::reset();
    let listed_after = store.session_history_paths();
    let after = read_metrics::snapshot();
    assert_eq!(listed_after.len(), 16);
    assert_eq!(after.transcript_reads, 0);
    assert_eq!(after.file_reads, 0);
    assert_eq!(after.file_bytes, 0);
}
