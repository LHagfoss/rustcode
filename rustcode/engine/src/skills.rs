use std::ffi::{OsStr, OsString};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(test)]
use std::sync::{Mutex, MutexGuard};

static SKILL_CATALOG_GENERATION: AtomicU64 = AtomicU64::new(0);
#[cfg(test)]
static SKILL_CATALOG_TEST_LOCK: Mutex<()> = Mutex::new(());

#[cfg(test)]
pub(crate) fn lock_skill_catalog_tests() -> MutexGuard<'static, ()> {
    SKILL_CATALOG_TEST_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

pub struct SkillInfo {
    pub name: String,
    pub description: String,
    pub path: PathBuf,
    pub content: String,
}

pub struct SkillMetadata {
    pub name: String,
    pub description: String,
    pub path: PathBuf,
    pub triggers: Vec<String>,
    pub keywords: Vec<String>,
    pub priority: i32,
}

/// Skills the model may use: every discovered skill except those the user
/// turned off with `disabled_skills`.
///
/// A harness's own roots are left out (`SkillRootKind::is_harness_owned`): the
/// built-in harness has its own `use_skill` catalog and must not inherit what
/// another tool installed (`~/.claude/skills` once dumped unrelated plugin
/// skills into every prompt). A thread on an external harness is told about
/// them by [`harness_skills_note`] instead, and Settings lists every root
/// through [`discover_all_skills`].
pub fn discover_skills() -> Vec<SkillMetadata> {
    let disabled = disabled_skill_names();
    with_builtin_skills(discover_skills_in_matching(current_root_inputs(), |kind| {
        !kind.is_harness_owned()
    }))
    .into_iter()
    .filter(|skill| !disabled.contains(&skill.name))
    .collect()
}

/// The skill directories a harness that lists skills in its own prompt (Pi) is handed in place
/// of its own discovery: every root RustCode reads, the harnesses' included, without the skills
/// turned off in Settings › Skills, so its list matches that page.
pub fn enabled_skill_dirs() -> Vec<PathBuf> {
    enabled_skill_dirs_in(current_root_inputs(), &disabled_skill_names())
}

/// [`enabled_skill_dirs`] over explicit roots, so a test never reads the real home directory.
pub(crate) fn enabled_skill_dirs_in(
    inputs: SkillRootInputs,
    disabled: &std::collections::HashSet<String>,
) -> Vec<PathBuf> {
    discover_skills_in(inputs)
        .into_iter()
        .filter(|skill| !disabled.contains(&skill.name))
        .map(|skill| skill.path)
        .collect()
}

/// Every discovered skill, enabled or not, for the settings surfaces that
/// list and toggle them.
pub fn discover_all_skills() -> Vec<SkillMetadata> {
    with_builtin_skills(discover_skills_in(current_root_inputs()))
}

/// Skills compiled into RustCode, so they ship and update with it (#2625).
/// A skill of the same name in any root overrides one of these.
const BUILTIN_SKILLS: &[&str] = &[
    include_str!("skills_builtin/smart-ui.md"),
    include_str!("skills_builtin/rustcode-themes.md"),
    include_str!("skills_builtin/create-skill.md"),
    include_str!("skills_builtin/rc-cli.md"),
    include_str!("skills_builtin/3d-design.md"),
    include_str!("skills_builtin/ardia-browser.md"),
];

/// The directory a built-in skill reports: not on disk, named so `/skills`
/// and `rustcode doctor` show where it came from.
const BUILTIN_SKILL_DIR: &str = "<built-in>";

fn builtin_skill_path(name: &str) -> PathBuf {
    Path::new(BUILTIN_SKILL_DIR).join(name)
}

fn builtin_skill_content(name: &str) -> Option<&'static str> {
    BUILTIN_SKILLS
        .iter()
        .copied()
        .find(|content| parse_frontmatter(content).name == name)
}

/// `skills` and the built-in skills none of them overrides, sorted by name.
fn with_builtin_skills(mut skills: Vec<SkillMetadata>) -> Vec<SkillMetadata> {
    for content in BUILTIN_SKILLS {
        let parsed = parse_frontmatter(content);
        if skills.iter().any(|skill| skill.name == parsed.name) {
            continue;
        }
        skills.push(SkillMetadata {
            path: builtin_skill_path(&parsed.name),
            name: parsed.name,
            description: parsed.description,
            triggers: parsed.triggers,
            keywords: parsed.keywords,
            priority: parsed.priority,
        });
    }
    skills.sort_by(|a, b| a.name.cmp(&b.name));
    skills
}

/// Names in the user config's `disabled_skills`. Read from the file on each
/// call so a toggle made in another RustCode process is honoured too.
pub fn disabled_skill_names() -> std::collections::HashSet<String> {
    crate::config::get_config_dir()
        .map(|dir| crate::config::load_config_from(&dir).2.disabled_skills)
        .unwrap_or_default()
        .into_iter()
        .collect()
}

/// Generation of the live skill catalog. Prompt caches use this to refresh
/// after an explicit catalog read without rescanning roots on every turn.
pub fn skill_catalog_generation() -> u64 {
    SKILL_CATALOG_GENERATION.load(Ordering::Relaxed)
}

/// Invalidate cached routing metadata after a live skill lookup.
pub fn bump_skill_catalog_generation() {
    SKILL_CATALOG_GENERATION.fetch_add(1, Ordering::Relaxed);
}

/// Discover skills for a user-facing catalog request and invalidate cached
/// routing metadata so the next model request observes the same catalog.
pub fn discover_skills_for_catalog() -> Vec<SkillMetadata> {
    let skills = discover_skills();
    bump_skill_catalog_generation();
    skills
}

/// The roots this process should search, read from the workspace, the
/// environment and the user config.
fn current_root_inputs() -> SkillRootInputs {
    let config_dir = crate::config::get_config_dir();
    // `load_config_from` reads the user config only, so a checked-out project
    // config can never widen skill discovery.
    let (extra_dirs, harness_account_dirs) = config_dir
        .as_deref()
        .map(|dir| {
            let config = crate::config::load_config_from(dir).2;
            // A named Claude Code login reads `<account dir>/skills`, so it is
            // a harness root of its own (`harness/config.rs`). Codex's
            // `CODEX_HOME` has no skills directory.
            let account_dirs = config
                .harness_accounts
                .iter()
                .filter(|account| account.harness == "claude-code")
                .map(|account| account.resolved_dir())
                .collect();
            (config.extra_skill_dirs, account_dirs)
        })
        .unwrap_or_default();
    SkillRootInputs {
        // Prefer the explicit workspace the tool call is running against; fall
        // back to the process CWD when no session has established one.
        workspace: rustcode_tools::active_workspace_root().or_else(|| std::env::current_dir().ok()),
        config_dir,
        home: crate::home::home_dir(),
        extra_dirs,
        extra_dirs_env: std::env::var_os("RUSTCODE_EXTRA_SKILL_DIRS"),
        harness_account_dirs,
    }
}

/// Discovery over explicit roots. Roots are scanned in the order
/// [`skill_roots_from`] returns and the first definition of a name wins, so
/// project roots override user-level ones.
pub fn discover_skills_in(inputs: SkillRootInputs) -> Vec<SkillMetadata> {
    discover_skills_in_matching(inputs, |_| true)
}

/// [`discover_skills_in`] over the roots `include` accepts, so the prompt
/// catalog and Settings can read the same roots and disagree only on kinds.
fn discover_skills_in_matching(
    inputs: SkillRootInputs,
    include: impl Fn(SkillRootKind) -> bool,
) -> Vec<SkillMetadata> {
    let mut skills: Vec<SkillMetadata> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for root in skill_roots_from(&inputs) {
        if !include(root.kind) {
            continue;
        }
        let mut found = Vec::new();
        scan_skill_dir(&root.path, &mut found);
        for skill in found {
            if seen.insert(skill.name.clone()) {
                skills.push(skill);
            }
        }
    }
    skills.sort_by(|a, b| a.name.cmp(&b.name));
    skills
}

/// Where a skill root came from. Used by `rustcode doctor` and the `/skills`
/// report so a user can tell which directory a skill was picked up from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkillRootKind {
    /// `.rustcode/skills` or `.agents/skills` inside the workspace.
    Workspace,
    /// The tool-agnostic root shared with other agents (`~/.agents/skills`).
    Universal,
    /// RustCode's own root inside its config directory.
    Rustcode,
    /// `extra_skill_dirs` / `RUSTCODE_EXTRA_SKILL_DIRS`.
    Configured,
    /// A harness's own project root (`<workspace>/.claude/skills`). Read only:
    /// another tool owns it, and RustCode never writes there.
    HarnessProject,
    /// A harness's own user root (`~/.claude/skills`). Read only, same as
    /// [`Self::HarnessProject`].
    HarnessUser,
}

impl SkillRootKind {
    /// RustCode creates only the roots it owns; shared, workspace and harness
    /// roots belong to whoever put them there.
    pub fn is_rustcode_owned(self) -> bool {
        matches!(self, Self::Rustcode)
    }

    /// A root an installed harness reads for itself, so toggling a skill off
    /// only stops RustCode from offering it; the harness still has it.
    pub fn is_harness_owned(self) -> bool {
        matches!(self, Self::HarnessProject | Self::HarnessUser)
    }

