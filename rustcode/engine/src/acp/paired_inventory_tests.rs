use super::paired_inventory::answer_with;
use serde_json::json;

#[test]
fn paired_inventory_cannot_claim_a_local_project_or_disable_cross_project_checks() {
    let answer = answer_with(
        json!({"machine":"local", "all_projects":false, "project":"/remote/work", "limit":1}),
        |args| {
            assert_eq!(args["all_projects"], true);
            assert!(args.get("machine").is_none());
            assert_eq!(args["project"], "/remote/work");
            json!({"error":{"code":"not_allowed","message":"cross-project reads disabled"}})
        },
    );
    assert_eq!(answer["error"]["code"], "not_allowed");
}

#[test]
fn paired_inventory_rejects_bad_filters_before_reading() {
    for args in [
        json!([]),
        json!({"limit":"many"}),
        json!({"include_children":"true"}),
    ] {
        let answer = answer_with(args, |_| panic!("invalid arguments must not read"));
        assert_eq!(answer["error"]["code"], "invalid");
    }
}

#[test]
fn target_cross_project_denial_is_enforced_by_the_existing_inventory_read() {
    let answer = answer_with(
        json!({"all_projects":false, "project":"/remote/work"}),
        |args| {
            crate::orchestration::local::thread_reads::list_sessions_with_access(
                "outside:paired-inventory",
                args,
                false,
            )
        },
    );
    assert_eq!(answer["error"]["code"], "not_allowed");
}
