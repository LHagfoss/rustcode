//! End-to-end agent turns through the real binary, with no model and no
//! network. The test is the client: it speaks ACP to `rc acp`, which runs the
//! thread on a scripted fake ACP agent (a Python script, the same shape as
//! `claude-agent-acp` or `opencode acp`) registered as a custom harness. A turn
//! crosses every layer a user's turn does: the client connection, the engine's
//! harness proxy, the child process, approvals and the thread store.
//!
//! Every case gets a private `RUSTCODE_CONFIG_DIR`, `HOME` and workspace under
//! the system temp dir, removed on drop, so the developer's real threads,
//! settings and sign-ins are never read or written.

#![cfg(unix)]

use serde_json::{Value, json};
use std::fs::File;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::time::Duration;

const BINARY: &str = env!("CARGO_BIN_EXE_rc");
/// Upper bound for one message from the engine; a turn takes milliseconds.
const MESSAGE_TIMEOUT: Duration = Duration::from_secs(60);

/// The fake agent. A prompt containing "please edit" asks to edit a file and
/// finishes on the answer; "wait for cancel" streams a line and ends only on
/// `session/cancel`; anything else is echoed back.
const FAKE_AGENT: &str = r##"
import json, sys

SESSION = "fake-session"

def send(message):
    sys.stdout.write(json.dumps(dict(jsonrpc="2.0", **message)) + "\n")
    sys.stdout.flush()

def update(body):
    send({"method": "session/update", "params": {"sessionId": SESSION, "update": body}})

def say(text):
    update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}})

asked = {}
waiting = []
next_request = 1000
for line in sys.stdin:
    message = json.loads(line)
    method = message.get("method")
    ident = message.get("id")
    if method is None:
        prompt_id = asked.pop(ident, None)
        if prompt_id is None:
            continue
        outcome = (message.get("result") or {}).get("outcome") or {}
        allowed = outcome.get("outcome") == "selected" and outcome.get("optionId") == "allow"
        update({"sessionUpdate": "tool_call_update", "toolCallId": "edit-1",
                "status": "completed" if allowed else "failed"})
        say("Edited the file." if allowed else "Edit declined.")
        send({"id": prompt_id, "result": {"stopReason": "end_turn"}})
    elif method == "session/cancel":
        for prompt_id in waiting:
            send({"id": prompt_id, "result": {"stopReason": "cancelled"}})
        waiting.clear()
    elif method == "initialize":
        send({"id": ident, "result": {"protocolVersion": 1, "agentCapabilities": {}, "authMethods": []}})
    elif method == "session/new":
        send({"id": ident, "result": {"sessionId": SESSION}})
    elif method == "session/prompt":
        text = "".join(block.get("text", "") for block in message["params"]["prompt"])
        if "please edit" in text:
            say("Reading the request. ")
            update({"sessionUpdate": "tool_call", "toolCallId": "edit-1", "title": "Edit app.ts",
                    "kind": "edit", "status": "pending"})
            next_request += 1
            asked[next_request] = ident
            send({"id": next_request, "method": "session/request_permission", "params": {
                "sessionId": SESSION,
                "toolCall": {"toolCallId": "edit-1", "title": "Edit app.ts", "kind": "edit"},
                "options": [
                    {"optionId": "allow", "name": "Allow", "kind": "allow_once"},
                    {"optionId": "deny", "name": "Deny", "kind": "reject_once"},
                ],
            }})
        elif "wait for cancel" in text:
            say("Working on it.")
            waiting.append(ident)
        elif "crash now" in text:
            say("Starting before crash.")
            sys.exit(42)
        else:
            say("Echo: " + text)
            send({"id": ident, "result": {"stopReason": "end_turn"}})
    elif ident is not None:
        send({"id": ident, "result": {}})
"##;

/// `rc acp` in a sandbox, with the fake agent registered as harness `fake`.
struct Engine {
    root: PathBuf,
    remove_root_on_drop: bool,
    child: Child,
    stdin: ChildStdin,
    messages: Receiver<Value>,
    next_id: u64,
    /// Every notification and engine request seen so far, in order.
    seen: Vec<Value>,
}

