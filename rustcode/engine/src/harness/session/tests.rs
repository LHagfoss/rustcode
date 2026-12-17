//! Unit tests for external harness session helpers, launch env, and live usage.

mod harness_title_tests {
    use super::super::helpers::without_harness_title;
    use agent_client_protocol::schema::v1::SessionInfoUpdate;
    use agent_client_protocol::schema::v1::SessionUpdate;

    #[test]
    fn a_harness_title_does_not_rename_the_thread() {
        let titled = SessionUpdate::SessionInfoUpdate(SessionInfoUpdate::new().title("Fixing CI"));
        assert!(without_harness_title(titled).is_none());

        let with_meta =
            SessionUpdate::SessionInfoUpdate(SessionInfoUpdate::new().title("Reading files").meta(
                serde_json::Map::from_iter([("k".to_owned(), serde_json::json!(1))]),
            ));
        let Some(SessionUpdate::SessionInfoUpdate(kept)) = without_harness_title(with_meta) else {
            panic!("the meta goes on");
        };
        assert!(kept.title.is_undefined());
        assert!(kept.meta.is_some());

        let other = SessionUpdate::SessionInfoUpdate(SessionInfoUpdate::new());
        assert!(without_harness_title(other).is_some());
    }
}

mod launch_tests {
    use super::super::adapter::launch_env;
    use super::super::helpers::{prompt_text, unsupported_option};
    use super::super::{ExternalSession, StartOptions, test_support};
    use crate::harness::HarnessKind;
    use agent_client_protocol::schema::v1::{ContentBlock, SessionUpdate, TextContent};

    #[test]
    fn a_refused_model_change_names_the_harness_not_the_computer() {
        let said = unsupported_option(
            "Gemini CLI",
            "model",
            "unknown config option 'model'".into(),
        );
        assert!(said.starts_with("Gemini CLI does not let a running thread change its model"));
        // Any other refusal is the harness's own words.
        assert_eq!(
            unsupported_option("Codex", "model", "rate limited".into()),
            "rate limited"
        );
    }

    #[test]
    fn a_prompt_reads_an_unkept_image_as_image() {
        let prompt = [
            ContentBlock::Text(TextContent::new("look")),
            ContentBlock::Image(agent_client_protocol::schema::v1::ImageContent::new(
                "",
                "image/png",
            )),
        ];
        assert_eq!(prompt_text(&prompt), "look\n[image]");
    }
    use crate::harness::config::HarnessAccount;

    fn account(harness: &str, dir: &str) -> HarnessAccount {
        HarnessAccount {
            id: "paral-2".to_owned(),
            harness: harness.to_owned(),
            name: Some("Paral 2".to_owned()),
            config_dir: dir.to_owned(),
        }
    }

    fn session_update(value: serde_json::Value) -> SessionUpdate {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn a_claude_compaction_tool_call_becomes_a_compaction_row() {
        let update = session_update(serde_json::json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "compact-1",
            "status": "completed",
            "rawOutput": {
                "trigger": "manual",
                "preTokens": 120_000,
                "postTokens": 18_000,
                "durationMs": 2_400,
            },
            "_meta": {"claudeCode": {"toolName": "compact"}},
        }));
        let row = ExternalSession::harness_compaction(&update, "thread-1", "claude-code", false)
            .expect("a terminal compaction is recorded");
        assert_eq!(row.thread_id, "thread-1");
        assert_eq!(row.harness.as_deref(), Some("claude-code"));
        assert_eq!(row.trigger, "manual");
        assert_eq!(row.mode.as_deref(), Some("harness_summary"));
        assert_eq!(row.tokens_before, Some(120_000));
        assert_eq!(row.tokens_after, Some(18_000));
        assert_eq!(row.duration_ms, Some(2_400));
        assert_eq!(row.external_id.as_deref(), Some("compact-1"));
        assert!(row.success);

