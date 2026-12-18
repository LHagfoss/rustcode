//! `rustcode doctor` — environment diagnostics with optional `--fix`.
//!
//! Checks the local harness prerequisites without network access:
//! config directory, config load, required binaries (`git`, `rg`),
//! external harnesses and their accounts, and skill directories. `--fix` creates missing directories; binaries are
//! never auto-installed (we print the install hint instead).

use std::path::PathBuf;

use crate::config::CredentialSource;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct DoctorCheck {
    pub name: &'static str,
    pub ok: bool,
    pub detail: String,
    pub fix_hint: Option<String>,
}

impl DoctorCheck {
    fn pass(name: &'static str, detail: impl Into<String>) -> Self {
        Self {
            name,
            ok: true,
            detail: detail.into(),
            fix_hint: None,
        }
    }

    fn fail(name: &'static str, detail: impl Into<String>, fix_hint: Option<String>) -> Self {
        Self {
            name,
            ok: false,
            detail: detail.into(),
            fix_hint,
        }
    }
}

fn which_binary(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
        #[cfg(windows)]
        {
            let exe = dir.join(format!("{name}.exe"));
            if exe.is_file() {
                return Some(exe);
            }
        }
    }
    None
}

fn binary_version(binary: &str, args: &[&str]) -> Option<String> {
    let output = crate::platform::command(binary).args(args).output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    text.lines().next().map(|line| line.trim().to_string())
}

fn check_binary(name: &'static str, version_args: &[&str], install_hint: &str) -> DoctorCheck {
    match which_binary(name) {
        Some(path) => {
            let detail = binary_version(name, version_args)
                .map(|v| format!("{} ({})", path.display(), v))
                .unwrap_or_else(|| path.display().to_string());
            DoctorCheck::pass(name, detail)
        }
        None => DoctorCheck::fail(name, "not found in PATH", Some(install_hint.to_string())),
    }
}

fn ensure_dir(path: &PathBuf) -> bool {
    if path.is_dir() {
        return true;
    }
    std::fs::create_dir_all(path).is_ok() && path.is_dir()
}

/// Report where each profile's credential comes from (`credential`, a
/// `env_key=NAME` or an `api_key`), where an env var resolved from (process
/// env vs login shell vs dotfile vs missing), and any `env_key` that is not a
/// variable name. Never prints values.
fn check_provider_keys(workspace: &std::path::Path) -> Vec<DoctorCheck> {
    let config = crate::config::load_config_for_workspace(workspace).2;
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for profile in &config.models {
        // A pasted secret in `env_key`, or the same secret stored in both
        // fields, is reported once per profile: naming the field and never the
        // value.
        if let Some(problem) = profile.env_key_problem() {
            out.push(DoctorCheck::fail(
                "provider-key",
                format!("profile `{}`: {}", profile.name, problem.describe()),
                Some(format!(
                    "set `env_key` for profile `{}` to the name of the environment variable \
                     holding the key (for example `OPENAI_API_KEY`), or remove it and keep \
                     `api_key` / `credential`",
                    profile.name
                )),
            ));
        }

        let source = profile.credential_source();
        let description = source.describe();
        match &source {
            CredentialSource::Credential | CredentialSource::None => out.push(DoctorCheck::pass(
                "provider-key",
                format!("profile `{}`: {description}", profile.name),
            )),
            CredentialSource::ApiKey { env: Some(name) } | CredentialSource::EnvKey(name) => {
                if seen.insert(name.clone()) {
                    out.push(env_source_check(name, &profile.name, &description));
                }
            }
            CredentialSource::ApiKey { env: None } => out.push(DoctorCheck::pass(
                "provider-key",
                format!("profile `{}`: {description}", profile.name),
            )),
        }
    }
    out
}

/// One check for an env var a profile depends on, labelled with the field that
/// named it.
fn env_source_check(env_name: &str, profile: &str, field: &str) -> DoctorCheck {
    match crate::shell_env::env_var_source(env_name) {
        crate::shell_env::EnvSource::Process => DoctorCheck::pass(
            "provider-key",
            format!("profile `{profile}`: {field}: found in process env"),
        ),
        crate::shell_env::EnvSource::LoginShell => DoctorCheck::pass(
            "provider-key",
            format!(
                "profile `{profile}`: {field}: found via login shell (exported in shell rc, not in process env)"
            ),
        ),
        crate::shell_env::EnvSource::Dotfile => DoctorCheck::pass(
            "provider-key",
            format!(
                "profile `{profile}`: {field}: found in shell dotfile (shell probe unavailable; parsed statically)"
            ),
        ),
        crate::shell_env::EnvSource::Missing => DoctorCheck::fail(
            "provider-key",
            format!("profile `{profile}`: {field}: missing"),
            Some(crate::install_hints::provider_key_hint(
                env_name,
                crate::install_hints::HOST,
            )),
        ),
    }
}

