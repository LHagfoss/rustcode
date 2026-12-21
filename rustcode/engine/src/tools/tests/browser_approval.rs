//! Browser tools ask before every call and stay out of Plan mode's page actions.

use super::*;
use crate::config::AgentMode;
use serde_json::json;

#[test]
fn browser_tools_ask_even_with_auto_approve() {
    for name in [
        "browser_open",
        "browser_navigate",
        "browser_read",
        "browser_screenshot",
        "browser_click",
        "browser_type",
    ] {
        assert_eq!(
            authorize_tool_with_args(name, &json!({}), AgentMode::Build, true, false),
            AuthorizationDecision::RequireConfirmation,
            "{name}"
        );
        assert_eq!(
            authorize_tool_with_args(name, &json!({}), AgentMode::Build, false, true),
            AuthorizationDecision::Allow,
            "{name}: an approval already given for this call runs it"
        );
        assert!(always_asks(name));
    }
    assert!(!always_asks("read_file"));
    assert_eq!(
        authorize_tool_with_args("read_file", &json!({}), AgentMode::Build, true, false),
        AuthorizationDecision::Allow
    );
}

#[test]
fn a_site_grant_skips_the_card_for_reads_on_the_origin_it_covered() {
    let thread = "browser-approval-grant";
    let origin = "https://staging.example.com";
    let open = json!({ "url": "https://staging.example.com/login?x=1" });
    let decision = |name: &str, args: &serde_json::Value| {
        authorize_tool_with_args(name, args, AgentMode::Build, true, false)
    };
    crate::tools::set_active_session_id(Some(thread.to_owned()));
    assert_eq!(
        decision("browser_open", &open),
        AuthorizationDecision::RequireConfirmation
    );
    assert_eq!(
        decision("browser_read", &json!({})),
        AuthorizationDecision::RequireConfirmation,
        "no page is known yet, so the card stays"
    );
    crate::computer_use::grant_site(thread, origin);
    assert_eq!(
        decision("browser_open", &open),
        AuthorizationDecision::Allow
    );
    assert_eq!(
        decision("browser_read", &json!({})),
        AuthorizationDecision::RequireConfirmation,
        "a read needs the page it would read"
    );
    crate::computer_use::note_page(thread, "https://staging.example.com/dashboard");
    assert_eq!(
        decision("browser_read", &json!({})),
        AuthorizationDecision::Allow
    );
    assert_eq!(
        decision("browser_screenshot", &json!({})),
        AuthorizationDecision::Allow
    );
    assert_eq!(
        decision("browser_navigate", &json!({"action":"back"})),
        AuthorizationDecision::RequireConfirmation
    );
    let actions = if crate::computer_use::Settings::load().grant_covers_actions {
        AuthorizationDecision::Allow
    } else {
        AuthorizationDecision::RequireConfirmation
    };
    assert_eq!(decision("browser_click", &json!({ "ref": "e12" })), actions);
    assert_eq!(
        decision(
            "browser_open",
            &json!({ "url": "https://elsewhere.example.org" })
        ),
        AuthorizationDecision::RequireConfirmation,
        "another origin is not covered"
    );
    crate::computer_use::note_page(thread, "https://sso.example.org/authorize");
    assert_eq!(
        decision("browser_read", &json!({})),
        AuthorizationDecision::RequireConfirmation,
        "a redirect to another origin asks again"
    );
    crate::tools::set_active_session_id(Some("browser-approval-other".to_owned()));
    assert_eq!(
        decision("browser_open", &open),
        AuthorizationDecision::RequireConfirmation,
        "a grant belongs to one thread"
    );
    crate::tools::set_active_session_id(None);
    crate::computer_use::unregister(thread);
}

#[test]
fn plan_mode_refuses_browser_actions_but_still_asks_for_reads() {
    for name in [
        "browser_open",
        "browser_navigate",
        "browser_click",
        "browser_type",
    ] {
        assert!(!allowed_in_plan_mode(name), "{name}");
        let decision = authorize_tool_with_args(name, &json!({}), AgentMode::Plan, true, true);
        assert!(
            matches!(&decision, AuthorizationDecision::Deny(reason) if reason.contains("Plan mode")),
            "{name}: {decision:?}"
        );
    }
    for name in ["browser_read", "browser_screenshot"] {
        assert!(allowed_in_plan_mode(name), "{name}");
        assert_eq!(
            authorize_tool_with_args(name, &json!({}), AgentMode::Plan, true, false),
            AuthorizationDecision::RequireConfirmation,
            "{name}"
        );
    }
}
