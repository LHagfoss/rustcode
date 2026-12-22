use super::*;

pub(super) fn message(role: &str, content: &str) -> ChatMessage {
    ChatMessage::new(role, content)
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
    let (tree, _) = store.list_sessions_in_scope(50, &SessionScope::WorkspaceTree(project.clone()));
    assert_eq!(ids(&tree), ["301", "302", "304"]);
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
    let sessions = root.path().join(SESSIONS_DIR);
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
fn fallback_title_is_saved_once_and_explicit_titles_win() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let history = vec![message("user", "Implement reliable session titles")];

    store.save_session_title_if_absent("fallback", &history);
    assert_eq!(
        store.load_session_title("fallback").as_deref(),
        Some("Implement reliable session titles")
    );

    store.save_session_title("fallback", "Explicit title");
    store.save_session_title_if_absent("fallback", &[message("user", "Different prompt")]);
    assert_eq!(
        store.load_session_title("fallback").as_deref(),
        Some("Explicit title")
    );
}

#[test]
fn pasted_titles_are_unwrapped_before_first_line_and_truncation() {
    let body = "\n## Build a Chess MCP Server in Rust\n\nImplement the server.";
    let wrapped = format!("<!--PASTE:{}:{body}-->", body.chars().count());
    let history = vec![message("user", &wrapped), message("assistant", "done")];
    assert_eq!(
        SessionStore::session_title(&history),
        "## Build a Chess MCP Server in Rust"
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
        "## Build a Chess MCP Server in Rust"
    );

    let long = "棋".repeat(60);
    let history = vec![message("user", &format!("<!--PASTE:60:{long}-->"))];
    assert_eq!(
        SessionStore::session_title(&history),
        format!("{}...", "棋".repeat(45))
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
fn canonical_layout_is_date_partitioned_and_metadata_is_versioned() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let id = "018d6b28-0000-7000-8000-000000000001";

    let expected_date = session_date_parts(id).expect("UUIDv7 timestamp");
    let directory = store.ensure_session(id);
    assert_eq!(
        directory,
        root.path()
            .join(SESSIONS_DIR)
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
    let sessions = root.path().join(SESSIONS_DIR);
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

#[test]
fn migration_supports_dry_run_is_idempotent_and_preserves_tree() {
    let root = tempfile::tempdir().expect("temp root");
    let store = SessionStore::new(root.path());
    let legacy = root.path().join(SESSIONS_DIR).join("1704067200000");
    write_history(&legacy.join(HISTORY_FILE));
    std::fs::create_dir_all(legacy.join("sandbox")).expect("sandbox");
    std::fs::create_dir_all(legacy.join("artifacts")).expect("artifacts");
    std::fs::create_dir_all(legacy.join("subagents").join("agent-1")).expect("subagent");
    std::fs::write(legacy.join("artifacts").join("result.txt"), "artifact").expect("artifact");
    let flat = root.path().join(SESSIONS_DIR).join("1704153600000.json");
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
    let legacy = root.path().join(SESSIONS_DIR).join(id);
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
    let legacy = root.path().join(SESSIONS_DIR).join("1704240000000");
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
    let legacy = root.path().join(SESSIONS_DIR).join(id);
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
