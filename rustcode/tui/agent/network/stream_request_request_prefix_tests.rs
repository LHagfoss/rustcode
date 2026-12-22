use super::{request_prefix_comparison, request_prefix_units};
use serde_json::json;

#[test]
fn a_request_that_extends_the_previous_one_shares_all_but_its_changed_tail() {
    let first = json!({"input": [
        {"role": "developer", "content": "rules"},
        {"type": "additional_tools", "tools": [{"name": "read_file"}]},
        {"role": "user", "content": "hello"},
        {"role": "user", "content": "<rustcode_context>one"},
    ]});
    let second = json!({"input": [
        {"role": "developer", "content": "rules"},
        {"type": "additional_tools", "tools": [{"name": "read_file"}]},
        {"role": "user", "content": "hello"},
        {"role": "assistant", "content": "hi"},
        {"role": "user", "content": "<rustcode_context>two"},
    ]});
    let (before, now) = (request_prefix_units(&first), request_prefix_units(&second));

    let cold = request_prefix_comparison(None, &before);
    assert_eq!(cold["units"], 4);
    assert!(cold["previous_units"].is_null());

    let report = request_prefix_comparison(Some(&before), &now);
    assert_eq!(report["shared_units"], 3);
    assert_eq!(report["previous_units"], 4);
    assert_eq!(report["first_changed"]["index"], 3);
    assert_eq!(report["first_changed"]["previous_kind"], "user");
    assert_eq!(report["first_changed"]["kind"], "assistant");
    let shared: usize = now[..3].iter().map(|unit| unit.1).sum();
    assert_eq!(report["shared_bytes"], shared);

    let retooled =
        json!({"tools": [{"name": "grep"}], "messages": [{"role": "user", "content": "hello"}]});
    let original = json!({"tools": [{"name": "read_file"}], "messages": [{"role": "user", "content": "hello"}]});
    let report = request_prefix_comparison(
        Some(&request_prefix_units(&original)),
        &request_prefix_units(&retooled),
    );
    assert_eq!(report["shared_units"], 0);
    assert_eq!(report["first_changed"]["previous_kind"], "tools");

    let identical = request_prefix_comparison(Some(&before), &before);
    assert_eq!(identical["shared_units"], 4);
    assert!(identical["first_changed"].is_null());
}