impl Engine {
    fn start(label: &str) -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let root = std::env::temp_dir().join(format!(
            "rustcode-agent-e2e-{label}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed),
        ));
        let _ = std::fs::remove_dir_all(&root);
        for dir in ["config", "home", "work"] {
            std::fs::create_dir_all(root.join(dir)).expect("create sandbox dir");
        }
        let agent = root.join("fake_agent.py");
        std::fs::write(&agent, FAKE_AGENT).expect("write the fake agent");
        let agent_path = Value::String(agent.display().to_string());
        let config = format!(
            "[[harnesses]]\nid = \"fake\"\nname = \"Fake agent\"\nkind = \"acp\"\ncommand = [\"python3\", \"-I\", {agent_path}]\n"
        );
        std::fs::write(root.join("config").join("config.toml"), config).expect("write config");
        Self::spawn_in(root)
    }

    fn spawn_in(root: PathBuf) -> Self {
        let log = File::create(root.join("engine.log")).expect("create the engine log");

        let mut child = Command::new(BINARY)
            .arg("acp")
            .current_dir(root.join("work"))
            .env("RUSTCODE_CONFIG_DIR", root.join("config"))
            .env("HOME", root.join("home"))
            .env("XDG_CONFIG_HOME", root.join("home"))
            .env("RUSTCODE_SHELL_PROBE", "1")
            .env("NO_COLOR", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::from(log))
            .spawn()
            .expect("spawn rc acp");
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let (sender, messages) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                let Ok(value) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if sender.send(value).is_err() {
                    break;
                }
            }
        });
        Self {
            root,
            remove_root_on_drop: true,
            child,
            stdin,
            messages,
            next_id: 0,
            seen: Vec::new(),
        }
    }

    /// Stops this engine process while keeping its sandbox directory on disk,
    /// then spawns a fresh `rc acp` process against the same store.
    fn restart(mut self) -> Self {
        self.remove_root_on_drop = false;
        let root = self.root.clone();
        let _ = self.child.kill();
        let _ = self.child.wait();
        Self::spawn_in(root)
    }

    /// Runs a one-shot `rc` subcommand against this sandbox's store.
    fn run_cli(&self, args: &[&str]) -> String {
        let output = Command::new(BINARY)
            .args(args)
            .current_dir(self.work_dir())
            .env("RUSTCODE_CONFIG_DIR", self.root.join("config"))
            .env("HOME", self.root.join("home"))
            .env("XDG_CONFIG_HOME", self.root.join("home"))
            .env("NO_COLOR", "1")
            .output()
            .expect("run rc subcommand");
        assert!(
            output.status.success(),
            "rc {:?} failed ({}):\nstdout: {}\nstderr: {}",
            args,
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).expect("utf-8 rc stdout")
    }

    fn work_dir(&self) -> PathBuf {
        self.root.join("work")
    }

    /// The tail of the engine's stderr, for a failure message.
    fn log(&self) -> String {
        let text = std::fs::read_to_string(self.root.join("engine.log")).unwrap_or_default();
        let start = text.len().saturating_sub(4000);
        let start = (start..text.len())
            .find(|&index| text.is_char_boundary(index))
            .unwrap_or(text.len());
        format!("--- rc acp stderr (tail) ---\n{}", &text[start..])
    }

    fn send(&mut self, message: Value) {
        let mut line = message.to_string();
        line.push('\n');
        self.stdin
            .write_all(line.as_bytes())
            .and_then(|()| self.stdin.flush())
            .expect("write to rc acp");
    }

    fn request(&mut self, method: &str, params: Value) -> u64 {
        self.next_id += 1;
        let id = self.next_id;
        self.send(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}));
        id
    }

    fn notify(&mut self, method: &str, params: Value) {
        self.send(json!({"jsonrpc": "2.0", "method": method, "params": params}));
    }

    fn next(&mut self, waiting_for: &str) -> Value {
        match self.messages.recv_timeout(MESSAGE_TIMEOUT) {
            Ok(message) => message,
            Err(RecvTimeoutError::Timeout) => panic!(
                "no message from rc acp within {MESSAGE_TIMEOUT:?} while waiting for {waiting_for}\n{}",
                self.log()
            ),
            Err(RecvTimeoutError::Disconnected) => panic!(
                "rc acp exited while waiting for {waiting_for}\n{}",
                self.log()
            ),
        }
    }

    /// Waits for the raw JSON-RPC response to request `id`.
    fn response_message(&mut self, id: u64, mut answer: impl FnMut(&Value) -> Value) -> Value {
        let waiting_for = format!("the response to request {id}");
        loop {
            let message = self.next(&waiting_for);
            let is_request = message.get("method").is_some();
            match message.get("id").cloned() {
                Some(got) if !is_request && got == json!(id) => return message,
                Some(request) if is_request => {
                    let result = answer(&message);
                    self.send(json!({"jsonrpc": "2.0", "id": request, "result": result}));
                    self.seen.push(message);
                }
                _ => self.seen.push(message),
            }
        }
    }

    /// Waits for the response to request `id`, answering every request the
    /// engine sends meanwhile with `answer`.
    fn response(&mut self, id: u64, answer: impl FnMut(&Value) -> Value) -> Value {
        let message = self.response_message(id, answer);
        assert!(
            message.get("error").is_none(),
            "request {id} failed: {message}\n{}",
            self.log()
        );
        message["result"].clone()
    }

    fn call(&mut self, method: &str, params: Value) -> Value {
        let id = self.request(method, params);
        self.response(id, |request| {
            panic!("unexpected request from the engine: {request}")
        })
    }

    /// Reads messages until one matches `predicate`.
    fn until(&mut self, what: &str, predicate: impl Fn(&Value) -> bool) {
        loop {
            let message = self.next(what);
            let hit = predicate(&message);
            self.seen.push(message);
            if hit {
                return;
            }
        }
    }

    fn initialize(&mut self) {
        let result = self.call(
            "initialize",
            json!({"protocolVersion": 1, "clientCapabilities": {}}),
        );
        assert_eq!(result["protocolVersion"], 1, "initialize: {result}");
    }

    /// A new thread on the fake harness; returns its session id.
    fn new_fake_thread(&mut self) -> String {
        let cwd = self.work_dir();
        let result = self.call(
            "session/new",
            json!({
                "cwd": cwd,
                "mcpServers": [],
                "_meta": {"rustcode": {"harness": "fake"}},
            }),
        );
        assert_eq!(
            result["_meta"]["rustcode"]["harness"]["id"], "fake",
            "the thread should run on the fake harness: {result}"
        );
        result["sessionId"]
            .as_str()
            .expect("session/new returns a sessionId")
            .to_owned()
    }

    fn prompt(&mut self, session: &str, text: &str) -> u64 {
        self.request(
            "session/prompt",
            json!({"sessionId": session, "prompt": [{"type": "text", "text": text}]}),
        )
    }

    /// The `session/update` bodies of `session` seen so far.
    fn updates(&self, session: &str) -> Vec<&Value> {
        self.seen
            .iter()
            .filter(|message| {
                message["method"] == "session/update" && message["params"]["sessionId"] == session
            })
            .map(|message| &message["params"]["update"])
            .collect()
    }

    /// The agent's streamed text for `session`, in order.
    fn agent_text(&self, session: &str) -> String {
        self.updates(session)
            .into_iter()
            .filter(|update| update["sessionUpdate"] == "agent_message_chunk")
            .filter_map(|update| update["content"]["text"].as_str())
            .collect()
    }

    fn tool_status(&self, session: &str, tool_call: &str) -> Option<String> {
        self.updates(session)
            .into_iter()
            .rev()
            .filter(|update| {
                update["sessionUpdate"] == "tool_call_update" && update["toolCallId"] == tool_call
            })
            .find_map(|update| update["status"].as_str())
            .map(str::to_owned)
    }

    /// The thread's directory in the store, wherever the store files it.
    fn thread_dir(&self, session: &str) -> PathBuf {
        find_dir(&self.root.join("config").join("threads"), session)
            .unwrap_or_else(|| panic!("no stored thread directory for {session}\n{}", self.log()))
    }

    fn stored_json(&self, session: &str, file: &str) -> Value {
        let path = self.thread_dir(session).join(file);
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
        serde_json::from_str(&text)
            .unwrap_or_else(|error| panic!("parse {}: {error}", path.display()))
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if self.remove_root_on_drop {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }
}