        // Claude's automatic pass and the adapter's idle compaction keep
        // their distinct triggers.
        let automatic = session_update(serde_json::json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "compact-2",
            "title": "Compact conversation",
            "status": "completed",
            "rawOutput": {"trigger": "automatic"},
        }));
        let row = ExternalSession::harness_compaction(&automatic, "thread-1", "claude-code", false)
            .expect("the title is enough");
        assert_eq!(row.trigger, "harness_auto");
        let idle = session_update(serde_json::json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "compact-3",
            "status": "completed",
            "rawOutput": {"trigger": "idle"},
            "_meta": {"claudeCode": {"toolName": "compact"}},
        }));
        assert_eq!(
            ExternalSession::harness_compaction(&idle, "thread-1", "claude-code", false)
                .unwrap()
                .trigger,
            "cache_expiry"
        );
    }

    #[test]
    fn the_adapters_air_compaction_facts_are_a_row() {
        // The newer adapter: the call starts with an empty marker, completes
        // with a bare status, then sends its facts in an update of their own.
        let started = session_update(serde_json::json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "compact-9",
            "title": "Compact conversation",
            "kind": "think",
            "status": "in_progress",
            "_meta": {"jetbrains": {"air": {"version": 1, "contextCompaction": {"version": 1}}}},
        }));
        assert!(
            ExternalSession::harness_compaction(&started, "thread-1", "claude-code", false)
                .is_none()
        );
        let facts = session_update(serde_json::json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "compact-9",
            "_meta": {"jetbrains": {"air": {"contextCompaction": {
                "version": 1,
                "trigger": "manual",
                "preTokens": 213_555,
                "postTokens": 14_247,
                "durationMs": 36_972,
            }}}},
        }));
        let row = ExternalSession::harness_compaction(&facts, "thread-1", "claude-code", false)
            .expect("the facts update is the row");
        assert_eq!(row.trigger, "manual");
        assert_eq!(row.tokens_before, Some(213_555));
        assert_eq!(row.tokens_after, Some(14_247));
        assert_eq!(row.duration_ms, Some(36_972));
        assert_eq!(row.external_id.as_deref(), Some("compact-9"));
        assert!(row.success);
    }

    #[test]
    fn a_compaction_still_running_or_another_tool_is_not_a_row() {
        let running = session_update(serde_json::json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "compact-1",
            "title": "Compact conversation",
            "status": "in_progress",
        }));
        assert!(
            ExternalSession::harness_compaction(&running, "thread-1", "claude-code", false)
                .is_none()
        );
        let other = session_update(serde_json::json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call-1",
            "title": "Read file",
            "status": "completed",
        }));
        assert!(
            ExternalSession::harness_compaction(&other, "thread-1", "claude-code", false).is_none()
        );
        let text = session_update(serde_json::json!({
            "sessionUpdate": "agent_message_chunk",
            "content": {"type": "text", "text": "done"},
        }));
        assert!(
            ExternalSession::harness_compaction(&text, "thread-1", "claude-code", false).is_none()
        );
    }

    #[test]
    fn a_failed_manual_compact_without_a_trigger_is_manual_with_its_reason() {
        // What the adapter sends when `/compact` has nothing to compact: a
        // failed call with the error and no trigger, tokens or duration.
        let failed = session_update(serde_json::json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "compact-4",
            "status": "failed",
            "content": [{"type": "content", "content": {
                "type": "text",
                "text": "Compaction failed: Not enough messages to compact.",
            }}],
            "rawOutput": {"error": "Not enough messages to compact."},
            "_meta": {"claudeCode": {"toolName": "compact"}},
        }));
        let row = ExternalSession::harness_compaction(&failed, "thread-1", "claude-code", true)
            .expect("a failed compaction is recorded");
        assert_eq!(row.trigger, "manual");
        assert!(!row.success);
        assert_eq!(row.error_kind.as_deref(), Some("nothing_to_compact"));
        assert_eq!(row.tokens_before, None);

        // Outside a `/compact` turn the same report stays automatic, and the
        // error read from the content alone is a short code.
        let content_only = session_update(serde_json::json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "compact-5",
            "title": "Compact conversation",
            "status": "failed",
            "content": [{"type": "content", "content": {
                "type": "text",
                "text": "Compaction failed: API Error: 529 Overloaded",
            }}],
        }));
        let row =
            ExternalSession::harness_compaction(&content_only, "thread-1", "claude-code", false)
                .unwrap();
        assert_eq!(row.trigger, "harness_auto");
        assert_eq!(row.error_kind.as_deref(), Some("api_error_529_overloaded"));

        // A trigger the harness did report wins over the prompt.
        let automatic = session_update(serde_json::json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "compact-6",
            "status": "failed",
            "rawOutput": {"trigger": "automatic"},
            "_meta": {"claudeCode": {"toolName": "compact"}},
        }));
        let row = ExternalSession::harness_compaction(&automatic, "thread-1", "claude-code", true)
            .unwrap();
        assert_eq!(row.trigger, "harness_auto");
        assert_eq!(row.error_kind.as_deref(), Some("harness_failed"));
    }

    #[test]
    fn an_account_launch_sets_its_directory_and_drops_ambient_keys() {
        let harness = test_support::harness("claude-code", HarnessKind::Acp);
        let options = StartOptions {
            account: Some(account("claude-code", "/tmp/claude-paral-2")),
            ..Default::default()
        };
        let (env, remove) = launch_env(&harness, &options);
        assert_eq!(
            env,
            vec![(
                "CLAUDE_CONFIG_DIR".to_owned(),
                "/tmp/claude-paral-2".to_owned()
            )]
        );
        for name in [
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "CLAUDE_CODE_OAUTH_TOKEN",
        ] {
            assert!(remove.contains(&name), "{name} must not reach the child");
        }
        assert!(
            remove.iter().all(|name| *name != "HOME"),
            "HOME stays: the macOS Keychain login needs it"
        );
    }

    #[test]
    fn the_default_login_account_sets_no_config_dir() {
        let Some(home) = std::env::var_os("HOME").map(std::path::PathBuf::from) else {
            return;
        };
        let harness = test_support::harness("claude-code", HarnessKind::Acp);
        let options = StartOptions {
            account: Some(account(
                "claude-code",
                &home.join(".claude").to_string_lossy(),
            )),
            ..Default::default()
        };
        let (env, remove) = launch_env(&harness, &options);
        assert!(
            env.is_empty(),
            "the Mac's own login keeps CLAUDE_CONFIG_DIR unset"
        );
        assert!(
            remove.contains(&"CLAUDE_CONFIG_DIR"),
            "an inherited CLAUDE_CONFIG_DIR must be dropped"
        );
        for name in [
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "CLAUDE_CODE_OAUTH_TOKEN",
        ] {
            assert!(remove.contains(&name), "{name} must not reach the child");
        }
    }

    #[test]
    fn a_codex_account_launch_sets_its_home_and_drops_ambient_keys() {
        let harness = test_support::harness("codex", HarnessKind::Codex);
        let options = StartOptions {
            account: Some(account("codex", "/tmp/codex-paral")),
            ..Default::default()
        };
        let (env, remove) = launch_env(&harness, &options);
        assert_eq!(
            env,
            vec![("CODEX_HOME".to_owned(), "/tmp/codex-paral".to_owned())]
        );
        for name in ["OPENAI_API_KEY", "CODEX_API_KEY"] {
            assert!(remove.contains(&name), "{name} must not reach the child");
        }
        assert!(
            !remove.contains(&"CLAUDE_CONFIG_DIR"),
            "a Codex account says nothing about Claude Code's variable"
        );
        assert!(
            remove.iter().all(|name| *name != "HOME"),
            "HOME stays: a login may still read it"
        );
    }

    #[test]
    fn a_codex_account_on_the_default_home_sets_no_variable() {
        let Some(home) = std::env::var_os("HOME").map(std::path::PathBuf::from) else {
            return;
        };
        let harness = test_support::harness("codex", HarnessKind::Codex);
        let options = StartOptions {
            account: Some(account("codex", &home.join(".codex").to_string_lossy())),
            ..Default::default()
        };
        let (env, remove) = launch_env(&harness, &options);
        assert!(env.is_empty(), "~/.codex runs with no CODEX_HOME at all");
        assert!(
            remove.contains(&"CODEX_HOME"),
            "an inherited CODEX_HOME must be dropped"
        );
        for name in ["OPENAI_API_KEY", "CODEX_API_KEY"] {
            assert!(remove.contains(&name), "{name} must not reach the child");
        }
    }

    #[test]
    fn a_claude_account_never_sets_the_codex_home() {
        let harness = test_support::harness("claude-code", HarnessKind::Acp);
        let options = StartOptions {
            account: Some(account("claude-code", "/tmp/claude-paral-2")),
            ..Default::default()
        };
        let (env, remove) = launch_env(&harness, &options);
        assert!(
            env.iter().all(|(name, _)| name != "CODEX_HOME"),
            "one harness's variable never points at another's login"
        );
        assert!(!remove.contains(&"CODEX_HOME") && !remove.contains(&"OPENAI_API_KEY"));
    }

    #[test]
    fn no_account_launch_keeps_todays_environment() {
        let harness = test_support::harness("claude-code", HarnessKind::Acp);
        let (env, remove) = launch_env(&harness, &StartOptions::default());
        assert!(env.is_empty(), "no env change without an account");
        assert!(remove.is_empty(), "nothing removed without an account");
    }

    #[test]
    fn an_account_of_another_harness_is_ignored() {
        let harness = test_support::harness("codex", HarnessKind::Codex);
        let options = StartOptions {
            account: Some(account("claude-code", "/tmp/claude-paral-2")),
            ..Default::default()
        };
        let (env, remove) = launch_env(&harness, &options);
        assert!(env.is_empty());
        assert!(remove.is_empty());
        assert_eq!(harness.id, "codex");
    }
}