    /// Stable check name used by `rustcode doctor`, which keys its report on
    /// `&'static str`.
    pub fn check_name(self) -> &'static str {
        match self {
            Self::Workspace => "project-skills",
            Self::Universal => "skills-dir[universal]",
            Self::Rustcode => "skills-dir",
            Self::Configured => "skills-dir[configured]",
            Self::HarnessProject => "skills-dir[claude-project]",
            Self::HarnessUser => "skills-dir[claude-user]",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillRoot {
    pub path: PathBuf,
    pub kind: SkillRootKind,
}

/// Everything [`skill_roots_from`] needs, so root resolution stays pure and
/// testable without touching the process environment.
#[derive(Debug, Clone, Default)]
pub struct SkillRootInputs {
    /// Workspace root holding `.rustcode/skills` and `.agents/skills`.
    pub workspace: Option<PathBuf>,
    /// RustCode's own config directory, normally [`crate::config::get_config_dir`].
    pub config_dir: Option<PathBuf>,
    /// The user's home directory, when it is known.
    pub home: Option<PathBuf>,
    /// `extra_skill_dirs` from the global config.
    pub extra_dirs: Vec<PathBuf>,
    /// `RUSTCODE_EXTRA_SKILL_DIRS`, using the platform path-list separator.
    pub extra_dirs_env: Option<OsString>,
    /// The config directories of the user's named Claude Code logins
    /// (`[[harness_accounts]]`): each one reads `<dir>/skills`, so it is a
    /// harness root of its own.
    pub harness_account_dirs: Vec<PathBuf>,
}

/// Assembles every skill root in precedence order, highest first.
///
/// Explicit roots (`extra_skill_dirs`, `RUSTCODE_EXTRA_SKILL_DIRS`) override
/// everything, then project-local roots override user-level ones.
///
/// A harness's own roots are read too (`<workspace>/.claude/skills`,
/// `~/.claude/skills` and every named Claude Code login's `skills`, #2898), so
/// Settings › Skills lists the skills an installed harness has, wherever they
/// live, and one toggle list covers them. They are read only: RustCode never
/// creates a file in another tool's directory. Skills from these roots are
/// listed in Settings but never in the built-in prompt catalog, because that
/// harness loads them with its own Skill tool; a thread on a harness without
/// one gets [`harness_skills_note`] instead. A user who does not want them can
/// turn each off in Settings › Skills (`disabled_skills`).
pub fn skill_roots_from(inputs: &SkillRootInputs) -> Vec<SkillRoot> {
    let mut roots: Vec<SkillRoot> = Vec::new();
    let mut push = |path: PathBuf, kind: SkillRootKind| {
        if !path.as_os_str().is_empty() && !roots.iter().any(|root| root.path == path) {
            roots.push(SkillRoot { path, kind });
        }
    };

    for dir in &inputs.extra_dirs {
        push(dir.clone(), SkillRootKind::Configured);
    }
    if let Some(value) = inputs.extra_dirs_env.as_deref() {
        for dir in split_skill_dirs(value) {
            push(dir, SkillRootKind::Configured);
        }
    }

    if let Some(workspace) = &inputs.workspace {
        push(workspace.join(".rustcode/skills"), SkillRootKind::Workspace);
        push(workspace.join(".agents/skills"), SkillRootKind::Workspace);
        push(
            workspace.join(".claude/skills"),
            SkillRootKind::HarnessProject,
        );
    }

    if let Some(home) = &inputs.home {
        push(home.join(".agents/skills"), SkillRootKind::Universal);
        // Claude Code's own user root. Read only, and above RustCode's own
        // root below, so a skill Claude Code already installed wins a name
        // clash; turning it off in Settings is what hides it from RustCode.
        push(home.join(".claude/skills"), SkillRootKind::HarnessUser);
    }
    // A named Claude Code login (`CLAUDE_CONFIG_DIR`) reads its own `skills`
    // directory, so each one is a user root beside `~/.claude/skills`.
    for account_dir in &inputs.harness_account_dirs {
        push(account_dir.join("skills"), SkillRootKind::HarnessUser);
    }
    if let Some(config_dir) = &inputs.config_dir {
        push(config_dir.join("skills"), SkillRootKind::Rustcode);
    }

    roots
}

/// The skill roots searched by [`discover_skills`], resolved from the running
/// process.
pub fn skill_roots() -> Vec<SkillRoot> {
    skill_roots_from(&current_root_inputs())
}

/// The skills a thread on `harness` is told about, or `None` when RustCode has
/// nothing to add.
///
/// Codex, Gemini CLI, OpenCode and Pi have no `use_skill` tool, so RustCode's
/// catalog cannot reach them the way MCP servers do (`docs/harnesses.md`).
/// This note names the roots instead and says to read a `SKILL.md` with the
/// harness's own file tools; it also makes `disabled_skills` authoritative for
/// that thread. It is bounded to the roots and the disabled names, never the
/// whole catalog, because an external harness pays for it on every request.
///
/// Claude Code is the exception: it loads its own `.claude/skills` roots with
/// its own Skill tool, so those roots are not named to it, and with nothing
/// else installed it gets no note at all. Only the user root the thread's
/// login reads is its own: a named login (`CLAUDE_CONFIG_DIR`) reads
/// `<account dir>/skills` and not `~/.claude/skills`, so `claude_config_dir`
/// names the login's directory and the other user roots stay in the note.
pub fn harness_skills_note(harness: &str, claude_config_dir: Option<&Path>) -> Option<String> {
    let own_user_root = (harness == "claude-code").then(|| {
        claude_config_dir
            .map(Path::to_path_buf)
            .or_else(default_claude_config_dir)
            .map(|dir| dir.join("skills"))
    });
    harness_skills_note_from(
        harness,
        &current_root_inputs(),
        &disabled_skill_names(),
        own_user_root.flatten().as_deref(),
    )
}

/// The directory the default Claude Code login reads: `CLAUDE_CONFIG_DIR`
/// when the environment sets it, else `~/.claude`.
fn default_claude_config_dir() -> Option<PathBuf> {
    crate::shell_env::env_var("CLAUDE_CONFIG_DIR")
        .filter(|dir| !dir.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| crate::home::home_dir().map(|home| home.join(".claude")))
}

/// The note goes in every request of an external-harness thread, so it is
/// capped in bytes as well as in entries: a machine with many deeply nested
/// roots must not add kilobytes to each turn.
pub(crate) const MAX_HARNESS_SKILLS_NOTE_BYTES: usize = 2200;
/// What the root paths, the skill names and the disabled names may each take
/// of that cap.
const MAX_NOTE_ROOTS_BYTES: usize = 600;
const MAX_NOTE_SKILLS_BYTES: usize = 600;
const MAX_NOTE_NAMES_BYTES: usize = 400;
/// The most one root path may take: a deeper path is cut and marked with `…`,
/// so no single directory can crowd out the rest.
const MAX_NOTE_ROOT_BYTES: usize = 200;
/// The most one skill name may take, for the same reason.
const MAX_NOTE_NAME_BYTES: usize = 48;

/// [`harness_skills_note`] over explicit roots, so a test never reads the real
/// home directory.
pub(crate) fn harness_skills_note_from(
    harness: &str,
    inputs: &SkillRootInputs,
    disabled: &std::collections::HashSet<String>,
    own_user_root: Option<&Path>,
) -> Option<String> {
    // One pass over the roots: which exist and hold a skill, and what is in
    // them. Roots are never scanned twice for one note.
    let claude_code = harness == "claude-code";
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut found: Vec<SkillMetadata> = Vec::new();
    // What Claude Code loads itself is not named to it, but a skill the user
    // turned off in RustCode is still turned off there: it has to hear which.
    let mut loaded_itself: Vec<SkillMetadata> = Vec::new();
    for root in skill_roots_from(inputs) {
        // Claude Code loads its project root and its login's user root itself.
        // Another login's user root is hidden from it, so that one is named.
        let loads_itself = match root.kind {
            SkillRootKind::HarnessProject => true,
            SkillRootKind::HarnessUser => own_user_root.is_none_or(|own| own == root.path),
            _ => false,
        };
        if claude_code && loads_itself {
            scan_skill_dir(&root.path, &mut loaded_itself);
            continue;
        }
        let before = found.len();
        scan_skill_dir(&root.path, &mut found);
        // A root with nothing in it is not worth a path in the note.
        if found.len() > before {
            roots.push(root.path);
        }
    }
    let mut names: Vec<String> = found
        .iter()
        .chain(&loaded_itself)
        .filter(|skill| disabled.contains(&skill.name))
        .map(|skill| truncate_to_bytes(&skill.name, MAX_NOTE_NAME_BYTES).to_owned())
        .collect();
    names.sort_unstable();
    names.dedup();
    // The skills the thread may use, by name: the harness reads the right
    // `SKILL.md` instead of listing every root first. Turned-off ones are
    // named below, never here.
    let mut available: Vec<String> = found
        .iter()
        .filter(|skill| !disabled.contains(&skill.name))
        .map(|skill| truncate_to_bytes(&skill.name, MAX_NOTE_NAME_BYTES).to_owned())
        .collect();
    available.sort_unstable();
    available.dedup();
    if found.is_empty() && names.is_empty() {
        return None;
    }

    let mut note = String::from("# Skills\n");
    if !found.is_empty() {
        let (root_list, more_roots) = bounded_list(
            roots.iter().map(|root| clipped_root(root)).collect(),
            MAX_NOTE_ROOTS_BYTES,
        );
        note.push_str(&format!(
            "RustCode keeps this machine's skills here: {root_list}"
        ));
        if more_roots > 0 {
            note.push_str(&format!(" and {more_roots} more roots"));
        }
        note.push('.');
        if !available.is_empty() {
            let (skill_list, more_skills) = bounded_list(available, MAX_NOTE_SKILLS_BYTES);
            note.push_str(&format!(" Skills: {skill_list}"));
            if more_skills > 0 {
                note.push_str(&format!(" and {more_skills} more"));
            }
            note.push('.');
        }
        note.push_str(
            " When a request names a skill or clearly matches one, read its `SKILL.md` \
             at `<root>/<name>/SKILL.md` with your own tools; if your own skill settings \
             already list it, use the copy you have.",
        );
    }
    if !names.is_empty() {
        let (name_list, more_names) = bounded_list(names, MAX_NOTE_NAMES_BYTES);
        note.push_str(if found.is_empty() {
            "Turned off in RustCode, so do not use even if your own settings list them: "
        } else {
            "\nTurned off in RustCode, so do not use even if your own settings list them: "
        });
        note.push_str(&name_list);
        if more_names > 0 {
            note.push_str(&format!(" and {more_names} more"));
        }
        note.push('.');
    }
    note.push_str("\n\n");
    debug_assert!(note.len() <= MAX_HARNESS_SKILLS_NOTE_BYTES);
    Some(note)
}

/// A root as the note names it: a backticked path, cut short with `…` when it
/// is longer than one root may take.
fn clipped_root(root: &Path) -> String {
    let text = root.display().to_string();
    if text.len() <= MAX_NOTE_ROOT_BYTES {
        return format!("`{text}`");
    }
    format!("`{}…`", truncate_to_bytes(&text, MAX_NOTE_ROOT_BYTES))
}

/// `items` joined with `", "` up to `limit` bytes, and how many were left out:
/// the note reports a count where a list would cost too much.
fn bounded_list(items: Vec<String>, limit: usize) -> (String, usize) {
    let total = items.len();
    let mut kept: Vec<String> = Vec::new();
    let mut bytes = 0usize;
    for item in items {
        let extra = item.len() + if kept.is_empty() { 0 } else { 2 };
        if bytes + extra > limit {
            break;
        }
        bytes += extra;
        kept.push(item);
    }
    (kept.join(", "), total - kept.len())
}

/// `text` cut to at most `max` bytes, on a character boundary.
fn truncate_to_bytes(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// The roots actually searched, formatted once so `list_skills`, both
/// `/skills` handlers and `rustcode doctor` cannot drift from discovery.
pub fn format_skill_roots(roots: &[SkillRoot]) -> String {
    let mut out = String::from("Skill roots searched (highest priority first):");
    if roots.is_empty() {
        out.push_str("\n  (none)");
    }
    for (index, root) in roots.iter().enumerate() {
        let exists = if root.path.is_dir() {
            ""
        } else {
            "  (missing)"
        };
        out.push_str(&format!(
            "\n  {}. {}{exists}",
            index + 1,
            root.path.display()
        ));
    }
    out
}

/// Message shown when no skills were found: what was searched, and where to
/// put new ones.
pub fn no_skills_message() -> String {
    format!(
        "No skills discovered.\nPut `SKILL.md` files in `<root>/<name>/SKILL.md` under any of:\n{}",
        format_skill_roots(&skill_roots())
    )
}

/// `/skills` report, shared by the engine and TUI slash-command handlers so
/// the wording and the root list cannot drift between frontends.
/// Skills named in `disabled` are listed as such; the model is not offered them.
pub fn format_skill_catalog(
    skills: &[SkillMetadata],
    disabled: &std::collections::HashSet<String>,
) -> String {
    if skills.is_empty() {
        return no_skills_message();
    }
    let mut out = format!("📦 Discovered Skills ({}):\n\n", skills.len());
    for skill in skills {
        let state = if disabled.contains(&skill.name) {
            "  [disabled]"
        } else {
            ""
        };
        out.push_str(&format!("  • {}{state}\n", skill.name));
        out.push_str(&format!("    Description: {}\n", skill.description));
        out.push_str(&format!("    Path: {}\n\n", skill.path.display()));
    }
    out.push_str(&format_skill_roots(&skill_roots()));
    out
}

fn is_skill_name_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '-' | '_')
}

fn prompt_mentions_skill(prompt: &str, skill_name: &str) -> bool {
    if skill_name.is_empty() {
        return false;
    }

    let prompt = prompt.to_ascii_lowercase();
    let skill_name = skill_name.to_ascii_lowercase();
    let mut search_from = 0;
    while let Some(relative_start) = prompt[search_from..].find(&skill_name) {
        let start = search_from + relative_start;
        let end = start + skill_name.len();
        let before = prompt[..start].chars().next_back();
        let after = prompt[end..].chars().next();
        if before.is_none_or(|c| !is_skill_name_char(c))
            && after.is_none_or(|c| !is_skill_name_char(c))
        {
            return true;
        }
        search_from = end;
    }
    false
}

pub fn skill_routing_hint(
    prompt: &str,
    skills: &[SkillMetadata],
    loaded_skills: &[String],
) -> Option<String> {
    let skill = skills.iter().find(|skill| {
        prompt_mentions_skill(prompt, &skill.name)
            && !loaded_skills
                .iter()
                .any(|loaded| loaded.eq_ignore_ascii_case(&skill.name))
    })?;
    Some(format!(
        "# Priority skill route\nThe latest user prompt explicitly names available skill `{}`. Call `use_skill` first with the exact name `{}` before any filesystem, web, or exploration tool.",
        skill.name, skill.name
    ))
}

/// Everyday verbs, fillers and quantifiers that show up in almost any prompt
/// and skill description. They say nothing about which skill fits, so two of
/// them (e.g. "try" + "render", "find" + "one") must not route a skill alone.
const GENERIC_ROUTING_TERMS: &[&str] = &[
    "about",
    "add",
    "all",
    "also",
    "any",
    "ask",
    "asks",
    "check",
    "could",
    "did",
    "does",
    "each",
    "every",
    "everything",
    "find",
    "from",
    "get",
    "give",
    "good",
    "help",
    "here",
    "into",
    "its",
    "just",
    "know",
    "like",
    "look",
    "make",
    "more",
    "need",
    "new",
    "not",
    "now",
    "okay",
    "one",
    "only",
    "out",
    "piece",
    "render",
    "see",
    "show",
    "some",
    "something",
    "that",
    "their",
    "them",
    "then",
    "there",
    "these",
    "thing",
    "things",
    "this",
    "those",
    "try",
    "user",
    "very",
    "wants",
    "was",
    "way",
    "will",
    "work",
    "would",
    "your",
];

/// Small deterministic vocabulary shared by all skills, not application names.
fn routing_terms(text: &str) -> std::collections::BTreeSet<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter_map(|word| {
            let normalized = match word {
                "song" | "songs" | "music" | "tracks" | "track" => "music",
                "listening" | "listen" | "playing" | "play" | "playback" => "playback",
                "meetings" | "meeting" | "calendar" => "calendar",
                "entries" | "entry" => "entry",
                "what" | "which" | "when" | "where" | "how" | "the" | "a" | "an" | "i" | "am"
                | "to" | "of" | "and" | "or" | "for" | "use" | "using" | "with" | "my" | "me"
                | "you" | "is" | "are" | "can" | "please" | "current" | "currently" | "manage"
                | "control" | "want" => return None,
                value => value,
            };
            (normalized.len() > 2 && !GENERIC_ROUTING_TERMS.contains(&normalized))
                .then(|| normalized.to_string())
        })
        .collect()
}

