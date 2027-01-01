mod agent_command;
mod cli;
mod connect_command;
mod feedback_command;
mod hub_command;
mod hub_member;
mod loops_command;
mod machine_stats_command;
mod machines;
mod machines_revoke;
mod manage_command;
mod outside_share;
mod pr_command;
mod price_estimate;
mod relay_command;
mod run;
mod server_command;
mod session_owner;
mod status_command;
mod sync_from;
mod terminal_command;
mod thread_agent_command;
mod thread_todos_command;
mod up;
mod usage_limits;

#[cfg(test)]
mod test_isolation;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    if rustcode::computer_worker::requested() {
        rustcode::computer_worker::run();
    }
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(run::run())
}
