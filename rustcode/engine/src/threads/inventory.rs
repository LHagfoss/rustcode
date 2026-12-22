//! The thread inventory `list_sessions` and `list_projects` answer from
//! (issue 4856): one canonical entry per thread, the filters a caller may
//! narrow by, the counts behind every number, and a cursor page instead of a
//! silent cut at fifty.
//!
//! Lifecycle and execution are two axes and are never merged here. Lifecycle
//! is what the user decided about a thread — `active`, `review` or `settled`
//! (`status::lifecycle`); execution is what its turn does right now — `idle`,
//! `running` or `needs_input` (`status::execution`). A settled thread whose
//! last turn still runs is settled and running.

use std::collections::BTreeMap;

use serde_json::{Value, json};

/// Threads or projects one page returns when the call names no `limit`.
pub(crate) const DEFAULT_PAGE: usize = 50;
/// The most one page returns; a larger `limit` is refused, not honoured.
pub(crate) const MAX_PAGE: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Lifecycle {
    Active,
    Review,
    Settled,
}

impl Lifecycle {
    pub(crate) const VALUES: [&'static str; 3] = ["active", "review", "settled"];

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Review => "review",
            Self::Settled => "settled",
        }
    }

    pub(crate) fn parse(text: &str) -> Option<Self> {
        match text {
            "active" => Some(Self::Active),
            "review" => Some(Self::Review),
            "settled" => Some(Self::Settled),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Execution {
    Idle,
    Running,
    NeedsInput,
    Stalled,
}

impl Execution {
    pub(crate) const VALUES: [&'static str; 4] = ["idle", "running", "needs_input", "stalled"];

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Running => "running",
            Self::NeedsInput => "needs_input",
            Self::Stalled => "stalled",
        }
    }

    pub(crate) fn parse(text: &str) -> Option<Self> {
        match text {
            "idle" => Some(Self::Idle),
            "running" => Some(Self::Running),
            "needs_input" => Some(Self::NeedsInput),
            "stalled" => Some(Self::Stalled),
            _ => None,
        }
    }
}

/// One thread as every inventory read states it.
#[derive(Debug, Clone)]
pub(crate) struct Entry {
    pub id: String,
    pub title: String,
    /// The thread's project, cleaned; empty when it has none (`unassigned`).
    pub project: String,
    pub lifecycle: Lifecycle,
    pub execution: Execution,
    /// Whether the thread is currently snoozed (`snoozed_until > now`).
    pub snoozed: bool,
    /// RFC 3339 wake time when snoozed.
    pub snoozed_until: Option<String>,
    /// The thread that started this one.
    pub child: bool,
    pub worktree: bool,
    pub harness: String,
    /// RFC 3339 in UTC, or empty when nothing recorded one.
    pub updated_at: String,
}

pub(crate) const VIEWS: [&str; 5] = ["all", "open", "working", "done", "snoozed"];
pub(crate) const SORTS: [&str; 4] = ["recent", "oldest", "title", "attention"];

impl Entry {
    pub(crate) fn working(&self) -> bool {
        matches!(self.execution, Execution::Running | Execution::NeedsInput)
    }

    fn attention(&self) -> u8 {
        match (self.execution, self.lifecycle) {
            (Execution::NeedsInput, _) => 0,
            (Execution::Stalled, _) => 1,
            (_, Lifecycle::Review) => 2,
            (Execution::Running, _) => 3,
            (_, Lifecycle::Active) => 4,
            _ => 5,
        }
    }

    fn project_state(&self) -> ProjectState {
        if self.project.is_empty() {
            ProjectState::Unassigned
        } else {
            ProjectState::Assigned
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProjectState {
    Assigned,
    Unassigned,
}

/// What a call narrows the inventory to. Every switch is off only when the
/// caller asked for it: the default inventory is all of them.
#[derive(Debug, Clone, Default)]
pub(crate) struct Filter {
    /// Words that must all appear in the title, lowercased.
    pub words: Vec<String>,
    pub view: Option<String>,
    pub harness: Option<String>,
    pub lifecycle: Option<Lifecycle>,
    pub execution: Option<Execution>,
    pub children: bool,
    pub worktrees: bool,
    pub unassigned: bool,
    pub snoozed: bool,
}

impl Filter {
    /// Every kind of thread, narrowed only by what the call names.
    pub(crate) fn named(
        words: Vec<String>,
        lifecycle: Option<Lifecycle>,
        execution: Option<Execution>,
        children: bool,
        worktrees: bool,
        unassigned: bool,
        snoozed: bool,
    ) -> Self {
        Self {
            words,
            view: None,
            harness: None,
            lifecycle,
            execution,
            children,
            worktrees,
            unassigned,
            snoozed,
        }
    }

    pub(crate) fn matches(&self, entry: &Entry) -> bool {
        let visible = match self.view.as_deref() {
            Some("open") => entry.lifecycle != Lifecycle::Settled,
            Some("done") => entry.lifecycle == Lifecycle::Settled,
            Some("working") => entry.working(),
            Some("snoozed") => entry.snoozed,
            _ => true,
        };
        if !visible
            || self
                .harness
                .as_ref()
                .is_some_and(|wanted| wanted != &entry.harness)
        {
            return false;
        }
        let title = entry.title.to_lowercase();
        if !self.words.iter().all(|word| title.contains(word.as_str())) {
            return false;
        }
        if self
            .lifecycle
            .is_some_and(|wanted| wanted != entry.lifecycle)
        {
            return false;
        }
        if self
            .execution
            .is_some_and(|wanted| wanted != entry.execution)
        {
            return false;
        }
        if !self.children && entry.child {
            return false;
        }
        if !self.worktrees && entry.worktree {
            return false;
        }
        if !self.unassigned && entry.project_state() == ProjectState::Unassigned {
            return false;
        }
        if !self.snoozed && entry.snoozed {
            return false;
        }
        true
    }
}

/// The counts behind a listing: what the scope held, what the filters left,
/// and how that splits by each axis.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Counts {
    pub total: usize,
    pub matching: usize,
    pub active: usize,
    pub review: usize,
    pub settled: usize,
    pub idle: usize,
    pub stalled: usize,
    pub running: usize,
    pub needs_input: usize,
    pub snoozed: usize,
    pub children: usize,
    pub worktrees: usize,
    pub unassigned: usize,
}

impl Counts {
    pub(crate) fn of(scope: &[Entry], filter: &Filter) -> Self {
        let mut counts = Self {
            total: scope.len(),
            ..Self::default()
        };
        for entry in scope.iter().filter(|entry| filter.matches(entry)) {
            counts.matching += 1;
            match entry.lifecycle {
                Lifecycle::Active => counts.active += 1,
                Lifecycle::Review => counts.review += 1,
                Lifecycle::Settled => counts.settled += 1,
            }
            match entry.execution {
                Execution::Idle => counts.idle += 1,
                Execution::Stalled => counts.stalled += 1,
                Execution::Running => counts.running += 1,
                Execution::NeedsInput => counts.needs_input += 1,
            }
            if entry.snoozed {
                counts.snoozed += 1;
            }
            if entry.child {
                counts.children += 1;
            }
            if entry.worktree {
                counts.worktrees += 1;
            }
            if entry.project_state() == ProjectState::Unassigned {
                counts.unassigned += 1;
            }
        }
        counts
    }

    pub(crate) fn to_json(&self) -> Value {
        json!({
            "total": self.total,
            "matching": self.matching,
            "active": self.active,
            "review": self.review,
            "settled": self.settled,
            "open": self.active + self.review,
            "done": self.settled,
            "working": self.running + self.needs_input,
            "idle": self.idle,
            "stalled": self.stalled,
            "running": self.running,
            "needs_input": self.needs_input,
            "snoozed": self.snoozed,
            "children": self.children,
            "worktrees": self.worktrees,
            "unassigned": self.unassigned,
        })
    }
}

/// One page of an ordered list, by its keys.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Paged {
    /// The first index the page starts at.
    pub start: usize,
    /// One past the last index the page holds.
    pub end: usize,
    /// The key to pass as `after` for the next page, when there is one.
    pub next: Option<String>,
    pub has_more: bool,
}

/// The window `after` and `limit` select from an ordered list. `after` names
/// the last key an earlier page returned; a key that is not in the list is
/// refused rather than silently answered from the start.
pub(crate) fn page_by<T>(
    ordered: &[T],
    key: impl Fn(&T) -> &str,
    after: Option<&str>,
    limit: usize,
) -> Result<Paged, String> {
    let start = match after.map(str::trim).filter(|after| !after.is_empty()) {
        None => 0,
        Some(after) => ordered
            .iter()
            .position(|row| key(row) == after)
            .map(|at| at + 1)
            .ok_or_else(|| {
                format!(
                    "after `{after}` is not in this list; call again without `after` to start over"
                )
            })?,
    };
    let end = start.saturating_add(limit).min(ordered.len());
    let has_more = end < ordered.len();
    let next = has_more
        .then(|| {
            ordered
                .get(end.saturating_sub(1))
                .map(|row| key(row).to_owned())
        })
        .flatten();
    Ok(Paged {
        start,
        end,
        next,
        has_more,
    })
}

/// `limit` as the call named it, defaulting and refusing rather than cutting.
pub(crate) fn limit(asked: Option<u64>) -> Result<usize, String> {
    match asked {
        None => Ok(DEFAULT_PAGE),
        Some(asked) => {
            let asked = usize::try_from(asked).unwrap_or(usize::MAX);
            if (1..=MAX_PAGE).contains(&asked) {
                Ok(asked)
            } else {
                Err(format!("limit must be 1 to {MAX_PAGE}"))
            }
        }
    }
}

pub(crate) fn sort_entries(entries: &mut [Entry], sort: &str) {
    match sort {
        "title" => entries.sort_by_cached_key(|row| (row.title.to_lowercase(), row.id.clone())),
        "oldest" => entries.sort_by(|a, b| {
            a.updated_at
                .is_empty()
                .cmp(&b.updated_at.is_empty())
                .then_with(|| a.updated_at.cmp(&b.updated_at))
                .then_with(|| a.id.cmp(&b.id))
        }),
        _ => entries.sort_by(|a, b| {
            let priority = if sort == "attention" {
                a.attention().cmp(&b.attention())
            } else {
                std::cmp::Ordering::Equal
            };
            priority
                .then_with(|| b.updated_at.cmp(&a.updated_at))
                .then_with(|| a.id.cmp(&b.id))
        }),
    }
}

/// One project as `list_projects` states it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProjectEntry {
    pub path: String,
    pub threads: usize,
    pub working: bool,
    pub updated_at: String,
}

/// The projects the entries belong to, newest first, and the threads no
/// project holds.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Projects {
    pub rows: Vec<ProjectEntry>,
    pub unassigned_threads: usize,
    pub worktree_threads: usize,
    pub child_threads: usize,
    pub threads: usize,
}