fn skill_relevance_score(prompt_lower: &str, skill: &SkillMetadata) -> i32 {
    let mut score: i32 = 0;
    for trigger in &skill.triggers {
        if !trigger.is_empty() && prompt_lower.contains(trigger) {
            score += 10;
        }
    }
    for keyword in &skill.keywords {
        if !keyword.is_empty() && prompt_lower.contains(keyword) {
            score += 5;
        }
    }
    // Description-only routing requires two distinct intent terms. Coding
    // requests cannot activate live-app workflows just because source mentions
    // music, email or calendar data. Explicit metadata remains authoritative.
    if score == 0 {
        let prompt_terms = routing_terms(prompt_lower);
        let coding = [
            "implement",
            "parser",
            "function",
            "struct",
            "code",
            "refactor",
            "bug",
            "api",
        ]
        .iter()
        .any(|word| prompt_terms.contains(*word));
        if !coding {
            let description_terms = routing_terms(&skill.description);
            let overlap = prompt_terms.intersection(&description_terms).count();
            if overlap >= 2 {
                score = (overlap.min(4) as i32) * 3;
            }
        }
    }
    // Priority nudges ordering but never promotes an irrelevant skill alone.
    if score > 0 {
        score += skill.priority.clamp(-10, 10);
    }
    score
}

/// Rank skills by trigger/keyword relevance for a prompt, excluding already
/// loaded skills. Explicit name mentions are handled by
/// [`skill_routing_hint`]; this covers the softer `triggers`/`keywords`
/// frontmatter path (fortunto2-style `SkillRegistry::select`).
pub fn select_skills_for_prompt<'a>(
    prompt: &str,
    skills: &'a [SkillMetadata],
    loaded_skills: &[String],
    limit: usize,
) -> Vec<(&'a SkillMetadata, i32)> {
    let prompt_lower = prompt.to_ascii_lowercase();
    let mut scored: Vec<(&SkillMetadata, i32)> = skills
        .iter()
        .filter(|skill| {
            !loaded_skills
                .iter()
                .any(|loaded| loaded.eq_ignore_ascii_case(&skill.name))
                && !prompt_mentions_skill(prompt, &skill.name)
        })
        .map(|skill| (skill, skill_relevance_score(&prompt_lower, skill)))
        .filter(|(_, score)| *score > 0)
        .collect();
    scored.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.name.cmp(&b.0.name)));
    scored.truncate(limit);
    scored
}

pub fn relevant_skills_hint(
    prompt: &str,
    skills: &[SkillMetadata],
    loaded_skills: &[String],
) -> Option<String> {
    let ranked = select_skills_for_prompt(prompt, skills, loaded_skills, 3);
    crate::logger::operational_event(
        "skills.route",
        serde_json::json!({"considered": skills.len(), "shortlisted": ranked.iter().map(|(skill, score)| serde_json::json!({"name": skill.name, "score": score})).collect::<Vec<_>>() }),
    );
    if ranked.is_empty() {
        return None;
    }
    let mut out = String::from(
        "# Relevant skills\nOnly these skills matched the prompt; if one clearly fits, call `list_skills`, then `use_skill` for it, otherwise skip skills and use built-ins/shell:",
    );
    for (skill, score) in ranked {
        out.push_str(&format!(
            "\n- {} (score {score}): {}",
            skill.name,
            &skill.description[..skill
                .description
                .floor_char_boundary(320.min(skill.description.len()))]
        ));
    }
    Some(out)
}

/// Return the names successfully loaded after the latest explicit user prompt.
/// Keeping this boundary local avoids suppressing routing for a new request
/// merely because an earlier request used the same skill.
pub(crate) fn loaded_skills_since_latest_user(
    history: &[rustcode_core::ChatMessage],
) -> Vec<String> {
    let Some(latest_user) = history.iter().rposition(|message| message.role == "user") else {
        return Vec::new();
    };
    loaded_skills_in(&history[latest_user + 1..])
}

