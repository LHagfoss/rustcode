use super::*;
#[test]
fn completed_shell_verification_reuses_success_until_relevant_edit() {
    let directory = tempfile::tempdir().unwrap();
    std::fs::create_dir(directory.path().join("src")).unwrap();
    std::fs::write(
        directory.path().join("Cargo.toml"),
        "[package]\nname='verification_fixture'\nversion='0.1.0'\nedition='2021'\n",
    )
    .unwrap();
    std::fs::write(
        directory.path().join("src/lib.rs"),
        "pub fn verified() {}\n",
    )
    .unwrap();
    let args = serde_json::json!({"command":"cargo check --offline", "cwd":directory.path(), "timeout_ms":30000});
    crate::tools::set_active_workspace_context(
        Some(directory.path().to_path_buf()),
        None,
        false,
        Some(crate::config::SandboxMode::Trusted),
    );
    let first = run_command_output(&args).unwrap();
    assert!(first.success, "{}", first.content);
    let stabilized = run_command_output(&args).unwrap();
    assert!(stabilized.success, "{}", stabilized.content);
    let repeated = run_command_output(&args).unwrap();
    assert!(
        repeated.success && repeated.replayed,
        "{}",
        repeated.content
    );
    assert!(repeated.content.contains("CACHED VERIFICATION"));
    std::fs::write(directory.path().join("src/lib.rs"), "pub fn broken( {\n").unwrap();
    let changed = run_command_output(&args).unwrap();
    assert!(!changed.success && !changed.replayed, "{}", changed.content);
    crate::tools::set_active_workspace_context(None, None, false, None);
}
