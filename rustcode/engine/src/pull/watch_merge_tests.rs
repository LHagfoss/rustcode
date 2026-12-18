#[test]
fn merge_claims_are_shared_across_paths_and_recipients() {
    for merge_first in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let store = WatchStore::new(dir.path());
        let now = chrono::Utc::now().timestamp();
        let mut watch = linked(&store, "s", "/r", now);
        let merged = view(
            "merged",
            "new-head",
            json!([check("test", "SUCCESS")]),
            "UNKNOWN",
            json!([]),
        );
        watch.apply(&merged, now + 1);
        store.put(&watch).unwrap();
        if merge_first {
            assert!(!store.claim_merge("s", "O/R", 7).unwrap());
        }
        let events = store.take("s", 7).unwrap().unwrap().1;
        assert_eq!(
            events
                .iter()
                .filter(|event| event.message == "Merged")
                .count(),
            usize::from(!merge_first)
        );
        assert_eq!(
            events.iter().any(|event| event.kind == "checks_passed"),
            !merge_first
        );
        assert!(store.claim_merge("s", "o/r", 7).unwrap());
        assert!(store.take("s", 7).unwrap().unwrap().1.is_empty());
        assert!(!store.claim_merge("other", "o/r", 7).unwrap());
        assert!(!store.claim_merge("s", "o/r", 8).unwrap());
        assert!(!store.claim_merge("s", "another/r", 7).unwrap());
    }
}

#[test]
fn unlinked_merge_claim_survives_later_link_and_preserves_other_events() {
    let dir = tempfile::tempdir().unwrap();
    let store = WatchStore::new(dir.path());
    let now = chrono::Utc::now().timestamp();
    assert!(!store.claim_merge("s", "o/r", 7).unwrap());
    assert!(store.claim_merge("s", "O/R", 7).unwrap());
    let mut watch = linked(&store, "s", "/r", now);
    watch.push_event("checks_failed".into(), "Failed".into(), now);
    let merged = view("merged", "another-head", json!([]), "UNKNOWN", json!([]));
    watch.apply(&merged, now + 1);
    store.put(&watch).unwrap();
    let events = store.take("s", 7).unwrap().unwrap().1;
    assert!(events.iter().any(|event| event.message == "Failed"));
    assert!(!events.iter().any(|event| event.message == "Merged"));
    store.unlink("s", 7).unwrap();
    let mut repeated = linked(&store, "s", "/r", now + 2);
    repeated.apply(&merged, now + 3);
    store.put(&repeated).unwrap();
    assert!(
        !store
            .take("s", 7)
            .unwrap()
            .unwrap()
            .1
            .iter()
            .any(|event| event.message == "Merged")
    );
}

#[test]
fn same_number_in_different_repositories_has_separate_delivery() {
    let dir = tempfile::tempdir().unwrap();
    let store = WatchStore::new(dir.path());
    let now = chrono::Utc::now().timestamp();
    let mut first = linked(&store, "s", "/r", now);
    first.apply(
        &view("merged", "a1", json!([]), "UNKNOWN", json!([])),
        now + 1,
    );
    store.put(&first).unwrap();
    let mut other_view = view("open", "a1", json!([]), "UNKNOWN", json!([]));
    other_view["url"] = json!("https://github.com/other/r/pull/7");
    let mut other = store
        .link("s", Path::new("/other"), "other/r", 7, &other_view, now)
        .unwrap();
    other_view["state"] = json!("MERGED");
    other.apply(&other_view, now + 1);
    store.put(&other).unwrap();
    for repo in ["other/r", "o/r"] {
        let events = store.take_in_repo("s", 7, Some(repo)).unwrap().unwrap().1;
        assert_eq!(
            events
                .iter()
                .filter(|event| event.message == "Merged")
                .count(),
            1
        );
    }
}

#[test]
fn overlapping_merge_claim_and_watch_deliver_once() {
    let dir = tempfile::tempdir().unwrap();
    let store = WatchStore::new(dir.path());
    let now = chrono::Utc::now().timestamp();
    let mut watch = linked(&store, "s", "/r", now);
    watch.apply(
        &view("merged", "a1", json!([]), "UNKNOWN", json!([])),
        now + 1,
    );
    store.put(&watch).unwrap();
    let (merge, events) = std::thread::scope(|scope| {
        let first = scope.spawn(|| !store.claim_merge("s", "o/r", 7).unwrap());
        let second = scope.spawn(|| store.take("s", 7).unwrap().unwrap().1);
        (first.join().unwrap(), second.join().unwrap())
    });
    assert_eq!(
        usize::from(merge)
            + events
                .iter()
                .filter(|event| event.message == "Merged")
                .count(),
        1
    );
}