mod removed_account_tests {
    use crate::harness::HarnessKind;
    use crate::harness::store::HarnessRecord;
    use agent_client_protocol::schema::v1::{ContentBlock, TextContent};

    #[tokio::test]
    async fn a_prompt_on_a_removed_account_errors_without_starting() {
        let harness = super::super::test_support::harness("claude-code", HarnessKind::Acp);
        let mut record = HarnessRecord::new("claude-code", std::env::temp_dir());
        record.account = Some("removed-login".to_owned());
        let thread = super::super::test_support::with_record(&harness, record, None);
        let error = thread
            .session
            .prompt(vec![ContentBlock::Text(TextContent::new(
                "hello".to_owned(),
            ))])
            .await
            .unwrap_err();
        assert!(
            error.contains("unknown claude-code account 'removed-login'"),
            "{error}"
        );
        assert!(
            thread.session.history().is_empty(),
            "the failed start recorded nothing and started no process"
        );
        assert!(
            thread.session.record().account.as_deref() == Some("removed-login"),
            "the record keeps the account, never a quiet fall back"
        );
    }
}

mod prepend_tests {
    use super::super::prepend_text;
    use agent_client_protocol::schema::v1::{ContentBlock, TextContent};

    fn texts(prompt: &[ContentBlock]) -> Vec<&str> {
        prompt
            .iter()
            .filter_map(|block| match block {
                ContentBlock::Text(text) => Some(text.text.as_str()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn a_slash_command_stays_the_first_block_of_the_prompt() {
        let mut prompt = vec![ContentBlock::Text(TextContent::new("/deploy to staging"))];
        prepend_text(&mut prompt, "context".into());
        assert_eq!(texts(&prompt), ["/deploy to staging", "context"]);
    }

    #[test]
    fn other_text_comes_after_rustcodes_own() {
        let mut prompt = vec![ContentBlock::Text(TextContent::new("use deploy please"))];
        prepend_text(&mut prompt, "context".into());
        assert_eq!(texts(&prompt), ["context", "use deploy please"]);

        let mut empty = Vec::new();
        prepend_text(&mut empty, "context".into());
        assert_eq!(texts(&empty), ["context"]);
    }
}

mod mcp_fingerprint_tests {
    use super::super::McpFingerprint;

    fn server(name: &str, command: &str) -> crate::config::McpServerConfig {
        serde_json::from_value(serde_json::json!({"name": name, "command": command}))
            .expect("a stdio server")
    }

    #[test]
    fn the_same_servers_restart_nothing() {
        let servers = [server("mail", "mail-mcp"), server("rcon", "rcon-mcp")];
        assert_eq!(McpFingerprint::of(&servers), McpFingerprint::of(&servers));
    }

    #[test]
    fn a_server_added_removed_or_changed_is_a_new_list() {
        let before = McpFingerprint::of(&[server("mail", "mail-mcp")]);
        let added = McpFingerprint::of(&[server("mail", "mail-mcp"), server("rcon", "rcon-mcp")]);
        let changed = McpFingerprint::of(&[server("mail", "mail-mcp --verbose")]);
        assert_ne!(before, added);
        assert_ne!(before, changed);
        assert_ne!(added, McpFingerprint::of(&[]));
    }
}

mod live_usage_tests {
    use super::super::usage::live_usage_update;
    use crate::harness::HarnessKind;
    use std::sync::atomic::Ordering;

    #[test]
    fn a_live_usage_update_carries_the_context_and_no_totals() {
        let value = serde_json::to_value(live_usage_update(12_345, 200_000)).unwrap();
        assert_eq!(value["sessionUpdate"], "usage_update");
        assert_eq!(value["used"], 12_345);
        assert_eq!(value["size"], 200_000);
        let meta = &value["_meta"]["rustcode"];
        assert_eq!(meta["kind"], "usage");
        assert_eq!(meta["version"], crate::acp::usage::USAGE_META_VERSION);
        assert_eq!(meta["estimated"], false);
        assert_eq!(
            crate::data_store::totals(&value),
            None,
            "no token totals ride along: the turn row still reads them from the log"
        );
    }

    #[tokio::test]
    async fn only_a_harness_whose_usage_lives_in_its_log_is_polled() {
        let log_based = crate::harness_usage::log_based;
        assert!(log_based("pi") && log_based("claude-code"));
        assert!(!log_based("codex"), "codex reports its usage over ACP");
        let harness = super::super::test_support::harness("codex", HarnessKind::Codex);
        let thread = super::super::test_support::thread(&harness, None);
        let poll = thread.session.spawn_live_usage();
        assert!(
            !poll.handle().load(Ordering::Acquire),
            "nothing to poll, so nothing is spawned"
        );
    }

    #[tokio::test]
    async fn the_poll_stops_when_the_turn_ends() {
        let harness = super::super::test_support::harness("claude-code", HarnessKind::Acp);
        let thread = super::super::test_support::thread(&harness, None);
        let poll = thread.session.spawn_live_usage();
        let flag = poll.handle();
        assert!(flag.load(Ordering::Acquire), "a log-based turn is polled");
        // What a finished, cancelled or failed turn does to it.
        drop(poll);
        assert!(
            !flag.load(Ordering::Acquire),
            "the poll stops when the turn leaves"
        );
    }
}

#[tokio::test]
async fn stopping_background_claude_detaches_the_adapter() {
    use crate::harness::acp_child::tests::{Fake, start_thread};
    let (thread, _seen) = start_thread(
        "claude-code",
        "stop-background",
        Fake::default(),
        None,
        super::StartOptions::default(),
    )
    .await;
    thread
        .session
        .progress
        .activity(&crate::harness::background::Activity {
            state: "running",
            background: 1,
        });
    assert!(thread.session.cancel());
    assert!(!thread.session.has_adapter().await);
    assert!(!thread.session.progress.background_running());
}
