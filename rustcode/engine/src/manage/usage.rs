//! Live subscription plan rate-limit windows for CLI and management callers.

use serde_json::Value;

/// Read live rate-limit windows across every signed-in harness and named
/// account on this machine (the same payload `_rustcode/usage/plans` returns).
pub async fn plan_limits(force: bool) -> Value {
    crate::acp::usage::plans(crate::acp::usage::UsagePlansRequest {
        antigravity: true,
        claude: true,
        claude_accounts: true,
        claude_account: None,
        force,
    })
    .await
}