fn find_dir(root: &Path, name: &str) -> Option<PathBuf> {
    for entry in std::fs::read_dir(root).ok()?.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        if entry.file_name() == name {
            return Some(path);
        }
        if let Some(found) = find_dir(&path, name) {
            return Some(found);
        }
    }
    None
}

fn choose(option: &'static str) -> impl FnMut(&Value) -> Value {
    move |request: &Value| {
        assert_eq!(
            request["method"], "session/request_permission",
            "only an approval is expected: {request}"
        );
        let options = request["params"]["options"]
            .as_array()
            .expect("an approval lists its options");
        assert!(
            options
                .iter()
                .any(|candidate| candidate["optionId"] == option),
            "the approval should offer {option}: {request}"
        );
        json!({"outcome": {"outcome": "selected", "optionId": option}})
    }
}

#[test]
fn an_approved_edit_finishes_the_turn_and_is_stored() {
    let mut engine = Engine::start("approve");
    engine.initialize();
    let session = engine.new_fake_thread();

    let prompt = engine.prompt(&session, "please edit app.ts");
    let result = engine.response(prompt, choose("allow"));

    assert_eq!(result["stopReason"], "end_turn", "{result}");
    assert!(
        engine
            .seen
            .iter()
            .any(|message| message["method"] == "session/request_permission"),
        "the approval should reach the client"
    );
    assert_eq!(
        engine.agent_text(&session),
        "Reading the request. Edited the file."
    );
    assert_eq!(
        engine.tool_status(&session, "edit-1").as_deref(),
        Some("completed")
    );

    let harness = engine.stored_json(&session, "harness.json");
    assert_eq!(harness["harness"], "fake", "{harness}");
    let history = engine.stored_json(&session, "history.json");
    let history = history.as_array().expect("history is a list of messages");
    let first = history.first().expect("the stored turn has messages");
    assert_eq!(first["role"], "user", "{first}");
    assert!(
        first["content"]
            .as_str()
            .is_some_and(|text| text.contains("please edit app.ts")),
        "{first}"
    );
    let last = history.last().expect("the stored turn has messages");
    assert_eq!(last["role"], "assistant", "{last}");
    assert_eq!(last["content"], "Edited the file.", "{last}");
}