pub(crate) fn projects_of(entries: &[Entry]) -> Projects {
    let mut by_path: BTreeMap<&str, ProjectEntry> = BTreeMap::new();
    let mut projects = Projects {
        threads: entries.len(),
        ..Projects::default()
    };
    for entry in entries {
        if entry.worktree {
            projects.worktree_threads += 1;
        }
        if entry.child {
            projects.child_threads += 1;
        }
        if entry.project_state() == ProjectState::Unassigned {
            projects.unassigned_threads += 1;
            continue;
        }
        let row = by_path
            .entry(entry.project.as_str())
            .or_insert_with(|| ProjectEntry {
                path: entry.project.clone(),
                threads: 0,
                working: false,
                updated_at: String::new(),
            });
        row.threads += 1;
        row.working |= entry.execution == Execution::Running;
        if entry.updated_at > row.updated_at {
            row.updated_at = entry.updated_at.clone();
        }
    }
    projects.rows = by_path.into_values().collect();
    projects.rows.sort_by(|left, right| {
        right
            .updated_at
            .cmp(&left.updated_at)
            .then_with(|| left.path.cmp(&right.path))
    });
    projects
}

impl Projects {
    /// The counts behind the project listing: every thread that went in, and
    /// the ones no project row holds because they have no project.
    pub(crate) fn to_counts(&self, returned: usize) -> Value {
        json!({
            "projects": self.rows.len(),
            "returned_projects": returned,
            "threads": self.threads,
            "unassigned_threads": self.unassigned_threads,
            "worktree_threads": self.worktree_threads,
            "child_threads": self.child_threads,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str, updated_at: &str) -> Entry {
        Entry {
            id: id.to_owned(),
            title: format!("thread {id}"),
            project: "/p".to_owned(),
            lifecycle: Lifecycle::Active,
            execution: Execution::Idle,
            snoozed: false,
            snoozed_until: None,
            child: false,
            worktree: false,
            harness: "rustcode".to_owned(),
            updated_at: updated_at.to_owned(),
        }
    }

    fn all() -> Filter {
        Filter::named(Vec::new(), None, None, true, true, true, true)
    }

    #[test]
    fn a_page_names_the_next_key_and_never_cuts_silently() {
        let mut entries: Vec<Entry> = (0..120)
            .map(|at| {
                entry(
                    &format!("id{at:03}"),
                    &format!("2026-11-{:02}T00:00:00+00:00", at % 28 + 1),
                )
            })
            .collect();
        sort_entries(&mut entries, "recent");
        let first = page_by(&entries, |row| row.id.as_str(), None, DEFAULT_PAGE).unwrap();
        assert_eq!(first.end, DEFAULT_PAGE);
        assert!(first.has_more);
        let next = first.next.clone().expect("a cursor");
        let second = page_by(&entries, |row| row.id.as_str(), Some(&next), DEFAULT_PAGE).unwrap();
        assert_eq!(second.start, DEFAULT_PAGE);
        assert!(second.end > second.start);
        let third = page_by(
            &entries,
            |row| row.id.as_str(),
            second.next.as_deref(),
            DEFAULT_PAGE,
        )
        .unwrap();
        assert!(!third.has_more);
        assert_eq!(third.end, entries.len());
        assert_eq!(second.end, third.start, "pages neither overlap nor skip");
    }

    #[test]
    fn a_cursor_from_somewhere_else_is_refused_not_ignored() {
        let mut entries = vec![
            entry("a", "2026-11-01T00:00:00+00:00"),
            entry("b", "2026-11-02T00:00:00+00:00"),
        ];
        sort_entries(&mut entries, "recent");
        let refused = page_by(&entries, |row| row.id.as_str(), Some("gone"), 1).unwrap_err();
        assert!(refused.contains("`gone` is not in this list"), "{refused}");
        assert!(page_by(&entries, |row| row.id.as_str(), Some("  "), 1).is_ok());
    }

    #[test]
    fn a_limit_outside_the_span_is_refused() {
        assert_eq!(limit(None), Ok(DEFAULT_PAGE));
        assert_eq!(limit(Some(1)), Ok(1));
        assert_eq!(limit(Some(MAX_PAGE as u64)), Ok(MAX_PAGE));
        assert!(limit(Some(0)).is_err());
        assert!(limit(Some(MAX_PAGE as u64 + 1)).is_err());
    }

    #[test]
    fn settled_and_running_are_two_axes() {
        let mut settled_running = entry("a", "2026-11-01T00:00:00+00:00");
        settled_running.lifecycle = Lifecycle::Settled;
        settled_running.execution = Execution::Running;
        let scope = vec![settled_running];
        let settled = Filter::named(
            Vec::new(),
            Some(Lifecycle::Settled),
            None,
            true,
            true,
            true,
            true,
        );
        let running = Filter::named(
            Vec::new(),
            None,
            Some(Execution::Running),
            true,
            true,
            true,
            true,
        );
        assert_eq!(Counts::of(&scope, &settled).matching, 1);
        assert_eq!(Counts::of(&scope, &running).matching, 1);
        let counts = Counts::of(&scope, &all());
        assert_eq!((counts.settled, counts.running), (1, 1));
    }

    #[test]
    fn the_filters_count_what_they_hide() {
        let mut child = entry("child", "2026-11-02T00:00:00+00:00");
        child.child = true;
        child.project.clear();
        let mut worktree = entry("worktree", "2026-11-03T00:00:00+00:00");
        worktree.worktree = true;
        worktree.title = "Fix the parser".to_owned();
        let mut snoozed = entry("snoozed", "2026-11-04T00:00:00+00:00");
        snoozed.snoozed = true;
        snoozed.snoozed_until = Some("2026-12-30T09:00:00+00:00".to_owned());
        let scope = vec![
            entry("plain", "2026-11-01T00:00:00+00:00"),
            child,
            worktree,
            snoozed,
        ];
        let counts = Counts::of(&scope, &all());
        assert_eq!(counts.total, 4);
        assert_eq!(counts.matching, 4);
        assert_eq!(
            (
                counts.children,
                counts.worktrees,
                counts.unassigned,
                counts.snoozed
            ),
            (1, 1, 1, 1)
        );
        let no_children = Filter::named(Vec::new(), None, None, false, true, true, true);
        assert_eq!(Counts::of(&scope, &no_children).matching, 3);
        let no_snoozed = Filter::named(Vec::new(), None, None, true, true, true, false);
        let without_snoozed = Counts::of(&scope, &no_snoozed);
        assert_eq!((without_snoozed.matching, without_snoozed.snoozed), (3, 0));
        let words = Filter::named(
            vec!["parser".to_owned()],
            None,
            None,
            true,
            true,
            true,
            true,
        );
        let narrowed = Counts::of(&scope, &words);
        assert_eq!((narrowed.total, narrowed.matching), (4, 1));
    }

    #[test]
    fn projects_count_threads_the_listing_used_to_drop() {
        let mut child = entry("child", "2026-11-02T00:00:00+00:00");
        child.child = true;
        child.worktree = true;
        child.project.clear();
        let mut worktree = entry("worktree", "2026-11-04T00:00:00+00:00");
        worktree.worktree = true;
        worktree.execution = Execution::Running;
        let mut other = entry("other", "2026-11-03T00:00:00+00:00");
        other.project = "/q".to_owned();
        let projects = projects_of(&[
            entry("plain", "2026-11-01T00:00:00+00:00"),
            child,
            worktree,
            other,
        ]);
        assert_eq!(projects.unassigned_threads, 1);
        assert_eq!(projects.worktree_threads, 2);
        assert_eq!(projects.child_threads, 1);
        assert_eq!(projects.threads, 4);
        let paths: Vec<&str> = projects.rows.iter().map(|row| row.path.as_str()).collect();
        assert_eq!(paths, vec!["/p", "/q"]);
        assert_eq!(projects.rows[0].threads, 2);
        assert!(projects.rows[0].working);
        let counts = projects.to_counts(2);
        assert_eq!(counts["projects"], json!(2));
        assert_eq!(counts["unassigned_threads"], json!(1));
    }
}