/// Run all checks. When `fix` is true, create missing config/skill
/// directories before reporting.
pub fn run_checks(fix: bool) -> Vec<DoctorCheck> {
    let mut checks = Vec::new();

    // Config directory.
    match crate::config::get_config_dir() {
        Some(dir) => {
            if dir.is_dir() {
                checks.push(DoctorCheck::pass("config-dir", dir.display().to_string()));
            } else if fix && ensure_dir(&dir) {
                checks.push(DoctorCheck::pass(
                    "config-dir",
                    format!("{} (created by --fix)", dir.display()),
                ));
            } else {
                checks.push(DoctorCheck::fail(
                    "config-dir",
                    format!("missing: {}", dir.display()),
                    Some(format!(
                        "run `rustcode doctor --fix` or `mkdir -p {}`",
                        dir.display()
                    )),
                ));
            }
        }
        None => checks.push(DoctorCheck::fail(
            "config-dir",
            "configuration directory is unavailable",
            None,
        )),
    }

    // Config load.
    let workspace = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let (api_base, model_name, _) = crate::config::load_config_for_workspace(&workspace);
    checks.extend(config_load_checks(
        &crate::config::config_load_issues(Some(&workspace)),
        &format!("model={model_name} base={api_base}"),
    ));

    // Provider API keys: report *where* each key resolved from so
    // "works in my terminal but not in rustcode" is diagnosable. Values are
    // never printed.
    checks.extend(check_provider_keys(&workspace));

    // Binaries.
    checks.push(check_binary(
        "git",
        &["--version"],
        "install git: https://git-scm.com/downloads",
    ));
    checks.push(check_binary(
        "rg",
        &["--version"],
        &format!(
            "install ripgrep: `{}`",
            crate::install_hints::host_hint(crate::install_hints::Tool::Ripgrep)
        ),
    ));

    checks.extend(collect_harness_checks());

    // Skill directories (informational; --fix creates only the one RustCode
    // owns, never the shared or workspace roots).
    for root in crate::skills::skill_roots() {
        let name = root.kind.check_name();
        if root.path.is_dir() {
            checks.push(DoctorCheck::pass(name, root.path.display().to_string()));
        } else if root.kind.is_rustcode_owned() {
            if fix && ensure_dir(&root.path) {
                checks.push(DoctorCheck::pass(
                    name,
                    format!("{} (created by --fix)", root.path.display()),
                ));
            } else {
                checks.push(DoctorCheck::fail(
                    name,
                    format!("missing: {}", root.path.display()),
                    Some("run `rustcode doctor --fix` to create it".to_string()),
                ));
            }
        } else {
            // Shared and workspace roots belong to whoever put them there.
            checks.push(DoctorCheck::pass(
                &name,
                format!("{} (not present, optional)", root.path.display()),
            ));
        }
    }
    // Skills outside the config dir are not covered by `rc config sync`, which
    // stages `<config dir>/skills` only. Warn rather than silently implying
    // they are synced.
    if crate::skills::discover_skills().iter().any(|skill| {
        !crate::config::get_config_dir()
            .map(|dir| skill.path.starts_with(dir.join("skills")))
            .unwrap_or(false)
    }) {
        checks.push(DoctorCheck::pass(
            "skills-sync",
            "some skills live outside the config dir; `rc config sync` covers \
             `<config dir>/skills` only"
                .to_string(),
        ));
    }

    checks
}

pub fn format_report(checks: &[DoctorCheck]) -> String {
    let mut out = String::from("rustcode doctor\n");
    for check in checks {
        let status = if check.ok { "ok  " } else { "FAIL" };
        out.push_str(&format!("  [{status}] {}: {}", check.name, check.detail));
        if !check.ok
            && let Some(hint) = &check.fix_hint
        {
            out.push_str(&format!("\n         hint: {hint}"));
        }
        out.push('\n');
    }
    let failures = checks.iter().filter(|c| !c.ok).count();
    if failures == 0 {
        out.push_str("All checks passed.\n");
    } else {
        out.push_str(&format!(
            "{failures} check(s) failed. Re-run with `--fix` to create missing directories.\n"
        ));
    }
    out
}

