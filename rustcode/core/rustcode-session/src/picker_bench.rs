//! Picker-open measurement for issue #1533.
//!
//! Opening the session picker is the one store operation on an interactive hot
//! path, and #1518 asked for numbers rather than a claim. The harness below
//! builds a store with a realistic shape (hundreds of sessions spread over
//! several project directories, plus legacy sessions with no workspace record)
//! and reports, per listing strategy, how many files the store opened, how
//! many of those were transcripts, how many bytes came back and how long it
//! took. Read counts come from `read_metrics`, which every store read site goes
//! through, so the totals are the store's real I/O and not an estimate.

use super::*;
use crate::history_io::read_metrics;
use crate::tests::message;
use chrono::Utc;
use std::time::{Duration, Instant};

const PROJECTS: usize = 6;
const LEGACY_SESSIONS: usize = 12;
const PAGE: usize = 50;
const SAMPLES: usize = 5;
/// ~7 KiB of transcript per session, in the range of a real working
/// session's `history.json`.
const TRANSCRIPT_MESSAGES: usize = 24;

struct Bench {
    _root: tempfile::TempDir,
    store: SessionStore,
    projects: Vec<PathBuf>,
}

impl Bench {
    /// `sessions` workspace-recorded sessions round-robin over `PROJECTS`
    /// projects, plus legacy sessions with no workspace record at all.
    fn new(sessions: usize) -> Self {
        let root = tempfile::tempdir().expect("temp root");
        let store = SessionStore::new(root.path());
        let work = tempfile::tempdir().expect("work root");
        let projects = (0..PROJECTS)
            .map(|index| {
                let project = work.path().join(format!("project-{index}"));
                std::fs::create_dir_all(&project).expect("project directory");
                project
            })
            .collect::<Vec<_>>();
        // Ids embed an ascending timestamp so the store's recency order is
        // the creation order and a run is reproducible.
        let newest = Utc::now().timestamp_millis() as u64;
        let history = (0..TRANSCRIPT_MESSAGES)
            .map(|index| {
                let content = format!("{index}-{}", "bench transcript body ".repeat(12));
                let mut row = if index % 2 == 0 {
                    message("user", &content)
                } else {
                    message("assistant", &content)
                };
                // Keep the byte benchmark independent of variable fractional
                // timestamp precision when each comparison store is built.
                row.timestamp = "2026-01-01T00:00:00Z".to_owned();
                row
            })
            .collect::<Vec<_>>();
        for index in 0..sessions {
            let id = format!("{:012x}{:04x}", newest - index as u64 * 3_600_000, index);
            store.save_session_history(&id, &history);
            store.save_session_title(&id, &format!("bench session {index}"));
            store
                .save_session_workspace(
                    &id,
                    &SessionWorkspace {
                        cwd: projects[index % PROJECTS].clone(),
                        additional_directories: Vec::new(),
                        task_workspace_id: None,
                    },
                )
                .expect("workspace record");
        }
        // Legacy sessions: recorded before workspaces existed, so they have
        // no workspace record and must stay reachable.
        for index in 0..LEGACY_SESSIONS {
            let id = format!("{:012x}{:04x}", newest, 9_000 + index);
            store.save_session_history(&id, &history);
            store.save_session_title(&id, &format!("legacy session {index}"));
        }
        flush_history();
        Self {
            _root: root,
            store,
            projects,
        }
    }

    fn project(&self, index: usize) -> &Path {
        &self.projects[index % self.projects.len()]
    }
}

/// The scoped listing exactly as it stood before #1533: every candidate
/// session's transcript is opened to build its meta, and the workspace rule
/// is applied to the meta afterwards. Kept here as the benchmark's "before"
/// column so the table stays reproducible now that the store owns the
/// scope; it is the body of `list_sessions_limited_scoped` as merged in
/// #1521, unchanged.
fn listing_before_unification(
    store: &SessionStore,
    limit: usize,
    cwd: &Path,
) -> (Vec<SessionMeta>, bool) {
    let mut list = Vec::new();
    let mut truncated = false;
    for path in store.sorted_session_paths() {
        let Some(meta) = store.load_session_meta(&path) else {
            continue;
        };
        if let Some(recorded) = meta.workspace_cwd.as_deref()
            && !workspaces_match(recorded, cwd)
        {
            continue;
        }
        if list.len() < limit {
            list.push(meta);
        } else {
            truncated = true;
            break;
        }
    }
    (list, truncated)
}

#[derive(Debug, Clone, Copy)]
struct Measurement {
    profile: read_metrics::ReadProfile,
    rows: usize,
    median: Duration,
}

fn measure(label: &str, list: impl Fn() -> Vec<SessionMeta>) -> Measurement {
    // One warm-up pass so the first sample does not pay for the page cache
    // being cold after the store was written.
    let rows = list().len();
    let mut samples = Vec::with_capacity(SAMPLES);
    let mut profile = read_metrics::ReadProfile::default();
    for _ in 0..SAMPLES {
        read_metrics::reset();
        let started = Instant::now();
        let listed = list();
        let elapsed = started.elapsed();
        assert_eq!(listed.len(), rows, "{label} returned an unstable row count");
        profile = read_metrics::snapshot();
        samples.push(elapsed);
    }
    samples.sort();
    Measurement {
        profile,
        rows,
        median: samples[samples.len() / 2],
    }
}

fn kib(bytes: usize) -> String {
    format!("{:.1} KiB", bytes as f64 / 1024.0)
}

