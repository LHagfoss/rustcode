use std::ffi::OsStr;
use std::path::PathBuf;

use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::{CommandProgressCallback, run_command_output_with_workspace_and_progress_for_call};
use crate::tools::ToolExecutionOutput;

pub(crate) fn run_command_output_with_workspace_for_call(
    args: &Value,
    cancel_token: Option<CancellationToken>,
    call_id: Option<&str>,
    workspace_root: Option<PathBuf>,
) -> ToolExecutionOutput {
    run_command_output_with_workspace_and_progress_for_call(
        args,
        None,
        cancel_token,
        call_id,
        workspace_root,
        None,
    )
}

pub(crate) fn run_machine_command_output(
    args: &Value,
    cancel_token: Option<CancellationToken>,
    workspace_root: Option<PathBuf>,
    path: &OsStr,
) -> ToolExecutionOutput {
    run_command_output_with_workspace_and_progress_for_call(
        args,
        None,
        cancel_token,
        None,
        workspace_root,
        Some(path),
    )
}

pub(crate) fn run_command_output_with_progress_cancellable_for_call_and_workspace(
    args: &Value,
    progress: CommandProgressCallback,
    cancel_token: Option<CancellationToken>,
    call_id: Option<&str>,
    workspace_root: Option<PathBuf>,
) -> ToolExecutionOutput {
    run_command_output_with_workspace_and_progress_for_call(
        args,
        Some(progress),
        cancel_token,
        call_id,
        workspace_root,
        None,
    )
}