type HarnessFinding = (
    crate::harness::ResolvedHarness,
    crate::harness::detect::Detection,
);
type AccountFinding = (crate::harness::config::HarnessAccount, &'static str);

/// Every external harness of the user config, detected the way Settings ›
/// Harnesses does, and the named accounts of the enabled ones with their
/// sign-in read by the harness's own status command.
fn collect_harness_checks() -> Vec<DoctorCheck> {
    let Ok(dir) = crate::harness::config::config_dir() else {
        return Vec::new();
    };
    let (_, entries) = crate::harness::config::load_in(&dir);
    let found: Vec<HarnessFinding> = crate::harness::resolve_all(&entries)
        .into_iter()
        .filter(|harness| harness.kind != crate::harness::HarnessKind::Builtin)
        .map(|harness| {
            let detection = if harness.enabled {
                crate::harness::detect::detect(&harness)
            } else {
                crate::harness::detect::Detection::default()
            };
            (harness, detection)
        })
        .collect();
    let accounts: Vec<AccountFinding> = crate::harness::config::load_accounts_in(&dir)
        .into_iter()
        .filter(|account| {
            found
                .iter()
                .any(|(harness, _)| harness.enabled && harness.id == account.harness)
        })
        .map(|account| {
            let auth = crate::harness::detect::account_auth(&account, true);
            (account, auth)
        })
        .collect();
    harness_checks(&found, &accounts)
}

fn harness_checks(found: &[HarnessFinding], accounts: &[AccountFinding]) -> Vec<DoctorCheck> {
    let mut checks = Vec::new();
    for (harness, detection) in found {
        let known = harness.known;
        if !harness.enabled {
            checks.push(DoctorCheck::pass(
                "harness",
                format!("{}: turned off", harness.id),
            ));
            continue;
        }
        if !detection.installed {
            let program = harness.command.first().map_or("", String::as_str);
            let detail = detection
                .error
                .clone()
                .unwrap_or_else(|| format!("`{program}` not found on PATH"));
            checks.push(DoctorCheck::fail(
                "harness",
                format!("{}: {detail}", harness.id),
                known
                    .and_then(|known| known.install_hint)
                    .map(str::to_owned),
            ));
            continue;
        }
        let version = detection.version.as_deref().unwrap_or("version unknown");
        match detection.auth {
            "needs_login" => checks.push(DoctorCheck::fail(
                "harness",
                format!("{}: {version}, signed out", harness.id),
                known
                    .and_then(|known| known.login_command)
                    .map(|login| format!("run `{}` in a terminal", login.join(" "))),
            )),
            "ok" => checks.push(DoctorCheck::pass(
                "harness",
                format!("{}: {version}, signed in", harness.id),
            )),
            _ => checks.push(DoctorCheck::pass(
                "harness",
                format!("{}: {version}, sign-in not checked", harness.id),
            )),
        }
    }
    for (account, auth) in accounts {
        let label = format!(
            "{} account {} ({})",
            account.harness,
            account.display_name(),
            account.config_dir
        );
        match *auth {
            "needs_login" => checks.push(DoctorCheck::fail(
                "harness-account",
                format!("{label}: signed out"),
                crate::harness::config::account_layout(&account.harness).map(|layout| {
                    format!(
                        "run `{}={} {}` in a terminal",
                        layout.env_var,
                        account.config_dir,
                        layout.login_command.join(" ")
                    )
                }),
            )),
            "ok" => checks.push(DoctorCheck::pass(
                "harness-account",
                format!("{label}: signed in"),
            )),
            _ => checks.push(DoctorCheck::pass(
                "harness-account",
                format!("{label}: sign-in not checked"),
            )),
        }
    }
    checks
}

/// The config rows: `config-load` fails when the user config could not be
/// read (the engine then runs on built-in defaults), and each project file
/// that could not be read gets a `project-config` row of its own.
fn config_load_checks(issues: &[crate::config::ConfigLoadIssue], loaded: &str) -> Vec<DoctorCheck> {
    let hint = |issue: &crate::config::ConfigLoadIssue| {
        Some(format!(
            "fix that line in {}, or move the file aside to start from defaults",
            issue.path.display()
        ))
    };
    let mut checks = Vec::new();
    match issues.iter().find(|issue| issue.scope == "user") {
        Some(issue) => checks.push(DoctorCheck::fail(
            "config-load",
            format!("{}; using built-in defaults", issue.message),
            hint(issue),
        )),
        None => checks.push(DoctorCheck::pass("config-load", loaded.to_owned())),
    }
    for issue in issues.iter().filter(|issue| issue.scope == "project") {
        checks.push(DoctorCheck::fail(
            "project-config",
            format!("{}; this file is skipped", issue.message),
            hint(issue),
        ));
    }
    checks
}

/// Entry point for `rustcode doctor [--fix]`. Returns a process exit code.
pub fn run_doctor(fix: bool, json: bool) -> i32 {
    let checks = run_checks(fix);
    let ok = checks.iter().all(|c| c.ok);
    if json {
        println!("{}", serde_json::json!({ "ok": ok, "checks": checks }));
    } else {
        print!("{}", format_report(&checks));
    }
    i32::from(!ok)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_marks_pass_and_fail() {
        let checks = vec![
            DoctorCheck::pass("a", "fine"),
            DoctorCheck::fail("b", "broken", Some("fix it".to_string())),
        ];
        let report = format_report(&checks);
        assert!(report.contains("[ok  ] a: fine"));
        assert!(report.contains("[FAIL] b: broken"));
        assert!(report.contains("hint: fix it"));
        assert!(report.contains("1 check(s) failed"));
    }

    #[test]
    fn report_all_pass() {
        let checks = vec![DoctorCheck::pass("a", "fine")];
        assert!(format_report(&checks).contains("All checks passed."));
    }

    #[test]
    fn missing_binary_reports_install_hint() {
        let check = check_binary(
            "rustcode-definitely-missing-binary-xyz",
            &["--version"],
            "install it somehow",
        );
        assert!(!check.ok);
        assert_eq!(check.fix_hint.as_deref(), Some("install it somehow"));
    }

    #[test]
    fn an_unreadable_config_fails_its_rows() {
        let issue = |scope| crate::config::ConfigLoadIssue {
            path: PathBuf::from("/x/config.toml"),
            scope,
            message: "Failed to parse /x/config.toml: line 2".to_owned(),
        };
        let checks = config_load_checks(&[issue("user"), issue("project")], "model=m");
        assert_eq!(checks.len(), 2);
        assert!(checks.iter().all(|check| !check.ok));
        assert_eq!(checks[0].name, "config-load");
        assert!(checks[0].detail.contains("line 2"));
        assert_eq!(checks[1].name, "project-config");
        let clean = config_load_checks(&[], "model=m");
        assert!(clean[0].ok);
        assert_eq!(clean[0].detail, "model=m");
    }

    fn resolved(id: &str, enabled: bool) -> crate::harness::ResolvedHarness {
        crate::harness::ResolvedHarness {
            id: id.to_owned(),
            name: id.to_owned(),
            kind: crate::harness::HarnessKind::Acp,
            command: vec![format!("{id}-missing-binary")],
            env: Vec::new(),
            enabled,
            known: None,
        }
    }

    fn detected(installed: bool, auth: &'static str) -> crate::harness::detect::Detection {
        crate::harness::detect::Detection {
            installed,
            version: installed.then(|| "1.2.3".to_owned()),
            auth,
            error: None,
        }
    }

    #[test]
    fn harness_rows_fail_only_for_enabled_missing_or_signed_out_harnesses() {
        let found = vec![
            (resolved("off", false), detected(false, "unknown")),
            (resolved("gone", true), detected(false, "unknown")),
            (resolved("out", true), detected(true, "needs_login")),
            (resolved("fine", true), detected(true, "ok")),
            (resolved("quiet", true), detected(true, "unknown")),
        ];
        let checks = harness_checks(&found, &[]);
        let row = |id: &str| {
            checks
                .iter()
                .find(|check| check.detail.starts_with(&format!("{id}:")))
                .unwrap()
                .clone()
        };
        assert!(row("off").ok);
        assert_eq!(row("off").detail, "off: turned off");
        assert!(!row("gone").ok);
        assert!(
            row("gone")
                .detail
                .contains("`gone-missing-binary` not found on PATH")
        );
        assert!(!row("out").ok);
        assert!(row("fine").ok);
        assert_eq!(row("fine").detail, "fine: 1.2.3, signed in");
        assert!(row("quiet").ok);
        assert!(row("quiet").detail.ends_with("sign-in not checked"));
    }

    #[test]
    fn a_signed_out_account_fails_with_its_login_command() {
        let account = crate::harness::config::HarnessAccount {
            id: "work".to_owned(),
            harness: "codex".to_owned(),
            name: Some("Work".to_owned()),
            config_dir: "~/.codex-work".to_owned(),
        };
        let checks = harness_checks(&[], &[(account.clone(), "needs_login"), (account, "ok")]);
        assert!(!checks[0].ok);
        assert_eq!(checks[0].name, "harness-account");
        assert_eq!(
            checks[0].fix_hint.as_deref(),
            Some("run `CODEX_HOME=~/.codex-work codex login` in a terminal")
        );
        assert!(checks[1].ok);
    }

    #[test]
    fn run_checks_does_not_panic() {
        let checks = run_checks(false);
        assert!(checks.iter().any(|c| c.name == "config-load"));
        assert!(checks.iter().any(|c| c.name == "git"));
    }
}