#[test]
fn a_declined_edit_reaches_the_agent() {
    let mut engine = Engine::start("decline");
    engine.initialize();
    let session = engine.new_fake_thread();

    let prompt = engine.prompt(&session, "please edit app.ts");
    let result = engine.response(prompt, choose("deny"));

    assert_eq!(result["stopReason"], "end_turn", "{result}");
    assert_eq!(
        engine.agent_text(&session),
        "Reading the request. Edit declined."
    );
    assert_eq!(
        engine.tool_status(&session, "edit-1").as_deref(),
        Some("failed")
    );
}

#[test]
fn a_cancelled_turn_stops_and_the_thread_takes_the_next_message() {
    let mut engine = Engine::start("cancel");
    engine.initialize();
    let session = engine.new_fake_thread();

    let prompt = engine.prompt(&session, "wait for cancel");
    engine.until("the agent to start working", |message| {
        message["method"] == "session/update"
            && message["params"]["update"]["content"]["text"] == "Working on it."
    });
    engine.notify("session/cancel", json!({"sessionId": session}));
    let result = engine.response(prompt, |request| {
        panic!("unexpected request from the engine: {request}")
    });
    assert_eq!(result["stopReason"], "cancelled", "{result}");

    let next = engine.prompt(&session, "say hello");
    let result = engine.response(next, |request| {
        panic!("unexpected request from the engine: {request}")
    });
    assert_eq!(result["stopReason"], "end_turn", "{result}");
    assert!(
        engine.agent_text(&session).contains("Echo: say hello"),
        "{}",
        engine.agent_text(&session)
    );
}

