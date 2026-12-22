use super::{map_question_channel_result, parse_question_chain};

#[test]
fn chained_shape_parses_headers_labels_descriptions_and_multi() {
    let args = serde_json::json!({
        "questions": [
            {
                "header": "Source",
                "question": "Where from?",
                "options": [
                    {"label": "CHANGELOG", "description": "curated"},
                    "Releases API"
                ],
                "multiple": true
            },
            {"question": "How many?", "options": ["3", "5"]}
        ]
    });
    let chain = parse_question_chain(&args);
    assert_eq!(chain.len(), 2);
    assert_eq!(chain[0].0, "Source");
    assert_eq!(chain[0].1, "Where from?");
    assert_eq!(
        chain[0].2,
        vec![
            ("CHANGELOG".to_owned(), "curated".to_owned()),
            ("Releases API".to_owned(), String::new()),
        ]
    );
    assert!(chain[0].3);
    assert_eq!(chain[1].0, "");
    assert!(!chain[1].3);
}

#[test]
fn legacy_flat_shape_parses_as_single_question() {
    let args = serde_json::json!({
        "question": "Proceed?",
        "options": ["Yes", "No"],
        "is_multi_select": true
    });
    let chain = parse_question_chain(&args);
    assert_eq!(chain.len(), 1);
    assert_eq!(chain[0].1, "Proceed?");
    assert_eq!(chain[0].2.len(), 2);
    assert!(chain[0].3);
}

#[test]
fn empty_args_yield_one_default_slot() {
    let chain = parse_question_chain(&serde_json::json!({}));
    assert_eq!(chain.len(), 1);
}

#[test]
fn channel_results_map_answers_and_legacy_cancel_text() {
    let ok = map_question_channel_result(Some("User selected: X".to_owned()));
    assert!(ok.success);
    assert_eq!(ok.content, "User selected: X");

    let chained = map_question_channel_result(Some("User answers:\n[H] Q? → A".to_owned()));
    assert!(chained.success);
    assert!(chained.content.contains("User answers:"));

    for cancelled in [
        Some("User cancelled prompt.".to_owned()),
        Some(String::new()),
        None,
    ] {
        let out = map_question_channel_result(cancelled);
        assert!(!out.success, "cancel must fail: {}", out.content);
        assert!(out.content.contains("cancelled"));
    }
}