fn report(label: &str, measurement: &Measurement) -> String {
    format!(
        "{label:<34} rows {:>3}  reads {:>5}  transcripts {:>5}  records {:>5}  \
         bytes {:>11}  scans {:>4}  median {:>7.2} ms",
        measurement.rows,
        measurement.profile.file_reads,
        measurement.profile.transcript_reads,
        measurement.profile.workspace_record_reads,
        kib(measurement.profile.file_bytes),
        measurement.profile.directory_scans,
        measurement.median.as_secs_f64() * 1000.0,
    )
}

/// The gate behind #1533's "the picker does no per-session file read": a
/// scoped listing must open a transcript per row it returns, never per
/// candidate the store walk passes, so its read profile is a function of
/// the page and not of how many sessions the store holds. Deliberately not
/// `#[ignore]`d — this is the claim the benchmark measures, so CI holds it
/// to it.
#[test]
fn scoped_picker_reads_a_transcript_per_row_never_per_candidate() {
    // A parent directory matches every project below it, so the page fills
    // after `PAGE` candidates. That is the case where a per-candidate read
    // would show up as a read profile that grows with the store.
    let mut transcript_bytes = Vec::new();
    for sessions in [240usize, 480] {
        let bench = Bench::new(sessions);
        let scope = bench
            .project(0)
            .parent()
            .expect("project parent")
            .to_path_buf();
        read_metrics::reset();
        let (rows, truncated) = bench
            .store
            .list_sessions_in_scope(PAGE, &SessionScope::WorkspaceTree(scope.clone()));
        let profile = read_metrics::snapshot();
        assert_eq!(rows.len(), PAGE);
        assert!(
            truncated,
            "{sessions} sessions must overflow a {PAGE} row page"
        );
        // One transcript per row, plus the one that reveals the overflow.
        assert_eq!(profile.transcript_reads, PAGE + 1, "at {sessions} sessions");
        // The scope is decided from the workspace record, so the store walk
        // reads one small record per candidate and no transcript at all.
        assert_eq!(
            profile.workspace_record_reads,
            PAGE + 1,
            "at {sessions} sessions"
        );
        // Legacy sessions have no record to test, so they cost a read too.
        assert_eq!(profile.file_reads, (PAGE + 1) * 3, "at {sessions} sessions");
        transcript_bytes.push(profile.transcript_bytes);
    }
    // Doubling the store does not change a byte of transcript read.
    assert_eq!(
        transcript_bytes[0], transcript_bytes[1],
        "transcript bytes must track the page, not the store size"
    );

    // A sparse scope cannot fill the page without walking most of the
    // store; that is the case the "before" column in the benchmark below
    // measured. It walks far more candidates but still opens no transcript
    // it does not return.
    let bench = Bench::new(240);
    let sparse = bench.project(0).to_path_buf();
    read_metrics::reset();
    let (rows, truncated) = bench
        .store
        .list_sessions_in_scope(PAGE, &SessionScope::WorkspaceTree(sparse));
    let profile = read_metrics::snapshot();
    assert_eq!(rows.len(), PAGE);
    assert!(truncated);
    assert!(
        profile.workspace_record_reads > 200,
        "sparse scope walks the store: {} records",
        profile.workspace_record_reads
    );
    assert_eq!(profile.transcript_reads, PAGE + 1);
    assert_eq!(
        profile.transcript_bytes, transcript_bytes[0],
        "the same page costs the same transcript bytes"
    );
}

/// Prints the before/after table quoted in the #1533 PR. Run with
/// `cargo test -p rustcode-session -- --ignored --nocapture picker_open`.
#[test]
#[ignore = "measurement, not a correctness gate"]
fn picker_open_before_and_after() {
    println!("\n== rustcode-session picker open (#1533) ==");
    for sessions in [240usize, 480] {
        let bench = Bench::new(sessions);
        // A sparse project: only 1 of 6 projects matches, so the page can
        // only fill near the end of the store and the candidate scan is
        // close to the whole store. This is the expensive case.
        let scope = bench.project(0).to_path_buf();
        println!(
            "\nstore: {sessions} sessions over {PROJECTS} projects \
             (+{LEGACY_SESSIONS} legacy), ~{} KiB per transcript, page {PAGE}, \
             {} samples, warm",
            TRANSCRIPT_MESSAGES * 320 / 1024,
            SAMPLES
        );

        let before = measure("scoped listing, pre-#1533 body", || {
            listing_before_unification(&bench.store, PAGE, &scope).0
        });
        println!("{}", report("before (#1521 scoped listing)", &before));
        let unified = measure("unified store scoped listing", || {
            bench
                .store
                .list_sessions_in_scope(PAGE, &SessionScope::WorkspaceTree(scope.clone()))
                .0
        });
        println!("{}", report("after  (shared store scope)", &unified));
        let all = measure("unified store unscoped", || {
            bench
                .store
                .list_sessions_in_scope(PAGE, &SessionScope::All)
                .0
        });
        println!("{}", report("after  (--all / desktop)", &all));
        println!(
            "  transcripts avoided: {} of {} candidates ({:.0}% fewer transcript reads)",
            before
                .profile
                .transcript_reads
                .saturating_sub(unified.profile.transcript_reads),
            before.profile.transcript_reads,
            100.0
                * before
                    .profile
                    .transcript_reads
                    .saturating_sub(unified.profile.transcript_reads) as f64
                / before.profile.transcript_reads.max(1) as f64
        );
        println!(
            "  wall clock: {:.2} ms -> {:.2} ms ({:.0}% faster)",
            before.median.as_secs_f64() * 1000.0,
            unified.median.as_secs_f64() * 1000.0,
            100.0 * (before.median.as_secs_f64() - unified.median.as_secs_f64())
                / before.median.as_secs_f64().max(f64::MIN_POSITIVE)
        );
    }
    println!();
}
