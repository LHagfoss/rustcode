//! `rc status [--json]`: single-call environment and thread context summary.

use serde_json::{Value, json};

/// Print current RustCode thread, workspace, git branch, and server status.
pub fn run(json_output: bool) -> i32 {
    let status = collect();
    if json_output {
        match serde_json::to_string_pretty(&status) {
            Ok(rendered) => println!("{rendered}"),
            Err(error) => {
                eprintln!("rc status: {error}");
                return 1;
            }
        }
    } else {
        print!("{}", format_human(&status));
    }
    0
}

fn collect() -> Value {
    let thread_id = std::env::var(rustcode::cli_bridge::THREAD_ENV)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let thread_title = thread_id
        .as_deref()
        .and_then(rustcode::sessions::load_session_title);
    let thread_status = thread_id.as_deref().map(rustcode::sessions::session_status);
    let thread_dir = thread_id
        .as_deref()
        .and_then(rustcode::sessions::get_active_session_dir)
        .filter(|dir| dir.is_dir())
        .map(|dir| dir.display().to_string());
    let cwd = std::env::current_dir().ok();
    let git_branch = cwd
        .as_deref()
        .and_then(rustcode::pull_requests::current_branch);
    let orchestrator_socket = std::env::var(rustcode::cli_bridge::SOCKET_ENV)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let server_running = rustcode::orchestration::tool_socket::published_socket().is_some();

    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "in_thread": thread_id.is_some(),
        "thread_id": thread_id,
        "thread_title": thread_title,
        "thread_status": thread_status,
        "thread_dir": thread_dir,
        "cwd": cwd.map(|path| path.display().to_string()),
        "git_branch": git_branch,
        "orchestrator_socket": orchestrator_socket.is_some(),
        "server_running": server_running,
    })
}

fn format_human(status: &Value) -> String {
    let mut out = String::new();
    let version = status["version"].as_str().unwrap_or_default();
    out.push_str(&format!("version: {version}\n"));
    if let Some(id) = status["thread_id"].as_str() {
        out.push_str(&format!("thread: {id}\n"));
        if let Some(title) = status["thread_title"].as_str() {
            out.push_str(&format!("title: {title}\n"));
        }
        if let Some(state) = status["thread_status"].as_str() {
            out.push_str(&format!("status: {state}\n"));
        }
        if let Some(dir) = status["thread_dir"].as_str() {
            out.push_str(&format!("thread_dir: {dir}\n"));
        }
    } else {
        out.push_str("thread: none (outside a RustCode thread shell)\n");
    }
    if let Some(cwd) = status["cwd"].as_str() {
        out.push_str(&format!("cwd: {cwd}\n"));
    }
    if let Some(branch) = status["git_branch"].as_str() {
        out.push_str(&format!("branch: {branch}\n"));
    }
    out.push_str(&format!(
        "orchestrator_bridge: {}\n",
        if status["orchestrator_socket"].as_bool().unwrap_or(false) {
            "available"
        } else {
            "unavailable"
        }
    ));
    out.push_str(&format!(
        "server: {}\n",
        if status["server_running"].as_bool().unwrap_or(false) {
            "running"
        } else {
            "stopped"
        }
    ));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_human_status_inside_and_outside_a_thread() {
        let inside = json!({
            "version": "1.2.3",
            "in_thread": true,
            "thread_id": "t-1",
            "thread_title": "Fix bug",
            "thread_status": "active",
            "thread_dir": "/tmp/t-1",
            "cwd": "/repo",
            "git_branch": "main",
            "orchestrator_socket": true,
            "server_running": true,
        });
        let text = format_human(&inside);
        assert!(text.contains("version: 1.2.3\n"));
        assert!(text.contains("thread: t-1\n"));
        assert!(text.contains("title: Fix bug\n"));
        assert!(text.contains("status: active\n"));
        assert!(text.contains("branch: main\n"));
        assert!(text.contains("orchestrator_bridge: available\n"));
        assert!(text.contains("server: running\n"));

        let outside = json!({
            "version": "1.2.3",
            "in_thread": false,
            "thread_id": Value::Null,
            "thread_title": Value::Null,
            "thread_status": Value::Null,
            "thread_dir": Value::Null,
            "cwd": "/repo",
            "git_branch": Value::Null,
            "orchestrator_socket": false,
            "server_running": false,
        });
        let outside_text = format_human(&outside);
        assert!(outside_text.contains("thread: none"));
        assert!(outside_text.contains("orchestrator_bridge: unavailable\n"));
        assert!(outside_text.contains("server: stopped\n"));
    }
}
