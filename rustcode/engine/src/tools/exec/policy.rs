//! Command classification, confirmation scoping, and allow/deny policy rules.
//!
//! Kept separate from process execution: these helpers decide whether a command
//! is safe to run without confirmation, but never execute or mutate anything
//! themselves.

mod allow;
mod deny;
mod guards;
mod read_only;
mod shell;
#[cfg(test)]
mod tests;

pub(crate) use allow::{
    approved_command_prefix_covers_call, display_approved_command_prefix,
    persisted_approved_command_prefix, rememberable_command_prefix_for_call,
    timed_approval_covers_call, unix_now_secs,
};
pub(crate) use deny::{
    denied_command_prefix_covers_call, rememberable_command_forbid_prefix_for_call,
};
#[cfg(test)]
pub(crate) use guards::command_confirmation_scope;
pub(crate) use guards::{
    command_confirmation_preview, command_requires_confirmation, destructive_command_reason,
    pull_request_base, reject_broad_git_stage,
};
pub(super) use guards::{has_interactive_sudo, is_home_wide_traversal};
pub(crate) use read_only::is_help_or_version_command;
pub(super) use read_only::is_short_discovery_command;
