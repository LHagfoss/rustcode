//! Approval and question answers given in the terminal.

use super::*;

/// Apply an approval decision made in the terminal, unless the batch it was
/// made for is gone. Applying a late decision would let a stale deny cancel a
/// turn that an earlier answer allowed to continue.
pub(super) async fn apply_terminal_approval(
    app_state: &Arc<Mutex<AppState>>,
    cancel_token: &mut CancellationToken,
    decision: rustcode::app::ApprovalDecision,
) -> bool {
    let pending = app_state.lock().await.tool_confirmation_response.is_some();
    if pending {
        apply_approval_decision(app_state, cancel_token, decision).await;
    } else {
        app_state
            .lock()
            .await
            .set_transient_notice("That approval was already resolved");
    }
    pending
}

/// As [`apply_terminal_approval`], for an answer to a question.
pub(super) async fn apply_terminal_answer(
    app_state: &Arc<Mutex<AppState>>,
    cancel_token: &mut CancellationToken,
    answer: rustcode::app::QuestionAnswer,
) -> bool {
    let pending = app_state.lock().await.question_response.is_some();
    if pending {
        apply_question_answer(app_state, cancel_token, answer).await;
    } else {
        app_state
            .lock()
            .await
            .set_transient_notice("That question was already answered");
    }
    pending
}