#[test]
fn completed_acp_thread_is_visible_to_cli_threads_and_path() {
    let mut engine = Engine::start("cli-roundtrip");
    engine.initialize();
    let session = engine.new_fake_thread();

    let prompt = engine.prompt(&session, "remember this thread");
    let result = engine.response(prompt, |request| {
        panic!("unexpected request from the engine: {request}")
    });
    assert_eq!(result["stopReason"], "end_turn", "{result}");

    let list_json = engine.run_cli(&["threads", "list", "--all", "--json"]);
    let rows: Value = serde_json::from_str(&list_json).expect("valid JSON from rc threads list");
    let rows = rows.as_array().expect("rc threads list returns an array");
    assert!(
        rows.iter().any(|row| row["id"] == session),
        "expected {session} in rc threads list: {rows:?}"
    );

    let thread_path = engine.run_cli(&["threads", "path", &session]);
    let thread_path = PathBuf::from(thread_path.trim());
    assert!(
        thread_path.join("history.json").is_file(),
        "rc threads path should point to the stored thread directory: {}",
        thread_path.display()
    );
}

#[test]
fn restarted_engine_loads_saved_thread_and_continues_conversation() {
    let mut engine = Engine::start("restart-load");
    engine.initialize();
    let session = engine.new_fake_thread();

    let first = engine.prompt(&session, "first turn");
    let result = engine.response(first, |request| {
        panic!("unexpected request from the engine: {request}")
    });
    assert_eq!(result["stopReason"], "end_turn", "{result}");

    let mut restarted = engine.restart();
    restarted.initialize();
    let cwd = restarted.work_dir();
    restarted.call(
        "session/load",
        json!({"sessionId": session, "cwd": cwd, "mcpServers": []}),
    );
    let replayed = restarted.agent_text(&session);
    assert!(
        replayed.starts_with("Echo: ") && replayed.ends_with("first turn"),
        "session/load should replay prior assistant output: {replayed}"
    );

    let second = restarted.prompt(&session, "second turn");
    let result = restarted.response(second, |request| {
        panic!("unexpected request from the engine: {request}")
    });
    assert_eq!(result["stopReason"], "end_turn", "{result}");
    let after_second = restarted.agent_text(&session);
    let streamed_second = after_second
        .strip_prefix(&replayed)
        .expect("follow-up output should append after replayed output");
    assert!(
        streamed_second.starts_with("Echo: ") && streamed_second.ends_with("second turn"),
        "follow-up turn after reload should stream: {streamed_second}"
    );

    let history = restarted.stored_json(&session, "history.json");
    let history = history.as_array().expect("history is a list of messages");
    assert!(
        history.iter().any(|msg| msg["content"]
            .as_str()
            .is_some_and(|t| t.contains("first turn")))
            && history.iter().any(|msg| msg["content"]
                .as_str()
                .is_some_and(|t| t.contains("second turn"))),
        "history.json should preserve both turns across restart: {history:?}"
    );
}

#[test]
fn harness_exit_mid_turn_surfaces_an_error_and_leaves_engine_usable() {
    let mut engine = Engine::start("crash-recovery");
    engine.initialize();
    let crashed_session = engine.new_fake_thread();

    let prompt = engine.prompt(&crashed_session, "crash now");
    let response = engine.response_message(prompt, |request| {
        panic!("unexpected request from the engine: {request}")
    });
    assert!(
        response.get("error").is_some(),
        "mid-turn harness crash should return a JSON-RPC error: {response}"
    );

    let healthy_session = engine.new_fake_thread();
    let next = engine.prompt(&healthy_session, "still alive");
    let result = engine.response(next, |request| {
        panic!("unexpected request from the engine: {request}")
    });
    assert_eq!(result["stopReason"], "end_turn", "{result}");
    let healthy_reply = engine.agent_text(&healthy_session);
    assert!(
        healthy_reply.starts_with("Echo: ") && healthy_reply.ends_with("still alive"),
        "healthy session should still complete after a crashed session: {healthy_reply}"
    );
}