/// Return the skills whose full body is still in the model's context: loaded
/// in the active or the previous user turn. Those two turns are always sent,
/// even when request scoping drops older tool results, and compaction removes
/// a load from history altogether, so an older load is not counted (#1970).
pub(crate) fn loaded_skills_in_context(history: &[rustcode_core::ChatMessage]) -> Vec<String> {
    let mut users = history
        .iter()
        .enumerate()
        .filter(|(_, message)| message.role == "user")
        .map(|(index, _)| index);
    let Some(latest_user) = users.next_back() else {
        return Vec::new();
    };
    let start = users.next_back().unwrap_or(latest_user);
    loaded_skills_in(&history[start + 1..])
}

fn loaded_skills_in(messages: &[rustcode_core::ChatMessage]) -> Vec<String> {
    messages
        .iter()
        .filter_map(|message| {
            let result = message.tool_result.as_ref()?;
            if !result.tool_name.eq_ignore_ascii_case("use_skill")
                || !result.success
                || result.pending
            {
                return None;
            }
            let marker = "<skill_content name=\"";
            let start = message.content.find(marker)? + marker.len();
            let end = message.content[start..].find('\"')? + start;
            Some(message.content[start..end].to_string())
        })
        .collect()
}

fn split_skill_dirs(value: &OsStr) -> Vec<PathBuf> {
    std::env::split_paths(value)
        .filter(|p| !p.as_os_str().is_empty())
        .collect()
}

fn scan_skill_dir(dir: &Path, skills: &mut Vec<SkillMetadata>) {
    if !dir.is_dir() {
        return;
    }

    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            let skill_md = path.join("SKILL.md");
            if !skill_md.exists() {
                continue;
            }
            let frontmatter = match read_frontmatter(&skill_md) {
                Ok(frontmatter) => frontmatter,
                Err(error) => {
                    // One unreadable SKILL.md (invalid UTF-8, permissions) must
                    // not hide every other skill in the root.
                    crate::dbg_log!(
                        "skipping malformed skill at {}: {error}",
                        skill_md.display()
                    );
                    continue;
                }
            };
            let parsed = parse_frontmatter(&frontmatter);
            skills.push(SkillMetadata {
                name: parsed.name,
                description: parsed.description,
                path: path.clone(),
                triggers: parsed.triggers,
                keywords: parsed.keywords,
                priority: parsed.priority,
            });
        }
    }
    // `read_dir` order is filesystem-defined; sort so discovery is stable
    // across runs and a single root resolves duplicate names predictably.
    skills.sort_by(|a, b| a.path.cmp(&b.path));
}

fn read_frontmatter(path: &Path) -> std::io::Result<String> {
    let file = File::open(path)?;
    let mut reader = BufReader::new(file);
    let mut frontmatter = String::new();
    let mut line = String::new();
    let mut found_opening = false;

    while reader.read_line(&mut line)? > 0 {
        if !found_opening {
            if line.trim() != "---" {
                break;
            }
            found_opening = true;
        } else if line.trim() == "---" {
            frontmatter.push_str(&line);
            break;
        }
        frontmatter.push_str(&line);
        line.clear();
    }

    Ok(frontmatter)
}

pub(crate) struct ParsedFrontmatter {
    pub name: String,
    pub description: String,
    pub triggers: Vec<String>,
    pub keywords: Vec<String>,
    pub priority: i32,
}

fn parse_list_value(raw: &str) -> Vec<String> {
    let mut text = raw.trim().to_string();
    text = text.trim_matches(['\'', '"']).to_string();
    if text.starts_with('[') && text.ends_with(']') {
        text = text[1..text.len() - 1].to_string();
    }
    text.split(',')
        .map(|part| {
            part.trim()
                .trim_matches(['\'', '"', '[', ']'])
                .to_ascii_lowercase()
        })
        .filter(|part| !part.is_empty())
        .collect()
}

fn parse_frontmatter(content: &str) -> ParsedFrontmatter {
    let fallback = || ParsedFrontmatter {
        name: "unnamed".to_string(),
        description: "No description available".to_string(),
        triggers: Vec::new(),
        keywords: Vec::new(),
        priority: 0,
    };
    if !content.starts_with("---") {
        return fallback();
    }

    let end = content[3..].find("---");
    let Some(end_pos) = end else {
        return fallback();
    };
    let frontmatter = &content[3..3 + end_pos];
    let mut name = String::new();
    let mut description = String::new();
    let mut triggers = Vec::new();
    let mut keywords = Vec::new();
    let mut priority: i32 = 0;

    for line in frontmatter.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("name:") {
            name = rest.trim().trim_matches(['\'', '"']).to_string();
        } else if let Some(rest) = line.strip_prefix("description:") {
            description = rest.trim().trim_matches(['\'', '"']).to_string();
        } else if let Some(rest) = line.strip_prefix("triggers:") {
            triggers = parse_list_value(rest);
        } else if let Some(rest) = line.strip_prefix("keywords:") {
            keywords = parse_list_value(rest);
        } else if let Some(rest) = line.strip_prefix("priority:") {
            priority = rest
                .trim()
                .trim_matches(['\'', '"'])
                .parse::<i32>()
                .unwrap_or(0)
                .clamp(-100, 100);
        }
    }

    if name.is_empty() {
        name = "unnamed".to_string();
    }
    if description.is_empty() {
        description = "No description available".to_string();
    }

    ParsedFrontmatter {
        name,
        description,
        triggers,
        keywords,
        priority,
    }
}

const MAX_SKILL_CONTENT_BYTES: usize = 12_000;
const SKILL_CONTENT_TRUNCATED_NOTICE: &str = "\n\n[skill content truncated to 12k chars]";

fn truncate_skill_content(content: &mut String) {
    if content.len() <= MAX_SKILL_CONTENT_BYTES {
        return;
    }

    let mut end = MAX_SKILL_CONTENT_BYTES;
    while !content.is_char_boundary(end) {
        end -= 1;
    }
    content.truncate(end);
    content.push_str(SKILL_CONTENT_TRUNCATED_NOTICE);
}

pub fn get_skill_content(name: &str) -> Option<SkillInfo> {
    let meta = discover_skills().into_iter().find(|s| s.name == name)?;
    let mut content = if meta.path == builtin_skill_path(&meta.name) {
        builtin_skill_content(&meta.name)?.to_owned()
    } else {
        fs::read_to_string(meta.path.join("SKILL.md")).ok()?
    };
    truncate_skill_content(&mut content);
    Some(SkillInfo {
        name: meta.name,
        description: meta.description,
        path: meta.path,
        content,
    })
}

