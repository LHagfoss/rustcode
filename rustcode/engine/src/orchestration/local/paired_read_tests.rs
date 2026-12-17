use super::paired_read::answer_with;
use serde_json::json;

#[test]
fn paired_read_enforces_target_cross_project_setting_before_loading() {
    let answer = answer_with(&json!({"session_id":"remote-thread"}), false, |_| {
        panic!("a denied request must not load a thread")
    });
    assert_eq!(answer["error"]["code"], "not_allowed");
}

#[test]
fn paired_read_rejects_bad_arguments_and_machine_qualified_ids() {
    for args in [
        json!([]),
        json!({}),
        json!({"session_id":"host/thread"}),
        json!({"session_id":"thread", "machine":"local"}),
        json!({"session_id":"thread", "offset":-1}),
        json!({"session_id":"thread", "last_turns":11}),
    ] {
        let answer = answer_with(&args, true, |_| {
            panic!("invalid arguments must not load a thread")
        });
        assert_eq!(answer["error"]["code"], "invalid");
    }
}

#[test]
fn paired_read_passes_only_the_validated_thread_to_the_reader() {
    let args = json!({"session_id":"remote-thread", "last_turns":2, "offset":5});
    let answer = answer_with(&args, true, |args| {
        assert_eq!(args["session_id"], "remote-thread");
        assert_eq!(args["offset"], 5);
        json!({"session_id":"remote-thread", "text":"next", "complete":true})
    });
    assert_eq!(answer["text"], "next");
}

#[test]
fn paired_read_uses_the_existing_bounded_thread_reader_without_a_desktop() {
    let dir = tempfile::tempdir().unwrap();
    let target = crate::orchestration::local_threads::test_thread(dir.path());
    let answer = answer_with(
        &json!({"session_id":target, "last_turns":1}),
        true,
        super::paired_read::read,
    );
    assert_eq!(answer["session_id"], target);
    assert!(
        answer["text"]
            .as_str()
            .unwrap_or_default()
            .contains("a test thread")
    );
    assert!(answer["text"].as_str().unwrap_or_default().contains("ok"));
    assert_eq!(answer["complete"], true);
    let _ =
        crate::sessions::get_active_session_dir(&target).map(|path| std::fs::remove_dir_all(path));
}