pub fn list_skill_files(skill_dir: &Path) -> Vec<String> {
    let mut files = Vec::new();
    if let Ok(entries) = fs::read_dir(skill_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file()
                && let Some(fname) = path.file_name().and_then(|f| f.to_str())
            {
                files.push(fname.to_string());
            }
        }
    }
    files.sort();
    files
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU32, Ordering};

    static FIXTURE_ID: AtomicU32 = AtomicU32::new(0);

    /// A throwaway directory tree for root-resolution tests. Removed on drop so
    /// a failing assertion cannot leak skills into later runs.
    struct Fixture {
        root: PathBuf,
    }

    impl Fixture {
        fn new(name: &str) -> Self {
            let id = FIXTURE_ID.fetch_add(1, Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!(
                "rustcode_skills_{name}_{}_{id}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&root);
            fs::create_dir_all(&root).unwrap();
            Fixture { root }
        }

        fn path(&self, relative: &str) -> PathBuf {
            self.root.join(relative)
        }

        /// Write `<root>/<relative>/SKILL.md` with the given frontmatter name.
        fn skill(&self, relative: &str, name: &str, description: &str) -> PathBuf {
            let dir = self.path(relative);
            fs::create_dir_all(&dir).unwrap();
            fs::write(
                dir.join("SKILL.md"),
                format!("---\nname: {name}\ndescription: {description}\n---\nBody"),
            )
            .unwrap();
            dir
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("rustcode_test_{}_{}", name, std::process::id()));
        let _ = fs::create_dir_all(&dir);
        dir
    }

    fn test_metadata(name: &str, description: &str) -> SkillMetadata {
        SkillMetadata {
            name: name.to_string(),
            description: description.to_string(),
            path: PathBuf::from(format!("/skills/{name}")),
            triggers: Vec::new(),
            keywords: Vec::new(),
            priority: 0,
        }
    }

    #[test]
    fn builtin_themes_skill_is_listed_and_short() {
        let skills = with_builtin_skills(Vec::new());
        let themes = skills
            .iter()
            .find(|skill| skill.name == "rustcode-themes")
            .unwrap();
        assert_eq!(themes.path, builtin_skill_path("rustcode-themes"));
        let content = builtin_skill_content("rustcode-themes").unwrap();
        let tokens = rustcode_core::tokens::estimate_tokens(&content);
        assert!(tokens < 950, "the rustcode-themes skill is {tokens} tokens");
        // Every desktop token and CLI command is named.
        for (token, _) in crate::themes::TOKENS {
            assert!(content.contains(token), "{token}");
        }
        for command in ["theme new", "theme show", "theme validate", "theme set"] {
            assert!(content.contains(command), "{command}");
        }
    }

    #[test]
    fn builtin_create_skill_is_listed_and_names_the_mcp_action() {
        let skills = with_builtin_skills(Vec::new());
        let create = skills
            .iter()
            .find(|skill| skill.name == "create-skill")
            .unwrap();
        assert_eq!(create.path, builtin_skill_path("create-skill"));
        let content = builtin_skill_content("create-skill").unwrap();
        let tokens = rustcode_core::tokens::estimate_tokens(&content);
        assert!(tokens < 800, "the create-skill skill is {tokens} tokens");
        for name in [
            "~/.config/rustcode/skills",
            ".rustcode/skills",
            "manage_capabilities",
            "action: \"create\"",
            "rc skill list",
        ] {
            assert!(content.contains(name), "the skill names {name}");
        }
    }

    #[test]
    fn ardia_is_an_explicit_browser_choice() {
        let skills = with_builtin_skills(Vec::new());
        let ardia = skills
            .iter()
            .find(|skill| skill.name == "ardia-browser")
            .unwrap();
        assert_eq!(ardia.path, builtin_skill_path("ardia-browser"));
        assert_eq!(ardia.keywords, ["ardia"]);
        assert!(
            builtin_skill_content("ardia-browser")
                .unwrap()
                .contains("ardia browse close --session")
        );
    }

    #[test]
    fn builtin_rc_cli_skill_is_listed_and_compact() {
        let skills = with_builtin_skills(Vec::new());
        let rc_cli = skills.iter().find(|skill| skill.name == "rc-cli").unwrap();
        assert_eq!(rc_cli.path, builtin_skill_path("rc-cli"));
        let content = builtin_skill_content("rc-cli").unwrap();
        let tokens = rustcode_core::tokens::estimate_tokens(content);
        assert!(tokens < 800, "the rc-cli skill is {tokens} tokens");
        for command in [
            "rc status",
            "rc thread spawn",
            "rc pr merge-when-green",
            "rc terminal start",
            "rc secret request",
            "rc feedback",
        ] {
            assert!(content.contains(command), "the skill names {command}");
        }
    }

    #[test]
    fn builtin_smart_ui_skill_is_listed_unless_a_root_overrides_it() {
        let skills = with_builtin_skills(Vec::new());
        let smart_ui = skills
            .iter()
            .find(|skill| skill.name == "smart-ui")
            .unwrap();
        assert_eq!(smart_ui.path, builtin_skill_path("smart-ui"));
        assert!(smart_ui.description.contains("rustcode-ui v1"));
        let content = builtin_skill_content("smart-ui").unwrap();
        assert!(content.contains("```rustcode-ui v1"));
        assert!(content.len() < MAX_SKILL_CONTENT_BYTES);
        let tokens = rustcode_core::tokens::estimate_tokens(&content);
        // 2,188 tokens: the theme section (every variable, and no colour or
        // font of one's own), the one-rhythm rule, `data-size`, and one
        // canonical example per intent cost about 640 over the 1,552 it was
        // (#3304). The skill is read once, when a view is written, not on
        // every turn like the harness hint, so it stays under 2,300. The
        // dashboard layout (headline, context, stats, chart) and the chart
        // marks add about 150 more once three examples are cut, so the
        // ceiling is 2,400. A review's findings (`.rc-findings`) add one
        // line of about 70, so it is 2,500. The `::` shorthand replaced the
        // HTML examples it covers, so it fits under the same ceiling.
        assert!(tokens < 2_500, "the smart-ui skill is {tokens} tokens");
        // The runtime the clients inject (docs/smart-ui.md), named exactly.
        for name in [
            "--background",
            "--foreground",
            "--chart-1",
            "--chart-6",
            "rustcode-lib:chart.js",
            "window.rustcode?.send",
            "onThemeChange",
            ":: bars",
            ":: sources",
        ] {
            assert!(content.contains(name), "the skill names {name}");
        }

        let own = test_metadata("smart-ui", "my own");
        let skills = with_builtin_skills(vec![own]);
        let smart_ui: Vec<_> = skills
            .iter()
            .filter(|skill| skill.name == "smart-ui")
            .collect();
        assert_eq!(smart_ui.len(), 1);
        assert_eq!(smart_ui[0].description, "my own");
    }

    #[test]
    fn test_parse_frontmatter_basic() {
        let content = "---\nname: my-skill\ndescription: A test skill\n---\nSkill content here";
        let parsed = parse_frontmatter(content);
        assert_eq!(parsed.name, "my-skill");
        assert_eq!(parsed.description, "A test skill");
    }

    #[test]
    fn test_parse_frontmatter_missing_fields() {
        let content = "---\n---\nContent";
        let parsed = parse_frontmatter(content);
        assert_eq!(parsed.name, "unnamed");
        assert_eq!(parsed.description, "No description available");
    }

    #[test]
    fn test_parse_frontmatter_no_frontmatter() {
        let content = "Just plain content";
        let parsed = parse_frontmatter(content);
        assert_eq!(parsed.name, "unnamed");
        assert_eq!(parsed.description, "No description available");
    }

    #[test]
    fn test_parse_frontmatter_triggers_keywords_priority() {
        let content = "---\nname: deploy\ndescription: Deploy workflow\ntriggers: [deploy, ship it]\nkeywords: docker, k8s\npriority: 5\n---\nBody";
        let parsed = parse_frontmatter(content);
        assert_eq!(parsed.triggers, vec!["deploy", "ship it"]);
        assert_eq!(parsed.keywords, vec!["docker", "k8s"]);
        assert_eq!(parsed.priority, 5);
    }

    #[test]
    fn test_split_skill_dirs_uses_platform_path_separator() {
        let paths = [PathBuf::from("first"), PathBuf::from("second")];
        let joined = std::env::join_paths(&paths).unwrap();

        assert_eq!(split_skill_dirs(&joined), paths);
    }

    #[test]
    fn test_truncate_skill_content_preserves_utf8_boundary() {
        let mut content = "a".repeat(MAX_SKILL_CONTENT_BYTES - 1);
        content.push('é');
        content.push('z');

        truncate_skill_content(&mut content);

        assert_eq!(
            content,
            format!(
                "{}{}",
                "a".repeat(MAX_SKILL_CONTENT_BYTES - 1),
                SKILL_CONTENT_TRUNCATED_NOTICE
            )
        );
    }

    #[test]
    fn test_discover_skills_scans_dir() {
        let base = temp_dir("discover");
        let skill_dir = base.join("test-skill");
        let _ = fs::create_dir_all(&skill_dir);
        fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: test-skill\ndescription: Test skill\n---\nContent",
        )
        .unwrap();

        // Manually scan to test
        let mut skills = Vec::new();
        scan_skill_dir(&base, &mut skills);
        assert_eq!(skills.len(), 1);
        assert_eq!(skills[0].name, "test-skill");
        assert_eq!(skills[0].description, "Test skill");
    }

    #[test]
    fn test_discovery_reads_frontmatter_without_loading_skill_body() {
        let base = temp_dir("frontmatter_only");
        let skill_dir = base.join("large-skill");
        let _ = fs::create_dir_all(&skill_dir);
        fs::write(
            skill_dir.join("SKILL.md"),
            format!(
                "---\nname: large-skill\ndescription: Metadata only\n---\n{}",
                "body\n".repeat(100_000)
            ),
        )
        .unwrap();

        let mut skills = Vec::new();
        scan_skill_dir(&base, &mut skills);
        assert_eq!(skills[0].name, "large-skill");
        assert_eq!(skills[0].description, "Metadata only");
        assert!(read_frontmatter(&skill_dir.join("SKILL.md")).unwrap().len() < 1000);
    }

    #[test]
    fn test_list_skill_files() {
        let base = temp_dir("list_files");
        let _ = fs::create_dir_all(&base);
        fs::write(base.join("SKILL.md"), "content").unwrap();
        fs::write(base.join("helper.sh"), "#!/bin/bash").unwrap();

        let files = list_skill_files(&base);
        assert!(files.contains(&"SKILL.md".to_string()));
        assert!(files.contains(&"helper.sh".to_string()));
    }

    #[test]
    fn skill_roots_are_ordered_from_explicit_overrides_to_the_owned_root() {
        let fixture = Fixture::new("root_order");
        let inputs = SkillRootInputs {
            workspace: Some(fixture.path("workspace")),
            config_dir: Some(fixture.path("config")),
            home: Some(fixture.path("home")),
            extra_dirs: vec![fixture.path("configured")],
            extra_dirs_env: None,
            harness_account_dirs: Vec::new(),
        };

        let roots = skill_roots_from(&inputs);

        assert_eq!(
            roots.iter().map(|r| r.path.clone()).collect::<Vec<_>>(),
            vec![
                fixture.path("configured"),
                fixture.path("workspace/.rustcode/skills"),
                fixture.path("workspace/.agents/skills"),
                fixture.path("workspace/.claude/skills"),
                fixture.path("home/.agents/skills"),
                fixture.path("home/.claude/skills"),
                fixture.path("config/skills"),
            ]
        );
        assert_eq!(roots[0].kind, SkillRootKind::Configured);
        assert_eq!(roots[1].kind, SkillRootKind::Workspace);
        assert_eq!(roots[3].kind, SkillRootKind::HarnessProject);
        assert_eq!(roots[4].kind, SkillRootKind::Universal);
        assert_eq!(roots[5].kind, SkillRootKind::HarnessUser);
        assert_eq!(roots[6].kind, SkillRootKind::Rustcode);
    }

    #[test]
    fn skill_roots_read_extra_dirs_from_the_environment_variable() {
        let fixture = Fixture::new("root_env");
        let first = fixture.path("first");
        let second = fixture.path("second");
        let inputs = SkillRootInputs {
            workspace: None,
            config_dir: None,
            home: None,
            extra_dirs: vec![first.clone()],
            extra_dirs_env: Some(std::env::join_paths([first.clone(), second.clone()]).unwrap()),
            harness_account_dirs: Vec::new(),
        };

        let roots = skill_roots_from(&inputs);

        // Duplicates collapse and the env var extends, it does not replace.
        assert_eq!(
            roots,
            vec![
                SkillRoot {
                    path: first,
                    kind: SkillRootKind::Configured
                },
                SkillRoot {
                    path: second,
                    kind: SkillRootKind::Configured
                }
            ]
        );
    }

    #[test]
    fn skill_roots_resolve_project_and_configured_roots_without_home() {
        let fixture = Fixture::new("root_no_home");
        let inputs = SkillRootInputs {
            workspace: Some(fixture.path("workspace")),
            config_dir: Some(fixture.path("config")),
            home: None,
            extra_dirs: vec![fixture.path("configured")],
            extra_dirs_env: None,
            harness_account_dirs: Vec::new(),
        };

        let roots = skill_roots_from(&inputs);
        let paths: Vec<PathBuf> = roots.iter().map(|r| r.path.clone()).collect();

        assert!(paths.contains(&fixture.path("workspace/.rustcode/skills")));
        assert!(paths.contains(&fixture.path("workspace/.agents/skills")));
        assert!(paths.contains(&fixture.path("config/skills")));
        // A harness's project root needs no home directory either.
        assert!(paths.contains(&fixture.path("workspace/.claude/skills")));
        assert!(!roots.contains(&SkillRoot {
            path: fixture.path("home/.agents/skills"),
            kind: SkillRootKind::Universal,
        }));
        assert!(!roots.contains(&SkillRoot {
            path: fixture.path("home/.claude/skills"),
            kind: SkillRootKind::HarnessUser,
        }));
    }

    #[test]
    fn discover_skills_scans_every_root_including_the_universal_one() {
        let fixture = Fixture::new("discover_all");
        fixture.skill(
            "workspace/.rustcode/skills/from-project",
            "project",
            "Project root",
        );
        fixture.skill(
            "workspace/.agents/skills/from-agents",
            "agents",
            "Project agents root",
        );
        fixture.skill(
            "home/.agents/skills/from-universal",
            "universal",
            "Shared root",
        );
        fixture.skill("config/skills/from-config", "owned", "RustCode root");
        fixture.skill("configured/from-extra", "extra", "Configured root");

        let skills = discover_skills_in(SkillRootInputs {
            workspace: Some(fixture.path("workspace")),
            config_dir: Some(fixture.path("config")),
            home: Some(fixture.path("home")),
            extra_dirs: vec![fixture.path("configured")],
            extra_dirs_env: None,
            harness_account_dirs: Vec::new(),
        });

        let names: Vec<&str> = skills.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, ["agents", "extra", "owned", "project", "universal"]);
    }

    #[test]
    fn discover_skills_prefers_the_project_definition_over_the_user_one() {
        let fixture = Fixture::new("discover_precedence");
        let project_dir = fixture.skill("workspace/.rustcode/skills/shared", "shared", "Project");
        fixture.skill("home/.agents/skills/shared", "shared", "Universal");
        fixture.skill("config/skills/shared", "shared", "RustCode");

        let skills = discover_skills_in(SkillRootInputs {
            workspace: Some(fixture.path("workspace")),
            config_dir: Some(fixture.path("config")),
            home: Some(fixture.path("home")),
            extra_dirs: vec![],
            extra_dirs_env: None,
            harness_account_dirs: Vec::new(),
        });

        assert_eq!(skills.len(), 1);
        assert_eq!(skills[0].path, project_dir);
        assert_eq!(skills[0].description, "Project");
    }

    #[test]
    fn discover_skills_lets_an_explicit_extra_dir_override_the_project_root() {
        let fixture = Fixture::new("discover_extra_override");
        let extra_dir = fixture.skill("configured/shared", "shared", "Configured");

        let skills = discover_skills_in(SkillRootInputs {
            workspace: Some(fixture.path("workspace")),
            config_dir: Some(fixture.path("config")),
            home: None,
            extra_dirs: vec![fixture.path("configured")],
            extra_dirs_env: None,
            harness_account_dirs: Vec::new(),
        });
        assert_eq!(skills[0].path, extra_dir);

        // The same root added through the environment variable also wins.
        let via_env = discover_skills_in(SkillRootInputs {
            workspace: Some(fixture.path("workspace")),
            config_dir: None,
            home: None,
            extra_dirs: vec![],
            extra_dirs_env: Some(std::env::join_paths([fixture.path("configured")]).unwrap()),
            harness_account_dirs: Vec::new(),
        });
        assert_eq!(via_env[0].path, extra_dir);
    }

    #[test]
    fn discover_skills_still_finds_project_skills_without_home_or_config() {
        let fixture = Fixture::new("discover_minimal");
        let project_dir = fixture.skill("workspace/.rustcode/skills/local", "local", "Local only");

        let skills = discover_skills_in(SkillRootInputs {
            workspace: Some(fixture.path("workspace")),
            config_dir: None,
            home: None,
            extra_dirs: vec![],
            extra_dirs_env: None,
            harness_account_dirs: Vec::new(),
        });

        assert_eq!(skills.len(), 1);
        assert_eq!(skills[0].path, project_dir);
    }

    #[test]
    fn only_the_rustcode_owned_root_is_created_by_fix() {
        assert!(SkillRootKind::Rustcode.is_rustcode_owned());
        assert!(!SkillRootKind::Universal.is_rustcode_owned());
        assert!(!SkillRootKind::Workspace.is_rustcode_owned());
        assert!(!SkillRootKind::Configured.is_rustcode_owned());
        assert!(!SkillRootKind::HarnessProject.is_rustcode_owned());
        assert!(!SkillRootKind::HarnessUser.is_rustcode_owned());
        assert!(SkillRootKind::HarnessProject.is_harness_owned());
        assert!(SkillRootKind::HarnessUser.is_harness_owned());
        assert!(!SkillRootKind::Universal.is_harness_owned());
    }

    // #2898: a skill installed for Claude Code is listed in Settings › Skills
    // and a project definition wins over the user's, like every other root.
    #[test]
    fn discover_skills_reads_a_harnesss_project_and_user_roots() {
        let fixture = Fixture::new("discover_harness");
        let project_dir = fixture.skill(
            "workspace/.claude/skills/claude-only",
            "claude-only",
            "Project Claude",
        );
        fixture.skill("home/.claude/skills/user-only", "user-only", "User Claude");

        let skills = discover_skills_in(SkillRootInputs {
            workspace: Some(fixture.path("workspace")),
            config_dir: None,
            home: Some(fixture.path("home")),
            extra_dirs: vec![],
            extra_dirs_env: None,
            harness_account_dirs: Vec::new(),
        });

        assert_eq!(
            skills.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
            ["claude-only", "user-only"]
        );
        assert_eq!(skills[0].path, project_dir);

        // A project harness skill beats the user's copy of the same name.
        fixture.skill(
            "home/.claude/skills/claude-only",
            "claude-only",
            "User Claude",
        );
        let skills = discover_skills_in(SkillRootInputs {
            workspace: Some(fixture.path("workspace")),
            config_dir: None,
            home: Some(fixture.path("home")),
            extra_dirs: vec![],
            extra_dirs_env: None,
            harness_account_dirs: Vec::new(),
        });
        assert_eq!(skills.len(), 2);
        assert_eq!(skills[0].path, project_dir);
        assert_eq!(skills[0].description, "Project Claude");
    }

    #[test]
    fn harness_skills_note_names_the_roots_and_the_skills_turned_off() {
        let fixture = Fixture::new("harness_note");
        fixture.skill("home/.claude/skills/deploy", "deploy", "Ship it");
        fixture.skill("config/skills/notes", "notes", "Write notes");
        let inputs = SkillRootInputs {
            workspace: Some(fixture.path("workspace")),
            config_dir: Some(fixture.path("config")),
            home: Some(fixture.path("home")),
            extra_dirs: vec![],
            extra_dirs_env: None,
            harness_account_dirs: Vec::new(),
        };
        let disabled: std::collections::HashSet<String> =
            ["deploy".to_string(), "notes".to_string()]
                .into_iter()
                .collect();

        let note = harness_skills_note_from("codex", &inputs, &disabled, None)
            .expect("a note when skills exist");

        assert!(note.starts_with("# Skills\n"));
        assert!(note.contains(&fixture.path("home/.claude/skills").display().to_string()));
        assert!(note.contains(&fixture.path("config/skills").display().to_string()));
        assert!(note.contains("<root>/<name>/SKILL.md"));
        assert!(note.contains("deploy"));
        assert!(
            note.contains("notes"),
            "a disabled skill in a RustCode root"
        );
        assert!(note.ends_with("\n\n"));

        // Claude Code loads its own roots with its own Skill tool, so naming
        // them would only send it after files it already has.
        let for_claude = harness_skills_note_from("claude-code", &inputs, &disabled, None)
            .expect("the RustCode root is still named");
        assert!(
            !for_claude.contains(&fixture.path("home/.claude/skills").display().to_string()),
            "{for_claude}"
        );
        assert!(for_claude.contains(&fixture.path("config/skills").display().to_string()));
        // `deploy` is only in Claude Code's own root and turned off, so it is
        // named once, as turned off, and never as a skill to read (#3604).
        assert!(
            for_claude.contains("Turned off in RustCode") && for_claude.contains("deploy"),
            "{for_claude}"
        );
        assert!(!for_claude.contains("Skills: deploy"), "{for_claude}");

        // Nothing installed anywhere: no note, no empty heading.
        let empty = Fixture::new("harness_note_empty");
        let empty_inputs = SkillRootInputs {
            workspace: Some(empty.path("workspace")),
            config_dir: Some(empty.path("config")),
            home: Some(empty.path("home")),
            extra_dirs: vec![],
            extra_dirs_env: None,
            harness_account_dirs: Vec::new(),
        };
        assert!(harness_skills_note_from("codex", &empty_inputs, &disabled, None).is_none());
    }

    // Only Claude Code's own skills are installed, so a Claude Code thread has
    // nothing left to be told about (#2898).
    #[test]
    fn claude_code_gets_no_note_when_it_only_has_its_own_roots() {
        let fixture = Fixture::new("harness_note_claude_only");
        fixture.skill("home/.claude/skills/deploy", "deploy", "Ship it");
        fixture.skill(
            "workspace/.claude/skills/project-only",
            "project-only",
            "Project skill",
        );
        fixture.skill(
            "accounts/work/skills/login-only",
            "login-only",
            "Login skill",
        );
        let inputs = SkillRootInputs {
            workspace: Some(fixture.path("workspace")),
            config_dir: Some(fixture.path("config")),
            home: Some(fixture.path("home")),
            extra_dirs: vec![],
            extra_dirs_env: None,
            harness_account_dirs: vec![fixture.path("accounts/work")],
        };

        // Another harness is told about all of them, including the login's.
        let note =
            harness_skills_note_from("gemini", &inputs, &std::collections::HashSet::new(), None)
                .unwrap();
        assert!(
            note.contains(&fixture.path("accounts/work/skills").display().to_string()),
            "{note}"
        );
        assert!(
            note.contains(
                &fixture
                    .path("workspace/.claude/skills")
                    .display()
                    .to_string()
            )
        );

        assert!(
            harness_skills_note_from("claude-code", &inputs, &Default::default(), None).is_none(),
            "Claude Code needs no note for skills it loads itself"
        );
    }

    // A harness with no skill tool of its own is told which skills exist, by
    // name, so it reads the right `SKILL.md` without listing every root; a
    // skill turned off is named once, as off (#3604).
    #[test]
    fn harness_skills_note_lists_the_skills_that_may_be_used() {
        let fixture = Fixture::new("harness_note_names");
        fixture.skill("home/.agents/skills/deploy", "deploy", "Ship it");
        fixture.skill("home/.agents/skills/review", "review", "Review it");
        fixture.skill("home/.claude/skills/claude-own", "claude-own", "Own");
        let inputs = SkillRootInputs {
            workspace: Some(fixture.path("workspace")),
            config_dir: None,
            home: Some(fixture.path("home")),
            extra_dirs: vec![],
            extra_dirs_env: None,
            harness_account_dirs: Vec::new(),
        };
        let disabled: std::collections::HashSet<String> =
            ["review".to_string()].into_iter().collect();

        let note = harness_skills_note_from("pi", &inputs, &disabled, None).unwrap();
        assert!(note.contains(" Skills: claude-own, deploy."), "{note}");
        assert!(note.contains("off in RustCode"), "{note}");
        assert!(note.contains("them: review."), "{note}");

        // Claude Code loads `claude-own` itself, so only `deploy` is named.
        let note = harness_skills_note_from("claude-code", &inputs, &disabled, None).unwrap();
        assert!(note.contains(" Skills: deploy."), "{note}");
        assert!(!note.contains("claude-own"), "{note}");
    }

    // Claude Code loads `~/.claude/skills` itself, but a skill turned off in
    // RustCode is turned off for it too, so its note says so even when it has
    // no other root (#3604).
    #[test]
    fn claude_code_hears_about_its_own_skills_that_are_turned_off() {
        let fixture = Fixture::new("harness_note_claude_off");
        fixture.skill("home/.claude/skills/deploy", "deploy", "Ship it");
        fixture.skill("home/.claude/skills/keep", "keep", "Keep it");
        fixture.skill(
            "workspace/.claude/skills/project-only",
            "project-only",
            "Project",
        );
        let inputs = SkillRootInputs {
            workspace: Some(fixture.path("workspace")),
            config_dir: None,
            home: Some(fixture.path("home")),
            extra_dirs: vec![],
            extra_dirs_env: None,
            harness_account_dirs: Vec::new(),
        };
        let disabled: std::collections::HashSet<String> =
            ["deploy".to_string(), "project-only".to_string()]
                .into_iter()
                .collect();

        let note = harness_skills_note_from("claude-code", &inputs, &disabled, None).unwrap();
        assert_eq!(
            note,
            "# Skills\nTurned off in RustCode, so do not use even if your own settings list them: deploy, project-only.\n\n"
        );
    }

    // A thread on a named Claude Code login does not see `~/.claude/skills`
    // (#3604): the note names that root and other logins' roots to it, and
    // leaves out only the project root and the login's own.
    #[test]
    fn a_named_claude_code_login_is_told_about_the_user_roots_it_cannot_see() {
        let fixture = Fixture::new("harness_note_claude_login");
        fixture.skill("home/.claude/skills/deploy", "deploy", "Ship it");
        fixture.skill(
            "workspace/.claude/skills/project-only",
            "project-only",
            "Project skill",
        );
        fixture.skill("accounts/work/skills/work-only", "work-only", "Work");
        fixture.skill("accounts/home/skills/home-only", "home-only", "Home");
        let inputs = SkillRootInputs {
            workspace: Some(fixture.path("workspace")),
            config_dir: Some(fixture.path("config")),
            home: Some(fixture.path("home")),
            extra_dirs: vec![],
            extra_dirs_env: None,
            harness_account_dirs: vec![
                fixture.path("accounts/work"),
                fixture.path("accounts/home"),
            ],
        };
        let shown = |path: &str| fixture.path(path).display().to_string();

        let own = fixture.path("accounts/work/skills");
        let note =
            harness_skills_note_from("claude-code", &inputs, &Default::default(), Some(&own))
                .expect("the roots this login cannot see are named");
        assert!(note.contains(&shown("home/.claude/skills")), "{note}");
        assert!(note.contains(&shown("accounts/home/skills")), "{note}");
        assert!(!note.contains(&shown("accounts/work/skills")), "{note}");
        assert!(!note.contains(&shown("workspace/.claude/skills")), "{note}");

        // The default login reads `~/.claude/skills` itself.
        let own = fixture.path("home/.claude/skills");
        let note =
            harness_skills_note_from("claude-code", &inputs, &Default::default(), Some(&own))
                .expect("the logins' roots are named");
        assert!(!note.contains(&shown("home/.claude/skills")), "{note}");
        assert!(note.contains(&shown("accounts/work/skills")), "{note}");
    }

    // A named Claude Code login reads `<CLAUDE_CONFIG_DIR>/skills`, not
    // `~/.claude/skills`, so each account directory is a root of its own.
    #[test]
    fn a_named_claude_code_accounts_skills_are_discovered() {
        let fixture = Fixture::new("discover_account_roots");
        let account_dir = fixture.skill(
            "accounts/work/skills/work-only",
            "work-only",
            "From the work login",
        );
        let inputs = SkillRootInputs {
            workspace: Some(fixture.path("workspace")),
            config_dir: Some(fixture.path("config")),
            home: Some(fixture.path("home")),
            extra_dirs: vec![],
            extra_dirs_env: None,
            harness_account_dirs: vec![fixture.path("accounts/work")],
        };

        let roots = skill_roots_from(&inputs);
        assert!(roots.contains(&SkillRoot {
            path: fixture.path("accounts/work/skills"),
            kind: SkillRootKind::HarnessUser,
        }));

        let skills = discover_skills_in(inputs);
        assert_eq!(
            skills
                .iter()
                .find(|skill| skill.name == "work-only")
                .map(|skill| skill.path.clone()),
            Some(account_dir)
        );
    }

    // The built-in prompt catalog must not inherit another tool's skills: they
    // were once dumped into every prompt that way. Settings still lists them.
    #[test]
    fn the_prompt_catalog_leaves_harness_roots_out_and_settings_keeps_them() {
        let fixture = Fixture::new("catalog_harness_roots");
        fixture.skill(
            "workspace/.claude/skills/claude-only",
            "claude-only",
            "Claude",
        );
        fixture.skill("home/.claude/skills/user-only", "user-only", "Claude user");
        fixture.skill("config/skills/owned", "owned", "RustCode");
        let inputs = SkillRootInputs {
            workspace: Some(fixture.path("workspace")),
            config_dir: Some(fixture.path("config")),
            home: Some(fixture.path("home")),
            extra_dirs: vec![],
            extra_dirs_env: None,
            harness_account_dirs: Vec::new(),
        };

        let all = with_builtin_skills(discover_skills_in(inputs.clone()));
        let named =
            |skills: &[SkillMetadata], name: &str| skills.iter().any(|skill| skill.name == name);
        assert!(named(&all, "user-only"), "Settings lists every root");

        let catalog = with_builtin_skills(discover_skills_in_matching(inputs, |kind| {
            !kind.is_harness_owned()
        }));
        assert!(!named(&catalog, "claude-only"));
        assert!(!named(&catalog, "user-only"));
        assert!(named(&catalog, "owned"));
        assert!(
            named(&catalog, "smart-ui"),
            "built-in skills still ride along"
        );
    }

    // The note rides in every request of an external harness, so it is capped:
    // many roots, deep paths and long names still fit the budget.
    #[test]
    fn the_harness_note_stays_within_its_byte_cap() {
        let fixture = Fixture::new("harness_note_budget");
        // Roots that exist, each with one skill: the note must name a few and
        // count the rest, not print them all.
        let long_root = "deeply/nested/working/directory/that/keeps/going/on/and/on/and/on";
        let mut extra_dirs = Vec::new();
        for index in 0..120 {
            let root = format!("extra/{long_root}/{index}");
            fixture.skill(
                &format!("{root}/skill-{index}"),
                &format!("skill-{index}"),
                "Extra",
            );
            extra_dirs.push(fixture.path(&root));
        }
        // One absurdly deep root is cut short, not dropped: a path over the
        // per-root cap is still the root the skill is in.
        let deep = (0..9).map(|_| "d".repeat(48)).collect::<Vec<_>>().join("/");
        fixture.skill(&format!("{deep}/deep-skill"), "deep-skill", "Deep");
        extra_dirs.insert(0, fixture.path(&deep));
        let inputs = SkillRootInputs {
            workspace: Some(fixture.path("workspace")),
            config_dir: Some(fixture.path("config")),
            home: Some(fixture.path("home")),
            extra_dirs,
            extra_dirs_env: None,
            harness_account_dirs: Vec::new(),
        };
        // Long, many, and turned off: the name list has to be cut too.
        let disabled: std::collections::HashSet<String> = (0..60)
            .map(|i| format!("{}{i}", "x".repeat(40)))
            .chain((0..120).map(|i| format!("skill-{i}")))
            .collect();

        let note = harness_skills_note_from("codex", &inputs, &disabled, None).unwrap();

        assert!(
            note.len() <= MAX_HARNESS_SKILLS_NOTE_BYTES,
            "the note is {} bytes",
            note.len()
        );
        assert!(note.contains("more roots"), "{note}");
        assert!(note.contains("more."), "{note}");
        assert!(note.contains('…'), "a path over the per-root cap is cut");
    }

    #[test]
    fn malformed_skill_file_is_skipped_and_the_rest_of_the_root_is_read() {
        let fixture = Fixture::new("malformed");
        let good = fixture.skill("skills/good", "good", "Readable");
        let broken = fixture.path("skills/broken");
        fs::create_dir_all(&broken).unwrap();
        fs::write(broken.join("SKILL.md"), [0xff, 0xfe, 0x00]).unwrap();

        let mut skills = Vec::new();
        scan_skill_dir(&fixture.path("skills"), &mut skills);

        assert_eq!(skills.len(), 1);
        assert_eq!(skills[0].path, good);
    }

    #[test]
    fn format_skill_roots_lists_every_root_and_marks_missing_ones() {
        let fixture = Fixture::new("format_roots");
        fs::create_dir_all(fixture.path("present")).unwrap();
        let roots = vec![
            SkillRoot {
                path: fixture.path("present"),
                kind: SkillRootKind::Universal,
            },
            SkillRoot {
                path: fixture.path("absent"),
                kind: SkillRootKind::Rustcode,
            },
        ];

        let rendered = format_skill_roots(&roots);

        assert!(rendered.contains("1. "));
        assert!(rendered.contains(&fixture.path("present").display().to_string()));
        assert!(!rendered.contains(&format!("{}(missing)", fixture.path("present").display())));
        assert!(rendered.contains("(missing)"));
    }

    #[test]
    fn test_get_skill_content_by_name() {
        let base = temp_dir("get_skill");
        let skill_dir = base.join("my-skill");
        let _ = fs::create_dir_all(&skill_dir);
        fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: my-skill\ndescription: My skill\n---\nBody",
        )
        .unwrap();

        // Test parse directly since discover_skills scans fixed paths
        let content = fs::read_to_string(skill_dir.join("SKILL.md")).unwrap();
        let parsed = parse_frontmatter(&content);
        assert_eq!(parsed.name, "my-skill");
        assert_eq!(parsed.description, "My skill");
    }

    #[test]
    fn skill_routing_hint_matches_an_explicit_available_skill_name() {
        let skills = [test_metadata("solidtime", "Solidtime workflow")];

        let hint = skill_routing_hint("Please check Solidtime for this week.", &skills, &[])
            .expect("explicitly named skill should route");

        assert!(hint.contains("use_skill"));
        assert!(hint.contains("solidtime"));
    }

    #[test]
    fn skill_routing_hint_ignores_unrelated_prompts() {
        let skills = [test_metadata("solidtime", "Solidtime workflow")];

        assert!(skill_routing_hint("Please inspect the time module.", &skills, &[]).is_none());
        assert!(skill_routing_hint("Please inspect solidtimes.", &skills, &[]).is_none());
        assert!(
            skill_routing_hint("Please inspect solidtime-like behavior.", &skills, &[]).is_none()
        );
    }

    #[test]
    fn skill_routing_hint_does_not_guess_from_a_name_component() {
        let skills = [test_metadata("release-automation", "Release workflow")];

        assert!(skill_routing_hint("Clean this up and release it.", &skills, &[]).is_none());
    }

    #[test]
    fn skill_routing_hint_does_not_route_email_to_cloudflare_email_service() {
        let skills = [test_metadata(
            "cloudflare-email-service",
            "Cloudflare email workflow",
        )];

        assert!(
            skill_routing_hint("Build a Bun API that stores email addresses.", &skills, &[])
                .is_none()
        );
        assert!(
            skill_routing_hint("Use cloudflare-email-service for delivery.", &skills, &[],)
                .is_some()
        );
    }

    #[test]
    fn successful_load_suppresses_same_turn_routing_hint() {
        let skills = [test_metadata("solidtime", "Solidtime workflow")];

        assert!(
            skill_routing_hint(
                "Please check Solidtime for this week.",
                &skills,
                &["solidtime".to_string()],
            )
            .is_none()
        );
    }

    #[test]
    fn successful_load_only_suppresses_the_current_user_turn() {
        let loaded = |name: &str| {
            rustcode_core::ChatMessage::new(
                "tool",
                format!("use_skill: <skill_content name=\"{name}\">\ninstructions"),
            )
            .with_tool_result(rustcode_core::ToolResultRecord {
                workspace_generation: None,
                workspace_epoch: None,
                evidence_hash: None,
                tool_name: "use_skill".to_string(),
                success: true,
                ..Default::default()
            })
        };
        let history = vec![
            rustcode_core::ChatMessage::new("user", "old request"),
            loaded("solidtime"),
            rustcode_core::ChatMessage::new("user", "new request: use solidtime"),
        ];
        let skills = [test_metadata("solidtime", "Solidtime workflow")];

        let loaded_skills = loaded_skills_since_latest_user(&history);
        assert!(loaded_skills.is_empty());
        assert!(skill_routing_hint("use solidtime", &skills, &loaded_skills).is_some());
    }

    // Session 01a130ea (#1970): the worklog skill was loaded in turn 1 and
    // loaded again, in full, in turn 2.
    #[test]
    fn a_load_from_the_previous_turn_is_still_in_context() {
        let loaded = |name: &str| {
            rustcode_core::ChatMessage::new(
                "tool",
                format!("use_skill: <skill_content name=\"{name}\">\ninstructions"),
            )
            .with_tool_result(rustcode_core::ToolResultRecord {
                tool_name: "use_skill".to_string(),
                success: true,
                ..Default::default()
            })
        };
        let mut history = vec![
            rustcode_core::ChatMessage::new("user", "log my hours"),
            loaded("worklog"),
            rustcode_core::ChatMessage::new("user", "now check the active timer"),
        ];
        assert_eq!(loaded_skills_in_context(&history), vec!["worklog"]);

        // Two user turns later the old tool result may be dropped from the
        // request, so the skill must be loaded in full again.
        history.push(rustcode_core::ChatMessage::new("user", "and the clients"));
        assert!(loaded_skills_in_context(&history).is_empty());
        assert!(loaded_skills_in_context(&[]).is_empty());
    }

    #[test]
    fn failed_load_does_not_suppress_routing_hint() {
        let history = vec![
            rustcode_core::ChatMessage::new("user", "use solidtime"),
            rustcode_core::ChatMessage::new("tool", "use_skill: Skill not found").with_tool_result(
                rustcode_core::ToolResultRecord {
                    workspace_generation: None,
                    workspace_epoch: None,
                    evidence_hash: None,
                    tool_name: "use_skill".to_string(),
                    success: false,
                    ..Default::default()
                },
            ),
        ];
        assert!(loaded_skills_since_latest_user(&history).is_empty());
    }

    fn trigger_metadata(
        name: &str,
        triggers: &[&str],
        keywords: &[&str],
        priority: i32,
    ) -> SkillMetadata {
        SkillMetadata {
            name: name.to_string(),
            description: format!("{name} workflow"),
            path: PathBuf::from(format!("/skills/{name}")),
            triggers: triggers.iter().map(|s| s.to_string()).collect(),
            keywords: keywords.iter().map(|s| s.to_string()).collect(),
            priority,
        }
    }

    #[test]
    fn select_prefers_trigger_over_keyword_and_priority_breaks_ties() {
        let skills = vec![
            trigger_metadata("shipper", &["deploy"], &[], 0),
            trigger_metadata("docker-helper", &[], &["docker"], 0),
            trigger_metadata("shipper-prio", &["deploy"], &[], 5),
        ];
        let ranked = select_skills_for_prompt("please deploy with docker", &skills, &[], 3);
        assert_eq!(ranked[0].0.name, "shipper-prio");
        assert_eq!(ranked[1].0.name, "shipper");
        assert_eq!(ranked[2].0.name, "docker-helper");
    }

    #[test]
    fn select_excludes_loaded_and_explicit_name_mentions() {
        let skills = vec![trigger_metadata("deploy", &["deploy"], &[], 0)];
        assert!(
            select_skills_for_prompt("deploy now", &skills, &["deploy".to_string()], 3).is_empty()
        );
        // Explicit name mentions stay on the routing-hint path, not relevance.
        assert!(select_skills_for_prompt("use deploy now", &skills, &[], 3).is_empty());
        assert!(relevant_skills_hint("unrelated prompt", &skills, &[]).is_none());
    }
    #[test]
    fn description_routes_natural_music_state_without_explicit_metadata() {
        let mut spotify = trigger_metadata("spotify", &[], &[], 0);
        spotify.description =
            "Control Spotify playback, play music/artists, manage playlists, volume, or devices"
                .into();
        let skills = vec![spotify];
        assert_eq!(
            select_skills_for_prompt("what song am I listening to", &skills, &[], 3).len(),
            1
        );
        assert!(
            select_skills_for_prompt("write a song parser in Rust", &skills, &[], 3).is_empty()
        );
        assert!(select_skills_for_prompt("what is the time", &skills, &[], 3).is_empty());
        assert!(select_skills_for_prompt("play", &skills, &[], 3).is_empty());
    }
    #[test]
    fn description_routing_ignores_generic_verbs_and_fillers() {
        let mut break_ui = trigger_metadata("break-ui", &[], &[], 0);
        break_ui.description = "Try to break a piece of UI by feeding it worst-case data — long \
            names, unbreakable emails, one-letter names, missing fields, huge counts, zero items, \
            long labels, non-Latin text, emoji, extreme numbers — then render it behind a \
            \"Demo data / Worst case\" toggle and report everything that broke, with the fix for \
            each. Use when the user asks to stress-test, break, or find edge cases in a component \
            or screen, or to \"try the worst case\"."
            .into();
        let skills = vec![break_ui];
        for prompt in [
            "render visualization blocks in the macos app",
            "okay do yo uknow how to render these new visualization bloks in the macos app or the wdigets, try so i can see",
            "Use the vinmonopolet MCP to find any one product with 'riesling' in its name. Reply with just its name.",
        ] {
            assert!(
                select_skills_for_prompt(prompt, &skills, &[], 3).is_empty(),
                "{prompt:?} should not route to break-ui"
            );
        }
        assert_eq!(
            select_skills_for_prompt(
                "stress-test this component with worst-case data",
                &skills,
                &[],
                3
            )
            .len(),
            1
        );
    }
    #[test]
    fn description_routing_has_bounded_catalog_overhead() {
        let skills = (0..1000)
            .map(|i| {
                let mut skill = trigger_metadata(&format!("music-{i}"), &[], &[], 0);
                skill.description = "Control music playback".into();
                skill
            })
            .collect::<Vec<_>>();
        let hint = relevant_skills_hint("what song am I listening to", &skills, &[]).unwrap();
        assert_eq!(
            hint.lines().filter(|line| line.starts_with("- ")).count(),
            3
        );
        assert!(hint.len() < 2000);
    }
}
